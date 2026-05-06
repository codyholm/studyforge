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
import { handleProxyRequest } from '../handler.js';
import * as rateLimit from '../rate-limit.js';
import type { ProxyEnv } from '../types.js';

// Mock transports and rate limiting
vi.mock('../transports/vercel-ai.js', () => ({
  VercelAITransport: class {
    name = 'vercel-ai';
    async complete() {
      return {
        content: 'mock response',
        usage: { inputTokens: 10, outputTokens: 20 },
        finishReason: 'stop',
      };
    }
    async *stream() {
      yield { done: false, delta: 'hello' };
      yield { done: true, delta: '', usage: { inputTokens: 5, outputTokens: 10 }, finishReason: 'stop' };
    }
    async generateStructured() {
      return {
        content: '{"test": true}',
        usage: { inputTokens: 10, outputTokens: 20 },
        finishReason: 'stop',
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
      };
    }
    async *stream() {
      yield { done: true, delta: '' };
    }
  },
}));

vi.mock('../rate-limit.js', () => ({
  checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
  enterActiveRequest: vi.fn().mockReturnValue(true),
  leaveActiveRequest: vi.fn(),
  recordUsage: vi.fn(),
}));

vi.mock('../providers.js', () => ({
  resolveProviderRoute: vi.fn().mockReturnValue({
    providerId: 'anthropic',
    baseURL: 'https://api.anthropic.com',
    apiKey: 'test-key',
  }),
}));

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

const defaultEnv: ProxyEnv = {
  ANTHROPIC_KEY: 'proxy-key',
  GOOGLE_KEY: 'proxy-key',
  OPENAI_KEY: 'proxy-key',
  SYNTHETIC_API_KEY: 'proxy-key',
};

describe('handleProxyRequest', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(rateLimit.checkRateLimit).mockResolvedValue({ allowed: true });
    vi.mocked(rateLimit.enterActiveRequest).mockReturnValue(true);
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
        body: 'x'.repeat(100_001),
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

    it('applies rate limiting to /v1/scrape before fetching', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('<html><body>Hello</body></html>', { status: 200 }),
      );
      vi.mocked(rateLimit.checkRateLimit).mockResolvedValueOnce({
        allowed: false,
        reason: 'Hourly rate limit exceeded.',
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
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();
    });

    it('records usage for successful /v1/scrape requests', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('<html><title>Example &amp; Title</title><body>Hello <b>world</b></body></html>', {
          status: 200,
        }),
      );
      const req = createRequest({
        path: '/v1/scrape',
        body: { url: 'https://example.com' },
      });

      const res = await handleProxyRequest(req, defaultEnv);
      const body = await res.json() as Record<string, string>;

      expect(res.status).toBe(200);
      expect(body.title).toBe('Example & Title');
      expect(body.text).toContain('Hello world');
      expect(rateLimit.checkRateLimit).toHaveBeenCalledWith('test-device', 'byok', undefined, undefined);
      expect(rateLimit.recordUsage).toHaveBeenCalledWith('test-device', 'byok', undefined, undefined);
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
          providerId: 'google',
          modelId: 'gemini-2.0-flash',
          request: {
            system: 'Find supplementary material',
            messages: [{ role: 'user', content: 'Hello' }],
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
    it('returns 200 with completion response', async () => {
      const req = createRequest();
      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(200);

      const body = await res.json() as Record<string, unknown>;
      expect(body.content).toBe('mock response');
      expect(body.usage).toEqual({ inputTokens: 10, outputTokens: 20 });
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
    });
  });
});
