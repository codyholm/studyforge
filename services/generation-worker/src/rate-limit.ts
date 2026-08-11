import type { AuthType, DurableObjectNamespace, ProxyCompletionResponse } from './types.js';
import {
  MemoryGuardStorage,
  RATE_LIMITS_PER_HOUR,
  coreBeginGenerationOperation,
  coreBeginRequest,
  coreCheckAndRecordSourceVerification,
  coreCheckRateLimit,
  coreCompleteGenerationOperation,
  coreCompleteRequest,
  coreRecordUsage,
  coreSealGenerationManifest,
  limitForAuthType,
  sourceVerificationLimitForAuthType,
  type BeginGenerationOperationInput,
  type BeginGenerationOperationResult,
  type BeginRequestResult,
  type CompleteGenerationOperationInput,
  type CompleteRequestOutcome,
  type GuardRateVerdict,
  type SealGenerationManifestInput,
  type SealGenerationManifestResult,
} from './device-guard-do.js';

// DEVICE_GUARD (a per-device Durable Object) replaces the KV-backed
// counters and per-isolate concurrency/idempotency Maps this module used to
// own. Re-exported for callers that imported the thresholds from here.
export { RATE_LIMITS_PER_HOUR, limitForAuthType, sourceVerificationLimitForAuthType };
export type {
  BeginGenerationOperationResult,
  BeginRequestResult,
  SealGenerationManifestResult,
} from './device-guard-do.js';

// ---------------------------------------------------------------------------
// In-memory fallback for local dev without a DEVICE_GUARD binding. One
// storage instance per device, mirroring how a real DeviceGuardDO instance
// is scoped; the SAME core* functions run against it as against the real DO.
// ---------------------------------------------------------------------------

const memoryDevices = new Map<string, MemoryGuardStorage>();

let deviceGuardFallbackWarned = false;

function warnDeviceGuardFallback() {
  if (!deviceGuardFallbackWarned) {
    // eslint-disable-next-line no-console
    console.warn('DEVICE_GUARD Durable Object not bound — using in-memory accounting (not suitable for production)');
    deviceGuardFallbackWarned = true;
  }
}

function memoryStorageFor(deviceId: string): MemoryGuardStorage {
  let storage = memoryDevices.get(deviceId);
  if (!storage) {
    storage = new MemoryGuardStorage();
    memoryDevices.set(deviceId, storage);
  }
  return storage;
}

// ---------------------------------------------------------------------------
// Public API — the three simple RPCs. Signatures match the retired KV-era
// functions (deviceId, authType, <binding>, ip?, now?) so handler.ts's
// non-/v1/complete call sites are unchanged.
// ---------------------------------------------------------------------------

export async function checkRateLimit(
  deviceId: string,
  authType: AuthType,
  deviceGuard: DurableObjectNamespace | undefined,
  ip?: string,
  now = Date.now(),
): Promise<GuardRateVerdict> {
  if (deviceGuard) {
    return deviceGuard.get(deviceGuard.idFromName(deviceId)).checkRateLimit({ authType, ip, now });
  }
  warnDeviceGuardFallback();
  return coreCheckRateLimit(memoryStorageFor(deviceId), { authType, ip, now });
}

export async function recordUsage(
  deviceId: string,
  authType: AuthType,
  deviceGuard: DurableObjectNamespace | undefined,
  ip?: string,
  now = Date.now(),
): Promise<void> {
  if (deviceGuard) {
    await deviceGuard.get(deviceGuard.idFromName(deviceId)).recordUsage({ authType, ip, now });
    return;
  }
  warnDeviceGuardFallback();
  coreRecordUsage(memoryStorageFor(deviceId), { authType, ip, now });
}

export async function checkSourceVerificationRateLimit(
  deviceId: string,
  authType: AuthType,
  deviceGuard: DurableObjectNamespace | undefined,
  ip?: string,
  now = Date.now(),
): Promise<GuardRateVerdict> {
  if (deviceGuard) {
    return deviceGuard.get(deviceGuard.idFromName(deviceId)).checkAndRecordSourceVerification({ authType, ip, now });
  }
  warnDeviceGuardFallback();
  return coreCheckAndRecordSourceVerification(memoryStorageFor(deviceId), { authType, ip, now });
}

// ---------------------------------------------------------------------------
// The atomic /v1/complete gate — replaces the retired checkAndRecordAttempt
// + enterActiveRequest/leaveActiveRequest + handler.ts's idempotency Map.
// ---------------------------------------------------------------------------

export interface BeginCompletionRequestParams {
  authType: AuthType;
  ip?: string;
  adminBypass: boolean;
  requestId?: string;
  bodyHash?: string;
  legacyBodyHash?: string;
  now?: number;
}

export async function beginRequest(
  deviceId: string,
  params: BeginCompletionRequestParams,
  deviceGuard: DurableObjectNamespace | undefined,
): Promise<BeginRequestResult> {
  const input = { ...params, now: params.now ?? Date.now() };
  if (deviceGuard) {
    return deviceGuard.get(deviceGuard.idFromName(deviceId)).beginRequest(input);
  }
  warnDeviceGuardFallback();
  return coreBeginRequest(memoryStorageFor(deviceId), input);
}

export interface CompleteCompletionRequestParams {
  adminBypass: boolean;
  requestId?: string;
  response?: ProxyCompletionResponse;
  // See device-guard-do.ts's CompleteRequestInput — only set (and only
  // used) for the routing-failed 'not-attempted' finalize.
  outcome?: CompleteRequestOutcome;
  authType?: AuthType;
  ip?: string;
  now?: number;
}

export async function completeRequest(
  deviceId: string,
  params: CompleteCompletionRequestParams,
  deviceGuard: DurableObjectNamespace | undefined,
): Promise<void> {
  if (deviceGuard) {
    await deviceGuard.get(deviceGuard.idFromName(deviceId)).completeRequest(params);
    return;
  }
  warnDeviceGuardFallback();
  coreCompleteRequest(memoryStorageFor(deviceId), params);
}

// ---------------------------------------------------------------------------
// Operation-aware generation RPCs. These are thin routing adapters:
// every transition remains owned by device-guard-do.ts's core functions, and
// the local fallback uses the same per-device storage as the legacy facade.
// ---------------------------------------------------------------------------

export type BeginGenerationOperationParams = Omit<BeginGenerationOperationInput, 'now'> & {
  now?: number;
};

export async function beginGenerationOperation(
  deviceId: string,
  params: BeginGenerationOperationParams,
  deviceGuard: DurableObjectNamespace | undefined,
): Promise<BeginGenerationOperationResult> {
  const input: BeginGenerationOperationInput = { ...params, now: params.now ?? Date.now() };
  if (deviceGuard) {
    return deviceGuard.get(deviceGuard.idFromName(deviceId)).beginGenerationOperation(input);
  }
  warnDeviceGuardFallback();
  return coreBeginGenerationOperation(memoryStorageFor(deviceId), input);
}

export type CompleteGenerationOperationParams = Omit<CompleteGenerationOperationInput, 'now'> & {
  now?: number;
};

export async function completeGenerationOperation(
  deviceId: string,
  params: CompleteGenerationOperationParams,
  deviceGuard: DurableObjectNamespace | undefined,
): Promise<void> {
  const input: CompleteGenerationOperationInput = { ...params, now: params.now ?? Date.now() };
  if (deviceGuard) {
    await deviceGuard.get(deviceGuard.idFromName(deviceId)).completeGenerationOperation(input);
    return;
  }
  warnDeviceGuardFallback();
  coreCompleteGenerationOperation(memoryStorageFor(deviceId), input);
}

export type SealGenerationManifestParams = Omit<SealGenerationManifestInput, 'now'> & {
  now?: number;
};

export async function sealGenerationManifest(
  deviceId: string,
  params: SealGenerationManifestParams,
  deviceGuard: DurableObjectNamespace | undefined,
): Promise<SealGenerationManifestResult> {
  const input: SealGenerationManifestInput = { ...params, now: params.now ?? Date.now() };
  if (deviceGuard) {
    return deviceGuard.get(deviceGuard.idFromName(deviceId)).sealGenerationManifest(input);
  }
  warnDeviceGuardFallback();
  return coreSealGenerationManifest(memoryStorageFor(deviceId), input);
}
