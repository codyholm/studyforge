/**
 * Handler integration tests — idempotency, quota, and attempt accounting.
 *
 * Split from handler.test.ts (the handler-test split): idempotency replay, the
 * Gate-ordering regressions, attempt accounting,
 * and local-routing-failure non-charging (the attempt-accounting contract). These
 * drive the REAL beginRequest/completeRequest gate (via
 * useRealAccountingGate + a fresh fake DEVICE_GUARD) rather than the
 * file's wholesale rate-limit.js mock. The transport layer is mocked to
 * isolate handler logic.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleProxyRequest } from '../handler.js';
import { VercelAITransport } from '../transports/vercel-ai.js';
import * as rateLimit from '../rate-limit.js';
import * as dnsResolve from '../dns-resolve.js';
import * as providers from '../providers.js';
import type { ProxyEnv } from '../types.js';
import { createFakeDeviceGuard, withFailingCompleteRequest } from './fake-device-guard.js';
import { createRequest, defaultEnv } from './handler-test-utils.js';


// A re-armable rendezvous used to deterministically park a completion inside
// the transport (after it has claimed the idempotency key, before it resolves)
// so a second concurrent request can observe the in-progress (202) replay path.
const { hang } = vi.hoisted(() => {
  const hang = {
    reached: () => {},
    reachedPromise: Promise.resolve<void>(undefined),
    gate: Promise.resolve<void>(undefined),
    release: () => {},
    arm() {
      hang.reachedPromise = new Promise<void>((resolve) => { hang.reached = resolve; });
      hang.gate = new Promise<void>((resolve) => { hang.release = resolve; });
    },
  };
  return { hang };
});

const generationAccounting = vi.hoisted(() => ({
  begin: vi.fn(),
  complete: vi.fn(),
  seal: vi.fn(),
}));
const EXECUTION_EPOCH = 1_700_000_000_123;

// Mock transports and rate limiting
vi.mock('../transports/vercel-ai.js', () => ({
  VercelAITransport: class {
    name = 'vercel-ai';
    async complete(request: { providerId: string; modelId: string }) {
      if (request.modelId === 'hang-until-released') {
        // Signal that the idempotency key is already claimed and we are parked
        // upstream, then block until the test releases us.
        hang.reached();
        await hang.gate;
        return {
          content: 'released response',
          usage: { inputTokens: 1, outputTokens: 1 },
          finishReason: 'stop',
          stepCount: 1,
          toolCallCount: 0,
        };
      }

      if (request.modelId === 'throw-synthetic-search') {
        const error = new Error('Synthetic search failed with HTTP 401');
        error.name = 'WebSearchError';
        Object.assign(error, {
          status: 401,
          responseBodySnippet: '{"error":"bad key","token":"[redacted]"}',
        });
        throw error;
      }

      if (request.providerId === 'synthetic') {
        return {
          content: 'synthetic response',
          usage: { inputTokens: 10, outputTokens: 20 },
          finishReason: 'stop',
          sources: [{
            url: 'https://example.test/search-result',
            title: 'Synthetic private source title',
            snippet: 'Synthetic private source snippet',
          }],
          search: {
            provider: 'synthetic',
            queryCount: 1,
            resultCount: 1,
            durationMs: 33,
          },
          stepCount: 1,
          toolCallCount: 0,
        };
      }

      return {
        content: 'mock response',
        usage: { inputTokens: 10, outputTokens: 20 },
        finishReason: 'stop',
        stepCount: 1,
        toolCallCount: 0,
      };
    }
    async *stream() {
      yield { done: false, delta: 'hello' };
      yield {
        done: true,
        delta: '',
        usage: { inputTokens: 5, outputTokens: 10 },
        finishReason: 'stop',
        stepCount: 1,
        toolCallCount: 0,
      };
    }
    async generateStructured(request: { modelId: string }, schema: { parse(value: unknown): unknown }) {
      if (request.modelId === 'throw-length-exhaustion') {
        const error = new Error('No object generated after reaching the output limit');
        error.name = 'AI_NoObjectGeneratedError';
        Object.assign(error, {
          finishReason: 'length',
          usage: {
            inputTokens: 123,
            outputTokens: 32_000,
            outputTokenDetails: { reasoningTokens: 456 },
          },
          text: 'PRIVATE_PARTIAL_OUTPUT_MUST_NOT_CROSS_THE_WIRE',
        });
        throw error;
      }
      if (request.modelId === 'throw-structured') {
        const error = new Error('upstream timed out');
        error.name = 'AI_APICallError';
        Object.assign(error, {
          statusCode: 504,
          code: 'gateway_timeout',
          isRetryable: true,
          url: 'https://api.synthetic.new/openai/v1/chat/completions?prompt=Generate%20secret%20prompt',
          responseHeaders: {
            'cf-ray': 'test-ray-123-SEA',
            'content-type': 'application/json',
            server: 'cloudflare',
            authorization: 'Bearer should-not-log',
            'set-cookie': 'session=should-not-log',
          },
          responseBody: JSON.stringify({
            error: 'provider timeout',
            prompt: 'Generate secret prompt',
            sourceTitle: 'Private source title',
            sourceText: 'Private source text',
          }),
        });
        throw error;
      }

      if (request.modelId === 'throw-hostile-upstream') {
        // Simulates an error whose message embeds a long fake-secret-bearing
        // upstream body (the before the error-handling hardening FetchTransport leak vector). The secret
        // sits far beyond the 300-char message bound and inside a redacted body.
        const secret = 'sk-live-HOSTILE-SECRET-doNotLog-9f8e7d6c5b4a';
        const longFiller = 'x'.repeat(600);
        const error = new Error(`Upstream provider error: ${longFiller} ${secret}`);
        error.name = 'AI_APICallError';
        Object.assign(error, {
          statusCode: 500,
          responseBody: JSON.stringify({
            error: 'boom',
            apiKey: secret,
            prompt: 'the full user prompt and private source material',
          }),
        });
        throw error;
      }

      if (request.modelId === 'throw-hostile-upstream-in-bound') {
        // Same threat model as `throw-hostile-upstream`, but the sentinel secret
        // sits well WITHIN the 300-char `errorMessage` bound instead of past it —
        // the exact gap `throw-hostile-upstream` cannot exercise, since truncation
        // there hides the secret by accident (it's placed past the cutoff) rather
        // than by any actual redaction. All classification fields are populated so
        // a Sentry-emission test can assert the full allowlisted key set is sent.
        const secret = 'sk-live-IN-BOUND-SECRET-doNotLog-9f8e7d6c5b4a';
        const error = new Error(`Upstream provider error: ${secret}`);
        error.name = 'AI_APICallError';
        Object.assign(error, {
          statusCode: 500,
          code: 'invalid_request',
          type: 'invalid_request_error',
          isRetryable: false,
          url: 'https://api.synthetic.new/openai/v1/chat/completions',
          responseBody: JSON.stringify({ error: 'boom' }),
        });
        throw error;
      }

      if (request.modelId === 'throw-retry-error') {
        const lastError = new Error('final attempt failed');
        lastError.name = 'AI_APICallError';
        Object.assign(lastError, {
          statusCode: 529,
          code: 'overloaded_error',
          responseBody: JSON.stringify({ error: 'overloaded', prompt: 'nested secret prompt' }),
        });
        const error = new Error('Failed after 3 attempts');
        error.name = 'AI_RetryError';
        Object.assign(error, {
          reason: 'maxRetriesExceeded',
          errors: [lastError, lastError, lastError],
          lastError,
        });
        throw error;
      }

      if (request.modelId === 'throw-no-object') {
        const error = new Error('No object generated: response did not match schema');
        error.name = 'AI_NoObjectGeneratedError';
        Object.assign(error, {
          text: 'PRIVATE MODEL OUTPUT DERIVED FROM SOURCE MATERIAL '.repeat(10),
        });
        throw error;
      }

      if (request.modelId === 'malformed-model-sources') {
        const parsed = schema.parse({
          schemaVersion: '1.0',
          meta: {
            id: 'test-1',
            title: 'Worker Structured Course',
            description: 'A generated course.',
            icon: '📚',
            courseType: 'full-course',
            difficulty: 'beginner',
            tags: [],
            createdAt: '2026-05-08T00:00:00.000Z',
            generatedBy: 'ai',
          },
          competencies: [{ id: 'general', name: 'General', color: '#3b82f6' }],
          tabs: [{
            id: 'main',
            label: 'Main',
            icon: '📖',
            sections: [{
              type: 'overview',
              title: 'Overview',
              data: { keyPoints: ['Useful point'] },
            }],
          }],
          flashcards: { groups: [] },
          quiz: { questions: [] },
          sources: [{ title: '', url: 42, reliability: 'invented' }],
        });

        return {
          content: JSON.stringify(parsed),
          usage: { inputTokens: 10, outputTokens: 20 },
          finishReason: 'stop',
          stepCount: 1,
          toolCallCount: 0,
        };
      }

      return {
        content: '{"test": true}',
        usage: { inputTokens: 10, outputTokens: 20 },
        finishReason: 'stop',
        stepCount: 1,
        toolCallCount: 0,
      };
    }
  },
}));

vi.mock('../transports/fetch.js', () => ({
  FetchTransport: class {
    name = 'fetch';
    async complete() {
      return {
        content: 'fetch response',
        usage: { inputTokens: 10, outputTokens: 20 },
        finishReason: 'stop',
        stepCount: 1,
        toolCallCount: 0,
      };
    }
    async *stream() {
      yield { done: true, delta: '' };
    }
  },
}));

vi.mock('../rate-limit.js', () => ({
  checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
  checkSourceVerificationRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
  // the atomic /v1/complete gate (DeviceGuardDO beginRequest/
  // completeRequest RPC pair). Default 'ok' so most tests never think about
  // accounting; tests that exercise gate behavior (idempotency replay,
  // concurrency, quota) override these per-test — see useRealAccountingGate.
  beginRequest: vi.fn().mockResolvedValue({ kind: 'ok' }),
  completeRequest: vi.fn().mockResolvedValue(undefined),
  beginGenerationOperation: generationAccounting.begin,
  completeGenerationOperation: generationAccounting.complete,
  sealGenerationManifest: generationAccounting.seal,
  recordUsage: vi.fn(),
}));

// the DNS-over-HTTPS resolver is mocked so tests never make real DoH
// requests and so existing globalThis.fetch call-count assertions stay stable.
// Default resolves to no addresses (allow); individual tests override per call.
vi.mock('../dns-resolve.js', () => ({
  resolveHostIps: vi.fn(),
}));

vi.mock('../providers.js', () => {
  // Mirrors providers.ts's real KNOWN_PROVIDER_IDS. This file fully mocks
  // ../providers.js, so nothing pins this literal to the real export the way
  // providers.test.ts pins the actual array — if providers.ts's KNOWN_PROVIDER_IDS
  // ever changes, this literal must be updated too.
  const knownProviderIds = ['synthetic', 'anthropic', 'google', 'openai'];
  return {
    resolveProviderRoute: vi.fn((providerId: string) => ({
      providerId,
      baseURL: 'https://api.anthropic.com',
      apiKey: 'test-key',
    })),
    KNOWN_PROVIDER_IDS: knownProviderIds,
    isKnownProviderId: (value: unknown) =>
      typeof value === 'string' && knownProviderIds.includes(value),
  };
});

/**
 * `../rate-limit.js` is mocked wholesale for the file (see top-level
 * vi.mock) so the vast majority of tests never think about accounting state.
 * Tests that need to exercise REAL gate behavior (idempotency replay,
 * concurrency, quota) call this to make beginRequest/completeRequest forward
 * to the REAL rate-limit.ts implementation, then pass the returned env (with
 * a fresh, test-scoped fake DEVICE_GUARD) to handleProxyRequest. The fake
 * guard is created fresh per call, so there is no cross-test state leakage —
 * unlike the shared 'test-device' id, which would otherwise pollute a
 * module-level in-memory fallback across tests.
 */
async function useRealAccountingGate(envOverrides: Partial<ProxyEnv> = {}): Promise<ProxyEnv> {
  const actual = await vi.importActual<typeof import('../rate-limit.js')>('../rate-limit.js');
  vi.mocked(rateLimit.beginRequest).mockImplementation(actual.beginRequest);
  vi.mocked(rateLimit.completeRequest).mockImplementation(actual.completeRequest);
  return { ...defaultEnv, ...envOverrides, DEVICE_GUARD: createFakeDeviceGuard() };
}

async function useRealGenerationAccountingGate(
  envOverrides: Partial<ProxyEnv> = {},
): Promise<ProxyEnv> {
  const actual = await vi.importActual<typeof import('../rate-limit.js')>('../rate-limit.js');
  vi.mocked(rateLimit.beginGenerationOperation).mockImplementation(actual.beginGenerationOperation);
  vi.mocked(rateLimit.completeGenerationOperation).mockImplementation(actual.completeGenerationOperation);
  generationAccounting.seal.mockImplementation(actual.sealGenerationManifest);
  return { ...defaultEnv, ...envOverrides, DEVICE_GUARD: createFakeDeviceGuard() };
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

const ACCOUNTING_PRIVATE_SENTINELS = [
  'PRIVATE_ACCOUNTING_ERROR_MESSAGE',
  'https://private.example.test/completions',
  'PRIVATE_ACCOUNTING_RESPONSE_HEADER',
  'PRIVATE_ACCOUNTING_RESPONSE_BODY',
  'private-accounting-device-id',
] as const;

function hostileAccountingError(): Error {
  const error = new Error(ACCOUNTING_PRIVATE_SENTINELS[0]);
  error.name = 'AI_APICallError';
  Object.assign(error, {
    statusCode: 500,
    code: 'PRIVATE_ACCOUNTING_CODE',
    type: 'PRIVATE_ACCOUNTING_TYPE',
    url: ACCOUNTING_PRIVATE_SENTINELS[1],
    responseHeaders: {
      authorization: ACCOUNTING_PRIVATE_SENTINELS[2],
    },
    responseBody: ACCOUNTING_PRIVATE_SENTINELS[3],
    deviceId: ACCOUNTING_PRIVATE_SENTINELS[4],
  });
  return error;
}

function expectAccountingLogIsContentFree(payload: unknown): void {
  const serialized = JSON.stringify(payload);
  for (const sentinel of ACCOUNTING_PRIVATE_SENTINELS) {
    expect(serialized).not.toContain(sentinel);
  }
  expect(serialized).not.toContain('PRIVATE_ACCOUNTING_CODE');
  expect(serialized).not.toContain('PRIVATE_ACCOUNTING_TYPE');
}

describe('handleProxyRequest', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.mocked(rateLimit.checkRateLimit).mockResolvedValue({ allowed: true });
    vi.mocked(rateLimit.checkSourceVerificationRateLimit).mockResolvedValue({ allowed: true });
    // clearAllMocks() clears call history but NOT a mockImplementation set by
    // a previous test (e.g. useRealAccountingGate) — reassert the canned
    // default every test so real-gate overrides never leak across tests.
    vi.mocked(rateLimit.beginRequest).mockResolvedValue({ kind: 'ok' });
    vi.mocked(rateLimit.completeRequest).mockResolvedValue(undefined);
    generationAccounting.begin.mockReset().mockResolvedValue({
      kind: 'execute',
      executionEpoch: EXECUTION_EPOCH,
    });
    generationAccounting.complete.mockReset().mockResolvedValue(undefined);
    generationAccounting.seal.mockReset().mockResolvedValue({ kind: 'sealed' });
    vi.mocked(dnsResolve.resolveHostIps).mockResolvedValue([]);
  });

  describe('generation manifest seal route', () => {
    const requestId = 'request:seal-1';
    const manifestHash = 'a'.repeat(64);
    const orderedMilestoneIds = [
      'outline',
      'study-1',
      'study-2',
      'study-3',
      'finalize',
    ];

    function validSealBody() {
      return {
        generationId: 'generation.seal-1',
        requestId,
        manifestHash,
        milestoneIds: [...orderedMilestoneIds],
        milestoneCount: orderedMilestoneIds.length,
        maxAttempts: 2,
      };
    }

    function expectNoAdmissionOrProviderWork() {
      expect(rateLimit.checkRateLimit).not.toHaveBeenCalled();
      expect(rateLimit.beginRequest).not.toHaveBeenCalled();
      expect(rateLimit.completeRequest).not.toHaveBeenCalled();
      expect(generationAccounting.begin).not.toHaveBeenCalled();
      expect(generationAccounting.complete).not.toHaveBeenCalled();
      expect(providers.resolveProviderRoute).not.toHaveBeenCalled();
    }

    const accessBoundaryCases: Array<{
      label: string;
      headers: Record<string, string>;
      env: ProxyEnv;
      status: number;
      responseBody: Record<string, string>;
    }> = [
      {
        label: 'app authentication',
        headers: { Authorization: 'Bearer wrong-secret' },
        env: { ...defaultEnv, APP_SECRET: 'app-secret' },
        status: 401,
        responseBody: { error: 'Unauthorized' },
      },
      {
        label: 'device identity',
        headers: { 'X-Device-ID': '' },
        env: defaultEnv,
        status: 400,
        responseBody: { error: 'Missing X-Device-ID header' },
      },
      {
        label: 'auth tier',
        headers: { 'X-Auth-Type': 'invalid' },
        env: defaultEnv,
        status: 400,
        responseBody: { error: 'Invalid or missing X-Auth-Type header' },
      },
    ];

    it.each(accessBoundaryCases)('checks $label before parsing or DeviceGuard', async ({
      headers,
      env,
      status,
      responseBody,
    }) => {
      const req = createRequest({
        path: '/v1/generation/seal',
        headers,
        body: { malformed: true },
      });

      const res = await handleProxyRequest(req, env);

      expect(res.status).toBe(status);
      await expect(res.json()).resolves.toEqual(responseBody);
      expectNoAdmissionOrProviderWork();
      expect(generationAccounting.seal).not.toHaveBeenCalled();
    });

    it.each([
      {
        label: 'an extra key',
        body: { ...validSealBody(), unexpected: true },
      },
      {
        label: 'duplicate milestone IDs',
        body: {
          ...validSealBody(),
          milestoneIds: ['outline', 'study-1', 'study-1', 'finalize'],
          milestoneCount: 4,
        },
      },
      {
        label: 'a truncated manifest hash',
        body: { ...validSealBody(), manifestHash: 'not-a-full-digest' },
      },
      {
        label: 'a noncanonical milestone count',
        body: { ...validSealBody(), milestoneCount: '05' },
      },
    ])('rejects $label without DeviceGuard or provider work', async ({ body }) => {
      const req = createRequest({
        path: '/v1/generation/seal',
        headers: {
          Authorization: 'Bearer app-secret',
          'X-Request-ID': requestId,
        },
        body,
      });

      const res = await handleProxyRequest(req, { ...defaultEnv, APP_SECRET: 'app-secret' });

      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toEqual({ error: 'Malformed generation seal payload' });
      expectNoAdmissionOrProviderWork();
      expect(generationAccounting.seal).not.toHaveBeenCalled();
    });

    it('rejects an oversized closed seal body before DeviceGuard or provider work', async () => {
      const body = {
        ...validSealBody(),
        milestoneIds: ['outline', 'x'.repeat(128 * 1024), 'finalize'],
        milestoneCount: 3,
      };
      const req = createRequest({
        path: '/v1/generation/seal',
        headers: {
          Authorization: 'Bearer app-secret',
          'X-Request-ID': requestId,
        },
        body,
      });

      const res = await handleProxyRequest(req, { ...defaultEnv, APP_SECRET: 'app-secret' });

      expect(res.status).toBe(413);
      await expect(res.json()).resolves.toEqual({ error: 'Generation seal body too large' });
      expectNoAdmissionOrProviderWork();
      expect(generationAccounting.seal).not.toHaveBeenCalled();
    });

    it('rejects header/body request identity disagreement before DeviceGuard', async () => {
      const req = createRequest({
        path: '/v1/generation/seal',
        headers: {
          Authorization: 'Bearer app-secret',
          'X-Request-ID': 'request:different-header',
        },
        body: validSealBody(),
      });

      const res = await handleProxyRequest(req, { ...defaultEnv, APP_SECRET: 'app-secret' });

      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toEqual({
        error: 'X-Request-ID must match body.requestId',
      });
      expectNoAdmissionOrProviderWork();
      expect(generationAccounting.seal).not.toHaveBeenCalled();
    });

    it.each([
      {
        label: 'new seal',
        guardResult: { kind: 'sealed' },
        status: 200,
        responseBody: { status: 'sealed' },
      },
      {
        label: 'idempotent seal replay',
        guardResult: { kind: 'replay' },
        status: 200,
        responseBody: { status: 'replay' },
      },
      {
        label: 'immutable seal conflict',
        guardResult: { kind: 'conflict' },
        status: 409,
        responseBody: { error: 'Generation manifest conflict' },
      },
    ])('maps $label without touching a provider', async ({
      guardResult,
      status,
      responseBody,
    }) => {
      const body = validSealBody();
      const serializedBody = JSON.stringify(body);
      generationAccounting.seal.mockResolvedValueOnce(guardResult);
      const req = createRequest({
        path: '/v1/generation/seal',
        headers: {
          Authorization: 'Bearer app-secret',
          'X-Request-ID': requestId,
        },
        body,
      });

      const res = await handleProxyRequest(req, { ...defaultEnv, APP_SECRET: 'app-secret' });

      expect(res.status).toBe(status);
      await expect(res.json()).resolves.toEqual(responseBody);
      expect(generationAccounting.seal).toHaveBeenCalledWith(
        'test-device',
        {
          generationId: body.generationId,
          requestId,
          bodyHash: await versionedSha256(serializedBody),
          legacyBodyHash: legacyDjb2Hash(serializedBody),
          manifestHash,
          milestoneIds: orderedMilestoneIds,
          milestoneCount: orderedMilestoneIds.length,
          maxAttempts: 2,
          now: expect.any(Number),
        },
        undefined,
      );
      expectNoAdmissionOrProviderWork();
    });

    it('retains only allowlisted accounting fields when sealing fails', async () => {
      const rawDeviceId = ACCOUNTING_PRIVATE_SENTINELS[4];
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      generationAccounting.seal.mockRejectedValueOnce(hostileAccountingError());
      const req = createRequest({
        path: '/v1/generation/seal',
        headers: {
          Authorization: 'Bearer app-secret',
          'X-Device-ID': rawDeviceId,
          'X-Request-ID': requestId,
        },
        body: validSealBody(),
      });

      const res = await handleProxyRequest(req, { ...defaultEnv, APP_SECRET: 'app-secret' });

      expect(res.status).toBe(500);
      await expect(res.json()).resolves.toEqual({
        error: 'Generation manifest accounting failed',
      });
      const sealErrorCalls = errorSpy.mock.calls.filter(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'generation_seal_accounting_error',
      );
      expect(sealErrorCalls).toHaveLength(1);
      expect(sealErrorCalls[0][0]).toMatchObject({
        event: 'generation_seal_accounting_error',
        requestId,
        failureKind: 'sdk-api-call-error',
      });
      expect(Object.keys(sealErrorCalls[0][0] as Record<string, unknown>).sort()).toEqual([
        'event',
        'failureKind',
        'requestId',
      ]);
      expectAccountingLogIsContentFree(sealErrorCalls[0][0]);
      expect(providers.resolveProviderRoute).not.toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------
  // Idempotency replay — first-ever coverage. These PIN the CURRENT
  // per-isolate replay behavior so the attempt-accounting rework around the
  // try/catch cannot silently regress it.
  // -----------------------------------------------------------------------
  // these drive the REAL beginRequest/completeRequest gate (via
  // useRealAccountingGate + a fresh fake DEVICE_GUARD) rather than the
  // file's wholesale rate-limit.js mock — the whole point is to observe
  // genuine sequential state across two real handleProxyRequest calls,
  // which device-guard-do.test.ts's unit-level coverage cannot substitute
  // for at the handler-integration layer.
  describe('idempotency replay', () => {
    it('caches and exactly replays policy-2 output-length exhaustion', async () => {
      const env = await useRealGenerationAccountingGate();
      const requestId = 'idem-length-exhaustion';
      const generationId = 'generation.length-exhaustion-replay';
      const manifestHash = 'a'.repeat(64);
      const milestoneId = 'milestone:length-exhaustion';
      const milestoneIds = ['outline', milestoneId, 'finalize'];
      const planningRequestId = `${requestId}:planning`;
      const planning = await handleProxyRequest(createRequest({
        headers: { 'X-Request-ID': planningRequestId },
        body: {
          stage: 'analysis',
          policyRevision: 2,
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          request: { messages: [{ role: 'user', content: 'Plan the generation.' }] },
          operation: {
            phase: 'planning' as const,
            generationId,
            requestId: planningRequestId,
            planningOrdinal: 0,
            attempt: 0,
            maxAttempts: 2,
          },
        },
      }), env);
      expect(planning.status).toBe(200);
      const seal = await handleProxyRequest(createRequest({
        path: '/v1/generation/seal',
        headers: {
          Authorization: 'Bearer app-secret',
          'X-Request-ID': `${requestId}:seal`,
        },
        body: {
          generationId,
          requestId: `${requestId}:seal`,
          manifestHash,
          milestoneIds,
          milestoneCount: milestoneIds.length,
          maxAttempts: 3,
        },
      }), { ...env, APP_SECRET: 'app-secret' });
      expect(seal.status).toBe(200);
      const transportSpy = vi.spyOn(VercelAITransport.prototype, 'generateStructured');
      const requestOptions = {
        headers: { 'X-Request-ID': requestId },
        body: {
          stage: 'generation',
          policyRevision: 2,
          providerId: 'anthropic',
          modelId: 'throw-length-exhaustion',
          request: {
            messages: [{ role: 'user', content: 'PRIVATE_PROMPT_MUST_NOT_CROSS_THE_WIRE' }],
            maxTokens: 32_000,
          },
          structuredOutput: {
            kind: 'generation-section-draft',
            version: 2,
            sectionType: 'overview',
          },
          operation: {
            phase: 'milestone' as const,
            generationId,
            requestId,
            manifestHash,
            milestoneId,
            milestoneOrdinal: 1,
            milestoneCount: milestoneIds.length,
            attempt: 0,
            maxAttempts: 3,
          },
        },
      };

      const first = await handleProxyRequest(createRequest(requestOptions), env);
      const firstBody = await first.json();
      const replay = await handleProxyRequest(createRequest(requestOptions), env);
      const replayBody = await replay.json();

      expect(first.status).toBe(200);
      expect(replay.status).toBe(200);
      expect(replayBody).toEqual(firstBody);
      expect(firstBody).toEqual({
        content: '',
        usage: { inputTokens: 123, outputTokens: 32_000, reasoningTokens: 456 },
        finishReason: 'length',
        failureKind: 'output-length-exhaustion',
      });
      expect(JSON.stringify(firstBody)).not.toContain('PRIVATE_');
      expect(transportSpy).toHaveBeenCalledTimes(1);
      expect(rateLimit.beginGenerationOperation).toHaveBeenCalledTimes(3);
      expect(rateLimit.beginRequest).not.toHaveBeenCalled();
    });
    function completionBody(modelId = 'claude-sonnet') {
      return {
        providerId: 'anthropic',
        modelId,
        request: { messages: [{ role: 'user', content: 'Hello' }] },
      };
    }

    it('replays a completed request (200) for a repeated request id + identical body', async () => {
      const env = await useRealAccountingGate();
      const headers = { 'X-Request-ID': 'idem-cached-200' };
      const body = completionBody();

      const first = await handleProxyRequest(createRequest({ headers, body }), env);
      expect(first.status).toBe(200);

      const second = await handleProxyRequest(createRequest({ headers, body }), env);
      expect(second.status).toBe(200);
      const secondBody = await second.json() as Record<string, unknown>;
      expect(secondBody.content).toBe('mock response');
    });

    it('returns 409 for a repeated request id with a different body', async () => {
      const env = await useRealAccountingGate();
      const headers = { 'X-Request-ID': 'idem-conflict-409' };

      const first = await handleProxyRequest(
        createRequest({ headers, body: completionBody() }),
        env,
      );
      expect(first.status).toBe(200);

      const second = await handleProxyRequest(
        createRequest({
          headers,
          body: {
            providerId: 'anthropic',
            modelId: 'claude-sonnet',
            request: { messages: [{ role: 'user', content: 'DIFFERENT payload' }] },
          },
        }),
        env,
      );
      expect(second.status).toBe(409);
      const secondBody = await second.json() as Record<string, unknown>;
      expect(secondBody.error).toBe('Idempotency key conflict for different payload');
    });

    it('returns 202 while a request with the same id is still in progress', async () => {
      const env = await useRealAccountingGate();
      const headers = { 'X-Request-ID': 'idem-inprogress-202' };
      const body = completionBody('hang-until-released');

      hang.arm();
      const inFlight = handleProxyRequest(createRequest({ headers, body }), env);
      // Wait until the first request has claimed the idempotency key and parked
      // in the (mocked) transport.
      await hang.reachedPromise;

      // SAME requestId as the in-flight request — the slot-occupant carve-out
      // (device-guard-do.ts coreBeginRequest) lets this fall through to the
      // idempotency gate instead of a generic slot-busy 429.
      const concurrent = await handleProxyRequest(createRequest({ headers, body }), env);
      expect(concurrent.status).toBe(202);
      const concurrentBody = await concurrent.json() as Record<string, unknown>;
      expect(concurrentBody).toEqual({ status: 'in_progress' });

      hang.release();
      const settled = await inFlight;
      expect(settled.status).toBe(200);
    });

    it('a DIFFERENT concurrent request for the same device gets slot-busy (429), not in-progress', async () => {
      const env = await useRealAccountingGate();

      hang.arm();
      const inFlight = handleProxyRequest(
        createRequest({ headers: { 'X-Request-ID': 'idem-slot-holder' }, body: completionBody('hang-until-released') }),
        env,
      );
      await hang.reachedPromise;

      const other = await handleProxyRequest(
        createRequest({ headers: { 'X-Request-ID': 'idem-slot-other' }, body: completionBody() }),
        env,
      );
      expect(other.status).toBe(429);
      const otherBody = await other.json() as Record<string, unknown>;
      expect(otherBody).toEqual({ error: 'Only one concurrent generation is allowed per device' });

      hang.release();
      await inFlight;
    });
  });

  // -----------------------------------------------------------------------
  // Gate-ordering regression: beginRequest's replay verdicts (cached/
  // in-progress/conflict) must short-circuit with ZERO dependence on
  // provider routing — a retry of an already-decided requestId gets its
  // byte-compatible replay response even if routing would fail on THIS
  // attempt (BYOK key dropped, env secret transiently unset).
  // -----------------------------------------------------------------------
  describe('replay verdicts are gated on the guard, not on routing', () => {
    function fd4Body(modelId = 'claude-sonnet') {
      return {
        providerId: 'anthropic',
        modelId,
        request: { messages: [{ role: 'user', content: 'Hello' }] },
      };
    }

    // These three prove the gate ordering by asserting resolveProviderRoute's call COUNT
    // does not increase on the replay — under the pre-fix ordering (routing
    // resolved unconditionally before beginRequest, every call) that count
    // would have gone to 2, and a throwing mock would have turned the
    // replay's 200/202/409 into a 500. This is strictly stronger proof than
    // forcing the mock to throw would be, and avoids leaving a dangling
    // mockImplementationOnce queued for a call that never happens (the
    // whole point of this test) to leak into a later, unrelated test.
    it('(a-1) a cached replay returns 200 without re-resolving provider routing', async () => {
      const env = await useRealAccountingGate();
      const headers = { 'X-Request-ID': 'fd4a-cached' };
      const body = fd4Body();

      const first = await handleProxyRequest(createRequest({ headers, body }), env);
      expect(first.status).toBe(200);
      expect(providers.resolveProviderRoute).toHaveBeenCalledTimes(1);

      const replay = await handleProxyRequest(createRequest({ headers, body }), env);
      expect(replay.status).toBe(200);
      expect(providers.resolveProviderRoute).toHaveBeenCalledTimes(1);
    });

    it('(a-2) an in-progress replay returns 202 without re-resolving provider routing', async () => {
      const env = await useRealAccountingGate();
      const headers = { 'X-Request-ID': 'fd4a-inprogress' };
      const body = fd4Body('hang-until-released');

      hang.arm();
      const inFlight = handleProxyRequest(createRequest({ headers, body }), env);
      await hang.reachedPromise;
      expect(providers.resolveProviderRoute).toHaveBeenCalledTimes(1);

      const concurrent = await handleProxyRequest(createRequest({ headers, body }), env);
      expect(concurrent.status).toBe(202);
      expect(providers.resolveProviderRoute).toHaveBeenCalledTimes(1);

      hang.release();
      const settled = await inFlight;
      expect(settled.status).toBe(200);
    });

    it('(a-3) a conflict (same requestId, different body) returns 409 without re-resolving provider routing', async () => {
      const env = await useRealAccountingGate();
      const headers = { 'X-Request-ID': 'fd4a-conflict' };

      const first = await handleProxyRequest(createRequest({ headers, body: fd4Body() }), env);
      expect(first.status).toBe(200);
      expect(providers.resolveProviderRoute).toHaveBeenCalledTimes(1);

      const conflict = await handleProxyRequest(
        createRequest({
          headers,
          body: { providerId: 'anthropic', modelId: 'claude-sonnet', request: { messages: [{ role: 'user', content: 'DIFFERENT' }] } },
        }),
        env,
      );
      expect(conflict.status).toBe(409);
      expect(providers.resolveProviderRoute).toHaveBeenCalledTimes(1);
    });

    it('(b) a fresh request whose routing throws refunds the quota, deletes the idempotency claim, and frees the slot', async () => {
      const env = await useRealAccountingGate();
      const headers = { 'X-Auth-Type': 'free', 'X-BYOK-Key': '', 'X-Request-ID': 'fd4b-retry' };
      const body = fd4Body();

      vi.mocked(providers.resolveProviderRoute).mockImplementationOnce(() => {
        throw new Error('Missing ANTHROPIC_KEY for proxy-authenticated requests.');
      });
      const first = await handleProxyRequest(createRequest({ headers, body }), env);
      expect(first.status).toBe(500);

      // Routing now succeeds (default mock). The retry must run FRESH: no
      // idempotency residue (a replay verdict would short-circuit before
      // reaching routing/transport at all) and no slot held.
      const retry = await handleProxyRequest(createRequest({ headers, body }), env);
      expect(retry.status).toBe(200);

      // The free tier's limit is 1/hour. A third, distinct request now
      // correctly hits it — proving the RETRY (not the refunded, never-
      // attempted first call) is what consumed the one slot in the window.
      const third = await handleProxyRequest(
        createRequest({ headers: { ...headers, 'X-Request-ID': 'fd4b-third' }, body }),
        env,
      );
      expect(third.status).toBe(429);
    });
  });

  // -----------------------------------------------------------------------
  // Request-finalization regression: completeRequestOnce sets its one-shot guard
  // BEFORE the completeRequest RPC resolves. Today, any RPC rejection lets
  // the throw propagate into the outer catch, whose own completeRequestOnce
  // call is a guaranteed no-op — a SUCCESSFUL generation is returned to the
  // client as a 500. The fix makes the RPC leg resilient (one retry, then
  // log-and-swallow) so a successful generation always returns its 200.
  // -----------------------------------------------------------------------
  describe('completeRequest finalize resilience', () => {
    it('a completeRequest RPC rejection once still returns 200; the finalize lands on the internal retry', async () => {
      const realGuard = await useRealAccountingGate();
      const env = {
        ...realGuard,
        DEVICE_GUARD: withFailingCompleteRequest(realGuard.DEVICE_GUARD!, { deviceId: 'test-device', failTimes: 1 }),
      };

      const res = await handleProxyRequest(createRequest(), env);
      expect(res.status).toBe(200);

      // The finalize truly landed (not just swallowed) — the slot is free,
      // so an immediate follow-up request succeeds rather than slot-busy.
      const followUp = await handleProxyRequest(createRequest(), env);
      expect(followUp.status).toBe(200);
    });

    it('a completeRequest RPC that always rejects still returns 200 and logs completion_finalize_error (device stays wedged until the stale-slot TTL — see device-guard-do.test.ts)', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const realGuard = await useRealAccountingGate();
      const env = {
        ...realGuard,
        DEVICE_GUARD: withFailingCompleteRequest(realGuard.DEVICE_GUARD!, { deviceId: 'test-device', failTimes: Infinity }),
      };

      const res = await handleProxyRequest(createRequest(), env);
      expect(res.status).toBe(200);
      const body = await res.json() as Record<string, unknown>;
      expect(body).toMatchObject({ content: 'mock response' });

      const finalizeErrorCalls = errorSpy.mock.calls.filter(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'completion_finalize_error',
      );
      expect(finalizeErrorCalls).toHaveLength(1);
      expect(finalizeErrorCalls[0][0]).toMatchObject({ outcome: 'success' });
      expect(finalizeErrorCalls[0][0]).not.toHaveProperty('deviceId');

      // The finalize never landed, so the slot is still held — a different
      // (no-requestId) concurrent request for the same device is genuinely
      // slot-busy. the stale-slot TTL (proven at the core level in
      // device-guard-do.test.ts) is what eventually recovers the device.
      const blocked = await handleProxyRequest(createRequest(), env);
      expect(blocked.status).toBe(429);
    });
  });

  // -----------------------------------------------------------------------
  // Attempt accounting through the atomic gate. Every
  // expensive attempt is counted at ONE timing (up front, in beginRequest)
  // regardless of outcome, so failed-but-expensive upstream calls are no
  // longer free to retry.
  // -----------------------------------------------------------------------
  describe('attempt accounting', () => {
    it('logs only allowlisted quantitative fields when generation admission accounting fails', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      generationAccounting.begin.mockRejectedValueOnce(hostileAccountingError());
      const requestId = 'request:generation-accounting-private-error';
      const operation = {
        phase: 'milestone' as const,
        generationId: 'generation.accounting-private-error',
        requestId,
        manifestHash: 'a'.repeat(64),
        milestoneId: 'study-1',
        milestoneOrdinal: 1,
        milestoneCount: 5,
        attempt: 0,
        maxAttempts: 3,
      };

      const res = await handleProxyRequest(createRequest({
        headers: {
          'X-Device-ID': ACCOUNTING_PRIVATE_SENTINELS[4],
          'X-Request-ID': requestId,
        },
        body: {
          stage: 'generation',
          policyRevision: 2,
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          request: {
            messages: [{ role: 'user', content: 'PRIVATE_ACCOUNTING_PROMPT' }],
            maxTokens: 32_000,
          },
          structuredOutput: {
            kind: 'generation-section-draft',
            version: 2,
            sectionType: 'overview',
          },
          operation,
        },
      }), defaultEnv);

      expect(res.status).toBe(500);
      const [call] = errorSpy.mock.calls.filter(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'generation_operation_accounting_error',
      );
      expect(call?.[0]).toEqual({
        event: 'generation_operation_accounting_error',
        stage: 'generation',
        effectivePolicyRevision: 2,
        contractKind: 'generation-section-draft',
        contractRevision: 2,
        configuredCompletionTokenCeiling: 32_000,
        operationAttempt: 0,
        authType: 'byok',
        requestId,
        failureKind: 'sdk-api-call-error',
      });
      expectAccountingLogIsContentFree(call?.[0]);
      expect(JSON.stringify(call?.[0])).not.toContain('PRIVATE_ACCOUNTING_PROMPT');
    });

    it('logs only allowlisted quantitative fields when ordinary admission accounting fails', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(rateLimit.beginRequest).mockRejectedValueOnce(hostileAccountingError());
      const requestId = 'request:attempt-accounting-private-error';

      const res = await handleProxyRequest(createRequest({
        headers: {
          'X-Device-ID': ACCOUNTING_PRIVATE_SENTINELS[4],
          'X-Request-ID': requestId,
        },
        body: {
          stage: 'analysis',
          policyRevision: 2,
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          request: {
            messages: [{ role: 'user', content: 'PRIVATE_ACCOUNTING_PROMPT' }],
            maxTokens: 32_000,
          },
        },
      }), defaultEnv);

      expect(res.status).toBe(500);
      const [call] = errorSpy.mock.calls.filter(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'attempt_accounting_error',
      );
      expect(call?.[0]).toEqual({
        event: 'attempt_accounting_error',
        stage: 'analysis',
        effectivePolicyRevision: 2,
        authType: 'byok',
        requestId,
        failureKind: 'sdk-api-call-error',
      });
      expectAccountingLogIsContentFree(call?.[0]);
      expect(JSON.stringify(call?.[0])).not.toContain('PRIVATE_ACCOUNTING_PROMPT');
    });

    it('records an attempt for a FAILED structured completion', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const req = createRequest({
        body: {
          providerId: 'anthropic',
          modelId: 'throw-structured',
          request: { messages: [{ role: 'user', content: 'Generate' }], maxTokens: 1000 },
          structured: true,
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(500);
      // The attempt is charged even though the upstream call threw.
      expect(rateLimit.beginRequest).toHaveBeenCalledWith(
        'test-device',
        expect.objectContaining({ authType: 'byok', adminBypass: false }),
        undefined,
      );
      // The success-only legacy record is never used on the completion path.
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();
    });

    it('records an attempt for a FAILED synthetic-search completion', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const req = createRequest({
        body: {
          stage: 'research',
          providerId: 'synthetic',
          modelId: 'throw-synthetic-search',
          request: {
            messages: [{ role: 'user', content: 'Search' }],
            maxTokens: 32000,
            tools: ['web_search'],
          },
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(500);
      expect(rateLimit.beginRequest).toHaveBeenCalledWith(
        'test-device',
        expect.objectContaining({ authType: 'byok', adminBypass: false }),
        undefined,
      );
    });

    it('records exactly one attempt for a SUCCESSFUL completion (no double-count, no legacy recordUsage)', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const res = await handleProxyRequest(createRequest(), defaultEnv);
      expect(res.status).toBe(200);
      expect(rateLimit.beginRequest).toHaveBeenCalledTimes(1);
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();
    });

    it('routes a normalized operation through generation-aware begin/complete with both physical digests', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const requestId = 'request:accounting-boundary';
      const body = {
        providerId: 'anthropic',
        modelId: 'claude-sonnet',
        request: {
          messages: [{ role: 'user', content: 'Hello' }],
          maxTokens: 100,
        },
        operation: {
          phase: 'milestone',
          generationId: 'generation.1',
          requestId,
          manifestHash: 'a'.repeat(64),
          milestoneId: 'milestone:study-1',
          milestoneOrdinal: 2,
          milestoneCount: 5,
          attempt: 1,
          maxAttempts: 3,
          courseId: 'course_1',
        },
      } as const;
      const serializedBody = JSON.stringify(body);
      const req = createRequest({
        headers: { 'X-Request-ID': requestId },
        body,
      });

      const res = await handleProxyRequest(req, defaultEnv);

      expect(res.status).toBe(200);
      expect(rateLimit.beginRequest).not.toHaveBeenCalled();
      expect(rateLimit.completeRequest).not.toHaveBeenCalled();
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();
      expect(generationAccounting.begin).toHaveBeenCalledTimes(1);
      expect(generationAccounting.begin).toHaveBeenCalledWith(
        'test-device',
        {
          authType: 'byok',
          ip: undefined,
          adminBypass: false,
          requestId,
          bodyHash: await versionedSha256(serializedBody),
          legacyBodyHash: legacyDjb2Hash(serializedBody),
          semanticDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
          operation: body.operation,
          now: expect.any(Number),
        },
        undefined,
      );
      expect(generationAccounting.complete).toHaveBeenCalledTimes(1);
      expect(generationAccounting.complete).toHaveBeenCalledWith(
        'test-device',
        {
          adminBypass: false,
          requestId,
          semanticDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
          operation: body.operation,
          executionEpoch: EXECUTION_EPOCH,
          response: expect.objectContaining({
            content: 'mock response',
            usage: { inputTokens: 10, outputTokens: 20 },
          }),
          now: expect.any(Number),
        },
        undefined,
      );
      expect(JSON.stringify(await res.clone().json())).not.toContain('executionEpoch');
    });

    it('returns milestone recovery metadata while the planning 202 body stays unchanged', async () => {
      const milestoneRequestId = 'request:milestone-recovery-shape';
      generationAccounting.begin.mockResolvedValueOnce({
        kind: 'in_progress',
        recoveryAfterSeconds: 417,
      });
      const milestone = await handleProxyRequest(createRequest({
        headers: { 'X-Request-ID': milestoneRequestId },
        body: {
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          request: { messages: [{ role: 'user', content: 'Resume milestone' }] },
          operation: {
            phase: 'milestone',
            generationId: 'generation.recovery-shape',
            requestId: milestoneRequestId,
            manifestHash: 'a'.repeat(64),
            milestoneId: 'study-1',
            milestoneOrdinal: 1,
            milestoneCount: 5,
            attempt: 0,
            maxAttempts: 2,
          },
        },
      }), defaultEnv);

      expect(milestone.status).toBe(202);
      await expect(milestone.json()).resolves.toEqual({
        status: 'in_progress',
        recoveryAfterSeconds: 417,
      });
      expect(generationAccounting.complete).not.toHaveBeenCalled();

      const planningRequestId = 'request:planning-recovery-shape';
      generationAccounting.begin.mockResolvedValueOnce({ kind: 'in_progress' });
      const planning = await handleProxyRequest(createRequest({
        headers: { 'X-Request-ID': planningRequestId },
        body: {
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          request: { messages: [{ role: 'user', content: 'Resume planning' }] },
          operation: {
            phase: 'planning',
            generationId: 'generation.recovery-shape',
            requestId: planningRequestId,
            planningOrdinal: 0,
            attempt: 0,
            maxAttempts: 2,
          },
        },
      }), defaultEnv);

      expect(planning.status).toBe(202);
      await expect(planning.json()).resolves.toEqual({ status: 'in_progress' });
    });

    it('hands the execute epoch to failed upstream finalization without exposing it', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const requestId = 'request:failed-execution-epoch';
      const operation = {
        phase: 'milestone' as const,
        generationId: 'generation.failed-execution-epoch',
        requestId,
        manifestHash: 'a'.repeat(64),
        milestoneId: 'study-1',
        milestoneOrdinal: 1,
        milestoneCount: 5,
        attempt: 0,
        maxAttempts: 2,
      };

      const res = await handleProxyRequest(createRequest({
        headers: { 'X-Request-ID': requestId },
        body: {
          providerId: 'anthropic',
          modelId: 'throw-structured',
          request: { messages: [{ role: 'user', content: 'Fail upstream' }] },
          structured: true,
          operation,
        },
      }), defaultEnv);
      const responseBody = await res.json();

      expect(res.status).toBe(500);
      expect(generationAccounting.complete).toHaveBeenCalledTimes(1);
      expect(generationAccounting.complete).toHaveBeenCalledWith(
        'test-device',
        expect.objectContaining({
          requestId,
          operation,
          executionEpoch: EXECUTION_EPOCH,
        }),
        undefined,
      );
      expect(JSON.stringify(responseBody)).not.toContain('executionEpoch');
    });

    it('hands the execute epoch to route-failure finalization without exposing it', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.mocked(providers.resolveProviderRoute).mockImplementationOnce(() => {
        throw new Error('route failed before upstream');
      });
      const requestId = 'request:route-failure-execution-epoch';
      const operation = {
        phase: 'planning' as const,
        generationId: 'generation.route-failure-execution-epoch',
        requestId,
        planningOrdinal: 0,
        attempt: 0,
        maxAttempts: 2,
      };

      const res = await handleProxyRequest(createRequest({
        headers: { 'X-Request-ID': requestId },
        body: {
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          request: { messages: [{ role: 'user', content: 'Fail routing' }] },
          operation,
        },
      }), defaultEnv);
      const responseBody = await res.json();

      expect(res.status).toBe(500);
      expect(generationAccounting.complete).toHaveBeenCalledTimes(1);
      expect(generationAccounting.complete).toHaveBeenCalledWith(
        'test-device',
        expect.objectContaining({
          requestId,
          operation,
          outcome: 'not-attempted',
          executionEpoch: EXECUTION_EPOCH,
        }),
        undefined,
      );
      expect(JSON.stringify(responseBody)).not.toContain('executionEpoch');
    });

    it('rejects a generation auth-tier switch before provider routing', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const env = await useRealGenerationAccountingGate();
      const generationId = 'generation.auth-tier-boundary';

      function planningRequest(options: {
        authType: 'free' | 'byok';
        planningOrdinal: number;
        requestId: string;
      }): Request {
        return createRequest({
          headers: {
            'X-Auth-Type': options.authType,
            'X-BYOK-Key': options.authType === 'byok' ? 'test-api-key' : '',
            'X-Request-ID': options.requestId,
          },
          body: {
            providerId: 'anthropic',
            modelId: 'claude-sonnet',
            request: { messages: [{ role: 'user', content: 'Hello' }] },
            operation: {
              phase: 'planning',
              generationId,
              requestId: options.requestId,
              planningOrdinal: options.planningOrdinal,
              attempt: 0,
              maxAttempts: 2,
            },
          },
        });
      }

      const admitted = await handleProxyRequest(planningRequest({
        authType: 'free',
        planningOrdinal: 0,
        requestId: 'request:auth-tier-free-admission',
      }), env);
      expect(admitted.status).toBe(200);
      vi.mocked(providers.resolveProviderRoute).mockClear();

      const switched = await handleProxyRequest(planningRequest({
        authType: 'byok',
        planningOrdinal: 1,
        requestId: 'request:auth-tier-byok-switch',
      }), env);

      expect(switched.status).toBe(409);
      await expect(switched.json()).resolves.toEqual({
        error: 'Generation operation conflict',
      });
      expect(providers.resolveProviderRoute).not.toHaveBeenCalled();
    });

    it('retains request correlation without logging the raw device ID when generation finalization fails', async () => {
      const rawDeviceId = 'private-device-finalize-sentinel';
      const requestId = 'request:finalize-redaction';
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'log').mockImplementation(() => {});
      generationAccounting.complete.mockRejectedValue(new Error('completion RPC failed'));
      const req = createRequest({
        headers: {
          'X-Device-ID': rawDeviceId,
          'X-Request-ID': requestId,
        },
        body: {
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          request: { messages: [{ role: 'user', content: 'Hello' }] },
          operation: {
            phase: 'planning',
            generationId: 'generation.finalize-redaction',
            requestId,
            planningOrdinal: 0,
            attempt: 0,
            maxAttempts: 2,
          },
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);

      expect(res.status).toBe(200);
      const finalizeErrorCalls = errorSpy.mock.calls.filter(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'generation_operation_finalize_error',
      );
      expect(finalizeErrorCalls).toHaveLength(1);
      expect(finalizeErrorCalls[0][0]).toMatchObject({
        event: 'generation_operation_finalize_error',
        requestId,
        outcome: 'success',
      });
      expect(finalizeErrorCalls[0][0]).not.toHaveProperty('deviceId');
      expect(JSON.stringify(finalizeErrorCalls[0][0])).not.toContain(rawDeviceId);
      expect(generationAccounting.complete).toHaveBeenCalledTimes(2);
    });

    it.each([
      {
        label: 'completed semantic replay',
        gate: {
          kind: 'completed',
          response: {
            content: 'cached semantic response',
            usage: { inputTokens: 4, outputTokens: 6 },
            finishReason: 'stop',
          },
        },
        status: 200,
        body: {
          content: 'cached semantic response',
          usage: { inputTokens: 4, outputTokens: 6 },
          finishReason: 'stop',
        },
        retryAfter: null,
      },
      {
        label: 'in-progress semantic replay',
        gate: { kind: 'in_progress' },
        status: 202,
        body: { status: 'in_progress' },
        retryAfter: null,
      },
      {
        label: 'semantic or physical conflict',
        gate: { kind: 'conflict' },
        status: 409,
        body: { error: 'Generation operation conflict' },
        retryAfter: null,
      },
      {
        label: 'generation admission quota',
        gate: {
          kind: 'quota_exceeded',
          reason: 'Free generation limit reached.',
          retryAfterSeconds: 37,
        },
        status: 429,
        body: { error: 'Rate limited', details: 'Free generation limit reached.' },
        retryAfter: '37',
      },
      {
        label: 'active generation slot',
        gate: { kind: 'slot_busy' },
        status: 429,
        body: { error: 'Only one concurrent generation is allowed per device' },
        retryAfter: null,
      },
    ])('maps $label without provider execution or completion finalization', async ({
      gate,
      status,
      body,
      retryAfter,
    }) => {
      const completeSpy = vi.spyOn(VercelAITransport.prototype, 'complete');
      const requestId = `request:mapping-${gate.kind}`;
      generationAccounting.begin.mockResolvedValueOnce(gate);
      const req = createRequest({
        headers: { 'X-Request-ID': requestId },
        body: {
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          request: { messages: [{ role: 'user', content: 'Hello' }] },
          operation: {
            phase: 'planning',
            generationId: 'generation.mapping',
            requestId,
            planningOrdinal: 0,
            attempt: 0,
            maxAttempts: 2,
          },
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);

      expect(res.status).toBe(status);
      await expect(res.json()).resolves.toEqual(body);
      expect(res.headers.get('Retry-After')).toBe(retryAfter);
      expect(completeSpy).not.toHaveBeenCalled();
      expect(providers.resolveProviderRoute).not.toHaveBeenCalled();
      expect(generationAccounting.complete).not.toHaveBeenCalled();
      expect(rateLimit.beginRequest).not.toHaveBeenCalled();
      expect(rateLimit.completeRequest).not.toHaveBeenCalled();
    });

    it('keeps operation-absent completions on the legacy begin/complete path', async () => {
      const res = await handleProxyRequest(createRequest(), defaultEnv);

      expect(res.status).toBe(200);
      expect(rateLimit.beginRequest).toHaveBeenCalledTimes(1);
      expect(rateLimit.completeRequest).toHaveBeenCalledTimes(1);
      expect(generationAccounting.begin).not.toHaveBeenCalled();
      expect(generationAccounting.complete).not.toHaveBeenCalled();
      expect(generationAccounting.seal).not.toHaveBeenCalled();
    });

    it('counts a STREAMING attempt up front at the same single timing', async () => {
      const req = createRequest({
        body: {
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          request: { messages: [{ role: 'user', content: 'Hello' }] },
          stream: true,
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('text/event-stream');
      expect(rateLimit.beginRequest).toHaveBeenCalledWith(
        'test-device',
        expect.objectContaining({ authType: 'byok', adminBypass: false }),
        undefined,
      );
      // No eager legacy record — streaming and non-streaming share one timing.
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();
    });

    it('calls beginRequest with adminBypass=true when admin bypass matches (quota/slot skipped inside the gate)', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const req = createRequest({ headers: { 'X-Admin-Bypass': 'debug-secret' } });

      const res = await handleProxyRequest(req, { ...defaultEnv, ADMIN_SECRET: 'debug-secret' });
      expect(res.status).toBe(200);
      // beginRequest is now ALWAYS called (unlike the retired
      // checkAndRecordAttempt, which handler.ts skipped outright for
      // bypass) — the adminBypass flag tells the gate itself to skip
      // slot/quota while still handling idempotency. See
      // device-guard-do.test.ts's "admin bypass" suite for the gate-level
      // proof that quota/slot are genuinely untouched.
      expect(rateLimit.beginRequest).toHaveBeenCalledWith(
        'test-device',
        expect.objectContaining({ adminBypass: true }),
        undefined,
      );
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();
    });

    it('rejects with 429 BEFORE upstream work when the attempt throttle is exhausted', async () => {
      const completeSpy = vi.spyOn(VercelAITransport.prototype, 'complete');
      vi.mocked(rateLimit.beginRequest).mockResolvedValueOnce({
        kind: 'quota-exceeded',
        reason: 'Hourly rate limit exceeded.',
        retryAfterSeconds: 99,
      });
      const req = createRequest();

      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(429);
      expect(res.headers.get('Retry-After')).toBe('99');
      const body = await res.json() as Record<string, unknown>;
      expect(body).toEqual({ error: 'Rate limited', details: 'Hourly rate limit exceeded.' });
      // The throttle rejects before ANY upstream provider work is spent.
      expect(completeSpy).not.toHaveBeenCalled();
      // quota-exceeded means beginRequest committed NOTHING (no slot,
      // no idempotency claim) — there is nothing to release, so unlike the
      // retired leaveActiveRequest call, no completeRequest call happens.
      expect(rateLimit.completeRequest).not.toHaveBeenCalled();
    });

    it('500s when beginRequest itself throws, without attempting a cleanup call', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const completeSpy = vi.spyOn(VercelAITransport.prototype, 'complete');
      vi.mocked(rateLimit.beginRequest).mockRejectedValueOnce(new Error('DO RPC failed'));
      const req = createRequest();

      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(500);
      const body = await res.json() as Record<string, unknown>;
      expect(body).toEqual({ error: 'Rate limit accounting failed' });
      // Atomic-accounting regression: a thrown beginRequest
      // gives no reliable signal about whether the DO committed a slot
      // before the RPC failed. The handler deliberately does NOT call
      // completeRequest here — doing so blindly could release a DIFFERENT
      // concurrent request's legitimately-held slot for this device.
      expect(rateLimit.completeRequest).not.toHaveBeenCalled();
      expect(completeSpy).not.toHaveBeenCalled();
    });

    it('logs a single completion_attempt with outcome=failure on the catch path', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const req = createRequest({
        body: {
          providerId: 'anthropic',
          modelId: 'throw-structured',
          request: { messages: [{ role: 'user', content: 'Generate' }], maxTokens: 1000 },
          structured: true,
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(500);

      const attemptCalls = logSpy.mock.calls.filter(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'completion_attempt',
      );
      expect(attemptCalls).toHaveLength(1);
      expect(attemptCalls[0][0]).toMatchObject({
        event: 'completion_attempt',
        authType: 'byok',
        outcome: 'failure',
      });
    });

    it('logs a single completion_attempt with outcome=success on the happy path', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const res = await handleProxyRequest(createRequest(), defaultEnv);
      expect(res.status).toBe(200);

      const attemptCalls = logSpy.mock.calls.filter(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'completion_attempt',
      );
      expect(attemptCalls).toHaveLength(1);
      expect(attemptCalls[0][0]).toMatchObject({ event: 'completion_attempt', outcome: 'success' });
    });
  });

  // -----------------------------------------------------------------------
  // Local routing failures are NOT charged an ATTEMPT (the attempt-accounting contract).
  // resolveProviderRoute throws locally for BYOK-without-key and
  // missing-env-key configs with ZERO upstream work, so per Decision 3
  // ("only requests that reach transport.* upstream work count",
  // A routing failure emits no completion_attempt outcome line is logged.
  // The wire response (status + body) stays byte-identical to today's
  // generic 500.
  //
  // the gate-ordering correction (restored ordering): beginRequest now runs BEFORE
  // resolveProviderRoute (the branch had briefly hoisted routing above the
  // guard entirely — see the routing-failure correction, corrected here). A routing
  // failure therefore DOES call beginRequest (which grants 'ok', since
  // routing hasn't run yet) and DOES call completeRequest, but with the
  // 'not-attempted' outcome : this atomically refunds the quota charge,
  // deletes the idempotency claim, and releases the slot — the net
  // observable effect (nothing charged, nothing attempted) is unchanged from
  // before, but achieved via an explicit refund rather than by never
  // touching the guard at all.
  // -----------------------------------------------------------------------
  describe('local routing failures are not charged (the attempt-accounting contract)', () => {
    function completionAttemptCalls(logSpy: ReturnType<typeof vi.spyOn>) {
      return logSpy.mock.calls.filter(([payload]: unknown[]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'completion_attempt',
      );
    }

    it('(a) finalizes a not-attempted refund when BYOK routing throws (missing key)', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.mocked(providers.resolveProviderRoute).mockImplementationOnce(() => {
        throw new Error('BYOK auth requires X-BYOK-Key header.');
      });

      const res = await handleProxyRequest(createRequest(), defaultEnv);
      expect(res.status).toBe(500);
      // beginRequest runs before routing  and grants 'ok'; the throw
      // then finalizes as 'not-attempted' rather than leaving the guard
      // wedged with a charge for a request that never reached upstream.
      expect(rateLimit.beginRequest).toHaveBeenCalledTimes(1);
      expect(rateLimit.completeRequest).toHaveBeenCalledWith(
        'test-device',
        expect.objectContaining({ outcome: 'not-attempted' }),
        undefined,
      );
      // No attempt exists → no completion_attempt outcome line (the
      // not-attempted finalize bypasses completeRequestOnce/logCompletionAttempt).
      expect(completionAttemptCalls(logSpy)).toHaveLength(0);
    });

    it('(b) finalizes a not-attempted refund when the server env key is missing (authType=free)', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.mocked(providers.resolveProviderRoute).mockImplementationOnce(() => {
        throw new Error('Missing ANTHROPIC_KEY for proxy-authenticated requests.');
      });

      const req = createRequest({ headers: { 'X-Auth-Type': 'free', 'X-BYOK-Key': '' } });
      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(500);
      expect(rateLimit.beginRequest).toHaveBeenCalledTimes(1);
      expect(rateLimit.completeRequest).toHaveBeenCalledWith(
        'test-device',
        expect.objectContaining({ outcome: 'not-attempted', authType: 'free' }),
        undefined,
      );
      expect(completionAttemptCalls(logSpy)).toHaveLength(0);
    });

    it('(c) finalizes a not-attempted refund when a STREAMING request fails routing', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.mocked(providers.resolveProviderRoute).mockImplementationOnce(() => {
        throw new Error('BYOK auth requires X-BYOK-Key header.');
      });

      const req = createRequest({
        body: {
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          request: { messages: [{ role: 'user', content: 'Hello' }] },
          stream: true,
        },
      });
      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(500);
      expect(rateLimit.beginRequest).toHaveBeenCalledTimes(1);
      expect(rateLimit.completeRequest).toHaveBeenCalledWith(
        'test-device',
        expect.objectContaining({ outcome: 'not-attempted' }),
        undefined,
      );
      expect(completionAttemptCalls(logSpy)).toHaveLength(0);
    });

    it('(d) returns the same 500 wire shape for both routing-failure families', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'log').mockImplementation(() => {});

      // Family 1: BYOK missing key (user error).
      vi.mocked(providers.resolveProviderRoute).mockImplementationOnce(() => {
        throw new Error('BYOK auth requires X-BYOK-Key header.');
      });
      const byokRes = await handleProxyRequest(createRequest(), defaultEnv);
      const byokBody = await byokRes.json();

      // Family 2: missing server env key (operator misconfig).
      vi.mocked(providers.resolveProviderRoute).mockImplementationOnce(() => {
        throw new Error('Missing ANTHROPIC_KEY for proxy-authenticated requests.');
      });
      const envRes = await handleProxyRequest(
        createRequest({ headers: { 'X-Auth-Type': 'free', 'X-BYOK-Key': '' } }),
        defaultEnv,
      );
      const envBody = await envRes.json();

      // Both families are indistinguishable on the wire and match today's generic 500.
      expect(byokRes.status).toBe(500);
      expect(envRes.status).toBe(500);
      expect(byokBody).toEqual({ error: 'Proxy request failed', failureKind: 'unknown' });
      expect(envBody).toEqual(byokBody);
    });

    it('(e) admin bypass + routing throw → detailed 500, guard finalizes not-attempted', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.mocked(providers.resolveProviderRoute).mockImplementationOnce(() => {
        throw new Error('BYOK auth requires X-BYOK-Key header.');
      });

      const req = createRequest({ headers: { 'X-Admin-Bypass': 'debug-secret' } });
      const res = await handleProxyRequest(req, { ...defaultEnv, ADMIN_SECRET: 'debug-secret' });

      // Admin bypass takes the detailed (adminBypass=true) completionErrorPayload variant.
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body).toEqual({
        error: 'BYOK auth requires X-BYOK-Key header.',
        details: 'Error | BYOK auth requires X-BYOK-Key header.',
        failureKind: 'unknown',
      });
      // beginRequest runs before routing regardless of bypass ; the
      // throw finalizes as 'not-attempted'.
      expect(rateLimit.beginRequest).toHaveBeenCalledWith(
        'test-device',
        expect.objectContaining({ adminBypass: true }),
        undefined,
      );
      expect(rateLimit.completeRequest).toHaveBeenCalledWith(
        'test-device',
        expect.objectContaining({ adminBypass: true, outcome: 'not-attempted' }),
        undefined,
      );
      // No attempt exists → no completion_attempt outcome line.
      expect(completionAttemptCalls(logSpy)).toHaveLength(0);
    });
  });
});
