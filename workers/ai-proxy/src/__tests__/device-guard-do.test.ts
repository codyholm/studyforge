import { describe, it, expect } from 'vitest';
import {
  coreBeginGenerationOperation,
  coreBeginRequest,
  coreCheckAndRecordSourceVerification,
  coreCheckRateLimit,
  coreCompleteGenerationOperation,
  coreCompleteRequest,
  coreRecordUsage,
  coreSealGenerationManifest,
} from '../device-guard-do.js';
import type { ProxyCompletionResponse } from '../types.js';
import { MemoryGuardStorage, createBarrier, createFakeDeviceGuard } from './fake-device-guard.js';

// A fixed instant so window keys are deterministic across a test.
const NOW = 1_700_000_000_000;
const WINDOW = Math.floor(NOW / 3_600_000);

const PLANNING_CALL_LIMIT = 8;
const SLOT_STALENESS_MS = 10 * 60 * 1_000;
const PHYSICAL_REPLAY_TTL_MS = 24 * 60 * 60 * 1_000;
const OPERATION_EXPIRY_MS = 30 * 24 * 60 * 60 * 1_000;
const GENERATION_ID = '11111111-1111-4111-8111-111111111111';
const SECOND_GENERATION_ID = '22222222-2222-4222-8222-222222222222';
const MANIFEST_HASH = 'a'.repeat(64);
const ORDERED_MILESTONE_IDS = [
  'outline',
  'study-1',
  'study-2',
  'study-3',
  'study-4',
  'study-5',
  'finalize',
] as const;
const CACHED_RESPONSE: ProxyCompletionResponse = {
  content: 'cached response',
  usage: { inputTokens: 12, outputTokens: 8 },
  finishReason: 'stop',
};

type TestAuthType = 'free' | 'credits' | 'byok';

interface PlanningInputOptions {
  generationId?: string;
  requestId?: string;
  bodyHash?: string;
  semanticDigest?: string;
  planningOrdinal?: number;
  attempt?: number;
  maxAttempts?: number;
  authType?: TestAuthType;
  adminBypass?: boolean;
  now?: number;
}

interface MilestoneInputOptions {
  generationId?: string;
  requestId?: string;
  bodyHash?: string;
  semanticDigest?: string;
  manifestHash: string;
  milestoneId?: string;
  milestoneOrdinal?: number;
  milestoneCount?: number;
  attempt?: number;
  maxAttempts?: number;
  authType?: TestAuthType;
  adminBypass?: boolean;
  now?: number;
}

function semanticDigest(value: number): string {
  return value.toString(16).padStart(64, '0');
}

function planningInput(options: PlanningInputOptions = {}) {
  const requestId = options.requestId ?? 'planning-request-0';
  const planningOrdinal = options.planningOrdinal ?? 0;
  const attempt = options.attempt ?? 0;

  return {
    authType: options.authType ?? ('byok' as const),
    now: options.now ?? NOW,
    adminBypass: options.adminBypass ?? false,
    requestId,
    bodyHash: options.bodyHash ?? `body-${requestId}`,
    semanticDigest:
      options.semanticDigest ?? semanticDigest(100 + planningOrdinal * 10 + attempt),
    operation: {
      phase: 'planning' as const,
      generationId: options.generationId ?? GENERATION_ID,
      requestId,
      planningOrdinal,
      attempt,
      maxAttempts: options.maxAttempts ?? 2,
    },
  };
}

function milestoneInput(options: MilestoneInputOptions) {
  const requestId = options.requestId ?? 'milestone-request-0';
  const milestoneOrdinal = options.milestoneOrdinal ?? 1;
  const attempt = options.attempt ?? 0;

  return {
    authType: options.authType ?? ('byok' as const),
    now: options.now ?? NOW,
    adminBypass: options.adminBypass ?? false,
    requestId,
    bodyHash: options.bodyHash ?? `body-${requestId}`,
    semanticDigest:
      options.semanticDigest ?? semanticDigest(1_000 + milestoneOrdinal * 10 + attempt),
    operation: {
      phase: 'milestone' as const,
      generationId: options.generationId ?? GENERATION_ID,
      requestId,
      manifestHash: options.manifestHash,
      milestoneId:
        options.milestoneId
        ?? ORDERED_MILESTONE_IDS[milestoneOrdinal]
        ?? `milestone-${milestoneOrdinal}`,
      milestoneOrdinal,
      milestoneCount: options.milestoneCount ?? ORDERED_MILESTONE_IDS.length,
      attempt,
      maxAttempts: options.maxAttempts ?? 2,
    },
  };
}

function legacyDjb2Hash(value: string): string {
  let hash = 5_381;
  for (let index = 0; index < value.length; index += 1) {
    hash = ((hash << 5) + hash) + value.charCodeAt(index);
    hash |= 0;
  }
  return String(hash >>> 0);
}

async function versionedSha256(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');

  return `sha256:${hex}`;
}

function completeGenerationOperation(
  storage: MemoryGuardStorage,
  input: ReturnType<typeof planningInput> | ReturnType<typeof milestoneInput>,
  response = CACHED_RESPONSE,
): void {
  coreCompleteGenerationOperation(storage, {
    now: input.now + 1,
    adminBypass: input.adminBypass,
    requestId: input.requestId,
    semanticDigest: input.semanticDigest,
    operation: input.operation,
    executionEpoch: input.now,
    response,
  });
}

function failGenerationOperation(
  storage: MemoryGuardStorage,
  input: ReturnType<typeof planningInput> | ReturnType<typeof milestoneInput>,
): void {
  coreCompleteGenerationOperation(storage, {
    now: input.now + 1,
    adminBypass: input.adminBypass,
    requestId: input.requestId,
    semanticDigest: input.semanticDigest,
    operation: input.operation,
    executionEpoch: input.now,
  });
}

type StorageMutation =
  | 'incrementWindowCount'
  | 'setGenerationOperation'
  | 'setGenerationMilestones'
  | 'setMilestoneAttempt'
  | 'setSlotOccupant'
  | 'setIdempotencyEntry';

class FaultInjectingStorage extends MemoryGuardStorage {
  private fault: StorageMutation | undefined;

  armFaultAfter(mutation: StorageMutation): void {
    this.fault = mutation;
  }

  private throwAfterMutation(mutation: StorageMutation): void {
    if (this.fault !== mutation) {
      return;
    }

    this.fault = undefined;
    // Fail after persistence so a passing test proves rollback, rather than
    // merely proving that an exception before the first write is harmless.
    throw new Error(`injected storage fault after ${mutation}`);
  }

  override incrementWindowCount(key: string, window: number): void {
    super.incrementWindowCount(key, window);
    this.throwAfterMutation('incrementWindowCount');
  }

  override setGenerationOperation(
    operation: Parameters<MemoryGuardStorage['setGenerationOperation']>[0],
  ): void {
    super.setGenerationOperation(operation);
    this.throwAfterMutation('setGenerationOperation');
  }

  override setGenerationMilestones(
    generationId: string,
    milestones: Parameters<MemoryGuardStorage['setGenerationMilestones']>[1],
  ): boolean {
    const stored = super.setGenerationMilestones(generationId, milestones);
    if (stored) {
      this.throwAfterMutation('setGenerationMilestones');
    }
    return stored;
  }

  override setMilestoneAttempt(
    attempt: Parameters<MemoryGuardStorage['setMilestoneAttempt']>[0],
  ): void {
    super.setMilestoneAttempt(attempt);
    this.throwAfterMutation('setMilestoneAttempt');
  }

  override setSlotOccupant(occupant: string | undefined, acquiredAt?: number): void {
    super.setSlotOccupant(occupant, acquiredAt);
    this.throwAfterMutation('setSlotOccupant');
  }

  override setIdempotencyEntry(
    requestId: string,
    entry: Parameters<MemoryGuardStorage['setIdempotencyEntry']>[1],
  ): void {
    super.setIdempotencyEntry(requestId, entry);
    this.throwAfterMutation('setIdempotencyEntry');
  }
}

async function admitAndSealGeneration(
  storage: MemoryGuardStorage,
  options: {
    generationId?: string;
    authType?: TestAuthType;
    now?: number;
    milestoneIds?: readonly string[];
    maxAttempts?: number;
  } = {},
): Promise<string> {
  const generationId = options.generationId ?? GENERATION_ID;
  const now = options.now ?? NOW;
  const milestoneIds = options.milestoneIds ?? ORDERED_MILESTONE_IDS;
  const planning = planningInput({
    generationId,
    authType: options.authType,
    now,
    requestId: `planning-${generationId}`,
  });

  expect(coreBeginGenerationOperation(storage, planning)).toMatchObject({ kind: 'execute' });
  completeGenerationOperation(storage, planning);

  await expect(
    coreSealGenerationManifest(storage, {
      now: now + 2,
      generationId,
      requestId: `seal-${generationId}`,
      bodyHash: `seal-body-${generationId}`,
      manifestHash: MANIFEST_HASH,
      milestoneIds: [...milestoneIds],
      milestoneCount: milestoneIds.length,
      maxAttempts: options.maxAttempts ?? 2,
    }),
  ).resolves.toEqual({ kind: 'sealed' });

  return MANIFEST_HASH;
}

describe('DeviceGuardDO core logic', () => {
  // ---------------------------------------------------------------------
  // The three simple RPCs (read-only check, write-only record, combined
  // check-and-record for source-verify) — driven through MemoryGuardStorage,
  // mirroring the retired rate-limit.test.ts KV-backed accounting suite.
  // ---------------------------------------------------------------------
  describe('simple rate-limit RPCs', () => {
    it('coreCheckRateLimit allows below the ceiling and blocks at it', () => {
      const storage = new MemoryGuardStorage();

      const first = coreCheckRateLimit(storage, { authType: 'free', now: NOW });
      expect(first.allowed).toBe(true);

      coreRecordUsage(storage, { authType: 'free', now: NOW });

      const second = coreCheckRateLimit(storage, { authType: 'free', now: NOW });
      expect(second.allowed).toBe(false);
      expect(second.reason).toBe('Free generation limit reached.');
      expect(second.retryAfterSeconds).toBeGreaterThan(0);
    });

    it('coreRecordUsage increments the per-window counter', () => {
      const storage = new MemoryGuardStorage();

      coreRecordUsage(storage, { authType: 'byok', now: NOW });
      expect(storage.getWindowCount(`generation:byok:${WINDOW}`)).toBe(1);

      coreRecordUsage(storage, { authType: 'byok', now: NOW });
      expect(storage.getWindowCount(`generation:byok:${WINDOW}`)).toBe(2);
    });

    it('coreCheckAndRecordSourceVerification records and blocks on its own tier', () => {
      const storage = new MemoryGuardStorage();

      // free source-verification ceiling is 10 — the first ten calls record,
      // the eleventh is rejected.
      for (let i = 0; i < 10; i += 1) {
        const result = coreCheckAndRecordSourceVerification(storage, { authType: 'free', now: NOW });
        expect(result.allowed).toBe(true);
      }

      const blocked = coreCheckAndRecordSourceVerification(storage, { authType: 'free', now: NOW });
      expect(blocked.allowed).toBe(false);
      expect(blocked.reason).toBe('Source verification limit exceeded.');
    });
  });

  // ---------------------------------------------------------------------
  // Generation and source-verify are independent counters.
  // ---------------------------------------------------------------------
  describe('scope-split windows', () => {
    it('generation and source-verify usage do not share a counter', () => {
      const storage = new MemoryGuardStorage();

      coreRecordUsage(storage, { authType: 'byok', now: NOW });
      coreRecordUsage(storage, { authType: 'byok', now: NOW });
      coreCheckAndRecordSourceVerification(storage, { authType: 'byok', now: NOW });

      expect(storage.getWindowCount(`generation:byok:${WINDOW}`)).toBe(2);
      expect(storage.getWindowCount(`source-verify:byok:${WINDOW}`)).toBe(1);
    });

    it('a beginRequest quota charge does not affect the source-verify counter', () => {
      const storage = new MemoryGuardStorage();

      coreBeginRequest(storage, { authType: 'credits', now: NOW, adminBypass: false });
      coreCheckAndRecordSourceVerification(storage, { authType: 'credits', now: NOW });
      coreCheckAndRecordSourceVerification(storage, { authType: 'credits', now: NOW });

      expect(storage.getWindowCount(`generation:credits:${WINDOW}`)).toBe(1);
      expect(storage.getWindowCount(`source-verify:credits:${WINDOW}`)).toBe(2);
    });
  });

  // ---------------------------------------------------------------------
  // Gate order is slot -> idempotency -> quota. Each earlier gate must
  // reject WITHOUT touching later state.
  // ---------------------------------------------------------------------
  describe('gate order (slot -> idempotency -> quota)', () => {
    it('a same-device double-tap (different requestId) fails on the slot without an idempotency write or quota charge', () => {
      const storage = new MemoryGuardStorage();

      const first = coreBeginRequest(storage, {
        authType: 'free', now: NOW, adminBypass: false, requestId: 'req-1', bodyHash: 'hash-1',
      });
      expect(first).toEqual({ kind: 'ok' });

      const second = coreBeginRequest(storage, {
        authType: 'free', now: NOW, adminBypass: false, requestId: 'req-2', bodyHash: 'hash-2',
      });
      expect(second).toEqual({ kind: 'slot-busy' });
      // No idempotency entry written for the rejected double-tap.
      expect(storage.getIdempotencyEntry('req-2')).toBeUndefined();
      // free ceiling is 1/hour — quota was consumed only once (by req-1).
      expect(storage.getWindowCount(`generation:free:${WINDOW}`)).toBe(1);
    });

    it('a same-device double-tap with NO requestId also fails on the slot', () => {
      const storage = new MemoryGuardStorage();

      coreBeginRequest(storage, { authType: 'byok', now: NOW, adminBypass: false, requestId: 'req-a', bodyHash: 'h' });
      const second = coreBeginRequest(storage, { authType: 'byok', now: NOW, adminBypass: false });
      expect(second).toEqual({ kind: 'slot-busy' });
    });

    it('a SAME-requestId retry while in flight is NOT slot-busy — it falls through to the idempotency gate', () => {
      const storage = new MemoryGuardStorage();

      const first = coreBeginRequest(storage, {
        authType: 'byok', now: NOW, adminBypass: false, requestId: 'req-retry', bodyHash: 'hash-x',
      });
      expect(first).toEqual({ kind: 'ok' });

      // A retry of the SAME request (matching requestId + hash) while it is
      // still in flight must see the more specific in-progress verdict, not
      // a generic slot-busy — this is the mobile client's retry-on-timeout
      // path and its wire response differs from slot-busy's.
      const retry = coreBeginRequest(storage, {
        authType: 'byok', now: NOW, adminBypass: false, requestId: 'req-retry', bodyHash: 'hash-x',
      });
      expect(retry).toEqual({ kind: 'replay-in-progress' });
      // The retry did not consume a second quota charge.
      expect(storage.getWindowCount(`generation:byok:${WINDOW}`)).toBe(1);
    });

    it('an idempotency conflict rejects before a fresh quota charge', () => {
      const storage = new MemoryGuardStorage();

      const first = coreBeginRequest(storage, {
        authType: 'byok', now: NOW, adminBypass: false, requestId: 'req-conflict', bodyHash: 'hash-a',
      });
      expect(first).toEqual({ kind: 'ok' });
      coreCompleteRequest(storage, { adminBypass: false, requestId: 'req-conflict' });

      // Same requestId, DIFFERENT bodyHash -> conflict. Quota stays at 1
      // (only the first, successful attempt charged it).
      const second = coreBeginRequest(storage, {
        authType: 'byok', now: NOW, adminBypass: false, requestId: 'req-conflict', bodyHash: 'hash-b',
      });
      expect(second).toEqual({ kind: 'replay-conflict' });
      expect(storage.getWindowCount(`generation:byok:${WINDOW}`)).toBe(1);
    });

    it('quota-exceeded is reached only after slot and idempotency both pass', () => {
      const storage = new MemoryGuardStorage();
      // Exhaust the free ceiling (1/hour) with a first, distinct request.
      coreBeginRequest(storage, { authType: 'free', now: NOW, adminBypass: false, requestId: 'req-1', bodyHash: 'h1' });
      coreCompleteRequest(storage, { adminBypass: false, requestId: 'req-1' });

      const result = coreBeginRequest(storage, {
        authType: 'free', now: NOW, adminBypass: false, requestId: 'req-2', bodyHash: 'h2',
      });
      expect(result.kind).toBe('quota-exceeded');
      if (result.kind === 'quota-exceeded') {
        expect(result.reason).toBe('Free generation limit reached.');
        expect(result.retryAfterSeconds).toBeGreaterThan(0);
      }
      // The rejected attempt did not write an idempotency claim.
      expect(storage.getIdempotencyEntry('req-2')).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------
  // beginRequest's discriminated union — one test per kind.
  // ---------------------------------------------------------------------
  describe('replay-kind mapping', () => {
    it('ok: a fresh request with no prior state', () => {
      const storage = new MemoryGuardStorage();
      const result = coreBeginRequest(storage, { authType: 'byok', now: NOW, adminBypass: false });
      expect(result).toEqual({ kind: 'ok' });
    });

    it('replay-cached: a completed request replays its cached response', () => {
      const storage = new MemoryGuardStorage();
      const response = { content: 'hi', usage: { inputTokens: 1, outputTokens: 1 } };

      coreBeginRequest(storage, {
        authType: 'byok', now: NOW, adminBypass: false, requestId: 'req-cache', bodyHash: 'hash-c',
      });
      coreCompleteRequest(storage, { adminBypass: false, requestId: 'req-cache', response });

      const replay = coreBeginRequest(storage, {
        authType: 'byok', now: NOW, adminBypass: false, requestId: 'req-cache', bodyHash: 'hash-c',
      });
      expect(replay).toEqual({ kind: 'replay-cached', response });
    });

    it('a retry after a FAILED attempt (no cached response) gets a fresh ok, not replay-cached', () => {
      const storage = new MemoryGuardStorage();
      coreBeginRequest(storage, {
        authType: 'byok', now: NOW, adminBypass: false, requestId: 'req-fail', bodyHash: 'hash-f',
      });
      // Failure: completeRequest with no response.
      coreCompleteRequest(storage, { adminBypass: false, requestId: 'req-fail' });

      const retry = coreBeginRequest(storage, {
        authType: 'byok', now: NOW, adminBypass: false, requestId: 'req-fail', bodyHash: 'hash-f',
      });
      expect(retry).toEqual({ kind: 'ok' });
      // The retry is a fresh attempt — quota charged twice (original + retry).
      expect(storage.getWindowCount(`generation:byok:${WINDOW}`)).toBe(2);
    });
  });

  // ---------------------------------------------------------------------
  // Admin bypass: skips slot + quota, but NOT idempotency.
  // ---------------------------------------------------------------------
  describe('admin bypass', () => {
    it('bypasses the slot and quota but still claims/replays idempotency', () => {
      const storage = new MemoryGuardStorage();

      const first = coreBeginRequest(storage, {
        authType: 'free', now: NOW, adminBypass: true, requestId: 'req-bypass', bodyHash: 'hash-b',
      });
      expect(first).toEqual({ kind: 'ok' });
      // No quota consumed and no slot held for a bypass request.
      expect(storage.getWindowCount(`generation:free:${WINDOW}`)).toBe(0);
      expect(storage.getSlotOccupant()).toBeUndefined();

      // A concurrent NON-bypass request for the same device is unaffected —
      // the bypass request never held the slot.
      const concurrent = coreBeginRequest(storage, {
        authType: 'free', now: NOW, adminBypass: false, requestId: 'req-other', bodyHash: 'hash-o',
      });
      expect(concurrent).toEqual({ kind: 'ok' });
    });

    it('a bypass completeRequest does not release a concurrent non-bypass request\'s slot', () => {
      const storage = new MemoryGuardStorage();

      coreBeginRequest(storage, {
        authType: 'free', now: NOW, adminBypass: false, requestId: 'req-holder', bodyHash: 'h',
      });
      // A bypass request completing must not clear the real holder's slot.
      coreCompleteRequest(storage, { adminBypass: true, requestId: 'req-bypass-2' });

      expect(storage.getSlotOccupant()).toBe('req-holder');
    });
  });

  // ---------------------------------------------------------------------
  // completeRequest is idempotent — a second call for the same
  // request-key is a safe no-op (belt and suspenders alongside the
  // handler-side attemptOutcomeMarked guard).
  // ---------------------------------------------------------------------
  describe('idempotent completeRequest', () => {
    it('calling completeRequest twice for the same request is a no-op the second time', () => {
      const storage = new MemoryGuardStorage();
      const response = { content: 'ok', usage: { inputTokens: 1, outputTokens: 1 } };

      coreBeginRequest(storage, {
        authType: 'byok', now: NOW, adminBypass: false, requestId: 'req-twice', bodyHash: 'hash-t',
      });
      coreCompleteRequest(storage, { adminBypass: false, requestId: 'req-twice', response });
      expect(storage.getSlotOccupant()).toBeUndefined();

      // Second call: releasing an already-released slot and re-writing the
      // same idempotency fields must not throw or corrupt state.
      expect(() => coreCompleteRequest(storage, { adminBypass: false, requestId: 'req-twice', response })).not.toThrow();
      expect(storage.getSlotOccupant()).toBeUndefined();
      expect(storage.getIdempotencyEntry('req-twice')).toEqual({
        hash: 'hash-t',
        expiresAt: NOW + 24 * 60 * 60 * 1000,
        inProgress: false,
        response,
      });
    });
  });

  // ---------------------------------------------------------------------
  // Stale-slot regression: a slot with no acquired_at/alarm never expires,
  // so an isolate death (or a lost finalize) between beginRequest-ok
  // and completeRequest bricks the device forever. Stale-slot recovery adds a 10-minute
  // staleness TTL: a held slot older than the TTL is treated as free and
  // reclaimed by a new beginRequest.
  // ---------------------------------------------------------------------
  describe('slot staleness reclaim', () => {
    it('a stale slot (older than the 10-minute TTL) is reclaimed by a new request; a fresh slot still blocks', () => {
      const storage = new MemoryGuardStorage();

      const holder = coreBeginRequest(storage, {
        authType: 'byok', now: NOW, adminBypass: false, requestId: 'req-holder', bodyHash: 'h-holder',
      });
      expect(holder).toEqual({ kind: 'ok' });

      // 5 minutes later — still within the TTL, still a genuine double-tap.
      const stillBusy = coreBeginRequest(storage, {
        authType: 'byok', now: NOW + 5 * 60_000, adminBypass: false, requestId: 'req-other', bodyHash: 'h-other',
      });
      expect(stillBusy).toEqual({ kind: 'slot-busy' });

      // 11 minutes later — the TTL has comfortably passed; the holder is
      // presumed dead and a new request reclaims the slot.
      const reclaimed = coreBeginRequest(storage, {
        authType: 'byok', now: NOW + 11 * 60_000, adminBypass: false, requestId: 'req-new', bodyHash: 'h-new',
      });
      expect(reclaimed).toEqual({ kind: 'ok' });
    });

    it("Lens A's case: beginRequest commits server-side but the response is lost — a retry after the TTL recovers the device", () => {
      const storage = new MemoryGuardStorage();

      // beginRequest commits (slot acquired, quota charged, idempotency
      // claimed) but the caller never sees the result — e.g. the isolate
      // died, or the response was lost in transit before reaching the
      // client. Without stale-slot recovery this bricks the device: every retry with a NEW
      // requestId hits slot-busy forever.
      const lost = coreBeginRequest(storage, {
        authType: 'byok', now: NOW, adminBypass: false, requestId: 'req-lost', bodyHash: 'h-lost',
      });
      expect(lost).toEqual({ kind: 'ok' });

      const tooSoon = coreBeginRequest(storage, {
        authType: 'byok', now: NOW + 60_000, adminBypass: false, requestId: 'req-retry-1', bodyHash: 'h-retry',
      });
      expect(tooSoon).toEqual({ kind: 'slot-busy' });

      const recovered = coreBeginRequest(storage, {
        authType: 'byok', now: NOW + 11 * 60_000, adminBypass: false, requestId: 'req-retry-2', bodyHash: 'h-retry',
      });
      expect(recovered).toEqual({ kind: 'ok' });
    });
  });

  // ---------------------------------------------------------------------
  // Slot-release regression: today's coreCompleteRequest clears the slot
  // unconditionally. Once stale-slot recovery reclaims a slot, the ORIGINAL
  // (merely slow, not actually dead) holder's late completeRequest would
  // wrongly clear the NEW occupant's slot, cascading a third concurrent
  // request in. The release must be conditional on occupant identity.
  // ---------------------------------------------------------------------
  describe('conditional slot release after a stale-slot reclaim', () => {
    it("a reclaimed long-runner's late completeRequest does not clear the new occupant's slot; its own idempotency entry still finalizes", () => {
      const storage = new MemoryGuardStorage();

      coreBeginRequest(storage, {
        authType: 'byok', now: NOW, adminBypass: false, requestId: 'req-old', bodyHash: 'h-old',
      });

      const reclaim = coreBeginRequest(storage, {
        authType: 'byok', now: NOW + 11 * 60_000, adminBypass: false, requestId: 'req-new', bodyHash: 'h-new',
      });
      expect(reclaim).toEqual({ kind: 'ok' });
      expect(storage.getSlotOccupant()).toBe('req-new');

      // req-old was not actually dead, just slow — it finally completes.
      // This must NOT clear req-new's slot out from under it.
      coreCompleteRequest(storage, { adminBypass: false, requestId: 'req-old' });
      expect(storage.getSlotOccupant()).toBe('req-new');

      // req-old's OWN idempotency entry still finalizes correctly — replay
      // correctness for req-old is preserved even though its slot release
      // was suppressed.
      expect(storage.getIdempotencyEntry('req-old')).toMatchObject({ inProgress: false });
    });

    it('double completion after a reclaim is a safe no-op and does not touch the new occupant', () => {
      const storage = new MemoryGuardStorage();

      coreBeginRequest(storage, {
        authType: 'byok', now: NOW, adminBypass: false, requestId: 'req-old', bodyHash: 'h-old',
      });
      coreBeginRequest(storage, {
        authType: 'byok', now: NOW + 11 * 60_000, adminBypass: false, requestId: 'req-new', bodyHash: 'h-new',
      });

      coreCompleteRequest(storage, { adminBypass: false, requestId: 'req-old' });
      expect(() => coreCompleteRequest(storage, { adminBypass: false, requestId: 'req-old' })).not.toThrow();
      expect(storage.getSlotOccupant()).toBe('req-new');
    });
  });

  // ---------------------------------------------------------------------
  // The retired KV get-then-put race (rate-limit.test.ts "pins the
  // ACCEPTED get-then-put race", now removed) is replaced by proof that
  // concurrent guard calls do NOT under-count. The barrier forces both
  // async dispatches to be genuinely in flight together; since the
  // underlying core call is synchronous with no internal await, each one
  // still runs to completion atomically once it starts.
  // ---------------------------------------------------------------------
  describe('quota atomicity replaces the retired KV race', () => {
    it('two concurrent recordUsage calls for the same device both land (no under-count)', async () => {
      const storage = new MemoryGuardStorage();
      const barrier = createBarrier(2);

      const racedRecordUsage = async () => {
        await barrier.wait();
        coreRecordUsage(storage, { authType: 'byok', now: NOW });
      };

      await Promise.all([racedRecordUsage(), racedRecordUsage()]);

      // A strongly-consistent primitive lands both increments — unlike the
      // retired KV race, which under-counted to 1.
      expect(storage.getWindowCount(`generation:byok:${WINDOW}`)).toBe(2);
    });

    it('two concurrent beginRequest calls for DIFFERENT devices never contend on the slot', async () => {
      const guard = createFakeDeviceGuard();
      const barrier = createBarrier(2);

      const racedBegin = async (deviceId: string) => {
        await barrier.wait();
        const stub = guard.get(guard.idFromName(deviceId));
        return stub.beginRequest({ authType: 'byok', now: NOW, adminBypass: false });
      };

      const [a, b] = await Promise.all([racedBegin('device-a'), racedBegin('device-b')]);
      expect(a).toEqual({ kind: 'ok' });
      expect(b).toEqual({ kind: 'ok' });
    });
  });

  describe('generation-scoped accounting contracts', () => {
    it('charges one hourly admission across five milestones and two allowed attempts', async () => {
      const storage = new MemoryGuardStorage();
      const manifestHash = await admitAndSealGeneration(storage, { authType: 'free' });
      const providerMilestoneIds = ORDERED_MILESTONE_IDS.slice(1, -1);

      for (const [index, milestoneId] of providerMilestoneIds.entries()) {
        const milestoneOrdinal = index + 1;
        const firstAttempt = milestoneInput({
          manifestHash,
          milestoneId,
          milestoneOrdinal,
          requestId: `milestone-${milestoneOrdinal}-attempt-0`,
          authType: 'free',
          now: NOW + 10 + index * 10,
        });

        expect(coreBeginGenerationOperation(storage, firstAttempt)).toMatchObject({ kind: 'execute' });

        if (index === 0) {
          failGenerationOperation(storage, firstAttempt);

          const retry = milestoneInput({
            manifestHash,
            milestoneId,
            milestoneOrdinal,
            attempt: 1,
            requestId: `milestone-${milestoneOrdinal}-attempt-1`,
            authType: 'free',
            now: firstAttempt.now + 2,
          });
          expect(coreBeginGenerationOperation(storage, retry)).toMatchObject({ kind: 'execute' });
          completeGenerationOperation(storage, retry);
        } else {
          completeGenerationOperation(storage, firstAttempt);
        }
      }

      expect(storage.getWindowCount(`generation:free:${WINDOW}`)).toBe(1);
    });

    it('charges different generation IDs separately and rejects quota at admission', () => {
      const creditsStorage = new MemoryGuardStorage();
      const first = planningInput({
        generationId: GENERATION_ID,
        requestId: 'credits-generation-1',
        authType: 'credits',
      });
      const second = planningInput({
        generationId: SECOND_GENERATION_ID,
        requestId: 'credits-generation-2',
        authType: 'credits',
      });

      expect(coreBeginGenerationOperation(creditsStorage, first)).toMatchObject({ kind: 'execute' });
      completeGenerationOperation(creditsStorage, first);
      expect(coreBeginGenerationOperation(creditsStorage, second)).toMatchObject({ kind: 'execute' });
      completeGenerationOperation(creditsStorage, second);
      expect(creditsStorage.getWindowCount(`generation:credits:${WINDOW}`)).toBe(2);

      const freeStorage = new MemoryGuardStorage();
      const admitted = planningInput({
        generationId: GENERATION_ID,
        requestId: 'free-generation-1',
        authType: 'free',
      });
      const rejected = planningInput({
        generationId: SECOND_GENERATION_ID,
        requestId: 'free-generation-2',
        authType: 'free',
      });

      expect(coreBeginGenerationOperation(freeStorage, admitted)).toMatchObject({ kind: 'execute' });
      completeGenerationOperation(freeStorage, admitted);
      expect(coreBeginGenerationOperation(freeStorage, rejected)).toMatchObject({
        kind: 'quota_exceeded',
      });
      expect(freeStorage.getWindowCount(`generation:free:${WINDOW}`)).toBe(1);
    });

    it.each([
      { admittedAuthType: 'byok', conflictingAuthType: 'free' },
      { admittedAuthType: 'free', conflictingAuthType: 'byok' },
      { admittedAuthType: 'credits', conflictingAuthType: 'free' },
    ] as const)(
      'keeps an admitted generation on $admittedAuthType when a later call claims $conflictingAuthType',
      async ({ admittedAuthType, conflictingAuthType }) => {
        const storage = new MemoryGuardStorage();
        const admitted = planningInput({
          authType: admittedAuthType,
          requestId: `admitted-${admittedAuthType}`,
        });

        expect(coreBeginGenerationOperation(storage, admitted)).toMatchObject({ kind: 'execute' });
        completeGenerationOperation(storage, admitted);
        const admittedOperation = storage.getGenerationOperation(GENERATION_ID);

        const conflicting = planningInput({
          authType: conflictingAuthType,
          planningOrdinal: 1,
          requestId: `conflicting-${conflictingAuthType}`,
          now: NOW + 2,
        });
        expect(coreBeginGenerationOperation(storage, conflicting)).toEqual({ kind: 'conflict' });

        expect(storage.getGenerationOperation(GENERATION_ID)).toEqual(admittedOperation);
        expect(storage.getIdempotencyEntry(conflicting.requestId)).toBeUndefined();
        expect(storage.getSlot()).toBeUndefined();
        expect(storage.getWindowCount(`generation:${admittedAuthType}:${WINDOW}`)).toBe(1);
        expect(storage.getWindowCount(`generation:${conflictingAuthType}:${WINDOW}`)).toBe(0);

        await expect(
          coreSealGenerationManifest(storage, {
            now: NOW + 3,
            generationId: GENERATION_ID,
            requestId: `auth-seal-${admittedAuthType}`,
            bodyHash: `auth-seal-body-${admittedAuthType}`,
            manifestHash: MANIFEST_HASH,
            milestoneIds: [...ORDERED_MILESTONE_IDS],
            milestoneCount: ORDERED_MILESTONE_IDS.length,
            maxAttempts: 2,
          }),
        ).resolves.toEqual({ kind: 'sealed' });
        const sealedOperation = storage.getGenerationOperation(GENERATION_ID);
        const conflictingMilestone = milestoneInput({
          authType: conflictingAuthType,
          manifestHash: MANIFEST_HASH,
          requestId: `conflicting-milestone-${conflictingAuthType}`,
          now: NOW + 4,
        });
        const conflictingAttemptKey = {
          generationId: GENERATION_ID,
          milestoneId: conflictingMilestone.operation.milestoneId,
          milestoneOrdinal: conflictingMilestone.operation.milestoneOrdinal,
          attempt: conflictingMilestone.operation.attempt,
        };

        expect(coreBeginGenerationOperation(storage, conflictingMilestone)).toEqual({
          kind: 'conflict',
        });
        expect(storage.getGenerationOperation(GENERATION_ID)).toEqual(sealedOperation);
        expect(storage.getMilestoneAttempt(conflictingAttemptKey)).toBeUndefined();
        expect(storage.getIdempotencyEntry(conflictingMilestone.requestId)).toBeUndefined();
        expect(storage.getSlot()).toBeUndefined();
      },
    );

    it('allows only the fixed planning-call budget before a manifest is sealed', () => {
      const storage = new MemoryGuardStorage();

      for (let planningOrdinal = 0; planningOrdinal < PLANNING_CALL_LIMIT; planningOrdinal += 1) {
        const planning = planningInput({
          planningOrdinal,
          requestId: `planning-${planningOrdinal}`,
          now: NOW + planningOrdinal * 2,
        });
        expect(coreBeginGenerationOperation(storage, planning)).toMatchObject({ kind: 'execute' });
        completeGenerationOperation(storage, planning);
      }

      const overLimit = planningInput({
        planningOrdinal: PLANNING_CALL_LIMIT - 1,
        attempt: 1,
        requestId: 'planning-over-limit',
        now: NOW + PLANNING_CALL_LIMIT * 2,
      });
      expect(coreBeginGenerationOperation(storage, overLimit)).toMatchObject({ kind: 'conflict' });
      expect(storage.getWindowCount(`generation:byok:${WINDOW}`)).toBe(1);
    });

    it('seals ordered membership once, replays an identical seal, and conflicts on changes', async () => {
      const storage = new MemoryGuardStorage();
      const planning = planningInput();
      expect(coreBeginGenerationOperation(storage, planning)).toMatchObject({ kind: 'execute' });
      completeGenerationOperation(storage, planning);

      const manifestHash = MANIFEST_HASH;
      const seal = {
        now: NOW + 2,
        generationId: GENERATION_ID,
        requestId: 'seal-request-1',
        bodyHash: 'seal-body-1',
        manifestHash,
        milestoneIds: [...ORDERED_MILESTONE_IDS],
        milestoneCount: ORDERED_MILESTONE_IDS.length,
        maxAttempts: 2,
      };

      await expect(coreSealGenerationManifest(storage, seal)).resolves.toEqual({ kind: 'sealed' });
      await expect(
        coreSealGenerationManifest(storage, {
          ...seal,
          requestId: 'seal-request-2',
          bodyHash: 'seal-body-2',
        }),
      ).resolves.toEqual({ kind: 'replay' });

      const reordered = [...ORDERED_MILESTONE_IDS];
      [reordered[1], reordered[2]] = [reordered[2], reordered[1]];
      await expect(
        coreSealGenerationManifest(storage, {
          ...seal,
          requestId: 'seal-request-reordered',
          bodyHash: 'seal-body-reordered',
          milestoneIds: reordered,
        }),
      ).resolves.toMatchObject({ kind: 'conflict' });

      await expect(
        coreSealGenerationManifest(storage, {
          ...seal,
          requestId: 'seal-request-metadata',
          bodyHash: 'seal-body-metadata',
          maxAttempts: 3,
        }),
      ).resolves.toMatchObject({ kind: 'conflict' });
    });

    it('rejects duplicate manifest membership before creating ambiguous rows', async () => {
      const storage = new MemoryGuardStorage();
      const planning = planningInput();
      expect(coreBeginGenerationOperation(storage, planning)).toMatchObject({ kind: 'execute' });
      completeGenerationOperation(storage, planning);

      const duplicateIds = ['outline', 'study-1', 'study-1', 'finalize'];
      const manifestHash = MANIFEST_HASH;
      await expect(
        coreSealGenerationManifest(storage, {
          now: NOW + 2,
          generationId: GENERATION_ID,
          requestId: 'seal-duplicate',
          bodyHash: 'seal-duplicate-body',
          manifestHash,
          milestoneIds: duplicateIds,
          milestoneCount: duplicateIds.length,
          maxAttempts: 2,
        }),
      ).resolves.toMatchObject({ kind: 'conflict' });
    });

    it('enforces seal, manifest metadata, membership, ordinal, and attempt bounds', async () => {
      const storage = new MemoryGuardStorage();
      const manifestHash = MANIFEST_HASH;
      const planning = planningInput();
      expect(coreBeginGenerationOperation(storage, planning)).toMatchObject({ kind: 'execute' });
      completeGenerationOperation(storage, planning);

      expect(
        coreBeginGenerationOperation(
          storage,
          milestoneInput({ manifestHash, requestId: 'milestone-before-seal' }),
        ),
      ).toMatchObject({ kind: 'conflict' });

      await expect(
        coreSealGenerationManifest(storage, {
          now: NOW + 2,
          generationId: GENERATION_ID,
          requestId: 'seal-enforcement',
          bodyHash: 'seal-enforcement-body',
          manifestHash,
          milestoneIds: [...ORDERED_MILESTONE_IDS],
          milestoneCount: ORDERED_MILESTONE_IDS.length,
          maxAttempts: 2,
        }),
      ).resolves.toEqual({ kind: 'sealed' });

      expect(
        coreBeginGenerationOperation(
          storage,
          milestoneInput({
            manifestHash,
            milestoneId: 'not-in-manifest',
            milestoneOrdinal: 1,
            requestId: 'milestone-unknown',
          }),
        ),
      ).toMatchObject({ kind: 'conflict' });
      expect(
        coreBeginGenerationOperation(
          storage,
          milestoneInput({
            manifestHash,
            milestoneId: 'study-1',
            milestoneOrdinal: 2,
            requestId: 'milestone-wrong-ordinal',
          }),
        ),
      ).toMatchObject({ kind: 'conflict' });
      expect(
        coreBeginGenerationOperation(
          storage,
          milestoneInput({
            manifestHash,
            requestId: 'milestone-out-of-range-attempt',
            attempt: 2,
          }),
        ),
      ).toMatchObject({ kind: 'conflict' });
      expect(
        coreBeginGenerationOperation(
          storage,
          milestoneInput({
            manifestHash,
            requestId: 'milestone-wrong-count',
            milestoneCount: ORDERED_MILESTONE_IDS.length + 1,
          }),
        ),
      ).toMatchObject({ kind: 'conflict' });
    });

    it('replays semantic in-progress and completed attempts without another execute verdict', async () => {
      const storage = new MemoryGuardStorage();
      const manifestHash = await admitAndSealGeneration(storage);
      const first = milestoneInput({
        manifestHash,
        requestId: 'physical-request-1',
        bodyHash: 'physical-body-1',
        semanticDigest: semanticDigest(9_001),
        now: NOW + 3,
      });

      expect(coreBeginGenerationOperation(storage, first)).toMatchObject({ kind: 'execute' });
      expect(
        coreBeginGenerationOperation(
          storage,
          milestoneInput({
            manifestHash,
            requestId: 'physical-request-2',
            bodyHash: 'physical-body-2',
            semanticDigest: first.semanticDigest,
            now: first.now + 1,
          }),
        ),
      ).toMatchObject({ kind: 'in_progress' });
      expect(
        coreBeginGenerationOperation(
          storage,
          milestoneInput({
            manifestHash,
            requestId: 'physical-request-digest-conflict',
            bodyHash: 'physical-body-digest-conflict',
            semanticDigest: semanticDigest(9_002),
            now: first.now + 1,
          }),
        ),
      ).toMatchObject({ kind: 'conflict' });
      expect(
        coreBeginGenerationOperation(storage, {
          ...first,
          bodyHash: 'changed-physical-body',
          now: first.now + 1,
        }),
      ).toMatchObject({ kind: 'conflict' });

      completeGenerationOperation(storage, first);

      expect(
        coreBeginGenerationOperation(
          storage,
          milestoneInput({
            manifestHash,
            requestId: 'physical-request-3',
            bodyHash: 'physical-body-3',
            semanticDigest: first.semanticDigest,
            now: first.now + 2,
          }),
        ),
      ).toEqual({ kind: 'completed', response: CACHED_RESPONSE });
      expect(storage.getWindowCount(`generation:byok:${WINDOW}`)).toBe(1);
    });

    it('recovers a stale operation slot without allowing a late completion to release its successor', async () => {
      const storage = new MemoryGuardStorage();
      const manifestHash = await admitAndSealGeneration(storage);
      const holder = milestoneInput({
        manifestHash,
        milestoneId: 'study-1',
        milestoneOrdinal: 1,
        requestId: 'stale-holder',
        now: NOW + 3,
      });
      const successor = milestoneInput({
        manifestHash,
        milestoneId: 'study-2',
        milestoneOrdinal: 2,
        requestId: 'stale-successor',
        now: holder.now + SLOT_STALENESS_MS + 1,
      });

      expect(coreBeginGenerationOperation(storage, holder)).toMatchObject({ kind: 'execute' });
      expect(
        coreBeginGenerationOperation(storage, {
          ...successor,
          now: holder.now + SLOT_STALENESS_MS - 1,
        }),
      ).toEqual({ kind: 'slot_busy' });
      expect(coreBeginGenerationOperation(storage, successor)).toMatchObject({ kind: 'execute' });

      coreCompleteGenerationOperation(storage, {
        now: successor.now + 1,
        adminBypass: holder.adminBypass,
        requestId: holder.requestId,
        semanticDigest: holder.semanticDigest,
        operation: holder.operation,
        executionEpoch: holder.now,
        response: CACHED_RESPONSE,
      });

      expect(
        coreBeginGenerationOperation(
          storage,
          milestoneInput({
            manifestHash,
            milestoneId: 'study-3',
            milestoneOrdinal: 3,
            requestId: 'blocked-by-successor',
            now: successor.now + 2,
          }),
        ),
      ).toEqual({ kind: 'slot_busy' });
    });

    it('reports the normal physical recovery horizon from the current request slot without refreshing it', async () => {
      const storage = new MemoryGuardStorage();
      const manifestHash = await admitAndSealGeneration(storage);
      const holder = milestoneInput({
        manifestHash,
        requestId: 'physical-stale-activity-holder',
        now: NOW + 3,
      });

      const admitted = coreBeginGenerationOperation(storage, holder);
      expect(admitted).toEqual({ kind: 'execute', executionEpoch: holder.now });
      const admittedActivity = storage.getGenerationOperation(GENERATION_ID)?.lastActivityAt;
      const owner = storage.getSlot();
      expect(owner).toEqual({ occupant: holder.requestId, acquiredAt: holder.now });

      const early = coreBeginGenerationOperation(storage, {
        ...holder,
        now: holder.now + 1_234,
      });
      const later = coreBeginGenerationOperation(storage, {
        ...holder,
        now: holder.now + 5_001,
      });
      const lastFresh = coreBeginGenerationOperation(storage, {
        ...holder,
        now: holder.now + SLOT_STALENESS_MS - 1,
      });

      expect(early).toEqual({ kind: 'in_progress', recoveryAfterSeconds: 599 });
      expect(later).toEqual({ kind: 'in_progress', recoveryAfterSeconds: 595 });
      expect(lastFresh).toEqual({ kind: 'in_progress', recoveryAfterSeconds: 1 });
      expect(Number.isInteger((early as { recoveryAfterSeconds: number }).recoveryAfterSeconds))
        .toBe(true);
      expect(storage.getSlot()).toEqual(owner);
      expect(storage.getGenerationOperation(GENERATION_ID)?.lastActivityAt).toBe(admittedActivity);

      expect(
        coreBeginGenerationOperation(storage, {
          ...holder,
          now: holder.now + SLOT_STALENESS_MS,
        }),
      ).toEqual({
        kind: 'execute',
        executionEpoch: holder.now + SLOT_STALENESS_MS,
      });
    });

    it('reports the normal semantic recovery horizon from the retained attempt request slot', async () => {
      const storage = new MemoryGuardStorage();
      const manifestHash = await admitAndSealGeneration(storage);
      const holder = milestoneInput({
        manifestHash,
        requestId: 'semantic-stale-activity-holder',
        semanticDigest: semanticDigest(8_101),
        now: NOW + 3,
      });

      expect(coreBeginGenerationOperation(storage, holder)).toEqual({
        kind: 'execute',
        executionEpoch: holder.now,
      });
      const admittedActivity = storage.getGenerationOperation(GENERATION_ID)?.lastActivityAt;
      const owner = storage.getSlot();
      expect(owner).toEqual({ occupant: holder.requestId, acquiredAt: holder.now });
      const attemptKey = {
        generationId: GENERATION_ID,
        milestoneId: holder.operation.milestoneId,
        milestoneOrdinal: holder.operation.milestoneOrdinal,
        attempt: holder.operation.attempt,
      };
      const ownerUpdatedAt = storage.getMilestoneAttempt(attemptKey)?.updatedAt;
      const pollingRequest = milestoneInput({
        manifestHash,
        requestId: 'semantic-stale-activity-poll',
        semanticDigest: holder.semanticDigest,
        now: holder.now + 1_234,
      });

      expect(coreBeginGenerationOperation(storage, pollingRequest)).toEqual({
        kind: 'in_progress',
        recoveryAfterSeconds: 599,
      });
      expect(coreBeginGenerationOperation(storage, {
        ...pollingRequest,
        now: holder.now + 5_001,
      })).toEqual({ kind: 'in_progress', recoveryAfterSeconds: 595 });
      expect(coreBeginGenerationOperation(storage, {
        ...pollingRequest,
        now: holder.now + SLOT_STALENESS_MS - 1,
      })).toEqual({ kind: 'in_progress', recoveryAfterSeconds: 1 });
      expect(storage.getSlot()).toEqual(owner);
      expect(storage.getMilestoneAttempt(attemptKey)?.updatedAt).toBe(ownerUpdatedAt);
      expect(storage.getGenerationOperation(GENERATION_ID)?.lastActivityAt).toBe(admittedActivity);

      expect(
        coreBeginGenerationOperation(
          storage,
          milestoneInput({
            manifestHash,
            requestId: 'semantic-stale-recovery-successor',
            semanticDigest: holder.semanticDigest,
            now: holder.now + SLOT_STALENESS_MS,
          }),
        ),
      ).toEqual({
        kind: 'execute',
        executionEpoch: holder.now + SLOT_STALENESS_MS,
      });
      expect(storage.getSlot()?.occupant).toBe('semantic-stale-recovery-successor');
    });

    it('reports the admin physical horizon from the original idempotency claim admission time', async () => {
      const storage = new MemoryGuardStorage();
      const manifestHash = await admitAndSealGeneration(storage);
      const holder = milestoneInput({
        manifestHash,
        requestId: 'admin-physical-recovery-holder',
        adminBypass: true,
        now: NOW + 3,
      });

      expect(coreBeginGenerationOperation(storage, holder)).toEqual({
        kind: 'execute',
        executionEpoch: holder.now,
      });
      expect(storage.getSlot()).toBeUndefined();
      const originalClaim = storage.getIdempotencyEntry(holder.requestId);
      const claimAdmission = (originalClaim?.expiresAt ?? 0) - PHYSICAL_REPLAY_TTL_MS;
      expect(claimAdmission).toBe(holder.now);

      expect(coreBeginGenerationOperation(storage, {
        ...holder,
        now: holder.now + 1_234,
      })).toEqual({ kind: 'in_progress', recoveryAfterSeconds: 599 });
      expect(coreBeginGenerationOperation(storage, {
        ...holder,
        now: holder.now + 5_001,
      })).toEqual({ kind: 'in_progress', recoveryAfterSeconds: 595 });
      expect(coreBeginGenerationOperation(storage, {
        ...holder,
        now: holder.now + SLOT_STALENESS_MS - 1,
      })).toEqual({ kind: 'in_progress', recoveryAfterSeconds: 1 });
      expect(storage.getIdempotencyEntry(holder.requestId)?.expiresAt).toBe(
        originalClaim?.expiresAt,
      );
      expect(coreBeginGenerationOperation(storage, {
        ...holder,
        now: holder.now + SLOT_STALENESS_MS,
      })).toEqual({
        kind: 'execute',
        executionEpoch: holder.now + SLOT_STALENESS_MS,
      });
    });

    it('reports the admin semantic horizon from the retained attempt updatedAt', async () => {
      const storage = new MemoryGuardStorage();
      const manifestHash = await admitAndSealGeneration(storage);
      const holder = milestoneInput({
        manifestHash,
        requestId: 'admin-semantic-recovery-holder',
        semanticDigest: semanticDigest(8_102),
        adminBypass: true,
        now: NOW + 3,
      });
      const attemptKey = {
        generationId: GENERATION_ID,
        milestoneId: holder.operation.milestoneId,
        milestoneOrdinal: holder.operation.milestoneOrdinal,
        attempt: holder.operation.attempt,
      };

      expect(coreBeginGenerationOperation(storage, holder)).toEqual({
        kind: 'execute',
        executionEpoch: holder.now,
      });
      expect(storage.getSlot()).toBeUndefined();
      const ownerUpdatedAt = storage.getMilestoneAttempt(attemptKey)?.updatedAt;
      expect(ownerUpdatedAt).toBe(holder.now);

      const poll = (requestId: string, now: number) => coreBeginGenerationOperation(
        storage,
        milestoneInput({
          manifestHash,
          requestId,
          semanticDigest: holder.semanticDigest,
          adminBypass: true,
          now,
        }),
      );
      expect(poll('admin-semantic-poll-1', holder.now + 1_234)).toEqual({
        kind: 'in_progress',
        recoveryAfterSeconds: 599,
      });
      expect(poll('admin-semantic-poll-2', holder.now + 5_001)).toEqual({
        kind: 'in_progress',
        recoveryAfterSeconds: 595,
      });
      expect(poll('admin-semantic-poll-last', holder.now + SLOT_STALENESS_MS - 1))
        .toEqual({ kind: 'in_progress', recoveryAfterSeconds: 1 });
      expect(storage.getMilestoneAttempt(attemptKey)?.updatedAt).toBe(ownerUpdatedAt);
      expect(poll('admin-semantic-successor', holder.now + SLOT_STALENESS_MS)).toEqual({
        kind: 'execute',
        executionEpoch: holder.now + SLOT_STALENESS_MS,
      });
    });

    it('fences a stale same-request planning execution until its successor epoch finalizes', () => {
      const storage = new MemoryGuardStorage();
      const original = planningInput({ requestId: 'planning-same-request-fence' });
      const oldVerdict = coreBeginGenerationOperation(storage, original);
      expect(oldVerdict).toEqual({ kind: 'execute', executionEpoch: original.now });
      const oldEpoch = (oldVerdict as { executionEpoch?: number }).executionEpoch
        ?? Number.NaN;
      const successor = {
        ...original,
        now: original.now + SLOT_STALENESS_MS,
      };
      const successorVerdict = coreBeginGenerationOperation(storage, successor);
      expect(successorVerdict).toEqual({
        kind: 'execute',
        executionEpoch: successor.now,
      });
      const successorEpoch = (successorVerdict as { executionEpoch?: number }).executionEpoch
        ?? Number.NaN;
      const successorOperation = storage.getGenerationOperation(GENERATION_ID);
      const successorPhysical = storage.getIdempotencyEntry(original.requestId);
      const successorSlot = storage.getSlot();
      const lateOldResponse = { ...CACHED_RESPONSE, content: 'late old planning response' };

      coreCompleteGenerationOperation(storage, {
        now: successor.now + 1,
        adminBypass: false,
        requestId: original.requestId,
        semanticDigest: original.semanticDigest,
        operation: original.operation,
        executionEpoch: oldEpoch,
        response: lateOldResponse,
      });

      expect(storage.getGenerationOperation(GENERATION_ID)).toEqual(successorOperation);
      expect(storage.getIdempotencyEntry(original.requestId)).toEqual(successorPhysical);
      expect(storage.getSlot()).toEqual(successorSlot);
      expect(JSON.stringify(storage.getIdempotencyEntry(original.requestId)))
        .not.toContain(lateOldResponse.content);

      const successorResponse = { ...CACHED_RESPONSE, content: 'successor planning response' };
      coreCompleteGenerationOperation(storage, {
        now: successor.now + 2,
        adminBypass: false,
        requestId: successor.requestId,
        semanticDigest: successor.semanticDigest,
        operation: successor.operation,
        executionEpoch: successorEpoch,
        response: successorResponse,
      });

      expect(storage.getIdempotencyEntry(original.requestId)).toMatchObject({
        inProgress: false,
        response: successorResponse,
      });
      expect(storage.getSlot()).toBeUndefined();
    });

    it('fences a stale same-request milestone execution until its successor epoch finalizes', async () => {
      const storage = new MemoryGuardStorage();
      const manifestHash = await admitAndSealGeneration(storage);
      const original = milestoneInput({
        manifestHash,
        requestId: 'milestone-same-request-fence',
        semanticDigest: semanticDigest(8_103),
        now: NOW + 3,
      });
      const attemptKey = {
        generationId: GENERATION_ID,
        milestoneId: original.operation.milestoneId,
        milestoneOrdinal: original.operation.milestoneOrdinal,
        attempt: original.operation.attempt,
      };
      const oldVerdict = coreBeginGenerationOperation(storage, original);
      expect(oldVerdict).toEqual({ kind: 'execute', executionEpoch: original.now });
      const oldEpoch = (oldVerdict as { executionEpoch?: number }).executionEpoch
        ?? Number.NaN;
      const successor = {
        ...original,
        now: original.now + SLOT_STALENESS_MS,
      };
      const successorVerdict = coreBeginGenerationOperation(storage, successor);
      expect(successorVerdict).toEqual({
        kind: 'execute',
        executionEpoch: successor.now,
      });
      const successorEpoch = (successorVerdict as { executionEpoch?: number }).executionEpoch
        ?? Number.NaN;
      const successorAttempt = storage.getMilestoneAttempt(attemptKey);
      const successorOperation = storage.getGenerationOperation(GENERATION_ID);
      const successorPhysical = storage.getIdempotencyEntry(original.requestId);
      const successorSlot = storage.getSlot();
      const lateOldResponse = { ...CACHED_RESPONSE, content: 'late old milestone response' };

      coreCompleteGenerationOperation(storage, {
        now: successor.now + 1,
        adminBypass: false,
        requestId: original.requestId,
        semanticDigest: original.semanticDigest,
        operation: original.operation,
        executionEpoch: oldEpoch,
        response: lateOldResponse,
      });

      expect(storage.getMilestoneAttempt(attemptKey)).toEqual(successorAttempt);
      expect(storage.getGenerationOperation(GENERATION_ID)).toEqual(successorOperation);
      expect(storage.getIdempotencyEntry(original.requestId)).toEqual(successorPhysical);
      expect(storage.getSlot()).toEqual(successorSlot);
      expect(JSON.stringify(storage.getMilestoneAttempt(attemptKey)))
        .not.toContain(lateOldResponse.content);

      const successorResponse = { ...CACHED_RESPONSE, content: 'successor milestone response' };
      coreCompleteGenerationOperation(storage, {
        now: successor.now + 2,
        adminBypass: false,
        requestId: successor.requestId,
        semanticDigest: successor.semanticDigest,
        operation: successor.operation,
        executionEpoch: successorEpoch,
        response: successorResponse,
      });

      expect(storage.getMilestoneAttempt(attemptKey)).toMatchObject({
        state: 'completed',
        response: successorResponse,
      });
      expect(storage.getIdempotencyEntry(original.requestId)).toMatchObject({
        inProgress: false,
        response: successorResponse,
      });
      expect(storage.getSlot()).toBeUndefined();
    });

    it.each([
      { boundary: 'quota admission', mutation: 'incrementWindowCount' },
      { boundary: 'generation admission', mutation: 'setGenerationOperation' },
      { boundary: 'slot acquisition', mutation: 'setSlotOccupant' },
      { boundary: 'physical replay claim', mutation: 'setIdempotencyEntry' },
    ] as const)(
      'rolls back a planning begin fault after $boundary and retries from a pristine admission',
      ({ mutation }) => {
        const storage = new FaultInjectingStorage();
        const planning = planningInput({ requestId: `atomic-planning-${mutation}` });
        storage.armFaultAfter(mutation);

        expect(() => coreBeginGenerationOperation(storage, planning)).toThrow(
          `injected storage fault after ${mutation}`,
        );
        expect(storage.getWindowCount(`generation:byok:${WINDOW}`)).toBe(0);
        expect(storage.getGenerationOperation(GENERATION_ID)).toBeUndefined();
        expect(storage.getGenerationMilestones(GENERATION_ID)).toEqual([]);
        expect(storage.getSlot()).toBeUndefined();
        expect(storage.getIdempotencyEntry(planning.requestId)).toBeUndefined();

        expect(coreBeginGenerationOperation(storage, planning)).toMatchObject({ kind: 'execute' });
        expect(storage.getWindowCount(`generation:byok:${WINDOW}`)).toBe(1);
        expect(storage.getGenerationOperation(GENERATION_ID)?.planningCallCount).toBe(1);
        expect(storage.getSlot()?.occupant).toBe(planning.requestId);
        expect(storage.getIdempotencyEntry(planning.requestId)?.inProgress).toBe(true);
      },
    );

    it.each([
      { boundary: 'attempt claim', mutation: 'setMilestoneAttempt' },
      { boundary: 'operation activity', mutation: 'setGenerationOperation' },
      { boundary: 'slot acquisition', mutation: 'setSlotOccupant' },
      { boundary: 'physical replay claim', mutation: 'setIdempotencyEntry' },
    ] as const)(
      'rolls back a milestone begin fault after $boundary and retries without a partial attempt',
      async ({ mutation }) => {
        const storage = new FaultInjectingStorage();
        const manifestHash = await admitAndSealGeneration(storage);
        const operationBeforeBegin = storage.getGenerationOperation(GENERATION_ID);
        const milestone = milestoneInput({
          manifestHash,
          requestId: `atomic-milestone-${mutation}`,
          now: NOW + 3,
        });
        const attemptKey = {
          generationId: GENERATION_ID,
          milestoneId: milestone.operation.milestoneId,
          milestoneOrdinal: milestone.operation.milestoneOrdinal,
          attempt: milestone.operation.attempt,
        };
        storage.armFaultAfter(mutation);

        expect(() => coreBeginGenerationOperation(storage, milestone)).toThrow(
          `injected storage fault after ${mutation}`,
        );
        expect(storage.getWindowCount(`generation:byok:${WINDOW}`)).toBe(1);
        expect(storage.getGenerationOperation(GENERATION_ID)).toEqual(operationBeforeBegin);
        expect(storage.getMilestoneAttempt(attemptKey)).toBeUndefined();
        expect(storage.getSlot()).toBeUndefined();
        expect(storage.getIdempotencyEntry(milestone.requestId)).toBeUndefined();

        expect(coreBeginGenerationOperation(storage, milestone)).toMatchObject({ kind: 'execute' });
        expect(storage.getMilestoneAttempt(attemptKey)).toMatchObject({
          state: 'in_progress',
          requestId: milestone.requestId,
        });
        expect(storage.getSlot()?.occupant).toBe(milestone.requestId);
        expect(storage.getIdempotencyEntry(milestone.requestId)?.inProgress).toBe(true);
      },
    );

    it.each([
      { boundary: 'ordered membership', mutation: 'setGenerationMilestones' },
      { boundary: 'sealed operation identity', mutation: 'setGenerationOperation' },
      { boundary: 'physical seal replay', mutation: 'setIdempotencyEntry' },
    ] as const)(
      'rolls back a seal fault after $boundary and retries against the original unsealed generation',
      async ({ mutation }) => {
        const storage = new FaultInjectingStorage();
        const planning = planningInput({ requestId: `atomic-seal-planning-${mutation}` });
        expect(coreBeginGenerationOperation(storage, planning)).toMatchObject({ kind: 'execute' });
        completeGenerationOperation(storage, planning);
        const operationBeforeSeal = storage.getGenerationOperation(GENERATION_ID);
        const seal = {
          now: NOW + 2,
          generationId: GENERATION_ID,
          requestId: `atomic-seal-${mutation}`,
          bodyHash: `atomic-seal-body-${mutation}`,
          manifestHash: MANIFEST_HASH,
          milestoneIds: [...ORDERED_MILESTONE_IDS],
          milestoneCount: ORDERED_MILESTONE_IDS.length,
          maxAttempts: 2,
        };
        storage.armFaultAfter(mutation);

        await expect(coreSealGenerationManifest(storage, seal)).rejects.toThrow(
          `injected storage fault after ${mutation}`,
        );
        expect(storage.getWindowCount(`generation:byok:${WINDOW}`)).toBe(1);
        expect(storage.getGenerationOperation(GENERATION_ID)).toEqual(operationBeforeSeal);
        expect(storage.getGenerationMilestones(GENERATION_ID)).toEqual([]);
        expect(storage.getSlot()).toBeUndefined();
        expect(storage.getIdempotencyEntry(seal.requestId)).toBeUndefined();

        await expect(coreSealGenerationManifest(storage, seal)).resolves.toEqual({ kind: 'sealed' });
        expect(storage.getGenerationMilestones(GENERATION_ID)).toHaveLength(
          ORDERED_MILESTONE_IDS.length,
        );
        expect(storage.getGenerationOperation(GENERATION_ID)).toMatchObject({
          manifestHash: MANIFEST_HASH,
          milestoneCount: ORDERED_MILESTONE_IDS.length,
          maxAttempts: 2,
        });
      },
    );

    it.each([
      { boundary: 'operation activity', mutation: 'setGenerationOperation' },
      { boundary: 'physical replay finalization', mutation: 'setIdempotencyEntry' },
      { boundary: 'slot release', mutation: 'setSlotOccupant' },
    ] as const)(
      'rolls back a planning completion fault after $boundary and lets the same completion retry finish atomically',
      ({ mutation }) => {
        const storage = new FaultInjectingStorage();
        const planning = planningInput({
          requestId: `atomic-planning-completion-${mutation}`,
        });
        expect(coreBeginGenerationOperation(storage, planning)).toMatchObject({ kind: 'execute' });

        const operationBeforeCompletion = storage.getGenerationOperation(GENERATION_ID);
        const replayBeforeCompletion = storage.getIdempotencyEntry(planning.requestId);
        const slotBeforeCompletion = storage.getSlot();
        storage.armFaultAfter(mutation);

        expect(() => completeGenerationOperation(storage, planning)).toThrow(
          `injected storage fault after ${mutation}`,
        );
        expect(storage.getWindowCount(`generation:byok:${WINDOW}`)).toBe(1);
        expect(storage.getGenerationOperation(GENERATION_ID)).toEqual(operationBeforeCompletion);
        expect(storage.getIdempotencyEntry(planning.requestId)).toEqual(replayBeforeCompletion);
        expect(storage.getSlot()).toEqual(slotBeforeCompletion);

        completeGenerationOperation(storage, planning);
        expect(storage.getGenerationOperation(GENERATION_ID)?.planningCallCount).toBe(1);
        expect(storage.getIdempotencyEntry(planning.requestId)).toMatchObject({
          inProgress: false,
          response: CACHED_RESPONSE,
        });
        expect(storage.getSlot()).toBeUndefined();
        expect(
          coreBeginGenerationOperation(storage, {
            ...planning,
            now: planning.now + 2,
          }),
        ).toEqual({ kind: 'completed', response: CACHED_RESPONSE });
      },
    );

    it.each([
      { boundary: 'attempt outcome', mutation: 'setMilestoneAttempt' },
      { boundary: 'operation activity', mutation: 'setGenerationOperation' },
      { boundary: 'physical replay finalization', mutation: 'setIdempotencyEntry' },
      { boundary: 'slot release', mutation: 'setSlotOccupant' },
    ] as const)(
      'rolls back a milestone completion fault after $boundary and lets the same completion retry finish atomically',
      async ({ mutation }) => {
        const storage = new FaultInjectingStorage();
        const manifestHash = await admitAndSealGeneration(storage);
        const milestone = milestoneInput({
          manifestHash,
          requestId: `atomic-completion-${mutation}`,
          semanticDigest: semanticDigest(8_200),
          now: NOW + 3,
        });
        expect(coreBeginGenerationOperation(storage, milestone)).toMatchObject({ kind: 'execute' });

        const attemptKey = {
          generationId: GENERATION_ID,
          milestoneId: milestone.operation.milestoneId,
          milestoneOrdinal: milestone.operation.milestoneOrdinal,
          attempt: milestone.operation.attempt,
        };
        const operationBeforeCompletion = storage.getGenerationOperation(GENERATION_ID);
        const attemptBeforeCompletion = storage.getMilestoneAttempt(attemptKey);
        const replayBeforeCompletion = storage.getIdempotencyEntry(milestone.requestId);
        const slotBeforeCompletion = storage.getSlot();
        storage.armFaultAfter(mutation);

        expect(() => completeGenerationOperation(storage, milestone)).toThrow(
          `injected storage fault after ${mutation}`,
        );
        expect(storage.getWindowCount(`generation:byok:${WINDOW}`)).toBe(1);
        expect(storage.getGenerationOperation(GENERATION_ID)).toEqual(operationBeforeCompletion);
        expect(storage.getMilestoneAttempt(attemptKey)).toEqual(attemptBeforeCompletion);
        expect(storage.getIdempotencyEntry(milestone.requestId)).toEqual(replayBeforeCompletion);
        expect(storage.getSlot()).toEqual(slotBeforeCompletion);

        completeGenerationOperation(storage, milestone);
        expect(storage.getMilestoneAttempt(attemptKey)).toMatchObject({
          state: 'completed',
          response: CACHED_RESPONSE,
        });
        expect(storage.getIdempotencyEntry(milestone.requestId)).toMatchObject({
          inProgress: false,
          response: CACHED_RESPONSE,
        });
        expect(storage.getSlot()).toBeUndefined();

        const replay = milestoneInput({
          manifestHash,
          requestId: `atomic-completion-replay-${mutation}`,
          semanticDigest: milestone.semanticDigest,
          now: milestone.now + 2,
        });
        expect(coreBeginGenerationOperation(storage, replay)).toEqual({
          kind: 'completed',
          response: CACHED_RESPONSE,
        });
      },
    );

    it('expires inactive operation metadata so a remote coordinator can execute again', async () => {
      const storage = new MemoryGuardStorage();
      const manifestHash = await admitAndSealGeneration(storage);
      const original = milestoneInput({
        manifestHash,
        requestId: 'original-remote-call',
        semanticDigest: semanticDigest(7_777),
        now: NOW + 3,
      });
      expect(coreBeginGenerationOperation(storage, original)).toMatchObject({ kind: 'execute' });
      completeGenerationOperation(storage, original);

      const afterExpiry = NOW + OPERATION_EXPIRY_MS + 10;
      const restartedPlanning = planningInput({
        generationId: GENERATION_ID,
        requestId: 'planning-after-expiry',
        semanticDigest: semanticDigest(100),
        now: afterExpiry,
      });
      expect(coreBeginGenerationOperation(storage, restartedPlanning)).toMatchObject({ kind: 'execute' });
      completeGenerationOperation(storage, restartedPlanning);

      await expect(
        coreSealGenerationManifest(storage, {
          now: afterExpiry + 2,
          generationId: GENERATION_ID,
          requestId: 'seal-after-expiry',
          bodyHash: 'seal-body-after-expiry',
          manifestHash,
          milestoneIds: [...ORDERED_MILESTONE_IDS],
          milestoneCount: ORDERED_MILESTONE_IDS.length,
          maxAttempts: 2,
        }),
      ).resolves.toEqual({ kind: 'sealed' });

      const remoteRetry = milestoneInput({
        manifestHash,
        requestId: 'remote-call-after-expiry',
        semanticDigest: original.semanticDigest,
        now: afterExpiry + 3,
      });
      expect(coreBeginGenerationOperation(storage, remoteRetry)).toMatchObject({ kind: 'execute' });

      const newWindow = Math.floor(afterExpiry / 3_600_000);
      expect(storage.getWindowCount(`generation:byok:${newWindow}`)).toBe(1);
    });

    it('distinguishes the concrete DJB2 collision for every newly stored physical request', async () => {
      const storage = new MemoryGuardStorage();
      const firstBody = '{"prompt":"aA","padding":"$ao:jm"}';
      const collidingBody = '{"prompt":"b ","padding":"$ao:jm"}';
      const legacyDigest = '1911954829';
      const firstDigest = await versionedSha256(firstBody);
      const collidingDigest = await versionedSha256(collidingBody);

      expect(legacyDjb2Hash(firstBody)).toBe(legacyDigest);
      expect(legacyDjb2Hash(collidingBody)).toBe(legacyDigest);
      expect(firstDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(collidingDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(firstDigest).not.toBe(collidingDigest);

      expect(
        coreBeginRequest(storage, {
          authType: 'byok',
          now: NOW,
          adminBypass: false,
          requestId: 'new-versioned-request',
          bodyHash: firstDigest,
          legacyBodyHash: legacyDigest,
        }),
      ).toEqual({ kind: 'ok' });
      expect(storage.getIdempotencyEntry('new-versioned-request')?.hash).toBe(firstDigest);
      expect(storage.getIdempotencyEntry('new-versioned-request')?.hash).not.toBe(legacyDigest);
      coreCompleteRequest(storage, {
        adminBypass: false,
        requestId: 'new-versioned-request',
        response: CACHED_RESPONSE,
      });

      expect(
        coreBeginRequest(storage, {
          authType: 'byok',
          now: NOW + 1,
          adminBypass: false,
          requestId: 'new-versioned-request',
          bodyHash: collidingDigest,
          legacyBodyHash: legacyDigest,
        }),
      ).toEqual({ kind: 'replay-conflict' });
    });

    it('uses an explicit legacy compatibility digest only for a retained row within its TTL', async () => {
      const storage = new MemoryGuardStorage();
      const legacyDigest = '1911954829';
      const firstDigest = await versionedSha256('{"prompt":"aA","padding":"$ao:jm"}');
      const collidingDigest = await versionedSha256('{"prompt":"b ","padding":"$ao:jm"}');

      storage.setIdempotencyEntry('retained-legacy-request', {
        hash: legacyDigest,
        expiresAt: NOW + PHYSICAL_REPLAY_TTL_MS,
        inProgress: false,
        response: CACHED_RESPONSE,
      });

      expect(
        coreBeginRequest(storage, {
          authType: 'byok',
          now: NOW + 1,
          adminBypass: false,
          requestId: 'retained-legacy-request',
          bodyHash: firstDigest,
        }),
      ).toEqual({ kind: 'replay-conflict' });
      expect(
        coreBeginRequest(storage, {
          authType: 'byok',
          now: NOW + 2,
          adminBypass: false,
          requestId: 'retained-legacy-request',
          bodyHash: firstDigest,
          legacyBodyHash: legacyDigest,
        }),
      ).toEqual({ kind: 'replay-cached', response: CACHED_RESPONSE });

      const afterLegacyExpiry = NOW + PHYSICAL_REPLAY_TTL_MS + 1;
      expect(
        coreBeginRequest(storage, {
          authType: 'byok',
          now: afterLegacyExpiry,
          adminBypass: false,
          requestId: 'retained-legacy-request',
          bodyHash: collidingDigest,
          legacyBodyHash: legacyDigest,
        }),
      ).toEqual({ kind: 'ok' });
      expect(storage.getIdempotencyEntry('retained-legacy-request')?.hash).toBe(collidingDigest);
      expect(storage.getIdempotencyEntry('retained-legacy-request')?.hash).not.toBe(legacyDigest);
    });

    it('keeps operation-absent legacy requests on per-physical-request accounting', () => {
      const storage = new MemoryGuardStorage();

      expect(
        coreBeginRequest(storage, {
          authType: 'byok',
          now: NOW,
          adminBypass: false,
          requestId: 'legacy-request-1',
          bodyHash: 'legacy-body-1',
        }),
      ).toEqual({ kind: 'ok' });
      coreCompleteRequest(storage, {
        adminBypass: false,
        requestId: 'legacy-request-1',
        response: CACHED_RESPONSE,
      });

      expect(
        coreBeginRequest(storage, {
          authType: 'byok',
          now: NOW + 2,
          adminBypass: false,
          requestId: 'legacy-request-2',
          bodyHash: 'legacy-body-2',
        }),
      ).toEqual({ kind: 'ok' });
      coreCompleteRequest(storage, {
        adminBypass: false,
        requestId: 'legacy-request-2',
        response: CACHED_RESPONSE,
      });

      expect(storage.getWindowCount(`generation:byok:${WINDOW}`)).toBe(2);
      expect(
        coreBeginRequest(storage, {
          authType: 'byok',
          now: NOW + 3,
          adminBypass: false,
          requestId: 'legacy-request-1',
          bodyHash: 'legacy-body-1',
        }),
      ).toEqual({ kind: 'replay-cached', response: CACHED_RESPONSE });
    });
  });
});
