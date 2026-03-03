/**
 * Handler integration tests.
 *
 * Tests request validation, auth, rate limiting, idempotency, and
 * transport dispatch in handleProxyRequest(). The transport layer
 * is mocked to isolate handler logic.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleProxyRequest } from '../handler.js';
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

const defaultEnv: ProxyEnv = {
  ANTHROPIC_KEY: 'proxy-key',
  GOOGLE_KEY: 'proxy-key',
  OPENAI_KEY: 'proxy-key',
  SYNTHETIC_API_KEY: 'proxy-key',
};

describe('handleProxyRequest', () => {
  beforeEach(() => {
    vi.clearAllMocks();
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
      expect(res.headers.get('Access-Control-Allow-Methods')).toContain('POST');
    });
  });
});
