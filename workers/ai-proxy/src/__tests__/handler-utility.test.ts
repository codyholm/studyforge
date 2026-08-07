/**
 * Handler integration tests — diagnostic, scrape, and parse utility routes.
 *
 * Split from handler.test.ts (the handler-test split): /v1/diag/*, /v1/scrape, and
 * /v1/parse. The transport layer is mocked to isolate handler logic.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Buffer } from 'node:buffer';
import { strToU8, zipSync } from 'fflate';
import { handleProxyRequest } from '../handler.js';
import { AI_INFRASTRUCTURE_LIMITS } from '../shared-ai-config.js';
import * as rateLimit from '../rate-limit.js';
import * as dnsResolve from '../dns-resolve.js';
import { createRequest, defaultEnv, readableWords } from './handler-test-utils.js';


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

function createDocxBase64(documentXml: string): string {
  const archive = zipSync({
    'word/document.xml': strToU8(documentXml),
  });

  return Buffer.from(archive).toString('base64');
}

function createDiagnosticRequest(options: {
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  body?: string;
} = {}): Request {
  const method = options.method ?? 'GET';
  const headers = new Headers({
    'Content-Type': 'application/json',
    'X-Device-ID': 'test-device',
    'X-Auth-Type': 'byok',
    'X-BYOK-Key': 'test-api-key',
    ...options.headers,
  });
  const init: RequestInit = { method, headers };

  if (options.body !== undefined) {
    init.body = options.body;
  }

  return new Request(`http://localhost:8787${options.path ?? '/v1/diag/ping'}`, init);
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

  // -----------------------------------------------------------------------
  // Utility endpoints
  // -----------------------------------------------------------------------
  describe('diagnostic endpoints', () => {
    it('returns request metadata for authenticated GET /v1/diag/ping without rate limiting', async () => {
      const req = createDiagnosticRequest({
        headers: {
          Authorization: 'Bearer secret123',
          'X-Request-ID': 'diag-ping-1',
        },
      });
      Object.defineProperty(req, 'cf', {
        value: { httpProtocol: 'HTTP/3' },
      });

      const res = await handleProxyRequest(req, { ...defaultEnv, APP_SECRET: 'secret123' });
      const body = await res.json() as {
        ok: boolean;
        method: string;
        path: string;
        bodyChars: number;
        bodyBytes: number;
        requestId: string;
        httpProtocol: string;
        headers: Record<string, unknown>;
      };

      expect(res.status).toBe(200);
      expect(body).toMatchObject({
        ok: true,
        method: 'GET',
        path: '/v1/diag/ping',
        bodyChars: 0,
        bodyBytes: 0,
        requestId: 'diag-ping-1',
        httpProtocol: 'HTTP/3',
      });
      expect(body.headers).toMatchObject({
        authType: 'byok',
        contentType: 'application/json',
        deviceIdLength: 'test-device'.length,
        hasAuthorization: true,
        hasByokKey: true,
        requestId: 'diag-ping-1',
      });
      const serializedBody = JSON.stringify(body);
      expect(serializedBody).not.toContain('secret123');
      expect(serializedBody).not.toContain('test-api-key');
      expect(rateLimit.checkRateLimit).not.toHaveBeenCalled();
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();
    });

    it('returns body length metadata for authenticated POST /v1/diag/echo', async () => {
      const bodyText = JSON.stringify({ hello: 'world' });
      const req = createDiagnosticRequest({
        method: 'POST',
        path: '/v1/diag/echo',
        headers: { 'X-Request-ID': 'diag-echo-1' },
        body: bodyText,
      });

      const res = await handleProxyRequest(req, defaultEnv);
      const body = await res.json() as {
        method: string;
        path: string;
        bodyChars: number;
        bodyBytes: number;
        requestId: string;
      };

      expect(res.status).toBe(200);
      expect(body).toMatchObject({
        method: 'POST',
        path: '/v1/diag/echo',
        bodyChars: bodyText.length,
        bodyBytes: new TextEncoder().encode(bodyText).byteLength,
        requestId: 'diag-echo-1',
      });
    });

    it('rejects oversized POST /v1/diag/echo bodies', async () => {
      const req = createDiagnosticRequest({
        method: 'POST',
        path: '/v1/diag/echo',
        body: 'x'.repeat(AI_INFRASTRUCTURE_LIMITS.proxyRequestBodyMaxChars + 1),
      });

      const res = await handleProxyRequest(req, defaultEnv);
      const body = await res.json() as { error: string };

      expect(res.status).toBe(413);
      expect(body.error).toBe('Diagnostic body too large');
      expect(rateLimit.checkRateLimit).not.toHaveBeenCalled();
    });

    it('requires APP_SECRET on diagnostic routes when configured', async () => {
      const req = createDiagnosticRequest();

      const res = await handleProxyRequest(req, { ...defaultEnv, APP_SECRET: 'secret123' });

      expect(res.status).toBe(401);
      expect(rateLimit.checkRateLimit).not.toHaveBeenCalled();
    });

    it('returns 405 when a diagnostic path uses the wrong method', async () => {
      const req = createDiagnosticRequest({
        method: 'POST',
        path: '/v1/diag/ping',
        body: '{}',
      });

      const res = await handleProxyRequest(req, defaultEnv);

      expect(res.status).toBe(405);
    });
  });

  describe('utility endpoints', () => {
    it('requires APP_SECRET on /v1/scrape when configured', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('<html><body>Hello</body></html>', { status: 200 }),
      );
      const req = createRequest({
        path: '/v1/scrape',
        body: { url: 'https://example.com' },
      });

      const res = await handleProxyRequest(req, { ...defaultEnv, APP_SECRET: 'secret123' });

      expect(res.status).toBe(401);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('requires device headers on /v1/scrape', async () => {
      const req = new Request('http://localhost:8787/v1/scrape', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Auth-Type': 'free',
        },
        body: JSON.stringify({ url: 'https://example.com' }),
      });

      const res = await handleProxyRequest(req, defaultEnv);

      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toMatchObject({ error: 'Missing X-Device-ID header' });
    });

    it('requires a valid auth type on /v1/parse', async () => {
      const req = createRequest({
        path: '/v1/parse',
        headers: { 'X-Auth-Type': 'invalid' },
        body: {
          content: Buffer.from('(Hello world)').toString('base64'),
          mimeType: 'application/pdf',
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);

      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toMatchObject({ error: 'Invalid or missing X-Auth-Type header' });
    });

    it('applies utility throttling to /v1/scrape before fetching', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('<html><body>Hello</body></html>', { status: 200 }),
      );
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.mocked(rateLimit.checkSourceVerificationRateLimit).mockResolvedValueOnce({
        allowed: false,
        reason: 'Source verification limit exceeded.',
        retryAfterSeconds: 42,
      });

      const req = createRequest({
        path: '/v1/scrape',
        body: { url: 'https://example.com' },
      });

      const res = await handleProxyRequest(req, defaultEnv);

      expect(res.status).toBe(429);
      expect(res.headers.get('Retry-After')).toBe('42');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(rateLimit.checkSourceVerificationRateLimit).toHaveBeenCalledWith(
        'test-device',
        'byok',
        undefined,
        undefined,
      );
      expect(rateLimit.checkRateLimit).not.toHaveBeenCalled();
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'source_scrape_rejected',
          status: 429,
          authType: 'byok',
          errorKind: 'throttled',
        }),
      );
      warnSpy.mockRestore();
    });

    it('caps /v1/scrape request bodies before parsing JSON', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const req = new Request('http://localhost:8787/v1/scrape', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Device-ID': 'test-device',
          'X-Auth-Type': 'byok',
          'X-BYOK-Key': 'test-api-key',
          'X-Request-ID': 'scrape-too-large-1',
        },
        body: 'x'.repeat((16 * 1024) + 1),
      });

      const res = await handleProxyRequest(req, defaultEnv);

      expect(res.status).toBe(413);
      await expect(res.json()).resolves.toMatchObject({ error: 'Scrape body too large' });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'source_scrape_rejected',
          status: 413,
          authType: 'byok',
          requestId: 'scrape-too-large-1',
          errorKind: 'body-too-large',
        }),
      );
      warnSpy.mockRestore();
    });

    // a scrape whose upstream fetch times out surfaces the `'timeout'`
    // reason as a 504 (gateway timeout), distinct from the 502 used for generic
    // `'unreachable'` failures.
    it('returns 504 when a scrape source fetch times out', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(
        Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' }),
      );
      const req = createRequest({
        path: '/v1/scrape',
        body: { url: 'https://example.com/slow' },
      });

      const res = await handleProxyRequest(req, defaultEnv);

      expect(res.status).toBe(504);
      await expect(res.json()).resolves.toMatchObject({ error: 'Source fetch timed out.' });
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://example.com/slow',
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();
    });

    it('uses utility throttling without recording generation usage for successful /v1/scrape requests', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const readable = readableWords(90);
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(`<html><title>Example &amp; Title</title><body>Hello <b>world</b> ${readable}</body></html>`, {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
      );
      const req = createRequest({
        path: '/v1/scrape',
        headers: { 'X-Request-ID': 'scrape-request-1' },
        body: { url: 'https://example.com' },
      });

      const res = await handleProxyRequest(req, defaultEnv);
      const body = await res.json() as Record<string, string>;

      expect(res.status).toBe(200);
      expect(body.title).toBe('Example & Title');
      expect(body.text).toContain('Hello world');
      expect(rateLimit.checkSourceVerificationRateLimit).toHaveBeenCalledWith(
        'test-device',
        'byok',
        undefined,
        undefined,
      );
      expect(rateLimit.checkRateLimit).not.toHaveBeenCalled();
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();

      const logCall = logSpy.mock.calls.find(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'source_scrape_usage',
      );
      expect(logCall).toBeDefined();

      const payload = logCall?.[0] as Record<string, unknown>;
      expect(payload).toMatchObject({
        event: 'source_scrape_usage',
        status: 200,
        authType: 'byok',
        requestId: 'scrape-request-1',
        ok: true,
        finalUrlChanged: false,
        contentType: 'text/html',
      });
      expect(payload.textChars).toEqual(expect.any(Number));

      const serializedPayload = JSON.stringify(payload);
      expect(serializedPayload).not.toContain('https://example.com');
      expect(serializedPayload).not.toContain('Example & Title');
      expect(serializedPayload).not.toContain('Hello world');
      logSpy.mockRestore();
    });

    it('rejects full scrape responses with too little readable text', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('<html><title>Thin</title><body>Hello world</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
      );
      const req = createRequest({
        path: '/v1/scrape',
        body: { url: 'https://example.com/thin' },
      });

      const res = await handleProxyRequest(req, defaultEnv);

      expect(res.status).toBe(502);
      await expect(res.json()).resolves.toMatchObject({
        error: 'Source does not expose enough readable text for inspection.',
      });
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();
    });

    it('rejects unsafe redirects during full scrape ingestion', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(null, {
          status: 302,
          headers: { location: 'http://127.0.0.1/admin' },
        }),
      );
      const req = createRequest({
        path: '/v1/scrape',
        body: { url: 'https://example.com/redirect' },
      });

      const res = await handleProxyRequest(req, defaultEnv);

      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toMatchObject({
        error: 'Redirect target is not safe to fetch.',
      });
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://example.com/redirect',
        expect.objectContaining({ redirect: 'manual' }),
      );
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();
    });

    it('rejects a scrape whose public hostname resolves to a private IP (DNS SSRF)', async () => {
      vi.mocked(dnsResolve.resolveHostIps).mockResolvedValueOnce(['169.254.169.254']);
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const req = createRequest({
        path: '/v1/scrape',
        body: { url: 'https://metadata.example.com/latest/meta-data' },
      });

      const res = await handleProxyRequest(req, defaultEnv);

      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toMatchObject({
        error: 'URL is not safe to fetch.',
      });
      expect(dnsResolve.resolveHostIps).toHaveBeenCalledWith('metadata.example.com');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();
    });

    it('returns 413 when scraped content exceeds 2 MB', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('tiny body', {
          status: 200,
          headers: {
            'content-length': String((2 * 1024 * 1024) + 1),
          },
        }),
      );
      const req = createRequest({
        path: '/v1/scrape',
        body: { url: 'https://example.com' },
      });

      const res = await handleProxyRequest(req, defaultEnv);

      expect(res.status).toBe(413);
      await expect(res.json()).resolves.toMatchObject({ error: 'Fetched content too large' });
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();
    });

    // /v1/parse now reads the raw body under a byte cap BEFORE JSON.parse,
    // mirroring /v1/scrape and /v1/source/verify, so an oversized upload is
    // rejected with a 413 without being buffered as parsed JSON. Auth tier is
    // unchanged (still generation-tier via enforceRequestAccess).
    it('caps /v1/parse request bodies before parsing JSON', async () => {
      const req = new Request('http://localhost:8787/v1/parse', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Device-ID': 'test-device',
          'X-Auth-Type': 'byok',
          'X-BYOK-Key': 'test-api-key',
          Authorization: 'Bearer secret123',
        },
        body: 'x'.repeat((15 * 1024 * 1024) + 1),
      });

      const res = await handleProxyRequest(req, { ...defaultEnv, APP_SECRET: 'secret123' });

      expect(res.status).toBe(413);
      await expect(res.json()).resolves.toMatchObject({ error: 'Parse body too large' });
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();
    });

    it('records usage for successful /v1/parse requests and extracts DOCX text from a ZIP', async () => {
      const docxBase64 = createDocxBase64(
        [
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          '<w:body>',
          '<w:p><w:r><w:t>Hello</w:t></w:r><w:r><w:t xml:space="preserve"> world</w:t></w:r></w:p>',
          '<w:p><w:r><w:t>Next</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>line &amp; more</w:t></w:r></w:p>',
          '</w:body>',
          '</w:document>',
        ].join(''),
      );
      const req = createRequest({
        path: '/v1/parse',
        headers: { Authorization: 'Bearer secret123' },
        body: {
          content: docxBase64,
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        },
      });

      const res = await handleProxyRequest(req, { ...defaultEnv, APP_SECRET: 'secret123' });
      const body = await res.json() as Record<string, string>;

      expect(res.status).toBe(200);
      expect(body.text).toBe('Hello world\nNext\tline & more');
      expect(rateLimit.recordUsage).toHaveBeenCalledWith('test-device', 'byok', undefined, undefined);
    });
  });
});
