// DeviceGuardDO is one SQLite-backed Durable Object per device,
// replacing rate-limit.ts's racy KV get-then-put counters and handler.ts's
// per-isolate idempotency/concurrency Maps with atomic, cross-isolate-correct
// accounting.
//
// Layout: pure `core*` functions operate over synchronous GuardStorage
// contracts so vitest can exercise gate ordering, quota math, and idempotency
// entirely with a fake storage (see __tests__/fake-device-guard.ts).
// `SqlGuardStorage` is the thin adapter over the real `ctx.storage.sql`.
// `DeviceGuardDO` is the RPC surface wrangler resolves via wrangler.toml's
// `class_name`. rate-limit.ts's in-memory (no-DO-binding) fallback reuses the
// SAME `core*` functions against an in-memory `GuardStorage`, so the fallback
// and the real DO share one accounting implementation.

// workerd resolves `cloudflare:workers`; plain Node (the Express dev server
// via tsx) cannot load the scheme at all. Node only imports this module for
// the core functions and MemoryGuardStorage (the local-dev fallback) — the DO
// class is never INSTANTIATED outside workerd — so a no-op base is safe
// there. Static `import` would crash the dev server at startup
// (ERR_UNSUPPORTED_ESM_URL_SCHEME); this is the one place a dynamic import
// with fallback is the honest shape. Vitest aliases the specifier to a stub.
const { DurableObject } = await import('cloudflare:workers').catch(
  () =>
    ({
      DurableObject: class {
        constructor(_ctx: unknown, _env: unknown) {
          void _ctx;
          void _env;
        }
      },
    }) as typeof import('cloudflare:workers'),
);

import type {
  AuthType,
  DurableObjectState,
  DurableObjectStorage,
  ProxyCompletionResponse,
  ProxyEnv,
  SqlStorage,
} from './types.js';

export type GuardScope = 'generation' | 'source-verify';

export interface GuardRateVerdict {
  allowed: boolean;
  retryAfterSeconds?: number;
  reason?: string;
}

export interface GuardRateInput {
  authType: AuthType;
  ip?: string;
  now: number;
}

export interface BeginRequestInput {
  authType: AuthType;
  ip?: string;
  now: number;
  adminBypass: boolean;
  requestId?: string;
  // Primary digest for every newly admitted request. The generation-operation
  // contract supplies a versioned SHA-256 value; coreBeginRequest never
  // persists the legacy compatibility digest below.
  bodyHash?: string;
  // Temporary comparison-only value for an unexpired row written before the
  // SHA-256 rollout. It must never become a newly stored row's primary hash.
  legacyBodyHash?: string;
}

// One atomic RPC replacing the handler's three separate gates. The
// discriminated union's kinds map 1:1 to today's response bodies/status codes
// (see handler.ts's beginRequestResultResponse).
export type BeginRequestResult =
  | { kind: 'slot-busy' }
  | { kind: 'replay-conflict' }
  | { kind: 'replay-in-progress' }
  | { kind: 'replay-cached'; response: ProxyCompletionResponse }
  | { kind: 'quota-exceeded'; retryAfterSeconds?: number; reason?: string }
  | { kind: 'ok' };

// This outcome finalizes a beginRequest that was granted 'ok' but
// whose provider routing then failed before any upstream work happened. Not
// an ordinary completion outcome — every ordinary success/failure completion
// leaves `outcome` undefined.
export type CompleteRequestOutcome = 'not-attempted';

export interface CompleteRequestInput {
  adminBypass: boolean;
  requestId?: string;
  // Only non-streaming successes cache a replay response — matches today's
  // cleanupStream()/catch-path behavior, which never sets `response`.
  response?: ProxyCompletionResponse;
  // When set to 'not-attempted', atomically refunds the quota charge
  // beginRequest made (authType/ip/now below must match beginRequest's own
  // window-key material), deletes the idempotency claim (so an immediate
  // same-requestId retry runs fresh instead of hitting a stale replay kind),
  // and releases the slot via the normal conditional-release path.
  outcome?: CompleteRequestOutcome;
  authType?: AuthType;
  ip?: string;
  now?: number;
}

export interface PlanningGenerationOperation {
  phase: 'planning';
  generationId: string;
  requestId: string;
  planningOrdinal: number;
  attempt: number;
  maxAttempts: number;
  courseId?: string;
}

export interface MilestoneGenerationOperation {
  phase: 'milestone';
  generationId: string;
  requestId: string;
  manifestHash: string;
  milestoneId: string;
  milestoneOrdinal: number;
  milestoneCount: number;
  attempt: number;
  maxAttempts: number;
  courseId?: string;
}

export type GenerationOperation =
  | PlanningGenerationOperation
  | MilestoneGenerationOperation;

export interface BeginGenerationOperationInput {
  authType: AuthType;
  ip?: string;
  now: number;
  adminBypass: boolean;
  requestId: string;
  bodyHash: string;
  legacyBodyHash?: string;
  semanticDigest: string;
  operation: GenerationOperation;
}

export type BeginGenerationOperationResult =
  | { kind: 'execute'; executionEpoch: number }
  | { kind: 'completed'; response: ProxyCompletionResponse }
  | { kind: 'in_progress'; recoveryAfterSeconds?: number }
  | { kind: 'conflict' }
  | { kind: 'quota_exceeded'; retryAfterSeconds?: number; reason?: string }
  | { kind: 'slot_busy' };

export interface CompleteGenerationOperationInput {
  now: number;
  adminBypass: boolean;
  requestId: string;
  semanticDigest: string;
  operation: GenerationOperation;
  executionEpoch: number;
  response?: ProxyCompletionResponse;
  outcome?: CompleteRequestOutcome;
  authType?: AuthType;
  ip?: string;
}

export interface SealGenerationManifestInput {
  now: number;
  generationId: string;
  requestId: string;
  bodyHash: string;
  legacyBodyHash?: string;
  // B1's digest of the complete manifest. This is intentionally distinct
  // from the membership digest DeviceGuard computes from milestoneIds.
  manifestHash: string;
  milestoneIds: string[];
  milestoneCount: number;
  maxAttempts: number;
}

export type SealGenerationManifestResult =
  | { kind: 'sealed' }
  | { kind: 'replay' }
  | { kind: 'conflict' };

export interface StoredIdempotencyEntry {
  hash: string;
  expiresAt: number;
  inProgress: boolean;
  response?: ProxyCompletionResponse;
}

export interface StoredSlot {
  occupant: string;
  acquiredAt: number;
}

export interface StoredGenerationOperation {
  generationId: string;
  authType: AuthType;
  courseId?: string;
  planningCallCount: number;
  admittedAt: number;
  lastActivityAt: number;
  sealedAt?: number;
  manifestHash?: string;
  membershipDigest?: string;
  milestoneCount?: number;
  maxAttempts?: number;
}

export interface StoredGenerationMilestone {
  generationId: string;
  milestoneId: string;
  milestoneOrdinal: number;
}

export interface MilestoneAttemptKey {
  generationId: string;
  milestoneId: string;
  milestoneOrdinal: number;
  attempt: number;
}

export type StoredMilestoneAttemptState = 'in_progress' | 'completed' | 'failed';

export interface StoredMilestoneAttempt extends MilestoneAttemptKey {
  semanticDigest: string;
  state: StoredMilestoneAttemptState;
  requestId: string;
  response?: ProxyCompletionResponse;
  createdAt: number;
  updatedAt: number;
}

// Narrow storage interface the pure core depends on. Every storage method is
// synchronous, matching `ctx.storage.sql.exec()`. Non-interleaving execution
// alone does not roll back earlier writes when a later write throws, so each
// public core transition owns one explicit transactionSync boundary. The SQL
// adapter delegates to the Durable Object runtime, while the in-memory
// adapter snapshots and restores state to provide rollback parity.
export interface GuardStorage {
  transactionSync<T>(closure: () => T): T;
  pruneExpired(now: number, currentWindow: number): void;
  getWindowCount(key: string): number;
  incrementWindowCount(key: string, window: number): void;
  // Refunds a quota charge beginRequest made for a request whose
  // routing then failed before any upstream work happened. Floors at 0.
  decrementWindowCount(key: string): void;
  // `undefined` = free. `occupant` is the requestId of the request holding
  // the slot, or NO_REQUEST_ID_SLOT_MARKER for an occupant that sent no
  // X-Request-ID — see coreBeginRequest's same-request-retry carve-out.
  // acquiredAt backs the stale-slot TTL. One method (rather than separate
  // occupant/acquiredAt getters) so every caller reads both fields off the
  // SAME row in a single round trip.
  getSlot(): StoredSlot | undefined;
  // `acquiredAt` is ignored when clearing the slot (`occupant === undefined`).
  setSlotOccupant(occupant: string | undefined, acquiredAt?: number): void;
  getIdempotencyEntry(requestId: string): StoredIdempotencyEntry | undefined;
  setIdempotencyEntry(requestId: string, entry: StoredIdempotencyEntry): void;
  // Deletes rather than finalizes an idempotency claim for a
  // 'not-attempted' completion — a corrected retry must run fresh, not hit
  // a stale replay kind.
  deleteIdempotencyEntry(requestId: string): void;
}

// Generation state extends the legacy contract so operation-aware transitions
// can require their durable tables while the legacy core stays unchanged.
export interface GenerationGuardStorage extends GuardStorage {
  getGenerationOperation(generationId: string): StoredGenerationOperation | undefined;
  setGenerationOperation(operation: StoredGenerationOperation): void;
  deleteGenerationOperation(generationId: string): void;

  getGenerationMilestones(generationId: string): StoredGenerationMilestone[];
  getGenerationMilestone(
    generationId: string,
    milestoneId: string,
  ): StoredGenerationMilestone | undefined;
  getGenerationMilestoneByOrdinal(
    generationId: string,
    milestoneOrdinal: number,
  ): StoredGenerationMilestone | undefined;
  // Returns false without writing if IDs or ordinals are duplicated, or if
  // an entry belongs to a different generation.
  setGenerationMilestones(
    generationId: string,
    milestones: StoredGenerationMilestone[],
  ): boolean;
  deleteGenerationMilestones(generationId: string): void;

  getMilestoneAttempt(key: MilestoneAttemptKey): StoredMilestoneAttempt | undefined;
  setMilestoneAttempt(attempt: StoredMilestoneAttempt): void;
  deleteMilestoneAttempt(key: MilestoneAttemptKey): void;
  deleteMilestoneAttempts(generationId: string): void;
}

// Sentinel for "slot held by a request with no X-Request-ID" — distinct from
// any real requestId, so it can never accidentally match one.
const NO_REQUEST_ID_SLOT_MARKER = '\u0000';

// Generation requests cap ~125s and the worker itself times out at 600s, so 10
// minutes is comfortably past every legitimate holder. A slot older than
// this is treated as abandoned (isolate death or a lost finalize)
// rather than genuinely held.
const SLOT_STALENESS_MS = 10 * 60_000;

export const GENERATION_PLANNING_CALL_LIMIT = 8;
export const GENERATION_OPERATION_TTL_MS = 30 * 24 * 60 * 60_000;

const VERSIONED_SHA256_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const LEGACY_DJB2_DIGEST_PATTERN = /^\d{1,10}$/;

export function isVersionedPhysicalDigest(value: string): boolean {
  return VERSIONED_SHA256_DIGEST_PATTERN.test(value);
}

export function isLegacyPhysicalDigest(value: string): boolean {
  return LEGACY_DJB2_DIGEST_PATTERN.test(value);
}

// Existing versioned rows compare only against the primary digest. An
// unversioned row may use the explicit compatibility value, but only while
// it still exists: coreBeginRequest prunes the 24-hour cache before calling
// this function.
export function physicalDigestMatches(
  storedHash: string,
  primaryHash: string | undefined,
  legacyCompatibilityHash: string | undefined,
): boolean {
  if (storedHash === primaryHash) {
    return true;
  }

  return isLegacyPhysicalDigest(storedHash)
    && legacyCompatibilityHash !== undefined
    && storedHash === legacyCompatibilityHash;
}

// Server enforcement range — worker-local infrastructure, not generation policy.
export const RATE_LIMITS_PER_HOUR = {
  generation: { free: 1, credits: 10, byok: 30 },
  sourceVerification: { free: 10, credits: 60, byok: 120 },
} as const;

export function limitForAuthType(authType: AuthType): number {
  if (authType === 'free') return RATE_LIMITS_PER_HOUR.generation.free;
  if (authType === 'credits') return RATE_LIMITS_PER_HOUR.generation.credits;
  return RATE_LIMITS_PER_HOUR.generation.byok;
}

export function sourceVerificationLimitForAuthType(authType: AuthType): number {
  if (authType === 'free') return RATE_LIMITS_PER_HOUR.sourceVerification.free;
  if (authType === 'credits') return RATE_LIMITS_PER_HOUR.sourceVerification.credits;
  return RATE_LIMITS_PER_HOUR.sourceVerification.byok;
}

function limitFor(scope: GuardScope, authType: AuthType): number {
  return scope === 'generation' ? limitForAuthType(authType) : sourceVerificationLimitForAuthType(authType);
}

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

function hourWindow(now: number): number {
  return Math.floor(now / 3_600_000);
}

// Mirrors the retired rate-limit.ts kvKey/sourceVerificationKvKey: `ip` only
// enters the key for the free tier (a free-tier IP-sharding guard); every
// other tier keys on (scope, authType, window) alone. No deviceId component —
// the DO instance itself is the per-device partition.
function windowKey(scope: GuardScope, authType: AuthType, window: number, ip?: string): string {
  if (authType === 'free' && ip) {
    return `${scope}:free:${ip}:${window}`;
  }
  return `${scope}:${authType}:${window}`;
}

function blockedVerdict(scope: GuardScope, authType: AuthType, window: number, now: number): GuardRateVerdict {
  const windowStart = window * 3_600_000;
  const retryAfterSeconds = Math.max(1, Math.ceil((windowStart + 3_600_000 - now) / 1000));
  if (scope === 'source-verify') {
    return { allowed: false, retryAfterSeconds, reason: 'Source verification limit exceeded.' };
  }
  const reason = authType === 'free' ? 'Free generation limit reached.' : 'Hourly rate limit exceeded.';
  return { allowed: false, retryAfterSeconds, reason };
}

// ---------------------------------------------------------------------------
// Pure core — the simple RPCs (read-only check, write-only record, combined
// check-and-record for source-verify).
// ---------------------------------------------------------------------------

function checkRateLimitTransition(storage: GuardStorage, input: GuardRateInput): GuardRateVerdict {
  const { authType, ip, now } = input;
  const window = hourWindow(now);
  storage.pruneExpired(now, window);
  const limit = limitFor('generation', authType);
  const count = storage.getWindowCount(windowKey('generation', authType, window, ip));
  if (count >= limit) {
    return blockedVerdict('generation', authType, window, now);
  }
  return { allowed: true };
}

function recordUsageTransition(storage: GuardStorage, input: GuardRateInput): void {
  const { authType, ip, now } = input;
  const window = hourWindow(now);
  storage.pruneExpired(now, window);
  storage.incrementWindowCount(windowKey('generation', authType, window, ip), window);
}

function checkAndRecordSourceVerificationTransition(
  storage: GuardStorage,
  input: GuardRateInput,
): GuardRateVerdict {
  const { authType, ip, now } = input;
  const window = hourWindow(now);
  storage.pruneExpired(now, window);
  const limit = limitFor('source-verify', authType);
  const key = windowKey('source-verify', authType, window, ip);
  const count = storage.getWindowCount(key);
  if (count >= limit) {
    return blockedVerdict('source-verify', authType, window, now);
  }
  storage.incrementWindowCount(key, window);
  return { allowed: true };
}

export function coreCheckRateLimit(storage: GuardStorage, input: GuardRateInput): GuardRateVerdict {
  return storage.transactionSync(() => checkRateLimitTransition(storage, input));
}

export function coreRecordUsage(storage: GuardStorage, input: GuardRateInput): void {
  storage.transactionSync(() => recordUsageTransition(storage, input));
}

export function coreCheckAndRecordSourceVerification(
  storage: GuardStorage,
  input: GuardRateInput,
): GuardRateVerdict {
  return storage.transactionSync(() => checkAndRecordSourceVerificationTransition(storage, input));
}

// ---------------------------------------------------------------------------
// Pure core — the atomic /v1/complete gate.
// ---------------------------------------------------------------------------

// Gate order is slot -> idempotency -> quota, and each earlier gate
// rejects WITHOUT touching later state (no idempotency write on slot-busy, no
// quota write on an idempotency replay) — the whole check-then-commit
// sequence runs in one rollback-capable transaction, so there is nothing to
// "release" on a rejection (contrast the old handler.ts, which had to
// acquire-then-release the slot because its three gates were separate awaited
// steps).
function beginRequestTransition(storage: GuardStorage, input: BeginRequestInput): BeginRequestResult {
  const { authType, ip, now, adminBypass, requestId, bodyHash, legacyBodyHash } = input;
  const window = hourWindow(now);
  storage.pruneExpired(now, window);

  // Admin bypass skips the concurrency slot and quota (matches today's
  // enterActiveRequest/beginAttempt adminBypass short-circuits) but NOT
  // idempotency — dedup is a correctness guard, not a throttle.
  if (!adminBypass) {
    const slot = storage.getSlot();
    // A retry carrying the SAME requestId as the slot's current occupant is
    // not a new concurrent request — let it fall through to the idempotency
    // gate below for the more specific in-progress/cached/conflict verdict.
    // Anything else (a different or absent requestId) while the slot is held
    // is a genuine same-device double-tap, UNLESS the slot has gone stale
    // A legacy slot with no acquired_at/alarm never expired, so an isolate
    // death (or a lost finalize) between beginRequest-ok and
    // completeRequest used to brick the device with an eternal slot-busy.
    // A held slot older than SLOT_STALENESS_MS is treated as abandoned and
    // falls through to be reclaimed below.
    const isSameRequestRetry = requestId !== undefined && slot?.occupant === requestId;
    if (slot !== undefined && !isSameRequestRetry) {
      const isStale = now - slot.acquiredAt > SLOT_STALENESS_MS;
      if (!isStale) {
        return { kind: 'slot-busy' };
      }
    }
  }

  if (requestId) {
    const existing = storage.getIdempotencyEntry(requestId);
    if (existing) {
      if (!physicalDigestMatches(existing.hash, bodyHash, legacyBodyHash)) {
        return { kind: 'replay-conflict' };
      }
      if (existing.inProgress) {
        return { kind: 'replay-in-progress' };
      }
      if (existing.response) {
        return { kind: 'replay-cached', response: existing.response };
      }
      // hash matches, not in progress, no cached response: a prior attempt
      // failed. Falls through to a fresh attempt, exactly like today.
    }
  }

  if (!adminBypass) {
    const key = windowKey('generation', authType, window, ip);
    const limit = limitFor('generation', authType);
    const count = storage.getWindowCount(key);
    if (count >= limit) {
      const verdict = blockedVerdict('generation', authType, window, now);
      return { kind: 'quota-exceeded', retryAfterSeconds: verdict.retryAfterSeconds, reason: verdict.reason };
    }
    storage.incrementWindowCount(key, window);
    storage.setSlotOccupant(requestId ?? NO_REQUEST_ID_SLOT_MARKER, now);
  }

  if (requestId) {
    storage.setIdempotencyEntry(requestId, {
      hash: bodyHash ?? '',
      expiresAt: now + IDEMPOTENCY_TTL_MS,
      inProgress: true,
    });
  }

  return { kind: 'ok' };
}

// Idempotent by construction — releasing an already-released slot and
// re-writing the same not-in-progress idempotency fields are both harmless
// no-ops, so a second completeRequest() for the same request-key is safe.
//
// The slot release is CONDITIONAL on occupant identity. Stale-slot
// reclaim lets a NEWER request take over an abandoned slot while the
// original (merely slow, not actually dead) holder is still running — that
// original holder's late completeRequest must not clear the new occupant's
// slot out from under it. The identity check reuses the exact marker
// coreBeginRequest wrote (the requestId, or NO_REQUEST_ID_SLOT_MARKER for a
// requestId-less acquirer), so an ordinary (non-reclaimed) lifecycle's
// release is unaffected — the occupant is always still this caller's own
// identity in that case.
function completeRequestTransition(storage: GuardStorage, input: CompleteRequestInput): void {
  const { adminBypass, requestId, response, outcome, authType, ip, now } = input;

  if (requestId) {
    if (outcome === 'not-attempted') {
      // A corrected retry of this requestId must run fresh, not hit a
      // stale replay kind — delete rather than finalize the claim.
      storage.deleteIdempotencyEntry(requestId);
    } else {
      const existing = storage.getIdempotencyEntry(requestId);
      if (existing) {
        storage.setIdempotencyEntry(requestId, {
          ...existing,
          inProgress: false,
          response: response ?? existing.response,
        });
      }
    }
  }

  // Bypass requests never acquire the slot or quota (coreBeginRequest skips
  // both for them) — there is nothing to refund or release here.
  if (!adminBypass) {
    if (outcome === 'not-attempted' && authType !== undefined && now !== undefined) {
      // Refund the quota charge beginRequest made for this attempt because
      // routing failures never consume an attempt.
      const window = hourWindow(now);
      storage.decrementWindowCount(windowKey('generation', authType, window, ip));
    }

    const identity = requestId ?? NO_REQUEST_ID_SLOT_MARKER;
    if (storage.getSlot()?.occupant === identity) {
      storage.setSlotOccupant(undefined);
    }
  }
}

export function coreBeginRequest(storage: GuardStorage, input: BeginRequestInput): BeginRequestResult {
  return storage.transactionSync(() => beginRequestTransition(storage, input));
}

export function coreCompleteRequest(storage: GuardStorage, input: CompleteRequestInput): void {
  storage.transactionSync(() => completeRequestTransition(storage, input));
}

// ---------------------------------------------------------------------------
// Pure core — operation-aware generation admission.
// ---------------------------------------------------------------------------

const MANIFEST_DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const MIN_GENERATION_MILESTONE_COUNT = 3;
const MAX_GENERATION_MILESTONE_COUNT = 34;
const MIN_GENERATION_MAX_ATTEMPTS = 1;
const MAX_GENERATION_MAX_ATTEMPTS = 3;

function operationCourseMatches(
  stored: StoredGenerationOperation,
  courseId: string | undefined,
): boolean {
  return stored.courseId === courseId;
}

function isSealedGenerationOperation(
  operation: StoredGenerationOperation,
): operation is StoredGenerationOperation & Required<Pick<
  StoredGenerationOperation,
  'sealedAt' | 'manifestHash' | 'membershipDigest' | 'milestoneCount' | 'maxAttempts'
>> {
  return operation.sealedAt !== undefined
    && operation.manifestHash !== undefined
    && operation.membershipDigest !== undefined
    && operation.milestoneCount !== undefined
    && operation.maxAttempts !== undefined;
}

function operationSlotIsBusy(
  storage: GenerationGuardStorage,
  requestId: string,
  now: number,
  adminBypass: boolean,
): boolean {
  if (adminBypass) {
    return false;
  }

  const slot = storage.getSlot();
  if (slot === undefined || slot.occupant === requestId) {
    return false;
  }

  return now - slot.acquiredAt < SLOT_STALENESS_MS;
}

function milestoneRecoveryAfterSeconds(ownerStartedAt: number, now: number): number {
  return Math.max(1, Math.min(
    SLOT_STALENESS_MS / 1_000,
    Math.ceil((SLOT_STALENESS_MS - (now - ownerStartedAt)) / 1_000),
  ));
}

function inProgressGenerationOperationResult(
  input: BeginGenerationOperationInput,
  ownerStartedAt: number,
): BeginGenerationOperationResult {
  return input.operation.phase === 'milestone'
    ? {
        kind: 'in_progress',
        recoveryAfterSeconds: milestoneRecoveryAfterSeconds(ownerStartedAt, input.now),
      }
    : { kind: 'in_progress' };
}

function acquireOperationSlot(
  storage: GenerationGuardStorage,
  requestId: string,
  now: number,
  adminBypass: boolean,
): void {
  if (!adminBypass) {
    storage.setSlotOccupant(requestId, now);
  }
}

function releaseOperationSlot(
  storage: GenerationGuardStorage,
  requestId: string,
  adminBypass: boolean,
): void {
  if (!adminBypass && storage.getSlot()?.occupant === requestId) {
    storage.setSlotOccupant(undefined);
  }
}

function getPhysicalGenerationReplay(
  storage: GenerationGuardStorage,
  input: BeginGenerationOperationInput,
): BeginGenerationOperationResult | undefined {
  const existing = storage.getIdempotencyEntry(input.requestId);
  if (existing === undefined) {
    return undefined;
  }
  if (!physicalDigestMatches(existing.hash, input.bodyHash, input.legacyBodyHash)) {
    return { kind: 'conflict' };
  }
  if (existing.inProgress) {
    const ownerSlot = storage.getSlot();
    if (!input.adminBypass
      && ownerSlot?.occupant === input.requestId
      && input.now - ownerSlot.acquiredAt < SLOT_STALENESS_MS) {
      return inProgressGenerationOperationResult(input, ownerSlot.acquiredAt);
    }

    // Admin bypass does not acquire the concurrency slot. Its retained
    // physical claim still gets the same recovery TTL, derived from the
    // claim's original admission time rather than refreshed by polling.
    const claimAdmission = existing.expiresAt - IDEMPOTENCY_TTL_MS;
    if (input.adminBypass
      && input.now - claimAdmission < SLOT_STALENESS_MS) {
      return inProgressGenerationOperationResult(input, claimAdmission);
    }

    // A stale claim falls through to the operation-specific transition,
    // which revalidates identity before atomically replacing ownership.
    return undefined;
  }
  if (existing.response !== undefined) {
    return { kind: 'completed', response: existing.response };
  }

  return undefined;
}

function storePendingPhysicalRequest(
  storage: GenerationGuardStorage,
  requestId: string,
  bodyHash: string,
  now: number,
): void {
  storage.setIdempotencyEntry(requestId, {
    hash: bodyHash,
    expiresAt: now + IDEMPOTENCY_TTL_MS,
    inProgress: true,
  });
}

function storeSemanticReplayPhysicalRequest(
  storage: GenerationGuardStorage,
  input: BeginGenerationOperationInput,
  response?: ProxyCompletionResponse,
): void {
  // An in-progress semantic replay is a polling identity, not a second
  // provider call. A finalized no-response row preserves physical body
  // conflict detection while allowing later polls to re-read semantic state.
  storage.setIdempotencyEntry(input.requestId, {
    hash: input.bodyHash,
    expiresAt: input.now + IDEMPOTENCY_TTL_MS,
    inProgress: false,
    response,
  });
}

function touchGenerationOperation(
  storage: GenerationGuardStorage,
  operation: StoredGenerationOperation,
  now: number,
): void {
  storage.setGenerationOperation({
    ...operation,
    lastActivityAt: Math.max(operation.lastActivityAt, now),
  });
}

function validAttemptBounds(attempt: number, maxAttempts: number): boolean {
  return Number.isInteger(attempt)
    && Number.isInteger(maxAttempts)
    && maxAttempts >= MIN_GENERATION_MAX_ATTEMPTS
    && maxAttempts <= MAX_GENERATION_MAX_ATTEMPTS
    && attempt >= 0
    && attempt < maxAttempts;
}

function milestoneAttemptOwnerStartedAt(
  storage: GenerationGuardStorage,
  attempt: StoredMilestoneAttempt,
  now: number,
  adminBypass: boolean,
): number | undefined {
  if (adminBypass) {
    return now - attempt.updatedAt < SLOT_STALENESS_MS
      ? attempt.updatedAt
      : undefined;
  }
  const slot = storage.getSlot();
  return slot?.occupant === attempt.requestId
    && now - slot.acquiredAt < SLOT_STALENESS_MS
    ? slot.acquiredAt
    : undefined;
}

function beginPlanningGenerationOperation(
  storage: GenerationGuardStorage,
  input: BeginGenerationOperationInput,
  operation: PlanningGenerationOperation,
): BeginGenerationOperationResult {
  if (!Number.isInteger(operation.planningOrdinal)
    || operation.planningOrdinal < 0
    || operation.planningOrdinal >= GENERATION_PLANNING_CALL_LIMIT
    || !validAttemptBounds(operation.attempt, operation.maxAttempts)) {
    return { kind: 'conflict' };
  }

  const stored = storage.getGenerationOperation(operation.generationId);
  if (stored !== undefined
    && (stored.authType !== input.authType
      || !operationCourseMatches(stored, operation.courseId)
      || isSealedGenerationOperation(stored)
      || stored.planningCallCount >= GENERATION_PLANNING_CALL_LIMIT)) {
    return { kind: 'conflict' };
  }

  if (operationSlotIsBusy(storage, input.requestId, input.now, input.adminBypass)) {
    return { kind: 'slot_busy' };
  }

  const window = hourWindow(input.now);
  if (stored === undefined && !input.adminBypass) {
    const key = windowKey('generation', input.authType, window, input.ip);
    if (storage.getWindowCount(key) >= limitFor('generation', input.authType)) {
      const verdict = blockedVerdict('generation', input.authType, window, input.now);
      return {
        kind: 'quota_exceeded',
        retryAfterSeconds: verdict.retryAfterSeconds,
        reason: verdict.reason,
      };
    }
    storage.incrementWindowCount(key, window);
  }

  storage.setGenerationOperation({
    generationId: operation.generationId,
    authType: stored?.authType ?? input.authType,
    courseId: operation.courseId,
    planningCallCount: (stored?.planningCallCount ?? 0) + 1,
    admittedAt: stored?.admittedAt ?? input.now,
    lastActivityAt: input.now,
  });
  acquireOperationSlot(storage, input.requestId, input.now, input.adminBypass);
  storePendingPhysicalRequest(storage, input.requestId, input.bodyHash, input.now);
  return { kind: 'execute', executionEpoch: input.now };
}

function beginMilestoneGenerationOperation(
  storage: GenerationGuardStorage,
  input: BeginGenerationOperationInput,
  operation: MilestoneGenerationOperation,
): BeginGenerationOperationResult {
  const stored = storage.getGenerationOperation(operation.generationId);
  if (stored === undefined
    || !isSealedGenerationOperation(stored)
    || stored.authType !== input.authType
    || !operationCourseMatches(stored, operation.courseId)
    || operation.manifestHash !== stored.manifestHash
    || operation.milestoneCount !== stored.milestoneCount
    || operation.maxAttempts !== stored.maxAttempts
    || !validAttemptBounds(operation.attempt, operation.maxAttempts)
    || operation.milestoneOrdinal <= 0
    || operation.milestoneOrdinal >= operation.milestoneCount - 1) {
    return { kind: 'conflict' };
  }

  const memberById = storage.getGenerationMilestone(
    operation.generationId,
    operation.milestoneId,
  );
  const memberByOrdinal = storage.getGenerationMilestoneByOrdinal(
    operation.generationId,
    operation.milestoneOrdinal,
  );
  if (memberById?.milestoneOrdinal !== operation.milestoneOrdinal
    || memberByOrdinal?.milestoneId !== operation.milestoneId) {
    return { kind: 'conflict' };
  }

  const attemptKey: MilestoneAttemptKey = {
    generationId: operation.generationId,
    milestoneId: operation.milestoneId,
    milestoneOrdinal: operation.milestoneOrdinal,
    attempt: operation.attempt,
  };
  const existingAttempt = storage.getMilestoneAttempt(attemptKey);
  if (existingAttempt !== undefined) {
    if (existingAttempt.semanticDigest !== input.semanticDigest) {
      return { kind: 'conflict' };
    }
    if (existingAttempt.state === 'failed') {
      return { kind: 'conflict' };
    }
    if (existingAttempt.state === 'completed') {
      if (existingAttempt.response === undefined) {
        return { kind: 'conflict' };
      }
      touchGenerationOperation(storage, stored, input.now);
      storeSemanticReplayPhysicalRequest(storage, input, existingAttempt.response);
      return { kind: 'completed', response: existingAttempt.response };
    }

    const ownerStartedAt = milestoneAttemptOwnerStartedAt(
      storage,
      existingAttempt,
      input.now,
      input.adminBypass,
    );
    if (ownerStartedAt !== undefined) {
      storeSemanticReplayPhysicalRequest(storage, input);
      return {
        kind: 'in_progress',
        recoveryAfterSeconds: milestoneRecoveryAfterSeconds(ownerStartedAt, input.now),
      };
    }

    if (operationSlotIsBusy(storage, input.requestId, input.now, input.adminBypass)) {
      return { kind: 'slot_busy' };
    }

    if (existingAttempt.requestId !== input.requestId) {
      storage.deleteIdempotencyEntry(existingAttempt.requestId);
    }
    storage.setMilestoneAttempt({
      ...existingAttempt,
      requestId: input.requestId,
      response: undefined,
      updatedAt: input.now,
    });
    touchGenerationOperation(storage, stored, input.now);
    acquireOperationSlot(storage, input.requestId, input.now, input.adminBypass);
    storePendingPhysicalRequest(storage, input.requestId, input.bodyHash, input.now);
    return { kind: 'execute', executionEpoch: input.now };
  }

  if (operationSlotIsBusy(storage, input.requestId, input.now, input.adminBypass)) {
    return { kind: 'slot_busy' };
  }

  storage.setMilestoneAttempt({
    ...attemptKey,
    semanticDigest: input.semanticDigest,
    state: 'in_progress',
    requestId: input.requestId,
    createdAt: input.now,
    updatedAt: input.now,
  });
  touchGenerationOperation(storage, stored, input.now);
  acquireOperationSlot(storage, input.requestId, input.now, input.adminBypass);
  storePendingPhysicalRequest(storage, input.requestId, input.bodyHash, input.now);
  return { kind: 'execute', executionEpoch: input.now };
}

function beginGenerationOperationTransition(
  storage: GenerationGuardStorage,
  input: BeginGenerationOperationInput,
): BeginGenerationOperationResult {
  const window = hourWindow(input.now);
  storage.pruneExpired(input.now, window);

  if (input.requestId !== input.operation.requestId) {
    return { kind: 'conflict' };
  }

  const storedOperation = storage.getGenerationOperation(input.operation.generationId);
  if (storedOperation !== undefined && storedOperation.authType !== input.authType) {
    return { kind: 'conflict' };
  }

  const physicalReplay = getPhysicalGenerationReplay(storage, input);
  if (physicalReplay !== undefined) {
    if (physicalReplay.kind === 'completed'
      && storedOperation !== undefined
      && operationCourseMatches(storedOperation, input.operation.courseId)) {
      touchGenerationOperation(storage, storedOperation, input.now);
    }
    return physicalReplay;
  }

  if (input.operation.phase === 'planning') {
    return beginPlanningGenerationOperation(storage, input, input.operation);
  }
  return beginMilestoneGenerationOperation(storage, input, input.operation);
}

export function coreBeginGenerationOperation(
  storage: GenerationGuardStorage,
  input: BeginGenerationOperationInput,
): BeginGenerationOperationResult {
  return storage.transactionSync(() => beginGenerationOperationTransition(storage, input));
}

function canonicalMembershipJson(milestoneIds: string[]): string {
  return JSON.stringify(milestoneIds);
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function manifestMembershipMatches(
  storage: GenerationGuardStorage,
  generationId: string,
  milestoneIds: string[],
): boolean {
  const storedMilestones = storage.getGenerationMilestones(generationId);
  return storedMilestones.length === milestoneIds.length
    && storedMilestones.every((milestone, ordinal) => (
      milestone.milestoneOrdinal === ordinal
      && milestone.milestoneId === milestoneIds[ordinal]
    ));
}

function storeSealedPhysicalRequest(
  storage: GenerationGuardStorage,
  input: SealGenerationManifestInput,
): void {
  storage.setIdempotencyEntry(input.requestId, {
    hash: input.bodyHash,
    expiresAt: input.now + IDEMPOTENCY_TTL_MS,
    inProgress: false,
  });
}

async function prepareManifestMembershipDigest(
  input: SealGenerationManifestInput,
): Promise<string | undefined> {
  if (!MANIFEST_DIGEST_PATTERN.test(input.manifestHash)
    || !Number.isInteger(input.milestoneCount)
    || input.milestoneCount < MIN_GENERATION_MILESTONE_COUNT
    || input.milestoneCount > MAX_GENERATION_MILESTONE_COUNT
    || input.milestoneIds.length !== input.milestoneCount
    || !Number.isInteger(input.maxAttempts)
    || input.maxAttempts < MIN_GENERATION_MAX_ATTEMPTS
    || input.maxAttempts > MAX_GENERATION_MAX_ATTEMPTS
    || input.milestoneIds.some((milestoneId) => milestoneId.length === 0)
    || new Set(input.milestoneIds).size !== input.milestoneIds.length) {
    return undefined;
  }

  // The full manifest digest remains opaque B1 identity. This digest binds
  // only canonical ordered membership and is never substituted for it.
  return sha256Hex(canonicalMembershipJson(input.milestoneIds));
}

function sealGenerationManifestTransition(
  storage: GenerationGuardStorage,
  input: SealGenerationManifestInput,
  membershipDigest: string,
): SealGenerationManifestResult {
  // All seal state is deliberately re-read inside the transaction. The only
  // asynchronous work, manifest validation and digest preparation, completed
  // before this synchronous mutation started.
  const window = hourWindow(input.now);
  storage.pruneExpired(input.now, window);

  const physicalEntry = storage.getIdempotencyEntry(input.requestId);
  if (physicalEntry !== undefined
    && !physicalDigestMatches(physicalEntry.hash, input.bodyHash, input.legacyBodyHash)) {
    return { kind: 'conflict' };
  }

  const stored = storage.getGenerationOperation(input.generationId);
  if (stored === undefined) {
    return { kind: 'conflict' };
  }

  if (isSealedGenerationOperation(stored)) {
    if (stored.manifestHash !== input.manifestHash
      || stored.membershipDigest !== membershipDigest
      || stored.milestoneCount !== input.milestoneCount
      || stored.maxAttempts !== input.maxAttempts
      || !manifestMembershipMatches(storage, input.generationId, input.milestoneIds)) {
      return { kind: 'conflict' };
    }

    touchGenerationOperation(storage, stored, input.now);
    storeSealedPhysicalRequest(storage, input);
    return { kind: 'replay' };
  }

  const milestones = input.milestoneIds.map((milestoneId, milestoneOrdinal) => ({
    generationId: input.generationId,
    milestoneId,
    milestoneOrdinal,
  }));
  if (!storage.setGenerationMilestones(input.generationId, milestones)) {
    return { kind: 'conflict' };
  }

  storage.setGenerationOperation({
    ...stored,
    sealedAt: input.now,
    manifestHash: input.manifestHash,
    membershipDigest,
    milestoneCount: input.milestoneCount,
    maxAttempts: input.maxAttempts,
    lastActivityAt: Math.max(stored.lastActivityAt, input.now),
  });
  storeSealedPhysicalRequest(storage, input);
  return { kind: 'sealed' };
}

export async function coreSealGenerationManifest(
  storage: GenerationGuardStorage,
  input: SealGenerationManifestInput,
): Promise<SealGenerationManifestResult> {
  const membershipDigest = await prepareManifestMembershipDigest(input);
  if (membershipDigest === undefined) {
    return { kind: 'conflict' };
  }

  return storage.transactionSync(() => (
    sealGenerationManifestTransition(storage, input, membershipDigest)
  ));
}

function completePhysicalGenerationRequest(
  storage: GenerationGuardStorage,
  input: CompleteGenerationOperationInput,
): void {
  if (input.outcome === 'not-attempted') {
    storage.deleteIdempotencyEntry(input.requestId);
    return;
  }

  const existing = storage.getIdempotencyEntry(input.requestId);
  if (existing !== undefined) {
    storage.setIdempotencyEntry(input.requestId, {
      ...existing,
      inProgress: false,
      response: input.response ?? existing.response,
    });
  }
}

function completePlanningGenerationOperation(
  storage: GenerationGuardStorage,
  input: CompleteGenerationOperationInput,
  operation: PlanningGenerationOperation,
): boolean {
  const stored = storage.getGenerationOperation(operation.generationId);
  const physicalEntry = storage.getIdempotencyEntry(input.requestId);
  const physicalExecutionEpoch = physicalEntry === undefined
    ? undefined
    : physicalEntry.expiresAt - IDEMPOTENCY_TTL_MS;
  if (stored === undefined
    || !operationCourseMatches(stored, operation.courseId)
    || physicalEntry?.inProgress !== true
    || physicalExecutionEpoch !== input.executionEpoch) {
    return false;
  }

  if (input.outcome !== 'not-attempted') {
    touchGenerationOperation(storage, stored, input.now);
    return true;
  }

  const planningCallCount = Math.max(0, stored.planningCallCount - 1);
  if (planningCallCount > 0 || isSealedGenerationOperation(stored)) {
    storage.setGenerationOperation({
      ...stored,
      planningCallCount,
      lastActivityAt: Math.max(stored.lastActivityAt, input.now),
    });
    return true;
  }

  storage.deleteGenerationOperation(operation.generationId);
  storage.deleteGenerationMilestones(operation.generationId);
  storage.deleteMilestoneAttempts(operation.generationId);
  if (!input.adminBypass && input.authType !== undefined) {
    storage.decrementWindowCount(windowKey(
      'generation',
      input.authType,
      hourWindow(stored.admittedAt),
      input.ip,
    ));
  }
  return true;
}

function completeMilestoneGenerationOperation(
  storage: GenerationGuardStorage,
  input: CompleteGenerationOperationInput,
  operation: MilestoneGenerationOperation,
): boolean {
  const attemptKey: MilestoneAttemptKey = {
    generationId: operation.generationId,
    milestoneId: operation.milestoneId,
    milestoneOrdinal: operation.milestoneOrdinal,
    attempt: operation.attempt,
  };
  const storedAttempt = storage.getMilestoneAttempt(attemptKey);
  if (storedAttempt === undefined
    || storedAttempt.requestId !== input.requestId
    || storedAttempt.semanticDigest !== input.semanticDigest
    || storedAttempt.state !== 'in_progress'
    || storedAttempt.updatedAt !== input.executionEpoch) {
    return false;
  }

  if (input.outcome === 'not-attempted') {
    storage.deleteMilestoneAttempt(attemptKey);
  } else {
    storage.setMilestoneAttempt({
      ...storedAttempt,
      state: input.response === undefined ? 'failed' : 'completed',
      response: input.response,
      updatedAt: Math.max(storedAttempt.updatedAt, input.now),
    });
  }

  const storedOperation = storage.getGenerationOperation(operation.generationId);
  if (storedOperation !== undefined) {
    touchGenerationOperation(storage, storedOperation, input.now);
  }
  return true;
}

function completeGenerationOperationTransition(
  storage: GenerationGuardStorage,
  input: CompleteGenerationOperationInput,
): void {
  const window = hourWindow(input.now);
  storage.pruneExpired(input.now, window);

  if (input.requestId !== input.operation.requestId) {
    return;
  }

  const completionAccepted = input.operation.phase === 'planning'
    ? completePlanningGenerationOperation(storage, input, input.operation)
    : completeMilestoneGenerationOperation(storage, input, input.operation);
  if (completionAccepted) {
    completePhysicalGenerationRequest(storage, input);
    releaseOperationSlot(storage, input.requestId, input.adminBypass);
  }
}

export function coreCompleteGenerationOperation(
  storage: GenerationGuardStorage,
  input: CompleteGenerationOperationInput,
): void {
  storage.transactionSync(() => completeGenerationOperationTransition(storage, input));
}

// ---------------------------------------------------------------------------
// In-memory GuardStorage — the no-DO-binding fallback for local Express
// dev and any test that does not wire a fake DEVICE_GUARD. One instance
// models one device's state; rate-limit.ts keeps one per deviceId, mirroring
// how a real DeviceGuardDO instance is scoped. Implements the exact same
// legacy GuardStorage interface as SqlGuardStorage plus generation state.
// ---------------------------------------------------------------------------

function milestoneAttemptStorageKey(key: MilestoneAttemptKey): string {
  return JSON.stringify([
    key.generationId,
    key.milestoneId,
    key.milestoneOrdinal,
    key.attempt,
  ]);
}

function cloneCompletionResponse(
  response: ProxyCompletionResponse | undefined,
): ProxyCompletionResponse | undefined {
  if (response === undefined) {
    return undefined;
  }
  return {
    ...response,
    usage: { ...response.usage },
    sources: response.sources?.map((source) => ({ ...source })),
  };
}

function cloneMap<K, V>(source: ReadonlyMap<K, V>, cloneValue: (value: V) => V): Map<K, V> {
  const clone = new Map<K, V>();
  for (const [key, value] of source.entries()) {
    clone.set(key, cloneValue(value));
  }
  return clone;
}

interface MemoryGuardSnapshot {
  windows: Map<string, { window: number; count: number }>;
  idempotency: Map<string, StoredIdempotencyEntry>;
  generationOperations: Map<string, StoredGenerationOperation>;
  generationMilestones: Map<string, StoredGenerationMilestone[]>;
  milestoneAttempts: Map<string, StoredMilestoneAttempt>;
  slotOccupant: string | undefined;
  slotAcquiredAt: number | undefined;
}

export class MemoryGuardStorage implements GenerationGuardStorage {
  private readonly windows = new Map<string, { window: number; count: number }>();
  private readonly idempotency = new Map<string, StoredIdempotencyEntry>();
  private readonly generationOperations = new Map<string, StoredGenerationOperation>();
  private readonly generationMilestones = new Map<string, StoredGenerationMilestone[]>();
  private readonly milestoneAttempts = new Map<string, StoredMilestoneAttempt>();
  private slotOccupant: string | undefined;
  private slotAcquiredAt: number | undefined;

  transactionSync<T>(closure: () => T): T {
    const snapshot = this.snapshot();
    try {
      return closure();
    } catch (error) {
      this.restore(snapshot);
      throw error;
    }
  }

  private snapshot(): MemoryGuardSnapshot {
    return {
      windows: cloneMap(this.windows, (entry) => ({ ...entry })),
      idempotency: cloneMap(this.idempotency, (entry) => ({
        ...entry,
        response: cloneCompletionResponse(entry.response),
      })),
      generationOperations: cloneMap(this.generationOperations, (operation) => ({
        ...operation,
      })),
      generationMilestones: cloneMap(this.generationMilestones, (milestones) => (
        milestones.map((milestone) => ({ ...milestone }))
      )),
      milestoneAttempts: cloneMap(this.milestoneAttempts, (attempt) => ({
        ...attempt,
        response: cloneCompletionResponse(attempt.response),
      })),
      slotOccupant: this.slotOccupant,
      slotAcquiredAt: this.slotAcquiredAt,
    };
  }

  private restore(snapshot: MemoryGuardSnapshot): void {
    this.restoreMap(this.windows, snapshot.windows);
    this.restoreMap(this.idempotency, snapshot.idempotency);
    this.restoreMap(this.generationOperations, snapshot.generationOperations);
    this.restoreMap(this.generationMilestones, snapshot.generationMilestones);
    this.restoreMap(this.milestoneAttempts, snapshot.milestoneAttempts);
    this.slotOccupant = snapshot.slotOccupant;
    this.slotAcquiredAt = snapshot.slotAcquiredAt;
  }

  private restoreMap<K, V>(target: Map<K, V>, snapshot: ReadonlyMap<K, V>): void {
    target.clear();
    for (const [key, value] of snapshot.entries()) {
      target.set(key, value);
    }
  }

  pruneExpired(now: number, currentWindow: number): void {
    for (const [key, entry] of this.idempotency.entries()) {
      if (entry.expiresAt <= now) {
        this.idempotency.delete(key);
      }
    }
    for (const [key, entry] of this.windows.entries()) {
      if (entry.window < currentWindow - 1) {
        this.windows.delete(key);
      }
    }
    for (const [generationId, operation] of this.generationOperations.entries()) {
      if (operation.lastActivityAt + GENERATION_OPERATION_TTL_MS <= now) {
        this.deleteGenerationOperation(generationId);
        this.deleteGenerationMilestones(generationId);
        this.deleteMilestoneAttempts(generationId);
      }
    }
  }

  getWindowCount(key: string): number {
    return this.windows.get(key)?.count ?? 0;
  }

  incrementWindowCount(key: string, window: number): void {
    const existing = this.windows.get(key);
    this.windows.set(key, { window, count: (existing?.count ?? 0) + 1 });
  }

  decrementWindowCount(key: string): void {
    const existing = this.windows.get(key);
    if (!existing) {
      return;
    }
    this.windows.set(key, { window: existing.window, count: Math.max(0, existing.count - 1) });
  }

  getSlot(): StoredSlot | undefined {
    if (this.slotOccupant === undefined || this.slotAcquiredAt === undefined) {
      return undefined;
    }
    return { occupant: this.slotOccupant, acquiredAt: this.slotAcquiredAt };
  }

  // Test-only convenience accessor (not part of GuardStorage) — several
  // device-guard-do.test.ts assertions read just the occupant.
  getSlotOccupant(): string | undefined {
    return this.slotOccupant;
  }

  setSlotOccupant(occupant: string | undefined, acquiredAt?: number): void {
    this.slotOccupant = occupant;
    this.slotAcquiredAt = occupant === undefined ? undefined : acquiredAt;
  }

  getIdempotencyEntry(requestId: string): StoredIdempotencyEntry | undefined {
    return this.idempotency.get(requestId);
  }

  setIdempotencyEntry(requestId: string, entry: StoredIdempotencyEntry): void {
    this.idempotency.set(requestId, entry);
  }

  deleteIdempotencyEntry(requestId: string): void {
    this.idempotency.delete(requestId);
  }

  getGenerationOperation(generationId: string): StoredGenerationOperation | undefined {
    return this.generationOperations.get(generationId);
  }

  setGenerationOperation(operation: StoredGenerationOperation): void {
    const existing = this.generationOperations.get(operation.generationId);
    this.generationOperations.set(operation.generationId, {
      ...operation,
      authType: existing?.authType ?? operation.authType,
    });
  }

  deleteGenerationOperation(generationId: string): void {
    this.generationOperations.delete(generationId);
  }

  getGenerationMilestones(generationId: string): StoredGenerationMilestone[] {
    return [...(this.generationMilestones.get(generationId) ?? [])];
  }

  getGenerationMilestone(
    generationId: string,
    milestoneId: string,
  ): StoredGenerationMilestone | undefined {
    return this.generationMilestones
      .get(generationId)
      ?.find((milestone) => milestone.milestoneId === milestoneId);
  }

  getGenerationMilestoneByOrdinal(
    generationId: string,
    milestoneOrdinal: number,
  ): StoredGenerationMilestone | undefined {
    return this.generationMilestones
      .get(generationId)
      ?.find((milestone) => milestone.milestoneOrdinal === milestoneOrdinal);
  }

  setGenerationMilestones(
    generationId: string,
    milestones: StoredGenerationMilestone[],
  ): boolean {
    const milestoneIds = new Set<string>();
    const milestoneOrdinals = new Set<number>();

    for (const milestone of milestones) {
      if (
        milestone.generationId !== generationId
        || milestoneIds.has(milestone.milestoneId)
        || milestoneOrdinals.has(milestone.milestoneOrdinal)
      ) {
        return false;
      }
      milestoneIds.add(milestone.milestoneId);
      milestoneOrdinals.add(milestone.milestoneOrdinal);
    }

    this.generationMilestones.set(
      generationId,
      [...milestones].sort((left, right) => left.milestoneOrdinal - right.milestoneOrdinal),
    );
    return true;
  }

  deleteGenerationMilestones(generationId: string): void {
    this.generationMilestones.delete(generationId);
  }

  getMilestoneAttempt(key: MilestoneAttemptKey): StoredMilestoneAttempt | undefined {
    return this.milestoneAttempts.get(milestoneAttemptStorageKey(key));
  }

  setMilestoneAttempt(attempt: StoredMilestoneAttempt): void {
    this.milestoneAttempts.set(milestoneAttemptStorageKey(attempt), attempt);
  }

  deleteMilestoneAttempt(key: MilestoneAttemptKey): void {
    this.milestoneAttempts.delete(milestoneAttemptStorageKey(key));
  }

  deleteMilestoneAttempts(generationId: string): void {
    for (const [key, attempt] of this.milestoneAttempts.entries()) {
      if (attempt.generationId === generationId) {
        this.milestoneAttempts.delete(key);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Thin SQL adapter — the only impure, ctx.storage-touching piece.
// ---------------------------------------------------------------------------

interface WindowRow {
  count: number;
}

interface IdempotencyRow {
  hash: string;
  expires_at: number;
  in_progress: number;
  response: string | null;
}

interface SlotRow {
  occupant: string | null;
  acquired_at: number | null;
}

interface GenerationOperationRow {
  generation_id: string;
  auth_type: AuthType;
  course_id: string | null;
  planning_call_count: number;
  admitted_at: number;
  last_activity_at: number;
  sealed_at: number | null;
  manifest_hash: string | null;
  membership_digest: string | null;
  milestone_count: number | null;
  max_attempts: number | null;
}

interface GenerationMilestoneRow {
  generation_id: string;
  milestone_id: string;
  milestone_ordinal: number;
}

interface MilestoneAttemptRow {
  generation_id: string;
  milestone_id: string;
  milestone_ordinal: number;
  attempt: number;
  semantic_digest: string;
  state: StoredMilestoneAttemptState;
  request_id: string;
  response: string | null;
  created_at: number;
  updated_at: number;
}

function parseStoredCompletionResponse(value: string | null): ProxyCompletionResponse | undefined {
  return value === null ? undefined : JSON.parse(value) as ProxyCompletionResponse;
}

function serializeStoredCompletionResponse(response: ProxyCompletionResponse | undefined): string | null {
  return response === undefined ? null : JSON.stringify(response);
}

function storedGenerationMilestoneFromRow(row: GenerationMilestoneRow): StoredGenerationMilestone {
  return {
    generationId: row.generation_id,
    milestoneId: row.milestone_id,
    milestoneOrdinal: row.milestone_ordinal,
  };
}

export class SqlGuardStorage implements GenerationGuardStorage {
  private readonly sql: SqlStorage;

  constructor(private readonly durableStorage: DurableObjectStorage) {
    this.sql = durableStorage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS windows (
        key TEXT PRIMARY KEY,
        window INTEGER NOT NULL,
        count INTEGER NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS idempotency (
        request_id TEXT PRIMARY KEY,
        hash TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        in_progress INTEGER NOT NULL,
        response TEXT
      )
    `);
    // acquired_at records when the current slot was claimed so abandoned
    // occupants can be recovered after the staleness TTL.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS slot (
        id INTEGER PRIMARY KEY CHECK (id = 0),
        occupant TEXT,
        acquired_at INTEGER
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS generation_operations (
        generation_id TEXT PRIMARY KEY,
        auth_type TEXT NOT NULL CHECK (auth_type IN ('free', 'credits', 'byok')),
        course_id TEXT,
        planning_call_count INTEGER NOT NULL CHECK (planning_call_count >= 0),
        admitted_at INTEGER NOT NULL,
        last_activity_at INTEGER NOT NULL,
        sealed_at INTEGER,
        manifest_hash TEXT,
        membership_digest TEXT,
        milestone_count INTEGER,
        max_attempts INTEGER
      )
    `);
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS generation_operations_last_activity_idx
      ON generation_operations (last_activity_at)
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS generation_milestones (
        generation_id TEXT NOT NULL,
        milestone_id TEXT NOT NULL,
        milestone_ordinal INTEGER NOT NULL CHECK (milestone_ordinal >= 0),
        PRIMARY KEY (generation_id, milestone_id),
        UNIQUE (generation_id, milestone_ordinal),
        FOREIGN KEY (generation_id)
          REFERENCES generation_operations (generation_id)
          ON DELETE CASCADE
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS milestone_attempts (
        generation_id TEXT NOT NULL,
        milestone_id TEXT NOT NULL,
        milestone_ordinal INTEGER NOT NULL CHECK (milestone_ordinal >= 0),
        attempt INTEGER NOT NULL CHECK (attempt >= 0),
        semantic_digest TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('in_progress', 'completed', 'failed')),
        request_id TEXT NOT NULL,
        response TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (generation_id, milestone_id, milestone_ordinal, attempt),
        FOREIGN KEY (generation_id, milestone_id)
          REFERENCES generation_milestones (generation_id, milestone_id)
          ON DELETE CASCADE
      )
    `);
  }

  transactionSync<T>(closure: () => T): T {
    return this.durableStorage.transactionSync(closure);
  }

  pruneExpired(now: number, currentWindow: number): void {
    this.sql.exec('DELETE FROM idempotency WHERE expires_at <= ?', now);
    // Keep the current window plus one extra hour, mirroring the retired KV
    // counters' 7200s (2h) expirationTtl (current window + clock-skew slack).
    this.sql.exec('DELETE FROM windows WHERE window < ?', currentWindow - 1);
    const inactiveBefore = now - GENERATION_OPERATION_TTL_MS;
    // Explicit child cleanup preserves parity even if foreign-key enforcement
    // is unavailable; ON DELETE CASCADE remains the database-level backstop.
    this.sql.exec(
      `DELETE FROM milestone_attempts
       WHERE generation_id IN (
         SELECT generation_id FROM generation_operations WHERE last_activity_at <= ?
       )`,
      inactiveBefore,
    );
    this.sql.exec(
      `DELETE FROM generation_milestones
       WHERE generation_id IN (
         SELECT generation_id FROM generation_operations WHERE last_activity_at <= ?
       )`,
      inactiveBefore,
    );
    this.sql.exec(
      'DELETE FROM generation_operations WHERE last_activity_at <= ?',
      inactiveBefore,
    );
  }

  getWindowCount(key: string): number {
    const row = this.sql.exec<WindowRow>('SELECT count FROM windows WHERE key = ?', key).toArray()[0];
    return row?.count ?? 0;
  }

  incrementWindowCount(key: string, window: number): void {
    this.sql.exec(
      `INSERT INTO windows (key, window, count) VALUES (?, ?, 1)
       ON CONFLICT(key) DO UPDATE SET count = count + 1`,
      key,
      window,
    );
  }

  decrementWindowCount(key: string): void {
    this.sql.exec('UPDATE windows SET count = MAX(0, count - 1) WHERE key = ?', key);
  }

  getSlot(): StoredSlot | undefined {
    const row = this.sql.exec<SlotRow>('SELECT occupant, acquired_at FROM slot WHERE id = 0').toArray()[0];
    if (!row || row.occupant === null || row.acquired_at === null) {
      return undefined;
    }
    return { occupant: row.occupant, acquiredAt: row.acquired_at };
  }

  setSlotOccupant(occupant: string | undefined, acquiredAt?: number): void {
    this.sql.exec(
      `INSERT INTO slot (id, occupant, acquired_at) VALUES (0, ?, ?)
       ON CONFLICT(id) DO UPDATE SET occupant = excluded.occupant, acquired_at = excluded.acquired_at`,
      occupant ?? null,
      occupant === undefined ? null : (acquiredAt ?? null),
    );
  }

  getIdempotencyEntry(requestId: string): StoredIdempotencyEntry | undefined {
    const row = this.sql
      .exec<IdempotencyRow>('SELECT hash, expires_at, in_progress, response FROM idempotency WHERE request_id = ?', requestId)
      .toArray()[0];
    if (!row) {
      return undefined;
    }
    return {
      hash: row.hash,
      expiresAt: row.expires_at,
      inProgress: row.in_progress === 1,
      response: parseStoredCompletionResponse(row.response),
    };
  }

  setIdempotencyEntry(requestId: string, entry: StoredIdempotencyEntry): void {
    this.sql.exec(
      `INSERT INTO idempotency (request_id, hash, expires_at, in_progress, response) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(request_id) DO UPDATE SET
         hash = excluded.hash,
         expires_at = excluded.expires_at,
         in_progress = excluded.in_progress,
         response = excluded.response`,
      requestId,
      entry.hash,
      entry.expiresAt,
      entry.inProgress ? 1 : 0,
      serializeStoredCompletionResponse(entry.response),
    );
  }

  deleteIdempotencyEntry(requestId: string): void {
    this.sql.exec('DELETE FROM idempotency WHERE request_id = ?', requestId);
  }

  getGenerationOperation(generationId: string): StoredGenerationOperation | undefined {
    const row = this.sql.exec<GenerationOperationRow>(
      `SELECT
         generation_id,
         auth_type,
         course_id,
         planning_call_count,
         admitted_at,
         last_activity_at,
         sealed_at,
         manifest_hash,
         membership_digest,
         milestone_count,
         max_attempts
       FROM generation_operations
       WHERE generation_id = ?`,
      generationId,
    ).toArray()[0];
    if (row === undefined) {
      return undefined;
    }

    return {
      generationId: row.generation_id,
      authType: row.auth_type,
      courseId: row.course_id ?? undefined,
      planningCallCount: row.planning_call_count,
      admittedAt: row.admitted_at,
      lastActivityAt: row.last_activity_at,
      sealedAt: row.sealed_at ?? undefined,
      manifestHash: row.manifest_hash ?? undefined,
      membershipDigest: row.membership_digest ?? undefined,
      milestoneCount: row.milestone_count ?? undefined,
      maxAttempts: row.max_attempts ?? undefined,
    };
  }

  setGenerationOperation(operation: StoredGenerationOperation): void {
    this.sql.exec(
      `INSERT INTO generation_operations (
         generation_id,
         auth_type,
         course_id,
         planning_call_count,
         admitted_at,
         last_activity_at,
         sealed_at,
         manifest_hash,
         membership_digest,
         milestone_count,
         max_attempts
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(generation_id) DO UPDATE SET
         course_id = excluded.course_id,
         planning_call_count = excluded.planning_call_count,
         admitted_at = excluded.admitted_at,
         last_activity_at = excluded.last_activity_at,
         sealed_at = excluded.sealed_at,
         manifest_hash = excluded.manifest_hash,
         membership_digest = excluded.membership_digest,
         milestone_count = excluded.milestone_count,
         max_attempts = excluded.max_attempts`,
      operation.generationId,
      operation.authType,
      operation.courseId ?? null,
      operation.planningCallCount,
      operation.admittedAt,
      operation.lastActivityAt,
      operation.sealedAt ?? null,
      operation.manifestHash ?? null,
      operation.membershipDigest ?? null,
      operation.milestoneCount ?? null,
      operation.maxAttempts ?? null,
    );
  }

  deleteGenerationOperation(generationId: string): void {
    this.sql.exec('DELETE FROM generation_operations WHERE generation_id = ?', generationId);
  }

  getGenerationMilestones(generationId: string): StoredGenerationMilestone[] {
    return this.sql.exec<GenerationMilestoneRow>(
      `SELECT generation_id, milestone_id, milestone_ordinal
       FROM generation_milestones
       WHERE generation_id = ?
       ORDER BY milestone_ordinal`,
      generationId,
    ).toArray().map(storedGenerationMilestoneFromRow);
  }

  getGenerationMilestone(
    generationId: string,
    milestoneId: string,
  ): StoredGenerationMilestone | undefined {
    const row = this.sql.exec<GenerationMilestoneRow>(
      `SELECT generation_id, milestone_id, milestone_ordinal
       FROM generation_milestones
       WHERE generation_id = ? AND milestone_id = ?`,
      generationId,
      milestoneId,
    ).toArray()[0];
    return row === undefined ? undefined : storedGenerationMilestoneFromRow(row);
  }

  getGenerationMilestoneByOrdinal(
    generationId: string,
    milestoneOrdinal: number,
  ): StoredGenerationMilestone | undefined {
    const row = this.sql.exec<GenerationMilestoneRow>(
      `SELECT generation_id, milestone_id, milestone_ordinal
       FROM generation_milestones
       WHERE generation_id = ? AND milestone_ordinal = ?`,
      generationId,
      milestoneOrdinal,
    ).toArray()[0];
    return row === undefined ? undefined : storedGenerationMilestoneFromRow(row);
  }

  setGenerationMilestones(
    generationId: string,
    milestones: StoredGenerationMilestone[],
  ): boolean {
    const milestoneIds = new Set<string>();
    const milestoneOrdinals = new Set<number>();
    for (const milestone of milestones) {
      if (milestone.generationId !== generationId
        || milestoneIds.has(milestone.milestoneId)
        || milestoneOrdinals.has(milestone.milestoneOrdinal)) {
        return false;
      }
      milestoneIds.add(milestone.milestoneId);
      milestoneOrdinals.add(milestone.milestoneOrdinal);
    }

    this.deleteGenerationMilestones(generationId);
    if (milestones.length === 0) {
      return true;
    }

    const placeholders: string[] = [];
    const bindings: Array<string | number> = [];
    for (const milestone of milestones) {
      placeholders.push('(?, ?, ?)');
      bindings.push(
        milestone.generationId,
        milestone.milestoneId,
        milestone.milestoneOrdinal,
      );
    }
    this.sql.exec(
      `INSERT INTO generation_milestones (
         generation_id,
         milestone_id,
         milestone_ordinal
       ) VALUES ${placeholders.join(', ')}`,
      ...bindings,
    );
    return true;
  }

  deleteGenerationMilestones(generationId: string): void {
    this.sql.exec('DELETE FROM generation_milestones WHERE generation_id = ?', generationId);
  }

  getMilestoneAttempt(key: MilestoneAttemptKey): StoredMilestoneAttempt | undefined {
    const row = this.sql.exec<MilestoneAttemptRow>(
      `SELECT
         generation_id,
         milestone_id,
         milestone_ordinal,
         attempt,
         semantic_digest,
         state,
         request_id,
         response,
         created_at,
         updated_at
       FROM milestone_attempts
       WHERE generation_id = ?
         AND milestone_id = ?
         AND milestone_ordinal = ?
         AND attempt = ?`,
      key.generationId,
      key.milestoneId,
      key.milestoneOrdinal,
      key.attempt,
    ).toArray()[0];
    if (row === undefined) {
      return undefined;
    }

    return {
      generationId: row.generation_id,
      milestoneId: row.milestone_id,
      milestoneOrdinal: row.milestone_ordinal,
      attempt: row.attempt,
      semanticDigest: row.semantic_digest,
      state: row.state,
      requestId: row.request_id,
      response: parseStoredCompletionResponse(row.response),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  setMilestoneAttempt(attempt: StoredMilestoneAttempt): void {
    this.sql.exec(
      `INSERT INTO milestone_attempts (
         generation_id,
         milestone_id,
         milestone_ordinal,
         attempt,
         semantic_digest,
         state,
         request_id,
         response,
         created_at,
         updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(generation_id, milestone_id, milestone_ordinal, attempt) DO UPDATE SET
         semantic_digest = excluded.semantic_digest,
         state = excluded.state,
         request_id = excluded.request_id,
         response = excluded.response,
         created_at = excluded.created_at,
         updated_at = excluded.updated_at`,
      attempt.generationId,
      attempt.milestoneId,
      attempt.milestoneOrdinal,
      attempt.attempt,
      attempt.semanticDigest,
      attempt.state,
      attempt.requestId,
      serializeStoredCompletionResponse(attempt.response),
      attempt.createdAt,
      attempt.updatedAt,
    );
  }

  deleteMilestoneAttempt(key: MilestoneAttemptKey): void {
    this.sql.exec(
      `DELETE FROM milestone_attempts
       WHERE generation_id = ?
         AND milestone_id = ?
         AND milestone_ordinal = ?
         AND attempt = ?`,
      key.generationId,
      key.milestoneId,
      key.milestoneOrdinal,
      key.attempt,
    );
  }

  deleteMilestoneAttempts(generationId: string): void {
    this.sql.exec('DELETE FROM milestone_attempts WHERE generation_id = ?', generationId);
  }
}

// ---------------------------------------------------------------------------
// workerd only enables RPC on classes that
// `extends DurableObject` from `cloudflare:workers` — a plain class deploys
// fine but every RPC call throws at runtime ("does not support RPC").
// The module is workerd-only, so tests alias it to a stub (vitest.config.ts)
// and its type surface is declared in cloudflare-workers.d.ts.
// ---------------------------------------------------------------------------

export class DeviceGuardDO extends DurableObject {
  private readonly storage: GenerationGuardStorage;

  constructor(ctx: DurableObjectState, env: ProxyEnv) {
    super(ctx, env);
    this.storage = new SqlGuardStorage(ctx.storage);
  }

  async beginRequest(input: BeginRequestInput): Promise<BeginRequestResult> {
    return coreBeginRequest(this.storage, input);
  }

  async beginGenerationOperation(
    input: BeginGenerationOperationInput,
  ): Promise<BeginGenerationOperationResult> {
    return coreBeginGenerationOperation(this.storage, input);
  }

  async sealGenerationManifest(
    input: SealGenerationManifestInput,
  ): Promise<SealGenerationManifestResult> {
    return coreSealGenerationManifest(this.storage, input);
  }

  async completeRequest(input: CompleteRequestInput): Promise<void> {
    coreCompleteRequest(this.storage, input);
  }

  async completeGenerationOperation(input: CompleteGenerationOperationInput): Promise<void> {
    coreCompleteGenerationOperation(this.storage, input);
  }

  async checkRateLimit(input: GuardRateInput): Promise<GuardRateVerdict> {
    return coreCheckRateLimit(this.storage, input);
  }

  async recordUsage(input: GuardRateInput): Promise<void> {
    coreRecordUsage(this.storage, input);
  }

  async checkAndRecordSourceVerification(input: GuardRateInput): Promise<GuardRateVerdict> {
    return coreCheckAndRecordSourceVerification(this.storage, input);
  }
}
