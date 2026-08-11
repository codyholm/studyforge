import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleProxyRequest } from '../handler.js';
import { ERROR_MESSAGE_MAX_CHARS, TRUNCATION_SUFFIX } from '../redaction.js';
import * as rateLimit from '../rate-limit.js';
import type { DebugCaptureChunk } from '../debug-capture.js';
import type { ExecutionContext, ProxyEnv, QueueSendResponse } from '../types.js';
import { createRequest, defaultEnv } from './handler-test-utils.js';

const transport = vi.hoisted(() => ({
  complete: vi.fn(),
  stream: vi.fn(),
  generateStructured: vi.fn(),
  runResearch: vi.fn(),
  fetchComplete: vi.fn(),
}));

vi.mock('../transports/vercel-ai.js', () => ({
  VercelAITransport: class {
    name = 'vercel-ai';
    complete(request: unknown) {
      return transport.complete(request);
    }
    stream(request: unknown) {
      return transport.stream(request);
    }
    generateStructured(request: unknown, schema: unknown, contract: unknown) {
      return transport.generateStructured(request, schema, contract);
    }
    runResearch(request: unknown, options: unknown) {
      return transport.runResearch(request, options);
    }
  },
}));

vi.mock('../transports/fetch.js', () => ({
  FetchTransport: class {
    name = 'fetch';
    complete(request: unknown) {
      return transport.fetchComplete(request);
    }
  },
}));

vi.mock('../rate-limit.js', () => ({
  checkRateLimit: vi.fn(),
  checkSourceVerificationRateLimit: vi.fn(),
  beginRequest: vi.fn(),
  completeRequest: vi.fn(),
  beginGenerationOperation: vi.fn(),
  completeGenerationOperation: vi.fn(),
  sealGenerationManifest: vi.fn(),
  recordUsage: vi.fn(),
}));

vi.mock('../providers.js', () => ({
  isKnownProviderId: (value: unknown) => typeof value === 'string' && value.length > 0,
  resolveProviderRoute: vi.fn((providerId: string) => ({
    providerId,
    baseURL: 'https://provider.example/v1',
    apiKey: 'test-key',
  })),
}));

const completionResult = {
  content: 'mock response',
  usage: { inputTokens: 10, outputTokens: 20 },
  finishReason: 'stop',
  stepCount: 1,
  toolCallCount: 0,
};

const structuredResult = {
  ...completionResult,
  content: '{"test":true}',
};

const researchResult = {
  content: JSON.stringify({ overview: '', themes: [], candidates: [], diagnostics: {} }),
  usage: { inputTokens: 30, outputTokens: 10 },
  finishReason: 'stop',
  stepCount: 2,
  toolCallCount: 1,
  research: {
    searchQueryCount: 1,
    searchResultCount: 0,
    inspectedSuccessCount: 0,
    inspectedFailureCount: 0,
    evidenceBytes: 0,
  },
};

function apiCallError(message = 'upstream timed out'): Error {
  const error = new Error(message);
  error.name = 'AI_APICallError';
  Object.assign(error, {
    statusCode: 504,
    code: 'gateway_timeout',
    isRetryable: true,
    responseBody: JSON.stringify({ error: 'provider timeout', prompt: 'private prompt' }),
  });
  return error;
}

function debugCaptureDocument(
  messages: DebugCaptureChunk[],
  phase: 'request' | 'outcome',
): Record<string, unknown> {
  const chunks = messages
    .filter((message) => message.event === 'ai_debug_capture' && message.phase === phase)
    .sort((left, right) => left.chunkIndex - right.chunkIndex);
  if (chunks.length === 0) {
    throw new Error(`Missing ${phase} debug capture`);
  }
  return JSON.parse(chunks.map((chunk) => chunk.payloadJsonChunk).join('')) as Record<string, unknown>;
}

function debugCaptureRuntime() {
  const messages: DebugCaptureChunk[] = [];
  const pending: Promise<unknown>[] = [];
  const env: Pick<ProxyEnv, 'AI_DEBUG_LOG_QUEUE'> = {
    AI_DEBUG_LOG_QUEUE: {
      async send(message): Promise<QueueSendResponse> {
        messages.push(message);
        return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
      },
    },
  };
  const ctx: ExecutionContext = {
    waitUntil(promise) {
      pending.push(promise);
    },
    passThroughOnException() {},
  };
  return {
    env,
    ctx,
    messages,
    settle: () => Promise.all(pending),
  };
}

describe('handleProxyRequest transport integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    transport.complete.mockResolvedValue(completionResult);
    transport.stream.mockImplementation(() => (async function* streamChunks() {
      yield { done: false, delta: 'hello' };
      yield {
        done: true,
        delta: '',
        usage: { inputTokens: 5, outputTokens: 10 },
        finishReason: 'stop',
        stepCount: 1,
        toolCallCount: 0,
      };
    })());
    transport.generateStructured.mockResolvedValue(structuredResult);
    transport.runResearch.mockResolvedValue(researchResult);
    transport.fetchComplete.mockResolvedValue({ ...completionResult, content: 'fetch response' });

    vi.mocked(rateLimit.checkRateLimit).mockResolvedValue({ allowed: true });
    vi.mocked(rateLimit.checkSourceVerificationRateLimit).mockResolvedValue({ allowed: true });
    vi.mocked(rateLimit.beginRequest).mockResolvedValue({ kind: 'ok' });
    vi.mocked(rateLimit.completeRequest).mockResolvedValue(undefined);
    vi.mocked(rateLimit.beginGenerationOperation).mockResolvedValue({
      kind: 'execute',
      executionEpoch: 1_700_000_000_123,
    });
    vi.mocked(rateLimit.completeGenerationOperation).mockResolvedValue(undefined);
    vi.mocked(rateLimit.sealGenerationManifest).mockResolvedValue({ kind: 'sealed' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    {
      label: 'streaming',
      env: { PROXY_DISABLE_STREAMING: 'true' },
      body: {
        providerId: 'anthropic',
        modelId: 'claude-sonnet',
        request: { messages: [{ role: 'user', content: 'Hello' }] },
        stream: true,
      },
    },
    {
      label: 'research',
      env: { PROXY_DISABLE_RESEARCH: 'true' },
      body: {
        stage: 'research',
        providerId: 'synthetic',
        modelId: 'research-model',
        request: { messages: [{ role: 'user', content: 'Topic' }], tools: ['web_search'] },
      },
    },
  ])('returns 503 when $label is disabled', async ({ env, body }) => {
    const response = await handleProxyRequest(createRequest({ body }), { ...defaultEnv, ...env });
    expect(response.status).toBe(503);
    expect(transport.complete).not.toHaveBeenCalled();
    expect(transport.stream).not.toHaveBeenCalled();
    expect(transport.runResearch).not.toHaveBeenCalled();
  });

  it('returns an ordinary completion', async () => {
    const response = await handleProxyRequest(createRequest(), defaultEnv);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(completionResult);
    expect(transport.complete).toHaveBeenCalledOnce();
  });

  it('keeps the streaming response compatible with SSE clients', async () => {
    const response = await handleProxyRequest(createRequest({
      body: {
        providerId: 'anthropic',
        modelId: 'claude-sonnet',
        request: { messages: [{ role: 'user', content: 'Hello' }] },
        stream: true,
      },
    }), defaultEnv);

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/event-stream');
    expect(await response.text()).toContain('hello');
    expect(transport.stream).toHaveBeenCalledOnce();
  });

  it('returns a structured completion through the schema-aware transport', async () => {
    const response = await handleProxyRequest(createRequest({
      body: {
        stage: 'generation',
        providerId: 'anthropic',
        modelId: 'claude-sonnet',
        request: { messages: [{ role: 'user', content: 'Generate' }], maxTokens: 1_000 },
        structured: true,
      },
    }), defaultEnv);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(structuredResult);
    expect(transport.generateStructured).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: 'claude-sonnet' }),
      expect.anything(),
      { kind: 'course', version: 1 },
    );
  });

  it('rejects invalid structured descriptors before provider dispatch', async () => {
    const invalidBodies = [
      { stage: 'analysis', structuredOutput: { kind: 'analysis-plan-draft', version: 1, schema: {} } },
      { stage: 'analysis', structuredOutput: { kind: 'generation-flashcards-draft', version: 2, requestedCount: 13 } },
      { stage: 'analysis', structuredOutput: { kind: 'unknown', version: 1 } },
      { stage: 'research', structuredOutput: { kind: 'analysis-plan-draft', version: 1 } },
      { stage: 'analysis', structured: true, structuredOutput: { kind: 'analysis-plan-draft', version: 1 } },
      { stage: 'analysis', structured: 'true' },
      {
        stage: 'analysis',
        structuredOutput: { kind: 'analysis-plan-draft', version: 1 },
        jsonSchema: { type: 'object' },
      },
    ];

    for (const invalid of invalidBodies) {
      const response = await handleProxyRequest(createRequest({
        body: {
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          request: { messages: [{ role: 'user', content: 'Plan' }] },
          ...invalid,
        },
      }), defaultEnv);
      expect(response.status).toBe(400);
    }
    expect(transport.generateStructured).not.toHaveBeenCalled();
    expect(transport.runResearch).not.toHaveBeenCalled();
  });

  it('dispatches a research descriptor to the bounded research operation', async () => {
    const response = await handleProxyRequest(createRequest({
      body: {
        stage: 'research',
        providerId: 'synthetic',
        modelId: 'research-model',
        structuredOutput: { kind: 'research-report-draft', version: 1 },
        request: { messages: [{ role: 'user', content: 'Topic' }] },
      },
    }), defaultEnv);

    expect(response.status).toBe(200);
    expect(transport.runResearch).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'synthetic' }),
      expect.objectContaining({
        internalSearchKey: 'proxy-key',
        contract: { kind: 'research-report-draft', version: 1 },
      }),
    );
    expect(transport.complete).not.toHaveBeenCalled();
  });

  it('uses the fetch transport when explicitly overridden', async () => {
    const response = await handleProxyRequest(createRequest(), {
      ...defaultEnv,
      TRANSPORT_OVERRIDE: 'fetch',
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ content: 'fetch response' });
    expect(transport.fetchComplete).toHaveBeenCalledOnce();
    expect(transport.complete).not.toHaveBeenCalled();
  });

  it('masks an upstream failure for ordinary callers', async () => {
    transport.generateStructured.mockRejectedValueOnce(apiCallError());
    const response = await handleProxyRequest(createRequest({
      headers: { 'X-Request-ID': 'request:masked-failure' },
      body: {
        providerId: 'anthropic',
        modelId: 'failing-model',
        request: { messages: [{ role: 'user', content: 'Private prompt' }] },
        structured: true,
      },
    }), defaultEnv);

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: 'Proxy request failed',
      requestId: 'request:masked-failure',
      failureKind: 'sdk-api-call-error',
    });
  });

  it('bounds and redacts admin-visible upstream failure details', async () => {
    const secret = 'sk-live-admin-visible-secret';
    transport.generateStructured.mockRejectedValueOnce(
      apiCallError(`Upstream provider error: ${secret} ${'x'.repeat(600)}`),
    );
    const response = await handleProxyRequest(createRequest({
      headers: {
        'X-Admin-Bypass': 'debug-secret',
        'X-Request-ID': 'request:admin-failure',
        'X-BYOK-Key': secret,
      },
      body: {
        providerId: 'anthropic',
        modelId: 'failing-model',
        request: { messages: [{ role: 'user', content: 'Private prompt' }] },
        structured: true,
      },
    }), { ...defaultEnv, ADMIN_SECRET: 'debug-secret' });

    expect(response.status).toBe(500);
    const body = await response.json() as Record<string, unknown>;
    expect(body.requestId).toBe('request:admin-failure');
    expect(body.failureKind).toBe('sdk-api-call-error');
    expect(String(body.error).length).toBeLessThanOrEqual(
      ERROR_MESSAGE_MAX_CHARS + TRUNCATION_SUFFIX.length,
    );
    expect(JSON.stringify(body)).not.toContain(secret);
  });

  it('sends one classified and redacted Sentry event for an upstream failure', async () => {
    transport.generateStructured.mockRejectedValueOnce(apiCallError());
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }));
    const response = await handleProxyRequest(createRequest({
      headers: { 'X-Request-ID': 'request:sentry-failure' },
      body: {
        providerId: 'anthropic',
        modelId: 'failing-model',
        request: { messages: [{ role: 'user', content: 'Private prompt' }] },
        structured: true,
      },
    }), { ...defaultEnv, SENTRY_DSN: 'https://pub@o1.ingest.sentry.io/9' });

    expect(response.status).toBe(500);
    expect(fetchSpy).toHaveBeenCalledOnce();
    const [endpoint, init] = fetchSpy.mock.calls[0];
    expect(endpoint).toBe('https://o1.ingest.sentry.io/api/9/envelope/');
    const envelope = String(init?.body);
    const event = JSON.parse(envelope.split('\n')[2]) as {
      tags: Record<string, string>;
    };
    expect(event.tags).toMatchObject({
      request_id: 'request:sentry-failure',
      failure_kind: 'sdk-api-call-error',
      provider_id: 'anthropic',
    });
    expect(envelope).not.toContain('Private prompt');
    expect(envelope).not.toContain('provider timeout');
  });

  it('captures one redacted request and successful outcome for debug reconstruction', async () => {
    const capture = debugCaptureRuntime();
    const byokKey = 'capture-byok-secret';
    const response = await handleProxyRequest(createRequest({
      headers: {
        'X-Request-ID': '0198f704-78d2-7f4e-82d3-0242ac120002',
        'X-BYOK-Key': byokKey,
      },
      body: {
        stage: 'generation',
        providerId: 'anthropic',
        modelId: 'claude-sonnet',
        request: {
          system: 'SYSTEM PROMPT',
          messages: [{ role: 'user', content: `SOURCE MATERIAL ${byokKey}` }],
        },
        structured: true,
      },
    }), { ...defaultEnv, ...capture.env }, capture.ctx);
    await capture.settle();

    expect(response.status).toBe(200);
    expect(debugCaptureDocument(capture.messages, 'request')).toMatchObject({
      kind: 'ai-request',
      payload: {
        request: {
          system: 'SYSTEM PROMPT',
          messages: [{ content: 'SOURCE MATERIAL [redacted]' }],
        },
      },
    });
    expect(debugCaptureDocument(capture.messages, 'outcome')).toMatchObject({
      kind: 'ai-outcome',
      outcome: 'success',
      response: { clientPayload: structuredResult },
    });
    expect(JSON.stringify(capture.messages)).not.toContain(byokKey);
  });
});
