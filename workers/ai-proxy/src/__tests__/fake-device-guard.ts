import type { DurableObjectId, DurableObjectNamespace, DurableObjectStub } from '../types.js';
import {
  MemoryGuardStorage,
  coreBeginGenerationOperation,
  coreBeginRequest,
  coreCheckAndRecordSourceVerification,
  coreCheckRateLimit,
  coreCompleteGenerationOperation,
  coreCompleteRequest,
  coreRecordUsage,
  coreSealGenerationManifest,
  type BeginGenerationOperationInput,
  type BeginGenerationOperationResult,
  type BeginRequestInput,
  type BeginRequestResult,
  type CompleteGenerationOperationInput,
  type CompleteRequestInput,
  type GenerationGuardStorage,
  type GuardRateInput,
  type GuardRateVerdict,
  type SealGenerationManifestInput,
  type SealGenerationManifestResult,
} from '../device-guard-do.js';

export { MemoryGuardStorage };

function stubFor(storage: GenerationGuardStorage): DurableObjectStub {
  return {
    async beginRequest(input: BeginRequestInput): Promise<BeginRequestResult> {
      return coreBeginRequest(storage, input);
    },
    async beginGenerationOperation(
      input: BeginGenerationOperationInput,
    ): Promise<BeginGenerationOperationResult> {
      return coreBeginGenerationOperation(storage, input);
    },
    async sealGenerationManifest(
      input: SealGenerationManifestInput,
    ): Promise<SealGenerationManifestResult> {
      return coreSealGenerationManifest(storage, input);
    },
    async completeRequest(input: CompleteRequestInput): Promise<void> {
      coreCompleteRequest(storage, input);
    },
    async completeGenerationOperation(input: CompleteGenerationOperationInput): Promise<void> {
      coreCompleteGenerationOperation(storage, input);
    },
    async checkRateLimit(input: GuardRateInput): Promise<GuardRateVerdict> {
      return coreCheckRateLimit(storage, input);
    },
    async recordUsage(input: GuardRateInput): Promise<void> {
      coreRecordUsage(storage, input);
    },
    async checkAndRecordSourceVerification(input: GuardRateInput): Promise<GuardRateVerdict> {
      return coreCheckAndRecordSourceVerification(storage, input);
    },
  };
}

/**
 * Test-only fake `DurableObjectNamespace` backed by per-device
 * `MemoryGuardStorage`. Unlike a wholesale `vi.mock('../rate-limit.js')`
 * stub, this drives the REAL device-guard-do.ts core logic through its
 * public RPC surface, so gate ordering, quota atomicity, and idempotency are
 * exercised end to end exactly as the real DO would run them.
 */
export function createFakeDeviceGuard(): DurableObjectNamespace {
  const devices = new Map<string, GenerationGuardStorage>();

  return {
    idFromName(name: string): DurableObjectId {
      return { toString: () => name };
    },
    get(id: DurableObjectId): DurableObjectStub {
      const name = id.toString();
      let storage = devices.get(name);
      if (!storage) {
        storage = new MemoryGuardStorage();
        devices.set(name, storage);
      }
      return stubFor(storage);
    },
  };
}

/**
 * Request-finalization regression: wraps a fake `DurableObjectNamespace` so
 * `completeRequest` calls for one specific device reject (simulating a
 * transient DeviceGuardDO RPC failure) the first `failTimes` calls before
 * falling through to the real stub. Drives handler.ts's completeRequestOnce
 * resilience tests: a lost/flaky finalize must never corrupt the
 * client-visible outcome of an otherwise-successful generation.
 */
export function withFailingCompleteRequest(
  namespace: DurableObjectNamespace,
  options: { deviceId: string; failTimes: number },
): DurableObjectNamespace {
  let attempts = 0;

  return {
    idFromName(name: string): DurableObjectId {
      return namespace.idFromName(name);
    },
    get(id: DurableObjectId): DurableObjectStub {
      const stub = namespace.get(id);
      if (id.toString() !== options.deviceId) {
        return stub;
      }
      return {
        ...stub,
        async completeRequest(input) {
          attempts += 1;
          if (attempts <= options.failTimes) {
            throw new Error(`simulated completeRequest RPC failure #${attempts}`);
          }
          return stub.completeRequest(input);
        },
      };
    },
  };
}

/**
 * A rendezvous barrier: the first `n` callers all block until the `n`-th
 * arrives, then all proceed together. Used to force two concurrent guard
 * calls to genuinely race at the scheduling level, proving the DO's single
 * synchronous pass does NOT under-count (unlike the retired KV get-then-put
 * race it replaces — see the old fake-kv.ts, now removed).
 */
export function createBarrier(n: number): { wait: () => Promise<void> } {
  let count = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  return {
    async wait() {
      count += 1;
      if (count >= n) {
        release();
      }
      await gate;
    },
  };
}
