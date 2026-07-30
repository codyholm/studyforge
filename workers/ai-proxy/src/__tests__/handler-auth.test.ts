/**
 * Handler integration tests — auth and access control.
 *
 * Split from handler.test.ts (the handler-test split): authentication, admin
 * bypass, and BYOK-key least-privilege on utility routes. The transport
 * layer is mocked to isolate handler logic.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleProxyRequest, stripByokKey } from '../handler.js';
import * as rateLimit from '../rate-limit.js';
import * as dnsResolve from '../dns-resolve.js';
import { createRequest, defaultEnv, readableWords, createSourceVerifyRequest } from './handler-test-utils.js';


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
  // Authentication
  // -----------------------------------------------------------------------
  describe('authentication', () => {
    it('returns 401 when APP_SECRET is set and Authorization is wrong', async () => {
      const req = createRequest();
      const res = await handleProxyRequest(req, { ...defaultEnv, APP_SECRET: 'secret123' });
      expect(res.status).toBe(401);
    });

    it('passes when APP_SECRET matches Authorization header', async () => {
      const req = createRequest({
        headers: { Authorization: 'Bearer secret123' },
      });
      const res = await handleProxyRequest(req, { ...defaultEnv, APP_SECRET: 'secret123' });
      expect(res.status).toBe(200);
    });

    it('skips auth when APP_SECRET is not configured', async () => {
      const req = createRequest();
      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(200);
    });
  });


  // -----------------------------------------------------------------------
  // Admin bypass
  // -----------------------------------------------------------------------
  describe('admin bypass', () => {
    it('skips completion rate limiting and usage accounting when X-Admin-Bypass matches ADMIN_SECRET', async () => {
      vi.mocked(rateLimit.checkRateLimit).mockResolvedValue({
        allowed: false,
        reason: 'Hourly rate limit exceeded.',
        retryAfterSeconds: 42,
      });
      const req = createRequest({
        headers: { 'X-Admin-Bypass': 'debug-secret' },
      });

      const res = await handleProxyRequest(req, { ...defaultEnv, ADMIN_SECRET: 'debug-secret' });
      const body = await res.json() as Record<string, unknown>;

      expect(res.status).toBe(200);
      expect(body.content).toBe('mock response');
      expect(rateLimit.checkRateLimit).not.toHaveBeenCalled();
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();
    });

    it('uses normal rate limiting when X-Admin-Bypass does not match ADMIN_SECRET', async () => {
      vi.mocked(rateLimit.checkRateLimit).mockResolvedValueOnce({
        allowed: false,
        reason: 'Hourly rate limit exceeded.',
        retryAfterSeconds: 42,
      });
      const req = createRequest({
        headers: { 'X-Admin-Bypass': 'wrong-secret' },
      });

      const res = await handleProxyRequest(req, { ...defaultEnv, ADMIN_SECRET: 'debug-secret' });
      const body = await res.json() as Record<string, unknown>;

      expect(res.status).toBe(429);
      expect(res.headers.get('Retry-After')).toBe('42');
      expect(body).toEqual({
        error: 'Rate limited',
        details: 'Hourly rate limit exceeded.',
      });
      expect(rateLimit.checkRateLimit).toHaveBeenCalledWith('test-device', 'byok', undefined, undefined);
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();
    });

    it('skips /v1/scrape source utility throttling when X-Admin-Bypass matches ADMIN_SECRET', async () => {
      const readable = readableWords(90);
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(`<html><body>Hello ${readable}</body></html>`, {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
      );
      vi.mocked(rateLimit.checkSourceVerificationRateLimit).mockResolvedValue({
        allowed: false,
        reason: 'Source verification limit exceeded.',
        retryAfterSeconds: 42,
      });
      const req = createRequest({
        path: '/v1/scrape',
        headers: { 'X-Admin-Bypass': 'debug-secret' },
        body: { url: 'https://example.com' },
      });

      const res = await handleProxyRequest(req, { ...defaultEnv, ADMIN_SECRET: 'debug-secret' });
      const body = await res.json() as Record<string, string>;

      expect(res.status).toBe(200);
      expect(body.text).toContain('Hello');
      expect(fetchSpy).toHaveBeenCalled();
      expect(rateLimit.checkSourceVerificationRateLimit).not.toHaveBeenCalled();
      expect(rateLimit.checkRateLimit).not.toHaveBeenCalled();
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();
    });

    it('skips /v1/source/verify utility throttling when X-Admin-Bypass matches ADMIN_SECRET', async () => {
      const readable = readableWords(90);
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(`<html><title>Admin Source</title><body>${readable}</body></html>`, {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
      );
      vi.mocked(rateLimit.checkSourceVerificationRateLimit).mockResolvedValue({
        allowed: false,
        reason: 'Source verification limit exceeded.',
        retryAfterSeconds: 42,
      });

      const res = await handleProxyRequest(
        createSourceVerifyRequest({ headers: { 'X-Admin-Bypass': 'debug-secret' } }),
        { ...defaultEnv, APP_SECRET: 'secret123', ADMIN_SECRET: 'debug-secret' },
      );
      const body = await res.json() as { results?: Array<{ ok: boolean }> };

      expect(res.status).toBe(200);
      expect(body.results?.[0]?.ok).toBe(true);
      expect(rateLimit.checkSourceVerificationRateLimit).not.toHaveBeenCalled();
      expect(rateLimit.checkRateLimit).not.toHaveBeenCalled();
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();
    });

    it('uses source utility throttling when X-Admin-Bypass does not match ADMIN_SECRET', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      vi.mocked(rateLimit.checkSourceVerificationRateLimit).mockResolvedValueOnce({
        allowed: false,
        reason: 'Source verification limit exceeded.',
        retryAfterSeconds: 42,
      });

      const res = await handleProxyRequest(
        createSourceVerifyRequest({ headers: { 'X-Admin-Bypass': 'wrong-secret' } }),
        { ...defaultEnv, APP_SECRET: 'secret123', ADMIN_SECRET: 'debug-secret' },
      );
      const body = await res.json() as Record<string, unknown>;

      expect(res.status).toBe(429);
      expect(res.headers.get('Retry-After')).toBe('42');
      expect(body).toEqual({
        error: 'Rate limited',
        details: 'Source verification limit exceeded.',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(rateLimit.checkSourceVerificationRateLimit).toHaveBeenCalledWith(
        'test-device',
        'byok',
        undefined,
        undefined,
      );
      expect(rateLimit.checkRateLimit).not.toHaveBeenCalled();
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();
    });
  });


  // -----------------------------------------------------------------------
  // BYOK least privilege on utility routes
  // -----------------------------------------------------------------------
  describe('BYOK header least privilege on utility routes', () => {
    function createScrapeRequest(extraHeaders: Record<string, string> = {}): Request {
      return new Request('http://localhost:8787/v1/scrape', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Device-ID': 'test-device',
          'X-Auth-Type': 'byok',
          ...extraHeaders,
        },
        body: JSON.stringify({ url: 'https://example.com' }),
      });
    }

    function createKeylessSourceVerifyRequest(): Request {
      // Byte-for-byte twin of createSourceVerifyRequest() minus the X-BYOK-Key.
      return new Request('http://localhost:8787/v1/source/verify', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer secret123',
          'X-Device-ID': 'test-device',
          'X-Auth-Type': 'byok',
        },
        body: JSON.stringify({
          sources: [{
            sourceId: 'source-1',
            url: 'https://example.com/article',
            title: 'Provided title',
            origin: 'user',
          }],
        }),
      });
    }

    it('strips the BYOK key from a request context (unit)', () => {
      const stripped = stripByokKey({
        deviceId: 'test-device',
        authType: 'byok',
        clientIp: '203.0.113.7',
        byokKey: 'sk-should-be-removed',
        requestId: 'req-1',
      });

      expect(stripped.byokKey).toBeNull();
      // Every other field is preserved untouched.
      expect(stripped).toEqual({
        deviceId: 'test-device',
        authType: 'byok',
        clientIp: '203.0.113.7',
        byokKey: null,
        requestId: 'req-1',
      });
    });

    it('handles /v1/scrape identically whether or not the client smuggles an X-BYOK-Key', async () => {
      const html = `<html><title>Example &amp; Title</title><body>Hello <b>world</b> ${readableWords(90)}</body></html>`;
      // Fresh Response per call — a Response body can only be read once, and this
      // test issues two requests against the same mock.
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        new Response(html, { status: 200, headers: { 'content-type': 'text/html' } }),
      );

      const withKey = await handleProxyRequest(
        createScrapeRequest({ 'X-BYOK-Key': 'sk-should-be-ignored' }),
        defaultEnv,
      );
      const withKeyBody = await withKey.json();

      const withoutKey = await handleProxyRequest(createScrapeRequest(), defaultEnv);
      const withoutKeyBody = await withoutKey.json();

      expect(withKey.status).toBe(200);
      expect(withKey.status).toBe(withoutKey.status);
      expect(withKeyBody).toEqual(withoutKeyBody);
    });

    it('handles /v1/source/verify identically whether or not the client smuggles an X-BYOK-Key', async () => {
      const readable = readableWords(90);
      // Fresh Response per call — two requests share this mock and a Response
      // body can only be read once.
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        new Response(
          `<html><head><title>Readable &amp; Public</title></head><body><main>${readable}</main></body></html>`,
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        ),
      );

      const env = { ...defaultEnv, APP_SECRET: 'secret123' };

      // createSourceVerifyRequest() carries X-BYOK-Key via createRequest defaults.
      const withKey = await handleProxyRequest(createSourceVerifyRequest(), env);
      const withKeyBody = await withKey.json();

      const withoutKey = await handleProxyRequest(createKeylessSourceVerifyRequest(), env);
      const withoutKeyBody = await withoutKey.json();

      expect(withKey.status).toBe(200);
      expect(withKey.status).toBe(withoutKey.status);
      expect(withKeyBody).toEqual(expect.objectContaining({
        results: [expect.objectContaining({
          ok: true,
          prepared: expect.objectContaining({
            fetchedAt: expect.any(String),
          }),
        })],
      }));
      expect(withoutKeyBody).toEqual(expect.objectContaining({
        results: [expect.objectContaining({
          ok: true,
          prepared: expect.objectContaining({
            fetchedAt: expect.any(String),
          }),
        })],
      }));
      expect(JSON.stringify(withKeyBody).replace(
        /"fetchedAt":"[^"]+"/,
        '"fetchedAt":"<timestamp>"',
      )).toBe(JSON.stringify(withoutKeyBody).replace(
        /"fetchedAt":"[^"]+"/,
        '"fetchedAt":"<timestamp>"',
      ));
    });
  });
});
