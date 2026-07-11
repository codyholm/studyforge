/**
 * Handler integration tests.
 *
 * Tests request validation, auth, rate limiting, idempotency, and
 * transport dispatch in handleProxyRequest(). The transport layer
 * is mocked to isolate handler logic.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Buffer } from 'node:buffer';
import { strToU8, zipSync } from 'fflate';
import { handleProxyRequest, stripByokKey } from '../handler.js';
import { VercelAITransport } from '../transports/vercel-ai.js';
import { AI_BUDGETS } from '../budgets.js';
import { ERROR_MESSAGE_MAX_CHARS, TRUNCATION_SUFFIX } from '../redaction.js';
import * as rateLimit from '../rate-limit.js';
import * as dnsResolve from '../dns-resolve.js';
import * as providers from '../providers.js';
import type { ProxyCompletionRequest, ProxyEnv } from '../types.js';
import { createFakeDeviceGuard, withFailingCompleteRequest } from './fake-device-guard.js';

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

function createRequest(options: {
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  body?: unknown;
} = {}): Request {
  const url = `http://localhost:8787${options.path ?? '/v1/complete'}`;
  const headers = new Headers({
    'Content-Type': 'application/json',
    'X-Device-ID': 'test-device',
    'X-Auth-Type': 'byok',
    'X-BYOK-Key': 'test-api-key',
    ...options.headers,
  });

  return new Request(url, {
    method: options.method ?? 'POST',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : JSON.stringify({
      providerId: 'anthropic',
      modelId: 'claude-sonnet',
      request: {
        messages: [{ role: 'user', content: 'Hello' }],
        maxTokens: 100,
      },
    }),
  });
}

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

const tinyDiagnosticCompletionPayload = {
  stage: 'analysis',
  providerId: 'synthetic',
  modelId: 'hf:moonshotai/Kimi-K2.6',
  request: {
    system: 'Reply with one short sentence for a StudyForge network diagnostic.',
    messages: [{ role: 'user', content: 'Say diagnostic ok.' }],
    maxTokens: 24,
    temperature: 0,
    responseFormat: 'text',
  },
  stream: false,
} satisfies ProxyCompletionRequest;

const defaultEnv: ProxyEnv = {
  ANTHROPIC_KEY: 'proxy-key',
  GOOGLE_KEY: 'proxy-key',
  OPENAI_KEY: 'proxy-key',
  SYNTHETIC_API_KEY: 'proxy-key',
};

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

function readableWords(count: number): string {
  return Array.from({ length: count }, (_, index) => `verification-word-${index}`).join(' ');
}

function createSourceVerifyRequest(options: {
  headers?: Record<string, string>;
  body?: unknown;
} = {}): Request {
  return createRequest({
    path: '/v1/source/verify',
    headers: { Authorization: 'Bearer secret123', ...options.headers },
    body: options.body ?? {
      sources: [{
        sourceId: 'source-1',
        url: 'https://example.com/article',
        title: 'Provided title',
        origin: 'user',
      }],
    },
  });
}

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
        body: 'x'.repeat(AI_BUDGETS.proxyRequestBodyMaxChars + 1),
      });

      const res = await handleProxyRequest(req, defaultEnv);
      const body = await res.json() as Record<string, unknown>;

      expect(res.status).toBe(413);
      expect(body.error).toBe('Request body too large');
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'completion_rejected',
          bodyChars: AI_BUDGETS.proxyRequestBodyMaxChars + 1,
          error: 'Request body too large',
          status: 413,
        }),
      );
      warnSpy.mockRestore();
    });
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
        body: 'x'.repeat(AI_BUDGETS.proxyRequestBodyMaxChars + 1),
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

    it('verifies a readable prefix even when the response declares a large size', async () => {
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
        ok: true,
        verified: {
          status: 'verified',
          finalUrl: 'https://example.com/article',
          fetchedTitle: 'Large Header',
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
        error: 'Source does not expose enough readable text for ingestion.',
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

  // -----------------------------------------------------------------------
  // Feature flags
  // -----------------------------------------------------------------------
  describe('feature flags', () => {
    it('returns 503 when streaming is disabled', async () => {
      const req = createRequest({
        body: {
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          request: { messages: [{ role: 'user', content: 'Hello' }] },
          stream: true,
        },
      });
      const res = await handleProxyRequest(req, {
        ...defaultEnv,
        PROXY_DISABLE_STREAMING: 'true',
      });
      expect(res.status).toBe(503);
    });

    it('returns 503 when research is disabled and request is research', async () => {
      const req = createRequest({
        body: {
          stage: 'research',
          providerId: 'google',
          modelId: 'gemini-2.0-flash',
          request: {
            system: 'Return ONLY a valid JSON research report.',
            messages: [{ role: 'user', content: 'Hello' }],
            tools: ['web_search'],
          },
        },
      });
      const res = await handleProxyRequest(req, {
        ...defaultEnv,
        PROXY_DISABLE_RESEARCH: 'true',
      });
      expect(res.status).toBe(503);
    });
  });

  // -----------------------------------------------------------------------
  // Transport dispatch
  // -----------------------------------------------------------------------
  describe('transport dispatch', () => {
    it('logs per-call usage metadata without prompt content', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const req = createRequest({
        body: {
          stage: 'research',
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          request: {
            messages: [{ role: 'user', content: 'Hello' }],
            maxTokens: 32000,
            tools: ['web_search'],
          },
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(200);

      const usageCall = logSpy.mock.calls.find(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'completion_usage',
      );
      expect(usageCall).toBeDefined();

      const payload = usageCall?.[0] as Record<string, unknown>;
      expect(payload).toMatchObject({
        event: 'completion_usage',
        status: 200,
        stage: 'research',
        providerId: 'anthropic',
        modelId: 'claude-sonnet',
        authType: 'byok',
        structured: false,
        stream: false,
        toolCallCount: 0,
        sourceCount: 0,
        searchProvider: undefined,
        searchQueryCount: 0,
        searchResultCount: 0,
        searchDurationMs: undefined,
        stepCount: 1,
        inputTokens: 10,
        outputTokens: 20,
        totalTokens: 30,
        maxTokens: 32000,
        finishReason: 'stop',
      });
      expect(JSON.stringify(payload)).not.toContain('Hello');
      logSpy.mockRestore();
    });

    it('logs Synthetic search metadata without logging prompt or snippets', async () => {
      const privatePrompt = 'private prompt token sf-private-prompt-123';
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const req = createRequest({
        body: {
          stage: 'research',
          providerId: 'synthetic',
          modelId: 'synthetic-research-model',
          request: {
            messages: [{ role: 'user', content: privatePrompt }],
            maxTokens: 32000,
            tools: ['web_search'],
          },
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(200);

      const usageCall = logSpy.mock.calls.find(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'completion_usage',
      );
      expect(usageCall).toBeDefined();

      const payload = usageCall?.[0] as Record<string, unknown>;
      expect(payload).toMatchObject({
        event: 'completion_usage',
        providerId: 'synthetic',
        modelId: 'synthetic-research-model',
        searchProvider: 'synthetic',
        searchQueryCount: 1,
        searchResultCount: 1,
        searchDurationMs: 33,
      });

      const serializedPayload = JSON.stringify(payload);
      expect(serializedPayload).not.toContain(privatePrompt);
      expect(serializedPayload).not.toContain('Synthetic private source title');
      expect(serializedPayload).not.toContain('Synthetic private source snippet');
      logSpy.mockRestore();
    });

    it('returns 200 with completion response', async () => {
      const req = createRequest();
      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(200);

      const body = await res.json() as Record<string, unknown>;
      expect(body.content).toBe('mock response');
      expect(body.usage).toEqual({ inputTokens: 10, outputTokens: 20 });
    });

    it('routes a tiny valid network diagnostic completion probe through the non-streaming handler', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const req = createRequest({
        headers: { 'X-Request-ID': 'netdiag-test-valid' },
        body: tinyDiagnosticCompletionPayload,
      });

      const res = await handleProxyRequest(req, defaultEnv);
      const body = await res.json() as Record<string, unknown>;

      expect(res.status).toBe(200);
      expect(body.content).toBe('synthetic response');
      expect(body.usage).toEqual({ inputTokens: 10, outputTokens: 20 });
      // the completion path counts the attempt up front via the
      // atomic beginRequest gate (one timing) rather than recordUsage-on-success.
      expect(rateLimit.checkRateLimit).toHaveBeenCalledWith('test-device', 'byok', undefined, undefined);
      expect(rateLimit.beginRequest).toHaveBeenCalledWith(
        'test-device',
        expect.objectContaining({ authType: 'byok', adminBypass: false, requestId: 'netdiag-test-valid' }),
        undefined,
      );
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();

      const usageCall = logSpy.mock.calls.find(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'completion_usage',
      );
      expect(usageCall).toBeDefined();

      const payload = usageCall?.[0] as Record<string, unknown>;
      expect(payload).toMatchObject({
        event: 'completion_usage',
        status: 200,
        stage: 'analysis',
        providerId: 'synthetic',
        modelId: 'hf:moonshotai/Kimi-K2.6',
        authType: 'byok',
        requestId: 'netdiag-test-valid',
        structured: false,
        stream: false,
        toolCallCount: 0,
        sourceCount: 1,
        searchProvider: 'synthetic',
        searchQueryCount: 1,
        searchResultCount: 1,
        searchDurationMs: 33,
        stepCount: 1,
        inputTokens: 10,
        outputTokens: 20,
        totalTokens: 30,
        maxTokens: 24,
        finishReason: 'stop',
      });
      expect(JSON.stringify(payload)).not.toContain('Say diagnostic ok.');
      logSpy.mockRestore();
    });

    it('returns SSE stream for stream=true requests', async () => {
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
    });

    it('returns structured output for structured=true requests', async () => {
      const req = createRequest({
        body: {
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          request: { messages: [{ role: 'user', content: 'Generate' }], maxTokens: 1000 },
          structured: true,
        },
      });
      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(200);

      const body = await res.json() as Record<string, unknown>;
      expect(body.content).toBe('{"test": true}');
    });

    it('uses a pre-normalization schema for structured model sources', async () => {
      const req = createRequest({
        body: {
          providerId: 'anthropic',
          modelId: 'malformed-model-sources',
          request: { messages: [{ role: 'user', content: 'Generate' }], maxTokens: 1000 },
          structured: true,
        },
      });
      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(200);

      const body = await res.json() as Record<string, unknown>;
      expect(String(body.content)).toContain('"sources"');
    });

    it('masks provider error messages for normal structured failures', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const req = createRequest({
        body: {
          providerId: 'anthropic',
          modelId: 'throw-structured',
          request: { messages: [{ role: 'user', content: 'Generate secret prompt' }], maxTokens: 1000 },
          structured: true,
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(500);

      const body = await res.json() as Record<string, unknown>;
      // Masking string is unchanged; requestId/failureKind are additive only.
      expect(body.error).toBe('Proxy request failed');
      expect(body.failureKind).toBe('sdk-api-call-error');
      expect(body.details).toBeUndefined();

      const errorCall = errorSpy.mock.calls.find(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'completion_error',
      );
      expect(errorCall).toBeDefined();

      const payload = errorCall?.[0] as Record<string, unknown>;
      expect(payload).toMatchObject({
        event: 'completion_error',
        stage: 'generation',
        providerId: 'anthropic',
        modelId: 'throw-structured',
        authType: 'byok',
        structured: true,
        stream: false,
        maxTokens: 1000,
        failureKind: 'sdk-api-call-error',
        errorName: 'AI_APICallError',
        errorMessage: 'upstream timed out',
        statusCode: 504,
        code: 'gateway_timeout',
        isRetryable: true,
        upstreamUrlHost: 'api.synthetic.new',
        upstreamUrlPath: '/openai/v1/chat/completions',
        upstreamResponseHeaders: {
          'cf-ray': 'test-ray-123-SEA',
          'content-type': 'application/json',
          server: 'cloudflare',
        },
        responseBodySnippet: '{"error":"[redacted]"}',
      });
      expect(JSON.stringify(payload)).not.toContain('Generate secret prompt');
      expect(JSON.stringify(payload)).not.toContain('Private source title');
      expect(JSON.stringify(payload)).not.toContain('Private source text');
      expect(JSON.stringify(payload)).not.toContain('authorization');
      expect(JSON.stringify(payload)).not.toContain('should-not-log');
      expect(JSON.stringify(payload)).not.toContain('set-cookie');
      errorSpy.mockRestore();
    });

    it('logs sanitized Synthetic search error snippets', async () => {
      const unsanitizedPromptKey = 'sf-unsanitized-prompt-key-456';
      const unsanitizedByokKey = 'sk-live-unsanitized-search-key';
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const req = createRequest({
        headers: { 'X-BYOK-Key': unsanitizedByokKey },
        body: {
          stage: 'research',
          providerId: 'synthetic',
          modelId: 'throw-synthetic-search',
          request: {
            messages: [{ role: 'user', content: `Search with ${unsanitizedPromptKey}` }],
            maxTokens: 32000,
            tools: ['web_search'],
          },
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(500);

      const errorCall = errorSpy.mock.calls.find(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'completion_error',
      );
      expect(errorCall).toBeDefined();

      const payload = errorCall?.[0] as Record<string, unknown>;
      expect(payload).toMatchObject({
        event: 'completion_error',
        providerId: 'synthetic',
        modelId: 'throw-synthetic-search',
        errorName: 'WebSearchError',
        statusCode: 401,
        responseBodySnippet: '{"error":"[redacted]"}',
      });

      const serializedPayload = JSON.stringify(payload);
      expect(serializedPayload).not.toContain(unsanitizedPromptKey);
      expect(serializedPayload).not.toContain(unsanitizedByokKey);
      errorSpy.mockRestore();
    });

    it('includes requestId and failureKind in the masked failure payload', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const req = createRequest({
        headers: { 'X-Request-ID': 'req-masked-123' },
        body: {
          providerId: 'anthropic',
          modelId: 'throw-structured',
          request: { messages: [{ role: 'user', content: 'Generate secret prompt' }], maxTokens: 1000 },
          structured: true,
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(500);

      const body = await res.json() as Record<string, unknown>;
      expect(body).toEqual({
        error: 'Proxy request failed',
        requestId: 'req-masked-123',
        failureKind: 'sdk-api-call-error',
      });
      errorSpy.mockRestore();
    });

    it('returns bounded provider details plus requestId/failureKind for admin-bypassed structured failures', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const req = createRequest({
        headers: { 'X-Admin-Bypass': 'debug-secret', 'X-Request-ID': 'req-admin-benign' },
        body: {
          providerId: 'anthropic',
          modelId: 'throw-structured',
          request: { messages: [{ role: 'user', content: 'Generate secret prompt' }], maxTokens: 1000 },
          structured: true,
        },
      });

      const res = await handleProxyRequest(req, { ...defaultEnv, ADMIN_SECRET: 'debug-secret' });
      expect(res.status).toBe(500);

      const body = await res.json() as Record<string, unknown>;
      // For a benign short provider message the error/details values are UNCHANGED
      // (mobile adapters.test.ts mirrors this exact shape); requestId + failureKind
      // are additive only, so old mobile clients parse the response unchanged.
      expect(body).toEqual({
        error: 'upstream timed out',
        details: 'AI_APICallError | status 504 | code gateway_timeout | upstream timed out',
        requestId: 'req-admin-benign',
        failureKind: 'sdk-api-call-error',
      });
      expect(rateLimit.checkRateLimit).not.toHaveBeenCalled();
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    it('bounds and redacts a hostile provider error on the admin-bypass path and in logs', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const secret = 'sk-live-HOSTILE-SECRET-doNotLog-9f8e7d6c5b4a';
      const req = createRequest({
        headers: { 'X-Admin-Bypass': 'debug-secret', 'X-Request-ID': 'req-admin-hostile' },
        body: {
          providerId: 'anthropic',
          modelId: 'throw-hostile-upstream',
          request: { messages: [{ role: 'user', content: 'x' }], maxTokens: 1000 },
          structured: true,
        },
      });

      const res = await handleProxyRequest(req, { ...defaultEnv, ADMIN_SECRET: 'debug-secret' });
      expect(res.status).toBe(500);

      const body = await res.json() as Record<string, unknown>;
      // Shape preserved (error + details keys), values bounded/redacted, fields additive.
      expect(typeof body.error).toBe('string');
      expect(typeof body.details).toBe('string');
      expect(body.failureKind).toBe('sdk-api-call-error');
      expect(body.requestId).toBe('req-admin-hostile');
      // The fake secret appears NOWHERE in the response body.
      expect(JSON.stringify(body)).not.toContain(secret);
      // The client `error` message is bounded (length-capped with the truncation suffix).
      expect((body.error as string).length).toBeLessThanOrEqual(
        ERROR_MESSAGE_MAX_CHARS + TRUNCATION_SUFFIX.length,
      );

      // The fake secret appears NOWHERE in the structured log line either.
      const errorCall = errorSpy.mock.calls.find(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'completion_error',
      );
      expect(errorCall).toBeDefined();
      const logPayload = errorCall?.[0] as Record<string, unknown>;
      expect(JSON.stringify(logPayload)).not.toContain(secret);
      expect(logPayload.failureKind).toBe('sdk-api-call-error');
      expect((logPayload.errorMessage as string).length).toBeLessThanOrEqual(
        ERROR_MESSAGE_MAX_CHARS + TRUNCATION_SUFFIX.length,
      );
      expect(logPayload.responseBodySnippet).toBe('{"error":"[redacted]"}');
      errorSpy.mockRestore();
    });

    it('summarizes RetryError with a redacted one-level lastError drill-down and attempt count', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const req = createRequest({
        body: {
          providerId: 'anthropic',
          modelId: 'throw-retry-error',
          request: { messages: [{ role: 'user', content: 'x' }], maxTokens: 1000 },
          structured: true,
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(500);

      const errorCall = errorSpy.mock.calls.find(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'completion_error',
      );
      const logPayload = errorCall?.[0] as Record<string, unknown>;
      expect(logPayload.failureKind).toBe('sdk-retry-error');
      expect(logPayload.retryAttempts).toBe(3);

      const lastError = logPayload.lastError as Record<string, unknown>;
      expect(lastError).toBeDefined();
      expect(lastError.failureKind).toBe('sdk-api-call-error');
      expect(lastError.statusCode).toBe(529);
      expect(lastError.responseBodySnippet).toBe('{"error":"[redacted]"}');
      // The nested lastError never drills down further (one level only).
      expect(lastError.lastError).toBeUndefined();
      // The nested private prompt never leaks.
      expect(JSON.stringify(logPayload)).not.toContain('nested secret prompt');
      errorSpy.mockRestore();
    });

    it('records NoObjectGeneratedError output as a length only, never content', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const rawOutput = 'PRIVATE MODEL OUTPUT DERIVED FROM SOURCE MATERIAL '.repeat(10);
      const req = createRequest({
        body: {
          providerId: 'anthropic',
          modelId: 'throw-no-object',
          request: { messages: [{ role: 'user', content: 'x' }], maxTokens: 1000 },
          structured: true,
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(500);

      const errorCall = errorSpy.mock.calls.find(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'completion_error',
      );
      const logPayload = errorCall?.[0] as Record<string, unknown>;
      expect(logPayload.failureKind).toBe('sdk-no-object-generated');
      expect(logPayload.textChars).toBe(rawOutput.length);
      // The raw model output content never appears in the log.
      expect(JSON.stringify(logPayload)).not.toContain('PRIVATE MODEL OUTPUT');
      errorSpy.mockRestore();
    });

    it('uses FetchTransport when TRANSPORT_OVERRIDE=fetch', async () => {
      const req = createRequest();
      const res = await handleProxyRequest(req, {
        ...defaultEnv,
        TRANSPORT_OVERRIDE: 'fetch',
      });
      expect(res.status).toBe(200);

      const body = await res.json() as Record<string, unknown>;
      expect(body.content).toBe('fetch response');
    });

    describe('Sentry emission', () => {
      it('emits a Sentry envelope carrying requestId and failureKind when SENTRY_DSN is set', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const fetchSpy = vi
          .spyOn(globalThis, 'fetch')
          .mockResolvedValue(new Response(null, { status: 200 }));
        const req = createRequest({
          headers: { 'X-Request-ID': 'req-sentry-1' },
          body: {
            providerId: 'anthropic',
            modelId: 'throw-structured',
            request: { messages: [{ role: 'user', content: 'Generate secret prompt' }], maxTokens: 1000 },
            structured: true,
          },
        });

        const res = await handleProxyRequest(req, {
          ...defaultEnv,
          SENTRY_DSN: 'https://pub@o1.ingest.sentry.io/9',
        });
        expect(res.status).toBe(500);

        // The client response body is byte-identical to the no-DSN masked failure.
        const body = await res.json() as Record<string, unknown>;
        expect(body).toEqual({
          error: 'Proxy request failed',
          requestId: 'req-sentry-1',
          failureKind: 'sdk-api-call-error',
        });

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        const [endpoint, init] = fetchSpy.mock.calls[0];
        expect(endpoint).toBe('https://o1.ingest.sentry.io/api/9/envelope/');
        const envelope = String(init?.body);
        const event = JSON.parse(envelope.split('\n')[2]) as {
          tags: Record<string, string>;
          contexts: { completion_error: Record<string, unknown> };
        };
        expect(event.tags).toMatchObject({
          source: 'worker',
          request_id: 'req-sentry-1',
          failure_kind: 'sdk-api-call-error',
          stage: 'generation',
          provider_id: 'anthropic',
          model_id: 'throw-structured',
          upstream_host: 'api.synthetic.new',
          upstream_status: '504',
        });
        expect(event.contexts.completion_error).toMatchObject({ statusCode: 504 });
        // The envelope carries only the bounded/redacted summary — no prompt text.
        expect(envelope).not.toContain('Generate secret prompt');
        expect(envelope).not.toContain('Private source title');
        expect(envelope).not.toContain('should-not-log');

        fetchSpy.mockRestore();
        errorSpy.mockRestore();
      });

      it('never sends errorMessage to Sentry, even when a secret sits within the 300-char bound', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const fetchSpy = vi
          .spyOn(globalThis, 'fetch')
          .mockResolvedValue(new Response(null, { status: 200 }));
        const secret = 'sk-live-IN-BOUND-SECRET-doNotLog-9f8e7d6c5b4a';
        const req = createRequest({
          headers: { 'X-Request-ID': 'req-sentry-bound' },
          body: {
            providerId: 'anthropic',
            modelId: 'throw-hostile-upstream-in-bound',
            request: { messages: [{ role: 'user', content: 'x' }], maxTokens: 1000 },
            structured: true,
          },
        });

        const res = await handleProxyRequest(req, {
          ...defaultEnv,
          SENTRY_DSN: 'https://pub@o1.ingest.sentry.io/9',
        });
        expect(res.status).toBe(500);

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        const [, init] = fetchSpy.mock.calls[0];
        const envelope = String(init?.body);
        // The sentinel secret sits ~26 chars into the message — well inside the
        // 300-char bound where `errorMessage` would otherwise carry it verbatim.
        expect(envelope).not.toContain(secret);
        expect(envelope).not.toContain('Upstream provider error');

        const event = JSON.parse(envelope.split('\n')[2]) as {
          contexts: { completion_error: Record<string, unknown> };
        };
        // Explicit allowlist, not `{ ...summary }`: `errorMessage` is absent, and
        // no other (present or future) summary field rides along unannounced.
        expect(Object.keys(event.contexts.completion_error).sort()).toEqual(
          [
            'code',
            'errorName',
            'failureKind',
            'isRetryable',
            'responseBodySnippet',
            'statusCode',
            'type',
            'upstreamUrlHost',
          ].sort(),
        );
        expect(event.contexts.completion_error).toMatchObject({
          failureKind: 'sdk-api-call-error',
          errorName: 'AI_APICallError',
          statusCode: 500,
          code: 'invalid_request',
          type: 'invalid_request_error',
          isRetryable: false,
          upstreamUrlHost: 'api.synthetic.new',
        });

        fetchSpy.mockRestore();
        errorSpy.mockRestore();
      });

      it('normalizes a hostile client-supplied stage to "unknown" before it reaches Sentry', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const fetchSpy = vi
          .spyOn(globalThis, 'fetch')
          .mockResolvedValue(new Response(null, { status: 200 }));
        const hostileStage = 'x'.repeat(500);
        // No `structured`, no `tools`, no `system` — none of inferStage's heuristic
        // fallbacks fire, so an invalid `stage` must fall all the way to 'unknown'.
        const req = createRequest({
          headers: { 'X-Request-ID': 'req-sentry-stage' },
          body: {
            providerId: 'anthropic',
            modelId: 'throw-synthetic-search',
            request: { messages: [{ role: 'user', content: 'Search' }], maxTokens: 1000 },
            stage: hostileStage,
          },
        });

        const res = await handleProxyRequest(req, {
          ...defaultEnv,
          SENTRY_DSN: 'https://pub@o1.ingest.sentry.io/9',
        });
        expect(res.status).toBe(500);

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        const [, init] = fetchSpy.mock.calls[0];
        const envelope = String(init?.body);
        const event = JSON.parse(envelope.split('\n')[2]) as {
          message: string;
          tags: Record<string, string>;
        };
        expect(event.tags.stage).toBe('unknown');
        expect(event.message).toBe(`Worker completion failure: unknown - ${event.tags.failure_kind}`);
        expect(envelope).not.toContain(hostileStage);

        fetchSpy.mockRestore();
        errorSpy.mockRestore();
      });

      it('does not emit to Sentry when SENTRY_DSN is unset, and keeps the body identical', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const fetchSpy = vi
          .spyOn(globalThis, 'fetch')
          .mockResolvedValue(new Response(null, { status: 200 }));
        const req = createRequest({
          headers: { 'X-Request-ID': 'req-none' },
          body: {
            providerId: 'anthropic',
            modelId: 'throw-structured',
            request: { messages: [{ role: 'user', content: 'Generate secret prompt' }], maxTokens: 1000 },
            structured: true,
          },
        });

        const res = await handleProxyRequest(req, defaultEnv);
        expect(res.status).toBe(500);
        const body = await res.json() as Record<string, unknown>;
        expect(body).toEqual({
          error: 'Proxy request failed',
          requestId: 'req-none',
          failureKind: 'sdk-api-call-error',
        });
        expect(fetchSpy).not.toHaveBeenCalled();

        fetchSpy.mockRestore();
        errorSpy.mockRestore();
      });

      it('does not emit to Sentry on a successful completion', async () => {
        const fetchSpy = vi
          .spyOn(globalThis, 'fetch')
          .mockResolvedValue(new Response(null, { status: 200 }));

        const res = await handleProxyRequest(createRequest(), {
          ...defaultEnv,
          SENTRY_DSN: 'https://pub@o1.ingest.sentry.io/9',
        });
        expect(res.status).toBe(200);
        expect(fetchSpy).not.toHaveBeenCalled();

        fetchSpy.mockRestore();
      });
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
      expect(concurrentBody.status).toBe('in_progress');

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
      expect(finalizeErrorCalls[0][0]).toMatchObject({ deviceId: 'test-device', outcome: 'success' });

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
      expect(withKeyBody).toEqual(withoutKeyBody);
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
