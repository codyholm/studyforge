/**
 * Handler integration tests — core dispatcher.
 *
 * Request validation and CORS headers in handleProxyRequest(). See the
 * per-concern siblings (handler-auth, handler-source-verify,
 * handler-utility, handler-transport, handler-accounting) for the rest
 * of the coverage split out under the handler-test split. The transport layer is
 * mocked to isolate handler logic.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleProxyRequest } from '../handler.js';
import { VercelAITransport } from '../transports/vercel-ai.js';
import {
  AI_INFRASTRUCTURE_LIMITS,
  AI_STAGE_POLICY_V1,
} from '../shared-ai-config.js';
import * as rateLimit from '../rate-limit.js';
import * as dnsResolve from '../dns-resolve.js';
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
    vi.mocked(dnsResolve.resolveHostIps).mockResolvedValue([]);
  });

  // -----------------------------------------------------------------------
  // Request validation
  // -----------------------------------------------------------------------
  describe('request validation', () => {
    it('returns 204 for OPTIONS (CORS preflight)', async () => {
      const req = createRequest({ method: 'OPTIONS' });
      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(204);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    });

    it('returns 405 for non-POST methods', async () => {
      const req = new Request('http://localhost:8787/v1/complete', { method: 'GET' });
      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(405);
    });

    it('returns 404 for unknown paths', async () => {
      const req = createRequest({ path: '/unknown' });
      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(404);
    });

    it('returns 400 for missing X-Device-ID', async () => {
      const req = createRequest({
        headers: { 'X-Device-ID': '', 'X-Auth-Type': 'byok', 'X-BYOK-Key': 'key' },
      });
      // Override the header by creating a request without it
      const url = 'http://localhost:8787/v1/complete';
      const noDeviceReq = new Request(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Auth-Type': 'byok' },
        body: JSON.stringify({
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          request: { messages: [{ role: 'user', content: 'Hello' }] },
        }),
      });
      const res = await handleProxyRequest(noDeviceReq, defaultEnv);
      expect(res.status).toBe(400);
    });

    it('returns 400 for invalid auth type', async () => {
      const req = createRequest({ headers: { 'X-Auth-Type': 'invalid' } });
      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(400);
    });

    it('returns 400 for malformed JSON body', async () => {
      const url = 'http://localhost:8787/v1/complete';
      const req = new Request(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Device-ID': 'test',
          'X-Auth-Type': 'byok',
          'X-BYOK-Key': 'key',
        },
        body: 'not json',
      });
      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(400);
    });

    it('returns 400 for malformed payload (missing required fields)', async () => {
      const req = createRequest({ body: { providerId: 'anthropic' } });
      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(400);
    });

    it('returns 400 for an unrecognized providerId (provider enum validation)', async () => {
      const req = createRequest({
        body: {
          providerId: 'nonsense',
          modelId: 'claude-sonnet',
          request: { messages: [{ role: 'user', content: 'Hello' }] },
        },
      });
      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toEqual({ error: 'Malformed payload' });
    });

    it('validates and threads an explicit policy revision to the transport', async () => {
      const completeSpy = vi.spyOn(VercelAITransport.prototype, 'complete');
      const req = createRequest({
        body: {
          policyRevision: AI_STAGE_POLICY_V1.revision,
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          request: { messages: [{ role: 'user', content: 'Hello' }] },
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);

      expect(res.status).toBe(200);
      expect(completeSpy).toHaveBeenCalledWith(expect.objectContaining({ policyRevision: 1 }));
    });

    it('accepts and threads explicit policy revision 2 to the transport', async () => {
      const completeSpy = vi.spyOn(VercelAITransport.prototype, 'complete');
      const req = createRequest({
        body: {
          policyRevision: 2,
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          request: { messages: [{ role: 'user', content: 'Hello' }] },
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);

      expect(res.status).toBe(200);
      expect(completeSpy).toHaveBeenCalledWith(expect.objectContaining({ policyRevision: 2 }));
    });

    it('rejects an unknown explicit policy revision', async () => {
      const completeSpy = vi.spyOn(VercelAITransport.prototype, 'complete');
      const req = createRequest({
        body: {
          policyRevision: 999,
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          request: { messages: [{ role: 'user', content: 'Hello' }] },
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);

      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toEqual({ error: 'Malformed payload' });
      expect(completeSpy).not.toHaveBeenCalled();
    });

    it('rejects a malformed operation before DeviceGuard accounting or provider execution', async () => {
      const completeSpy = vi.spyOn(VercelAITransport.prototype, 'complete');
      const req = createRequest({
        headers: { 'X-Request-ID': 'request:malformed-operation' },
        body: {
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          request: { messages: [{ role: 'user', content: 'Hello' }] },
          operation: {
            phase: 'planning',
            generationId: 'generation.1',
            requestId: 'request:malformed-operation',
            planningOrdinal: 0,
            attempt: 0,
            maxAttempts: 3,
            unexpected: 'must be rejected',
          },
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);

      expect(res.status).toBe(400);
      expect(rateLimit.checkRateLimit).not.toHaveBeenCalled();
      expect(rateLimit.beginRequest).not.toHaveBeenCalled();
      expect(rateLimit.completeRequest).not.toHaveBeenCalled();
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();
      expect(completeSpy).not.toHaveBeenCalled();
    });

    it('rejects header/body request ID disagreement before accounting or provider execution', async () => {
      const completeSpy = vi.spyOn(VercelAITransport.prototype, 'complete');
      const req = createRequest({
        headers: { 'X-Request-ID': 'request:header-id' },
        body: {
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          request: { messages: [{ role: 'user', content: 'Hello' }] },
          operation: {
            phase: 'planning',
            generationId: 'generation.1',
            requestId: 'request:body-id',
            planningOrdinal: 0,
            attempt: 0,
            maxAttempts: 3,
          },
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);

      expect(res.status).toBe(400);
      expect(rateLimit.checkRateLimit).not.toHaveBeenCalled();
      expect(rateLimit.beginRequest).not.toHaveBeenCalled();
      expect(rateLimit.completeRequest).not.toHaveBeenCalled();
      expect(completeSpy).not.toHaveBeenCalled();
    });

    it('rejects an operation-aware request with no physical request ID header', async () => {
      const req = createRequest({
        body: {
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          request: { messages: [{ role: 'user', content: 'Hello' }] },
          operation: {
            phase: 'planning',
            generationId: 'generation.1',
            requestId: 'request:body-only',
            planningOrdinal: 0,
            attempt: 0,
            maxAttempts: 3,
          },
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);

      expect(res.status).toBe(400);
      expect(rateLimit.checkRateLimit).not.toHaveBeenCalled();
      expect(rateLimit.beginRequest).not.toHaveBeenCalled();
      expect(rateLimit.completeRequest).not.toHaveBeenCalled();
    });

    it('keeps app authentication ahead of malformed operation parsing', async () => {
      const req = createRequest({
        headers: {
          Authorization: 'Bearer wrong-secret',
          'X-Request-ID': 'request:auth-first',
        },
        body: {
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          request: { messages: [{ role: 'user', content: 'Hello' }] },
          operation: { phase: 'planning' },
        },
      });

      const res = await handleProxyRequest(req, { ...defaultEnv, APP_SECRET: 'correct-secret' });

      expect(res.status).toBe(401);
      expect(rateLimit.checkRateLimit).not.toHaveBeenCalled();
      expect(rateLimit.beginRequest).not.toHaveBeenCalled();
    });

    it('keeps legacy access throttling ahead of operation-absent payload validation', async () => {
      vi.mocked(rateLimit.checkRateLimit).mockResolvedValueOnce({
        allowed: false,
        reason: 'Hourly rate limit exceeded.',
        retryAfterSeconds: 41,
      });
      const req = createRequest({
        body: { providerId: 'anthropic' },
      });

      const res = await handleProxyRequest(req, defaultEnv);

      expect(res.status).toBe(429);
      expect(res.headers.get('Retry-After')).toBe('41');
      expect(rateLimit.checkRateLimit).toHaveBeenCalledWith('test-device', 'byok', undefined, undefined);
      expect(rateLimit.beginRequest).not.toHaveBeenCalled();
    });

    it('returns a Worker HTTP error for a malformed network diagnostic completion probe', async () => {
      const req = createRequest({
        headers: { 'X-Request-ID': 'netdiag-test-malformed' },
        body: { diagnostic: true },
      });

      const res = await handleProxyRequest(req, defaultEnv);

      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toEqual({ error: 'Malformed payload' });
      expect(rateLimit.checkRateLimit).toHaveBeenCalledWith('test-device', 'byok', undefined, undefined);
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();
      expect(rateLimit.beginRequest).not.toHaveBeenCalled();
    });

    it('returns 413 when the completion request exceeds the shared body budget', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const req = new Request('http://localhost:8787/v1/complete', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Device-ID': 'test',
          'X-Auth-Type': 'byok',
          'X-BYOK-Key': 'key',
        },
        body: 'x'.repeat(AI_INFRASTRUCTURE_LIMITS.proxyRequestBodyMaxChars + 1),
      });

      const res = await handleProxyRequest(req, defaultEnv);
      const body = await res.json() as Record<string, unknown>;

      expect(res.status).toBe(413);
      expect(body.error).toBe('Request body too large');
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'completion_rejected',
          bodyChars: AI_INFRASTRUCTURE_LIMITS.proxyRequestBodyMaxChars + 1,
          error: 'Request body too large',
          status: 413,
        }),
      );
      warnSpy.mockRestore();
    });
  });

  // -----------------------------------------------------------------------
  // CORS
  // -----------------------------------------------------------------------
  describe('CORS headers', () => {
    it('includes CORS headers on all responses', async () => {
      const req = createRequest();
      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
      expect(res.headers.get('Access-Control-Allow-Methods')).toContain('GET');
      expect(res.headers.get('Access-Control-Allow-Methods')).toContain('POST');
      expect(res.headers.get('Access-Control-Allow-Headers')).toContain('X-Admin-Bypass');
    });
  });
});
