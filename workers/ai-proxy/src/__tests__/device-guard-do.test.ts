import { describe, it, expect } from 'vitest';
import {
  coreBeginRequest,
  coreCheckAndRecordSourceVerification,
  coreCheckRateLimit,
  coreCompleteRequest,
  coreRecordUsage,
} from '../device-guard-do.js';
import { MemoryGuardStorage, createBarrier, createFakeDeviceGuard } from './fake-device-guard.js';

// A fixed instant so window keys are deterministic across a test.
const NOW = 1_700_000_000_000;
const WINDOW = Math.floor(NOW / 3_600_000);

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
});
