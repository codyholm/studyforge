import type { KVNamespace } from '../types.js';

/**
 * Test-only fake `KVNamespace` backed by a plain `Map`.
 *
 * Unlike the wholesale `vi.mock('../rate-limit.js')` stub in handler.test.ts,
 * this drives the REAL `rate-limit.ts` get-then-put logic so its accounting and
 * (accepted, best-effort) concurrency behavior can be exercised directly. The
 * `onGet`/`onPut` hooks let a test interleave two in-flight operations to
 * demonstrate the KV get-then-put race retained by the fallback (the
 * atomic replacement is `DeviceGuardDO`.
 */
export interface FakeKVOptions {
  onGet?: (key: string) => void | Promise<void>;
  onPut?: (key: string, value: string) => void | Promise<void>;
}

export interface FakeKV extends KVNamespace {
  readonly store: Map<string, string>;
  getCount: number;
  putCount: number;
}

export function createFakeKV(options: FakeKVOptions = {}): FakeKV {
  const store = new Map<string, string>();

  const fake: FakeKV = {
    store,
    getCount: 0,
    putCount: 0,
    async get(key: string): Promise<string | null> {
      fake.getCount += 1;
      if (options.onGet) {
        await options.onGet(key);
      }
      return store.has(key) ? (store.get(key) as string) : null;
    },
    async put(key: string, value: string): Promise<void> {
      fake.putCount += 1;
      if (options.onPut) {
        await options.onPut(key, value);
      }
      store.set(key, value);
    },
    async delete(key: string): Promise<void> {
      store.delete(key);
    },
  };

  return fake;
}

/**
 * A rendezvous barrier: the first `n` callers all block until the `n`-th
 * arrives, then all proceed together. Used to force two rate-limit operations
 * to both complete their `get` before either does its `put`, deterministically
 * reproducing the accepted get-then-put under-count.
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
