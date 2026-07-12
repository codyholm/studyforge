// DeviceGuardDO is one SQLite-backed Durable Object per device,
// replacing rate-limit.ts's racy KV get-then-put counters and handler.ts's
// per-isolate idempotency/concurrency Maps with atomic, cross-isolate-correct
// accounting.
//
// Layout: pure `core*` functions operate over the narrow, synchronous
// `GuardStorage` interface so vitest can exercise gate ordering, quota math,
// and idempotency entirely with a fake storage (see __tests__/fake-device-guard.ts).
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

import type { AuthType, DurableObjectState, ProxyCompletionResponse, ProxyEnv, SqlStorage } from './types.js';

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
  bodyHash?: string;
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

// Narrow storage interface the pure core depends on. Every method is
// synchronous, matching `ctx.storage.sql.exec()`'s synchronous execution
// inside a Durable Object — so beginRequest/completeRequest run as one
// unbroken synchronous call with no intervening await, which is the actual
// mechanism that makes the accounting atomic (a concurrent RPC to the SAME
// DO instance cannot interleave mid-function). The in-memory fallback and
// the vitest fake both implement this exact interface, so all three
// (production, fallback, tests) share the identical atomicity property.
export interface GuardStorage {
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

// Sentinel for "slot held by a request with no X-Request-ID" — distinct from
// any real requestId, so it can never accidentally match one.
const NO_REQUEST_ID_SLOT_MARKER = '\u0000';

// Generation requests cap ~125s and the worker itself times out at 600s, so 10
// minutes is comfortably past every legitimate holder. A slot older than
// this is treated as abandoned (isolate death or a lost finalize)
// rather than genuinely held.
const SLOT_STALENESS_MS = 10 * 60_000;

// Server policy — worker-local, not shared with the mobile app's AI_BUDGETS.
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

export function coreCheckRateLimit(storage: GuardStorage, input: GuardRateInput): GuardRateVerdict {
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

export function coreRecordUsage(storage: GuardStorage, input: GuardRateInput): void {
  const { authType, ip, now } = input;
  const window = hourWindow(now);
  storage.pruneExpired(now, window);
  storage.incrementWindowCount(windowKey('generation', authType, window, ip), window);
}

export function coreCheckAndRecordSourceVerification(storage: GuardStorage, input: GuardRateInput): GuardRateVerdict {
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

// ---------------------------------------------------------------------------
// Pure core — the atomic /v1/complete gate.
// ---------------------------------------------------------------------------

// Gate order is slot -> idempotency -> quota, and each earlier gate
// rejects WITHOUT touching later state (no idempotency write on slot-busy, no
// quota write on an idempotency replay) — the whole check-then-commit
// sequence runs in one synchronous pass, so there is nothing to "release" on
// a rejection (contrast the old handler.ts, which had to acquire-then-release
// the slot because its three gates were separate awaited steps).
export function coreBeginRequest(storage: GuardStorage, input: BeginRequestInput): BeginRequestResult {
  const { authType, ip, now, adminBypass, requestId, bodyHash } = input;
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
      if (existing.hash !== bodyHash) {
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
export function coreCompleteRequest(storage: GuardStorage, input: CompleteRequestInput): void {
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

// ---------------------------------------------------------------------------
// In-memory GuardStorage — the no-DO-binding fallback for local Express
// dev and any test that does not wire a fake DEVICE_GUARD. One instance
// models one device's state; rate-limit.ts keeps one per deviceId, mirroring
// how a real DeviceGuardDO instance is scoped. Implements the exact same
// interface SqlGuardStorage implements, so the SAME core* functions run
// identically against either backend.
// ---------------------------------------------------------------------------

export class MemoryGuardStorage implements GuardStorage {
  private readonly windows = new Map<string, { window: number; count: number }>();
  private readonly idempotency = new Map<string, StoredIdempotencyEntry>();
  private slotOccupant: string | undefined;
  private slotAcquiredAt: number | undefined;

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

export class SqlGuardStorage implements GuardStorage {
  constructor(private readonly sql: SqlStorage) {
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
  }

  pruneExpired(now: number, currentWindow: number): void {
    this.sql.exec('DELETE FROM idempotency WHERE expires_at <= ?', now);
    // Keep the current window plus one extra hour, mirroring the retired KV
    // counters' 7200s (2h) expirationTtl (current window + clock-skew slack).
    this.sql.exec('DELETE FROM windows WHERE window < ?', currentWindow - 1);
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
      response: row.response ? (JSON.parse(row.response) as ProxyCompletionResponse) : undefined,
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
      entry.response ? JSON.stringify(entry.response) : null,
    );
  }

  deleteIdempotencyEntry(requestId: string): void {
    this.sql.exec('DELETE FROM idempotency WHERE request_id = ?', requestId);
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
  private readonly storage: GuardStorage;

  constructor(ctx: DurableObjectState, env: ProxyEnv) {
    super(ctx, env);
    this.storage = new SqlGuardStorage(ctx.storage.sql);
  }

  async beginRequest(input: BeginRequestInput): Promise<BeginRequestResult> {
    return coreBeginRequest(this.storage, input);
  }

  async completeRequest(input: CompleteRequestInput): Promise<void> {
    coreCompleteRequest(this.storage, input);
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
