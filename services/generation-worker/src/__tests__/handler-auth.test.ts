/**
 * Handler integration tests — auth and access control.
 *
 * Covers authentication, admin bypass, and BYOK-key least privilege on
 * utility routes. The transport
 * layer is mocked to isolate handler logic.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleProxyRequest, stripByokKey } from '../handler.js';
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
  // BYOK header least privilege on utility routes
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
