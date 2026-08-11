/**
 * Handler integration tests — core dispatcher.
 *
 * Request validation and CORS headers in handleProxyRequest(). See the
 * per-concern siblings (handler-auth, handler-source-verify,
 * handler-utility, handler-transport, handler-accounting) for the rest
 * of the coverage. The transport layer is
 * mocked to isolate handler logic.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleProxyRequest } from '../handler.js';
import { VercelAITransport } from '../transports/vercel-ai.js';
import {
  AI_INFRASTRUCTURE_LIMITS,
  AI_STAGE_POLICY_V1,
} from '@studyforge/generation-core/policy';
import * as rateLimit from '../rate-limit.js';
import * as dnsResolve from '../dns-resolve.js';
import { createRequest, defaultEnv } from './handler-test-utils.js';


vi.mock('../transports/vercel-ai.js', () => ({
  VercelAITransport: class {
    name = 'vercel-ai';
    async complete() {
      return {
        content: 'mock response',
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
  },
}));

vi.mock('../rate-limit.js', () => ({
  checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
  checkSourceVerificationRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
  beginRequest: vi.fn().mockResolvedValue({ kind: 'ok' }),
  completeRequest: vi.fn().mockResolvedValue(undefined),
  beginGenerationOperation: vi.fn().mockResolvedValue({
    kind: 'execute',
    executionEpoch: 1_700_000_000_123,
  }),
  completeGenerationOperation: vi.fn().mockResolvedValue(undefined),
  sealGenerationManifest: vi.fn().mockResolvedValue({ kind: 'sealed' }),
  recordUsage: vi.fn(),
}));

vi.mock('../dns-resolve.js', () => ({
  resolveHostIps: vi.fn(),
}));

vi.mock('../providers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../providers.js')>();
  return {
    ...actual,
    resolveProviderRoute: vi.fn((providerId: string) => ({
      providerId,
      baseURL: 'https://provider.example/v1',
      apiKey: 'test-key',
    })),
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

    it('returns 400 for an unrecognized providerId', async () => {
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
