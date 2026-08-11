/**
 * Shared fixtures for handler.test.ts and its per-concern siblings
 * (handler-auth, handler-source-verify, handler-utility, handler-transport,
 * handler-accounting). Not itself a test file — vitest only collects
 * `*.test.ts`, so these exports never register as a suite.
 */
import type { ProxyEnv } from '../types.js';

export function createRequest(options: {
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

export const defaultEnv: ProxyEnv = {
  ANTHROPIC_KEY: 'proxy-key',
  GOOGLE_KEY: 'proxy-key',
  OPENAI_KEY: 'proxy-key',
  SYNTHETIC_API_KEY: 'proxy-key',
};

export function readableWords(count: number): string {
  return Array.from({ length: count }, (_, index) => `verification-word-${index}`).join(' ');
}

export function createSourceVerifyRequest(options: {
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
