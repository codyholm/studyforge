/**
 * Handler integration tests — /v1/source/verify.
 *
 * Split from handler.test.ts (the handler-test split): the source verification
 * endpoint. The transport layer is mocked to isolate handler logic.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleProxyRequest } from '../handler.js';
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

function createRawSourceVerifyRequest(body: string): Request {
  return new Request('http://localhost:8787/v1/source/verify', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer secret123',
      'X-Device-ID': 'test-device',
      'X-Auth-Type': 'byok',
      'X-BYOK-Key': 'test-api-key',
    },
    body,
  });
}

function createStreamingSourceVerifyRequest(body: ReadableStream<Uint8Array>): Request {
  const init: RequestInit & { duplex: 'half' } = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer secret123',
      'X-Device-ID': 'test-device',
      'X-Auth-Type': 'byok',
      'X-BYOK-Key': 'test-api-key',
    },
    body,
    duplex: 'half',
  };

  return new Request('http://localhost:8787/v1/source/verify', init);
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
    vi.mocked(dnsResolve.resolveHostIps).mockResolvedValue([]);
  });

  describe('source verification endpoint', () => {
    it('verifies a mocked public readable URL', async () => {
      const readable = readableWords(90);
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(
          `<html><head><title>Readable &amp; Public</title></head><body><main>${readable}</main></body></html>`,
          {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          },
        ),
      );

      const res = await handleProxyRequest(
        createSourceVerifyRequest(),
        { ...defaultEnv, APP_SECRET: 'secret123' },
      );
      const body = await res.json() as { results: Array<Record<string, unknown>> };

      expect(res.status).toBe(200);
      expect(fetchSpy).toHaveBeenCalledWith('https://example.com/article', expect.objectContaining({
        redirect: 'manual',
        headers: expect.objectContaining({
          'User-Agent': expect.stringContaining('StudyForge'),
        }),
      }));
      expect(body.results).toHaveLength(1);
      expect(body.results[0]).toMatchObject({
        sourceId: 'source-1',
        ok: true,
        verified: {
          status: 'verified',
          finalUrl: 'https://example.com/article',
          fetchedTitle: 'Readable & Public',
          contentType: 'text/html; charset=utf-8',
        },
      });
      expect(body.results[0]).not.toHaveProperty('finalUrl');
      expect((body.results[0].verified as Record<string, unknown>).textPreviewChars).toBeGreaterThanOrEqual(500);
    });

    it('prepares useful content that begins beyond the former 64 KiB prefix', async () => {
      const useful = readableWords(100);
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(
          `<html><title>Late Article</title><body><nav>${'x'.repeat(70 * 1024)}</nav><p>${useful}</p></body></html>`,
          {
            status: 200,
            headers: { 'content-type': 'text/html' },
          },
        ),
      );

      const res = await handleProxyRequest(
        createSourceVerifyRequest(),
        { ...defaultEnv, APP_SECRET: 'secret123' },
      );
      const body = await res.json() as {
        results: Array<{
          ok: boolean;
          prepared?: { text: string; preparedTextCodeUnits: number };
        }>;
      };

      expect(res.status).toBe(200);
      expect(body.results[0].ok).toBe(true);
      expect(body.results[0].prepared?.text).toContain('word-99');
      expect(body.results[0].prepared?.preparedTextCodeUnits)
        .toBe(body.results[0].prepared?.text.length);
    });

    it('rejects a private unsafe URL without calling fetch', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      const res = await handleProxyRequest(
        createSourceVerifyRequest({
          body: {
            sources: [{
              sourceId: 'private-source',
              url: 'http://127.0.0.1/secrets',
              origin: 'user',
            }],
          },
        }),
        { ...defaultEnv, APP_SECRET: 'secret123' },
      );
      const body = await res.json() as { results: Array<Record<string, unknown>> };

      expect(res.status).toBe(200);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(body.results[0]).toMatchObject({
        sourceId: 'private-source',
        ok: false,
        failure: {
          sourceId: 'private-source',
          url: 'http://127.0.0.1/secrets',
          origin: 'user',
          reason: 'unsafe-url',
          relatedVerifiedSourceIds: [],
        },
      });
      expect(body.results[0]).not.toHaveProperty('reason');
    });

    it('rejects an unsafe redirect target', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(null, {
          status: 302,
          headers: { Location: 'http://127.0.0.1/internal' },
        }),
      );

      const res = await handleProxyRequest(
        createSourceVerifyRequest(),
        { ...defaultEnv, APP_SECRET: 'secret123' },
      );
      const body = await res.json() as { results: Array<Record<string, unknown>> };

      expect(res.status).toBe(200);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(body.results[0]).toMatchObject({
        sourceId: 'source-1',
        ok: false,
        failure: {
          sourceId: 'source-1',
          url: 'https://example.com/article',
          title: 'Provided title',
          origin: 'user',
          reason: 'unsafe-url',
          relatedVerifiedSourceIds: [],
        },
      });
    });

    it('rejects a source whose public hostname resolves to a private IP (DNS SSRF)', async () => {
      vi.mocked(dnsResolve.resolveHostIps).mockResolvedValueOnce(['10.0.0.5']);
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      const res = await handleProxyRequest(
        createSourceVerifyRequest({
          body: {
            sources: [{
              sourceId: 'dns-source',
              url: 'https://sneaky.example.com/page',
              origin: 'user',
            }],
          },
        }),
        { ...defaultEnv, APP_SECRET: 'secret123' },
      );
      const body = await res.json() as { results: Array<Record<string, unknown>> };

      expect(res.status).toBe(200);
      expect(dnsResolve.resolveHostIps).toHaveBeenCalledWith('sneaky.example.com');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(body.results[0]).toMatchObject({
        sourceId: 'dns-source',
        ok: false,
        failure: {
          sourceId: 'dns-source',
          url: 'https://sneaky.example.com/page',
          origin: 'user',
          reason: 'unsafe-url',
          relatedVerifiedSourceIds: [],
        },
      });
    });

    it('rejects a redirect target whose public hostname resolves to a private IP (DNS SSRF)', async () => {
      vi.mocked(dnsResolve.resolveHostIps).mockImplementation(async (hostname: string) =>
        hostname === 'internal.example.com' ? ['169.254.169.254'] : []);
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(null, {
          status: 302,
          headers: { Location: 'https://internal.example.com/admin' },
        }),
      );

      const res = await handleProxyRequest(
        createSourceVerifyRequest(),
        { ...defaultEnv, APP_SECRET: 'secret123' },
      );
      const body = await res.json() as { results: Array<Record<string, unknown>> };

      expect(res.status).toBe(200);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(body.results[0]).toMatchObject({
        sourceId: 'source-1',
        ok: false,
        failure: {
          reason: 'unsafe-url',
          relatedVerifiedSourceIds: [],
        },
      });
    });

    it('returns mixed success and failure results in one batch', async () => {
      const readable = readableWords(90);
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === 'https://example.com/good') {
          return new Response(`<html><title>Good Source</title><body>${readable}</body></html>`, {
            status: 200,
            headers: { 'content-type': 'text/html' },
          });
        }
        return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } });
      });

      const res = await handleProxyRequest(
        createSourceVerifyRequest({
          body: {
            sources: [
              { sourceId: 'good', url: 'https://example.com/good', origin: 'research' },
              { sourceId: 'missing', url: 'https://example.com/missing', origin: 'research' },
            ],
          },
        }),
        { ...defaultEnv, APP_SECRET: 'secret123' },
      );
      const body = await res.json() as { results: Array<Record<string, unknown>> };

      expect(res.status).toBe(200);
      expect(body.results).toHaveLength(2);
      expect(body.results[0]).toMatchObject({
        sourceId: 'good',
        ok: true,
        verified: { status: 'verified', finalUrl: 'https://example.com/good' },
      });
      expect(body.results[1]).toMatchObject({
        sourceId: 'missing',
        ok: false,
        failure: {
          sourceId: 'missing',
          url: 'https://example.com/missing',
          origin: 'research',
          reason: 'unreachable',
          relatedVerifiedSourceIds: [],
        },
      });
    });

    it('logs sanitized source verification summaries', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const readable = readableWords(90);
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === 'https://example.com/good') {
          return new Response(`<html><title>Good Source</title><body>${readable}</body></html>`, {
            status: 200,
            headers: { 'content-type': 'text/html' },
          });
        }
        return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } });
      });

      const res = await handleProxyRequest(
        createSourceVerifyRequest({
          headers: { 'X-Request-ID': 'verify-request-1' },
          body: {
            sources: [
              {
                sourceId: 'good',
                url: 'https://example.com/good',
                title: 'Private provided title',
                origin: 'user',
              },
              {
                sourceId: 'missing',
                url: 'https://example.com/missing',
                title: 'Private missing title',
                origin: 'research',
              },
            ],
          },
        }),
        { ...defaultEnv, APP_SECRET: 'secret123' },
      );

      expect(res.status).toBe(200);
      const startedLogCall = logSpy.mock.calls.find(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'source_verify_started',
      );
      expect(startedLogCall).toBeDefined();
      const startedPayload = startedLogCall?.[0] as Record<string, unknown>;
      expect(startedPayload).toMatchObject({
        event: 'source_verify_started',
        authType: 'byok',
        requestId: 'verify-request-1',
        sourceCount: 2,
        userSourceCount: 1,
        researchSourceCount: 1,
      });

      const usageLogCall = logSpy.mock.calls.find(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'source_verify_usage',
      );
      expect(usageLogCall).toBeDefined();

      const usagePayload = usageLogCall?.[0] as Record<string, unknown>;
      expect(usagePayload).toMatchObject({
        event: 'source_verify_usage',
        status: 200,
        authType: 'byok',
        requestId: 'verify-request-1',
        sourceCount: 2,
        userSourceCount: 1,
        researchSourceCount: 1,
        verifiedCount: 1,
        failedCount: 1,
        failureReasonCounts: { unreachable: 1 },
      });

      const serializedLogCalls = JSON.stringify(logSpy.mock.calls);
      expect(serializedLogCalls).not.toContain('https://example.com/good');
      expect(serializedLogCalls).not.toContain('https://example.com/missing');
      expect(serializedLogCalls).not.toContain('Private provided title');
      expect(serializedLogCalls).not.toContain('Private missing title');
      logSpy.mockRestore();
    });

    it('returns 400 when the request contains more than 25 URL sources', async () => {
      const sources = Array.from({ length: 26 }, (_, index) => ({
        sourceId: `source-${index}`,
        url: `https://example.com/${index}`,
        origin: 'user',
      }));
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      const res = await handleProxyRequest(
        createSourceVerifyRequest({ body: { sources } }),
        { ...defaultEnv, APP_SECRET: 'secret123' },
      );
      const body = await res.json() as { error: string };

      expect(res.status).toBe(400);
      expect(body.error).toBe('At most 25 sources can be verified at once');
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('returns 400 when source verification fields exceed explicit limits', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const res = await handleProxyRequest(
        createSourceVerifyRequest({
          headers: { 'X-Request-ID': 'verify-rejected-1' },
          body: {
            sources: [{
              sourceId: 'oversized-title',
              url: 'https://example.com/article',
              title: 'x'.repeat(501),
              origin: 'user',
            }],
          },
        }),
        { ...defaultEnv, APP_SECRET: 'secret123' },
      );
      const body = await res.json() as { error: string };

      expect(res.status).toBe(400);
      expect(body.error).toBe('Source verification field too large');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(rateLimit.checkSourceVerificationRateLimit).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'source_verify_rejected',
          status: 400,
          authType: 'byok',
          requestId: 'verify-rejected-1',
          errorKind: 'field-too-large',
        }),
      );
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('https://example.com/article');
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('oversized-title');
      warnSpy.mockRestore();
    });

    it('returns 413 when the source verification request body is too large', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const res = await handleProxyRequest(
        createRawSourceVerifyRequest('x'.repeat(65_537)),
        { ...defaultEnv, APP_SECRET: 'secret123' },
      );
      const body = await res.json() as { error: string };

      expect(res.status).toBe(413);
      expect(body.error).toBe('Source verification body too large');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(rateLimit.checkSourceVerificationRateLimit).not.toHaveBeenCalled();
    });

    it('stops reading source verification request streams once the byte cap is exceeded', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      let pullCount = 0;
      let canceled = false;
      const oversizedBody = new ReadableStream<Uint8Array>({
        pull(controller) {
          pullCount += 1;
          if (pullCount > 8) {
            controller.close();
            return;
          }

          controller.enqueue(new Uint8Array(16 * 1024).fill(120));
        },
        cancel() {
          canceled = true;
        },
      });

      const res = await handleProxyRequest(
        createStreamingSourceVerifyRequest(oversizedBody),
        { ...defaultEnv, APP_SECRET: 'secret123' },
      );
      const body = await res.json() as { error: string };

      expect(res.status).toBe(413);
      expect(body.error).toBe('Source verification body too large');
      expect(pullCount).toBeGreaterThanOrEqual(5);
      expect(pullCount).toBeLessThanOrEqual(6);
      expect(canceled).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(rateLimit.checkSourceVerificationRateLimit).not.toHaveBeenCalled();
    });

    it('uses the final URL from a safe redirect chain', async () => {
      const readable = readableWords(90);
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === 'https://example.com/article') {
          return new Response(null, {
            status: 302,
            headers: { Location: '/redirected' },
          });
        }
        if (url === 'https://example.com/redirected') {
          return new Response(null, {
            status: 301,
            headers: { Location: 'https://www.example.com/final' },
          });
        }

        return new Response(`<html><title>Redirected Source</title><body>${readable}</body></html>`, {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      });

      const res = await handleProxyRequest(
        createSourceVerifyRequest(),
        { ...defaultEnv, APP_SECRET: 'secret123' },
      );
      const body = await res.json() as { results: Array<Record<string, unknown>> };

      expect(res.status).toBe(200);
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(fetchSpy).toHaveBeenNthCalledWith(1, 'https://example.com/article', expect.any(Object));
      expect(fetchSpy).toHaveBeenNthCalledWith(2, 'https://example.com/redirected', expect.any(Object));
      expect(fetchSpy).toHaveBeenNthCalledWith(3, 'https://www.example.com/final', expect.any(Object));
      expect(body.results[0]).toMatchObject({
        sourceId: 'source-1',
        ok: true,
        verified: {
          status: 'verified',
          finalUrl: 'https://www.example.com/final',
          fetchedTitle: 'Redirected Source',
        },
      });
    });

    it('returns an unreachable source failure after too many redirects', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const hop = Number(new URL(url).searchParams.get('hop') ?? '0');
        return new Response(null, {
          status: 302,
          headers: { Location: `https://example.com/article?hop=${hop + 1}` },
        });
      });

      const res = await handleProxyRequest(
        createSourceVerifyRequest(),
        { ...defaultEnv, APP_SECRET: 'secret123' },
      );
      const body = await res.json() as { results: Array<Record<string, unknown>> };

      expect(res.status).toBe(200);
      expect(fetchSpy).toHaveBeenCalledTimes(6);
      expect(body.results[0]).toMatchObject({
        sourceId: 'source-1',
        ok: false,
        failure: {
          sourceId: 'source-1',
          url: 'https://example.com/article',
          title: 'Provided title',
          origin: 'user',
          reason: 'unreachable',
          message: 'Too many redirects.',
          relatedVerifiedSourceIds: [],
        },
      });
    });

    it('rejects a response that declares more than the full preparation limit', async () => {
      const readable = readableWords(90);
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(`<html><title>Large Header</title><body>${readable}</body></html>`, {
          status: 200,
          headers: {
            'content-type': 'text/html',
            'content-length': String((100 * 1024 * 1024) + 1),
          },
        }),
      );

      const res = await handleProxyRequest(
        createSourceVerifyRequest(),
        { ...defaultEnv, APP_SECRET: 'secret123' },
      );
      const body = await res.json() as { results: Array<Record<string, unknown>> };

      expect(res.status).toBe(200);
      expect(body.results[0]).toMatchObject({
        sourceId: 'source-1',
        ok: false,
        failure: {
          reason: 'too-large',
        },
      });
    });

    it('returns a per-source failure when response body reading throws', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(
          new ReadableStream({
            pull() {
              throw new Error('reader failed');
            },
          }),
          { status: 200, headers: { 'content-type': 'text/html' } },
        ),
      );

      const res = await handleProxyRequest(
        createSourceVerifyRequest(),
        { ...defaultEnv, APP_SECRET: 'secret123' },
      );
      const body = await res.json() as { results: Array<Record<string, unknown>> };

      expect(res.status).toBe(200);
      expect(body.results).toHaveLength(1);
      expect(body.results[0]).toMatchObject({
        sourceId: 'source-1',
        ok: false,
        failure: {
          sourceId: 'source-1',
          url: 'https://example.com/article',
          title: 'Provided title',
          origin: 'user',
          reason: 'unreachable',
          relatedVerifiedSourceIds: [],
        },
      });
    });

    // a source fetch that never completes must be bounded by a per-fetch
    // timeout and categorized as its own `'timeout'` reason (not generic
    // `'unreachable'`). AbortSignal.timeout is not drivable by fake timers, so we
    // simulate the abort by rejecting fetch with the TimeoutError it produces and
    // separately assert the fetch is wired with an AbortSignal.
    it('categorizes a source fetch timeout as a timeout failure', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(
        Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' }),
      );

      const res = await handleProxyRequest(
        createSourceVerifyRequest(),
        { ...defaultEnv, APP_SECRET: 'secret123' },
      );
      const body = await res.json() as { results: Array<Record<string, unknown>> };

      expect(res.status).toBe(200);
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://example.com/article',
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(body.results[0]).toMatchObject({
        sourceId: 'source-1',
        ok: false,
        failure: {
          sourceId: 'source-1',
          url: 'https://example.com/article',
          reason: 'timeout',
          message: 'Source fetch timed out.',
          relatedVerifiedSourceIds: [],
        },
      });
    });

    // a stalled response body stream (headers arrive, body never yields)
    // is aborted by the same fetch signal in production; the resulting abort must
    // surface as `'timeout'`, distinct from a generic body-read error (which stays
    // `'unreachable'`, pinned by the test above this block).
    it('categorizes a stalled source response body stream as a timeout failure', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(
          new ReadableStream({
            pull() {
              throw Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' });
            },
          }),
          { status: 200, headers: { 'content-type': 'text/html' } },
        ),
      );

      const res = await handleProxyRequest(
        createSourceVerifyRequest(),
        { ...defaultEnv, APP_SECRET: 'secret123' },
      );
      const body = await res.json() as { results: Array<Record<string, unknown>> };

      expect(res.status).toBe(200);
      expect(body.results[0]).toMatchObject({
        sourceId: 'source-1',
        ok: false,
        failure: {
          sourceId: 'source-1',
          reason: 'timeout',
          relatedVerifiedSourceIds: [],
        },
      });
    });

    // the whole batch has a cumulative wall-clock budget. Once it is
    // exceeded, remaining sources return `'timeout'` WITHOUT being fetched, so a
    // batch of slow sources yields a partial result set in order instead of
    // stacking up to 25 sequential per-source timeouts.
    it('returns partial timeout results once the overall verify budget is exceeded', async () => {
      let mockNow = 1_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => mockNow);
      const readable = readableWords(90);
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        // Each processed source "spends" 30s, exceeding the 25s batch budget.
        mockNow += 30_000;
        return new Response(`<html><title>Good Source</title><body>${readable}</body></html>`, {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      });

      const res = await handleProxyRequest(
        createSourceVerifyRequest({
          body: {
            sources: [
              { sourceId: 's1', url: 'https://example.com/1', origin: 'research' },
              { sourceId: 's2', url: 'https://example.com/2', origin: 'research' },
              { sourceId: 's3', url: 'https://example.com/3', origin: 'research' },
            ],
          },
        }),
        { ...defaultEnv, APP_SECRET: 'secret123' },
      );
      const body = await res.json() as { results: Array<Record<string, unknown>> };

      expect(res.status).toBe(200);
      expect(body.results).toHaveLength(3);
      expect(body.results[0]).toMatchObject({ sourceId: 's1', ok: true });
      expect(body.results[1]).toMatchObject({
        sourceId: 's2',
        ok: false,
        failure: { sourceId: 's2', reason: 'timeout', relatedVerifiedSourceIds: [] },
      });
      expect(body.results[2]).toMatchObject({
        sourceId: 's3',
        ok: false,
        failure: { sourceId: 's3', reason: 'timeout', relatedVerifiedSourceIds: [] },
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('returns 429 when source verification utility throttling rejects the request', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.mocked(rateLimit.checkSourceVerificationRateLimit).mockResolvedValueOnce({
        allowed: false,
        reason: 'Source verification limit exceeded.',
        retryAfterSeconds: 37,
      });

      const res = await handleProxyRequest(
        createSourceVerifyRequest(),
        { ...defaultEnv, APP_SECRET: 'secret123' },
      );
      const body = await res.json() as Record<string, unknown>;

      expect(res.status).toBe(429);
      expect(res.headers.get('Retry-After')).toBe('37');
      expect(body).toMatchObject({
        error: 'Rate limited',
        details: 'Source verification limit exceeded.',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'source_verify_rejected',
          status: 429,
          authType: 'byok',
          errorKind: 'throttled',
          sourceCount: 1,
          userSourceCount: 1,
          researchSourceCount: 0,
        }),
      );
      warnSpy.mockRestore();
    });

    it('does not call generation quota helpers for /v1/source/verify', async () => {
      const readable = readableWords(90);
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(`<html><title>Quota Proof</title><body>${readable}</body></html>`, {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
      );

      const res = await handleProxyRequest(
        createSourceVerifyRequest(),
        { ...defaultEnv, APP_SECRET: 'secret123' },
      );

      expect(res.status).toBe(200);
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
});
