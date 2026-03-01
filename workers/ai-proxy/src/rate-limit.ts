import type { AuthType } from './types.js';

interface SlidingWindow {
  startedAt: number;
  count: number;
}

const windows = new Map<string, SlidingWindow>();
const freeWindows = new Map<string, SlidingWindow>();
const activeRequests = new Map<string, number>();

function keyFor(deviceId: string, authType: AuthType) {
  return `${authType}:${deviceId}`;
}

export function checkRateLimit(deviceId: string, authType: AuthType, now = Date.now()): {
  allowed: boolean;
  retryAfterSeconds?: number;
  reason?: string;
} {
  if (authType === 'free') {
    const freeWindowMs = 60 * 60 * 1000;
    const existing = freeWindows.get(deviceId);
    if (existing && now - existing.startedAt < freeWindowMs) {
      if (existing.count >= 1) {
        const retryAfterSeconds = Math.max(1, Math.ceil((freeWindowMs - (now - existing.startedAt)) / 1000));
        return { allowed: false, retryAfterSeconds, reason: 'Free generation limit reached.' };
      }
    }
    return { allowed: true };
  }

  const key = keyFor(deviceId, authType);
  const limit = authType === 'credits' ? 10 : 30;
  const windowSizeMs = 60 * 60 * 1000;

  const existing = windows.get(key);
  if (!existing || now - existing.startedAt >= windowSizeMs) {
    windows.set(key, { startedAt: now, count: 0 });
    return { allowed: true };
  }

  if (existing.count >= limit) {
    const retryAfterSeconds = Math.max(1, Math.ceil((windowSizeMs - (now - existing.startedAt)) / 1000));
    return {
      allowed: false,
      retryAfterSeconds,
      reason: 'Hourly rate limit exceeded.',
    };
  }

  return { allowed: true };
}

export function recordUsage(deviceId: string, authType: AuthType, now = Date.now()) {
  if (authType === 'free') {
    const freeWindowMs = 60 * 60 * 1000;
    const existing = freeWindows.get(deviceId);
    if (!existing || now - existing.startedAt >= freeWindowMs) {
      freeWindows.set(deviceId, { startedAt: now, count: 1 });
    } else {
      existing.count += 1;
      freeWindows.set(deviceId, existing);
    }
    return;
  }

  const key = keyFor(deviceId, authType);
  const existing = windows.get(key);
  if (!existing || now - existing.startedAt >= 60 * 60 * 1000) {
    windows.set(key, { startedAt: now, count: 1 });
    return;
  }

  existing.count += 1;
  windows.set(key, existing);
}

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
