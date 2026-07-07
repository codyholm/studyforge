import type { AuthType, KVNamespace } from './types.js';

// ---------------------------------------------------------------------------
// In-memory fallback for local dev (no KV binding)
// ---------------------------------------------------------------------------

interface SlidingWindow {
  startedAt: number;
  count: number;
}

const memoryWindows = new Map<string, SlidingWindow>();
const activeRequests = new Map<string, number>();

let kvFallbackWarned = false;

function warnKVFallback() {
  if (!kvFallbackWarned) {
    // eslint-disable-next-line no-console
    console.warn('RATE_LIMIT KV namespace not bound — using in-memory rate limiting (not suitable for production)');
    kvFallbackWarned = true;
  }
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function hourWindow(now: number): number {
  return Math.floor(now / 3_600_000);
}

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

// ---------------------------------------------------------------------------
// KV-backed rate limiting
// ---------------------------------------------------------------------------

function kvKey(authType: AuthType, deviceId: string, window: number, ip?: string): string {
  if (authType === 'free' && ip) {
    return `rl:free:${deviceId}:${ip}:${window}`;
  }
  return `rl:${authType}:${deviceId}:${window}`;
}

function sourceVerificationKvKey(authType: AuthType, deviceId: string, window: number, ip?: string): string {
  if (authType === 'free' && ip) {
    return `rl:source-verify:free:${deviceId}:${ip}:${window}`;
  }
  return `rl:source-verify:${authType}:${deviceId}:${window}`;
}

async function kvCheck(
  kv: KVNamespace,
  authType: AuthType,
  deviceId: string,
  now: number,
  ip?: string,
): Promise<{ allowed: boolean; retryAfterSeconds?: number; reason?: string }> {
  const window = hourWindow(now);
  const key = kvKey(authType, deviceId, window, ip);
  const limit = limitForAuthType(authType);

  const raw = await kv.get(key);
  const count = raw ? Number(raw) : 0;

  if (count >= limit) {
    const windowStart = window * 3_600_000;
    const retryAfterSeconds = Math.max(1, Math.ceil((windowStart + 3_600_000 - now) / 1000));
    const reason = authType === 'free'
      ? 'Free generation limit reached.'
      : 'Hourly rate limit exceeded.';
    return { allowed: false, retryAfterSeconds, reason };
  }

  return { allowed: true };
}

async function kvRecord(
  kv: KVNamespace,
  authType: AuthType,
  deviceId: string,
  now: number,
  ip?: string,
): Promise<void> {
  const window = hourWindow(now);
  const key = kvKey(authType, deviceId, window, ip);

  const raw = await kv.get(key);
  const count = raw ? Number(raw) : 0;

  // TTL of 2 hours: the current window plus one extra hour for clock skew safety
  await kv.put(key, String(count + 1), { expirationTtl: 7200 });
}

// combined check-and-record for a generation ATTEMPT. Mirrors the
// source-verification helper below — a single get-then-put so the attempt is
// counted BEFORE upstream work, regardless of whether it later succeeds or
// fails. This is what closes the "failed expensive attempts are free to retry"
// gap. Uses the same window key as kvCheck/kvRecord, so the counter is shared
// with the early enforceRequestAccess check.
//
// Concurrency: still an unsynchronized get-then-put — best-effort under
// concurrent isolates (accepted interim; DeviceGuardDO is the chosen
// atomic replacement —.
async function kvCheckAndRecordGeneration(
  kv: KVNamespace,
  authType: AuthType,
  deviceId: string,
  now: number,
  ip?: string,
): Promise<{ allowed: boolean; retryAfterSeconds?: number; reason?: string }> {
  const window = hourWindow(now);
  const key = kvKey(authType, deviceId, window, ip);
  const limit = limitForAuthType(authType);

  const raw = await kv.get(key);
  const count = raw ? Number(raw) : 0;

  if (count >= limit) {
    const windowStart = window * 3_600_000;
    const retryAfterSeconds = Math.max(1, Math.ceil((windowStart + 3_600_000 - now) / 1000));
    const reason = authType === 'free'
      ? 'Free generation limit reached.'
      : 'Hourly rate limit exceeded.';
    return { allowed: false, retryAfterSeconds, reason };
  }

  // TTL of 2 hours: the current window plus one extra hour for clock skew safety
  await kv.put(key, String(count + 1), { expirationTtl: 7200 });
  return { allowed: true };
}

function memoryCheckAndRecordGeneration(
  authType: AuthType,
  deviceId: string,
  now: number,
  ip?: string,
): { allowed: boolean; retryAfterSeconds?: number; reason?: string } {
  const window = hourWindow(now);
  const key = kvKey(authType, deviceId, window, ip);
  const limit = limitForAuthType(authType);

  const existing = memoryWindows.get(key);
  const count = !existing || existing.startedAt !== window ? 0 : existing.count;

  if (count >= limit) {
    const windowStart = window * 3_600_000;
    const retryAfterSeconds = Math.max(1, Math.ceil((windowStart + 3_600_000 - now) / 1000));
    const reason = authType === 'free'
      ? 'Free generation limit reached.'
      : 'Hourly rate limit exceeded.';
    return { allowed: false, retryAfterSeconds, reason };
  }

  memoryWindows.set(key, { startedAt: window, count: count + 1 });
  return { allowed: true };
}

async function kvCheckAndRecordSourceVerification(
  kv: KVNamespace,
  authType: AuthType,
  deviceId: string,
  now: number,
  ip?: string,
): Promise<{ allowed: boolean; retryAfterSeconds?: number; reason?: string }> {
  const window = hourWindow(now);
  const key = sourceVerificationKvKey(authType, deviceId, window, ip);
  const limit = sourceVerificationLimitForAuthType(authType);

  const raw = await kv.get(key);
  const count = raw ? Number(raw) : 0;

  if (count >= limit) {
    const windowStart = window * 3_600_000;
    const retryAfterSeconds = Math.max(1, Math.ceil((windowStart + 3_600_000 - now) / 1000));
    return { allowed: false, retryAfterSeconds, reason: 'Source verification limit exceeded.' };
  }

  await kv.put(key, String(count + 1), { expirationTtl: 7200 });
  return { allowed: true };
}

// ---------------------------------------------------------------------------
// In-memory fallback (same logic, Map-based)
// ---------------------------------------------------------------------------

function memoryCheck(
  authType: AuthType,
  deviceId: string,
  now: number,
  ip?: string,
): { allowed: boolean; retryAfterSeconds?: number; reason?: string } {
  const window = hourWindow(now);
  const key = kvKey(authType, deviceId, window, ip);
  const limit = limitForAuthType(authType);

  const existing = memoryWindows.get(key);
  if (!existing || existing.startedAt !== window) {
    return { allowed: true };
  }

  if (existing.count >= limit) {
    const windowStart = window * 3_600_000;
    const retryAfterSeconds = Math.max(1, Math.ceil((windowStart + 3_600_000 - now) / 1000));
    const reason = authType === 'free'
      ? 'Free generation limit reached.'
      : 'Hourly rate limit exceeded.';
    return { allowed: false, retryAfterSeconds, reason };
  }

  return { allowed: true };
}

function memoryRecord(authType: AuthType, deviceId: string, now: number, ip?: string): void {
  const window = hourWindow(now);
  const key = kvKey(authType, deviceId, window, ip);

  const existing = memoryWindows.get(key);
  if (!existing || existing.startedAt !== window) {
    memoryWindows.set(key, { startedAt: window, count: 1 });
    return;
  }

  existing.count += 1;
  memoryWindows.set(key, existing);
}

function memoryCheckAndRecordSourceVerification(
  authType: AuthType,
  deviceId: string,
  now: number,
  ip?: string,
): { allowed: boolean; retryAfterSeconds?: number; reason?: string } {
  const window = hourWindow(now);
  const key = sourceVerificationKvKey(authType, deviceId, window, ip);
  const limit = sourceVerificationLimitForAuthType(authType);

  const existing = memoryWindows.get(key);
  const count = !existing || existing.startedAt !== window ? 0 : existing.count;

  if (count >= limit) {
    const windowStart = window * 3_600_000;
    const retryAfterSeconds = Math.max(1, Math.ceil((windowStart + 3_600_000 - now) / 1000));
    return { allowed: false, retryAfterSeconds, reason: 'Source verification limit exceeded.' };
  }

  memoryWindows.set(key, { startedAt: window, count: count + 1 });
  return { allowed: true };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function checkRateLimit(
  deviceId: string,
  authType: AuthType,
  kv: KVNamespace | undefined,
  ip?: string,
  now = Date.now(),
): Promise<{ allowed: boolean; retryAfterSeconds?: number; reason?: string }> {
  if (kv) {
    return kvCheck(kv, authType, deviceId, now, ip);
  }
  warnKVFallback();
  return memoryCheck(authType, deviceId, now, ip);
}

export async function recordUsage(
  deviceId: string,
  authType: AuthType,
  kv: KVNamespace | undefined,
  ip?: string,
  now = Date.now(),
): Promise<void> {
  if (kv) {
    return kvRecord(kv, authType, deviceId, now, ip);
  }
  warnKVFallback();
  memoryRecord(authType, deviceId, now, ip);
}

export async function checkSourceVerificationRateLimit(
  deviceId: string,
  authType: AuthType,
  kv: KVNamespace | undefined,
  ip?: string,
  now = Date.now(),
): Promise<{ allowed: boolean; retryAfterSeconds?: number; reason?: string }> {
  if (kv) {
    return kvCheckAndRecordSourceVerification(kv, authType, deviceId, now, ip);
  }
  warnKVFallback();
  return memoryCheckAndRecordSourceVerification(authType, deviceId, now, ip);
}

// throttle-and-record a generation attempt in one operation. Called
// once per /v1/complete request, up front, before upstream work — so the
// attempt is counted whether it later succeeds OR fails. Replaces the split
// "checkRateLimit (early) + recordUsage (only on success)" accounting for the
// completion path. Returns the throttle verdict; the caller 429s when blocked.
export async function checkAndRecordAttempt(
  deviceId: string,
  authType: AuthType,
  kv: KVNamespace | undefined,
  ip?: string,
  now = Date.now(),
): Promise<{ allowed: boolean; retryAfterSeconds?: number; reason?: string }> {
  if (kv) {
    return kvCheckAndRecordGeneration(kv, authType, deviceId, now, ip);
  }
  warnKVFallback();
  return memoryCheckAndRecordGeneration(authType, deviceId, now, ip);
}

// Concurrency tracking stays in-memory — it's per-isolate by design
// (best-effort guard against double-clicks, not a security boundary).

export function enterActiveRequest(deviceId: string): boolean {
  const current = activeRequests.get(deviceId) ?? 0;
  if (current >= 1) {
    return false;
  }
  activeRequests.set(deviceId, current + 1);
  return true;
}

export function leaveActiveRequest(deviceId: string) {
  const current = activeRequests.get(deviceId) ?? 0;
  if (current <= 1) {
    activeRequests.delete(deviceId);
    return;
  }
  activeRequests.set(deviceId, current - 1);
}
