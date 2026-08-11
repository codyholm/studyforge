import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleProxyRequest } from '../handler.js';
import * as providers from '../providers.js';
import * as rateLimit from '../rate-limit.js';
import type { ProxyEnv } from '../types.js';
import { createFakeDeviceGuard, withFailingCompleteRequest } from './fake-device-guard.js';
import { createRequest, defaultEnv } from './handler-test-utils.js';

const inFlightCompletion = vi.hoisted(() => ({
  reached: () => {},
  reachedPromise: Promise.resolve<void>(undefined),
  release: () => {},
  gate: Promise.resolve<void>(undefined),
  arm() {
    inFlightCompletion.reachedPromise = new Promise<void>((resolve) => {
      inFlightCompletion.reached = resolve;
    });
    inFlightCompletion.gate = new Promise<void>((resolve) => {
      inFlightCompletion.release = resolve;
    });
  },
}));

const transport = vi.hoisted(() => ({
  complete: vi.fn(),
}));

const generationAccounting = vi.hoisted(() => ({
  begin: vi.fn(),
  complete: vi.fn(),
  seal: vi.fn(),
}));

const executionEpoch = 1_700_000_000_123;

vi.mock('../transports/vercel-ai.js', () => ({
  VercelAITransport: class {
    name = 'vercel-ai';
    complete(request: unknown) {
      return transport.complete(request);
    }
  },
}));

vi.mock('../transports/fetch.js', () => ({
  FetchTransport: class {
    name = 'fetch';
  },
}));

vi.mock('../rate-limit.js', () => ({
  checkRateLimit: vi.fn(),
  checkSourceVerificationRateLimit: vi.fn(),
  beginRequest: vi.fn(),
  completeRequest: vi.fn(),
  beginGenerationOperation: generationAccounting.begin,
  completeGenerationOperation: generationAccounting.complete,
  sealGenerationManifest: generationAccounting.seal,
  recordUsage: vi.fn(),
}));

vi.mock('../providers.js', () => ({
  isKnownProviderId: (value: unknown) => typeof value === 'string' && value.length > 0,
  resolveProviderRoute: vi.fn((providerId: string) => ({
    providerId,
    baseURL: 'https://provider.example/v1',
    apiKey: 'test-key',
  })),
}));

const completionResult = {
  content: 'mock response',
  usage: { inputTokens: 10, outputTokens: 20 },
  finishReason: 'stop',
  stepCount: 1,
  toolCallCount: 0,
};

async function useRealAccountingGate(
  envOverrides: Partial<ProxyEnv> = {},
): Promise<ProxyEnv> {
  const actual = await vi.importActual<typeof import('../rate-limit.js')>('../rate-limit.js');
  vi.mocked(rateLimit.beginRequest).mockImplementation(actual.beginRequest);
  vi.mocked(rateLimit.completeRequest).mockImplementation(actual.completeRequest);
  return { ...defaultEnv, ...envOverrides, DEVICE_GUARD: createFakeDeviceGuard() };
}

async function useRealGenerationAccountingGate(
  envOverrides: Partial<ProxyEnv> = {},
): Promise<ProxyEnv> {
  const actual = await vi.importActual<typeof import('../rate-limit.js')>('../rate-limit.js');
  generationAccounting.begin.mockImplementation(actual.beginGenerationOperation);
  generationAccounting.complete.mockImplementation(actual.completeGenerationOperation);
  generationAccounting.seal.mockImplementation(actual.sealGenerationManifest);
  return { ...defaultEnv, ...envOverrides, DEVICE_GUARD: createFakeDeviceGuard() };
}

function completionBody(modelId = 'claude-sonnet') {
  return {
    providerId: 'anthropic',
    modelId,
    request: { messages: [{ role: 'user' as const, content: 'Hello' }] },
  };
}

function planningBody(requestId: string, overrides: Record<string, unknown> = {}) {
  return {
    ...completionBody(),
    operation: {
      phase: 'planning',
      generationId: 'generation.accounting',
      requestId,
      planningOrdinal: 0,
      attempt: 0,
      maxAttempts: 2,
      ...overrides,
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

describe('handleProxyRequest accounting integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    transport.complete.mockImplementation(async (request: { modelId?: string }) => {
      if (request.modelId === 'hang-until-released') {
        inFlightCompletion.reached();
        await inFlightCompletion.gate;
        return { ...completionResult, content: 'released response' };
      }
      return completionResult;
    });

    vi.mocked(rateLimit.checkRateLimit).mockResolvedValue({ allowed: true });
    vi.mocked(rateLimit.checkSourceVerificationRateLimit).mockResolvedValue({ allowed: true });
    vi.mocked(rateLimit.beginRequest).mockResolvedValue({ kind: 'ok' });
    vi.mocked(rateLimit.completeRequest).mockResolvedValue(undefined);
    generationAccounting.begin.mockReset().mockResolvedValue({
      kind: 'execute',
      executionEpoch,
    });
    generationAccounting.complete.mockReset().mockResolvedValue(undefined);
    generationAccounting.seal.mockReset().mockResolvedValue({ kind: 'sealed' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('generation manifest seal', () => {
    const requestId = 'request:seal';
    const milestoneIds = ['outline', 'study-1', 'finalize'];

    function validBody() {
      return {
        generationId: 'generation.seal',
        requestId,
        manifestHash: 'a'.repeat(64),
        milestoneIds,
        milestoneCount: milestoneIds.length,
        maxAttempts: 2,
      };
    }

    it('validates the closed seal shape before accounting', async () => {
      const invalidBodies = [
        { ...validBody(), unexpected: true },
        { ...validBody(), milestoneIds: ['outline', 'outline'], milestoneCount: 2 },
        { ...validBody(), manifestHash: 'short' },
        { ...validBody(), milestoneCount: '3' },
      ];

      for (const body of invalidBodies) {
        const response = await handleProxyRequest(createRequest({
          path: '/v1/generation/seal',
          headers: { Authorization: 'Bearer app-secret', 'X-Request-ID': requestId },
          body,
        }), { ...defaultEnv, APP_SECRET: 'app-secret' });
        expect(response.status).toBe(400);
      }
      expect(generationAccounting.seal).not.toHaveBeenCalled();
      expect(providers.resolveProviderRoute).not.toHaveBeenCalled();
    });

    it('seals a valid manifest without provider work', async () => {
      const body = validBody();
      const serializedBody = JSON.stringify(body);
      const response = await handleProxyRequest(createRequest({
        path: '/v1/generation/seal',
        headers: { Authorization: 'Bearer app-secret', 'X-Request-ID': requestId },
        body,
      }), { ...defaultEnv, APP_SECRET: 'app-secret' });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ status: 'sealed' });
      expect(generationAccounting.seal).toHaveBeenCalledWith(
        'test-device',
        expect.objectContaining({
          generationId: body.generationId,
          requestId,
          bodyHash: await versionedSha256(serializedBody),
          legacyBodyHash: legacyDjb2Hash(serializedBody),
          manifestHash: body.manifestHash,
          milestoneIds,
        }),
        undefined,
      );
      expect(providers.resolveProviderRoute).not.toHaveBeenCalled();
    });
  });

  describe('idempotency and admission replay', () => {
    it('replays a completed request with status 200', async () => {
      const env = await useRealAccountingGate();
      const headers = { 'X-Request-ID': 'request:cached' };
      const body = completionBody();

      expect((await handleProxyRequest(createRequest({ headers, body }), env)).status).toBe(200);
      const replay = await handleProxyRequest(createRequest({ headers, body }), env);

      expect(replay.status).toBe(200);
      await expect(replay.json()).resolves.toMatchObject({ content: 'mock response' });
      expect(transport.complete).toHaveBeenCalledOnce();
    });

    it('returns 202 while the same request is in progress', async () => {
      const env = await useRealAccountingGate();
      const headers = { 'X-Request-ID': 'request:in-progress' };
      const body = completionBody('hang-until-released');
      inFlightCompletion.arm();

      const active = handleProxyRequest(createRequest({ headers, body }), env);
      await inFlightCompletion.reachedPromise;
      const replay = await handleProxyRequest(createRequest({ headers, body }), env);

      expect(replay.status).toBe(202);
      await expect(replay.json()).resolves.toEqual({ status: 'in_progress' });
      inFlightCompletion.release();
      expect((await active).status).toBe(200);
    });

    it('returns 409 when a request id is reused for a different body', async () => {
      const env = await useRealAccountingGate();
      const headers = { 'X-Request-ID': 'request:conflict' };

      expect((await handleProxyRequest(createRequest({ headers, body: completionBody() }), env)).status)
        .toBe(200);
      const conflict = await handleProxyRequest(createRequest({
        headers,
        body: {
          ...completionBody(),
          request: { messages: [{ role: 'user', content: 'Different' }] },
        },
      }), env);

      expect(conflict.status).toBe(409);
      await expect(conflict.json()).resolves.toEqual({
        error: 'Idempotency key conflict for different payload',
      });
    });

    it('returns 429 when another request holds the device slot', async () => {
      const env = await useRealAccountingGate();
      inFlightCompletion.arm();
      const active = handleProxyRequest(createRequest({
        headers: { 'X-Request-ID': 'request:slot-holder' },
        body: completionBody('hang-until-released'),
      }), env);
      await inFlightCompletion.reachedPromise;

      const blocked = await handleProxyRequest(createRequest({
        headers: { 'X-Request-ID': 'request:slot-contender' },
        body: completionBody(),
      }), env);

      expect(blocked.status).toBe(429);
      await expect(blocked.json()).resolves.toEqual({
        error: 'Only one concurrent generation is allowed per device',
      });
      inFlightCompletion.release();
      await active;
    });
  });

  it('retries one failed completion-finalization RPC', async () => {
    const realEnv = await useRealAccountingGate();
    const env = {
      ...realEnv,
      DEVICE_GUARD: withFailingCompleteRequest(realEnv.DEVICE_GUARD!, {
        deviceId: 'test-device',
        failTimes: 1,
      }),
    };

    expect((await handleProxyRequest(createRequest(), env)).status).toBe(200);
    expect((await handleProxyRequest(createRequest(), env)).status).toBe(200);
  });

  it.each([
    { outcome: 'success', fail: false, status: 200 },
    { outcome: 'failure', fail: true, status: 500 },
  ])('accounts for one upstream $outcome', async ({ fail, status }) => {
    if (fail) {
      transport.complete.mockRejectedValueOnce(new Error('upstream failed'));
    }

    const response = await handleProxyRequest(createRequest(), defaultEnv);

    expect(response.status).toBe(status);
    expect(rateLimit.beginRequest).toHaveBeenCalledOnce();
    expect(rateLimit.completeRequest).toHaveBeenCalledOnce();
    expect(rateLimit.recordUsage).not.toHaveBeenCalled();
    const completion = vi.mocked(rateLimit.completeRequest).mock.calls[0][1];
    if (fail) {
      expect(completion.response).toBeUndefined();
    } else {
      expect(completion.response).toMatchObject({ content: 'mock response' });
    }
  });

  it('routes operation-aware requests through generation accounting', async () => {
    const requestId = 'request:operation-routing';
    const body = {
      ...completionBody(),
      operation: {
        phase: 'milestone' as const,
        generationId: 'generation.routing',
        requestId,
        manifestHash: 'a'.repeat(64),
        milestoneId: 'study-1',
        milestoneOrdinal: 1,
        milestoneCount: 3,
        attempt: 0,
        maxAttempts: 2,
      },
    };
    const serializedBody = JSON.stringify(body);
    const response = await handleProxyRequest(createRequest({
      headers: { 'X-Request-ID': requestId },
      body,
    }), defaultEnv);

    expect(response.status).toBe(200);
    expect(rateLimit.beginRequest).not.toHaveBeenCalled();
    expect(generationAccounting.begin).toHaveBeenCalledWith(
      'test-device',
      expect.objectContaining({
        requestId,
        bodyHash: await versionedSha256(serializedBody),
        legacyBodyHash: legacyDjb2Hash(serializedBody),
        operation: body.operation,
      }),
      undefined,
    );
    expect(generationAccounting.complete).toHaveBeenCalledWith(
      'test-device',
      expect.objectContaining({
        requestId,
        operation: body.operation,
        response: expect.objectContaining({ content: 'mock response' }),
      }),
      undefined,
    );
  });

  it('returns milestone recovery metadata without changing planning replay shape', async () => {
    generationAccounting.begin.mockResolvedValueOnce({
      kind: 'in_progress',
      recoveryAfterSeconds: 417,
    });
    const milestoneId = 'request:milestone-recovery';
    const milestone = await handleProxyRequest(createRequest({
      headers: { 'X-Request-ID': milestoneId },
      body: {
        ...completionBody(),
        operation: {
          phase: 'milestone',
          generationId: 'generation.recovery',
          requestId: milestoneId,
          manifestHash: 'a'.repeat(64),
          milestoneId: 'study-1',
          milestoneOrdinal: 1,
          milestoneCount: 3,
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

    generationAccounting.begin.mockResolvedValueOnce({ kind: 'in_progress' });
    const planningId = 'request:planning-recovery';
    const planning = await handleProxyRequest(createRequest({
      headers: { 'X-Request-ID': planningId },
      body: planningBody(planningId),
    }), defaultEnv);

    expect(planning.status).toBe(202);
    await expect(planning.json()).resolves.toEqual({ status: 'in_progress' });
  });

  it('rejects an auth-tier switch before provider routing', async () => {
    const env = await useRealGenerationAccountingGate();
    const generationId = 'generation.auth-tier';
    const firstId = 'request:auth-free';
    const first = await handleProxyRequest(createRequest({
      headers: { 'X-Auth-Type': 'free', 'X-BYOK-Key': '', 'X-Request-ID': firstId },
      body: planningBody(firstId, { generationId }),
    }), env);
    expect(first.status).toBe(200);
    vi.mocked(providers.resolveProviderRoute).mockClear();

    const switchedId = 'request:auth-byok';
    const switched = await handleProxyRequest(createRequest({
      headers: { 'X-Request-ID': switchedId },
      body: planningBody(switchedId, {
        generationId,
        planningOrdinal: 1,
      }),
    }), env);

    expect(switched.status).toBe(409);
    await expect(switched.json()).resolves.toEqual({ error: 'Generation operation conflict' });
    expect(providers.resolveProviderRoute).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'quota exhaustion',
      gate: {
        kind: 'quota-exceeded',
        reason: 'Hourly rate limit exceeded.',
        retryAfterSeconds: 99,
      } as const,
      status: 429,
      body: { error: 'Rate limited', details: 'Hourly rate limit exceeded.' },
    },
    {
      label: 'accounting failure',
      gate: new Error('DO RPC failed'),
      status: 500,
      body: { error: 'Rate limit accounting failed' },
    },
  ])('rejects at the admission boundary for $label', async ({ gate, status, body }) => {
    if (gate instanceof Error) {
      vi.mocked(rateLimit.beginRequest).mockRejectedValueOnce(gate);
    } else {
      vi.mocked(rateLimit.beginRequest).mockResolvedValueOnce(gate);
    }

    const response = await handleProxyRequest(createRequest(), defaultEnv);

    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual(body);
    expect(transport.complete).not.toHaveBeenCalled();
    expect(rateLimit.completeRequest).not.toHaveBeenCalled();
  });

  it('refunds admission when provider routing fails before upstream work', async () => {
    vi.mocked(providers.resolveProviderRoute).mockImplementationOnce(() => {
      throw new Error('BYOK auth requires X-BYOK-Key header.');
    });

    const response = await handleProxyRequest(createRequest(), defaultEnv);

    expect(response.status).toBe(500);
    expect(rateLimit.beginRequest).toHaveBeenCalledOnce();
    expect(rateLimit.completeRequest).toHaveBeenCalledWith(
      'test-device',
      expect.objectContaining({ outcome: 'not-attempted' }),
      undefined,
    );
    expect(transport.complete).not.toHaveBeenCalled();
  });
});
