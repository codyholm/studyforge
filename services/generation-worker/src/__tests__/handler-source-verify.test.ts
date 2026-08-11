/**
 * Handler integration tests — /v1/source/verify.
 *
 * Covers the source verification endpoint. The transport layer is mocked
 * to isolate handler logic.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleProxyRequest } from '../handler.js';
import * as rateLimit from '../rate-limit.js';
import * as dnsResolve from '../dns-resolve.js';
import { createRequest, defaultEnv, readableWords, createSourceVerifyRequest } from './handler-test-utils.js';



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

    // A source fetch that never completes must be bounded by a per-fetch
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

    // A stalled response body stream (headers arrive, body never yields)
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

    // The whole batch has a cumulative wall-clock budget. Once it is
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
