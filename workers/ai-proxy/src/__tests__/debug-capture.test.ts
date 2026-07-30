import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  captureDebugOutcome,
  captureDebugRequest,
  type DebugCaptureChunk,
  type DebugCaptureMeta,
} from '../debug-capture.js';
import type {
  ExecutionContext,
  ProxyCompletionRequest,
  ProxyEnv,
  QueueSendResponse,
} from '../types.js';

const REQUEST_ID = '0198f704-78d2-7f4e-82d3-0242ac120002';
const SENTINELS = {
  app: 'app-secret-sentinel',
  admin: 'admin-secret-sentinel',
  synthetic: 'synthetic-key-sentinel',
  anthropic: 'anthropic-key-sentinel',
  google: 'google-key-sentinel',
  openai: 'openai-key-sentinel',
  byok: 'byok-key-sentinel',
  sentry: 'sentry-dsn-sentinel',
} as const;
const SECRETS = Object.values(SENTINELS);

const META: DebugCaptureMeta = {
  captureAttemptId: 'capture-attempt-1',
  requestId: REQUEST_ID,
  stage: 'generation',
  authType: 'byok',
  providerId: 'anthropic',
  modelId: 'claude-test',
  transport: 'vercel-ai',
  operation: {
    phase: 'milestone',
    generationId: 'generation-1',
    requestId: REQUEST_ID,
    manifestHash: 'b'.repeat(64),
    milestoneId: 'study-1',
    milestoneOrdinal: 1,
    milestoneCount: 3,
    attempt: 1,
    maxAttempts: 3,
    courseId: 'course-1',
  },
};

const PAYLOAD: ProxyCompletionRequest = {
  stage: 'generation',
  providerId: 'anthropic',
  modelId: 'claude-test',
  request: {
    system: 'SYSTEM PROMPT WITH COMPLETE INSTRUCTIONS',
    messages: [
      {
        role: 'user',
        content: 'COMPLETE USER SOURCE MATERIAL and app-secret-sentinel',
      },
      {
        role: 'assistant',
        content: 'COMPLETE PRIOR ASSISTANT CONTENT',
      },
    ],
    maxTokens: 8_000,
    temperature: 0.2,
  },
  structuredOutput: {
    kind: 'generation-section-draft',
    version: 2,
    sectionType: 'overview',
  },
  operation: META.operation,
};

function successfulSend(): QueueSendResponse {
  return {
    metadata: {
      metrics: {
        backlogCount: 0,
        backlogBytes: 0,
      },
    },
  };
}

function captureRuntime() {
  const messages: DebugCaptureChunk[] = [];
  const pending: Promise<unknown>[] = [];
  const env: ProxyEnv = {
    AI_DEBUG_LOG_QUEUE: {
      async send(message) {
        messages.push(message);
        return successfulSend();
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
    async settle() {
      await Promise.all(pending);
    },
  };
}

function captureChunks(
  messages: DebugCaptureChunk[],
  phase: 'request' | 'outcome',
): DebugCaptureChunk[] {
  return messages
    .filter((value) => value.event === 'ai_debug_capture' && value.phase === phase)
    .sort((left, right) => left.chunkIndex - right.chunkIndex);
}

function reconstructedDocument(
  messages: DebugCaptureChunk[],
  phase: 'request' | 'outcome',
): Record<string, unknown> {
  const chunks = captureChunks(messages, phase);
  expect(chunks).not.toHaveLength(0);
  expect(chunks.map((chunk) => chunk.chunkIndex)).toEqual(
    Array.from({ length: chunks.length }, (_, index) => index),
  );
  expect(chunks.every((chunk) => chunk.chunkCount === chunks.length)).toBe(true);
  expect(chunks.every((chunk) => chunk.captureId === `capture-attempt-1:${phase}`)).toBe(true);
  expect(chunks.every((chunk) => chunk.captureAttemptId === 'capture-attempt-1')).toBe(true);
  return JSON.parse(chunks.map((chunk) => chunk.payloadJsonChunk).join('')) as Record<string, unknown>;
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('AI debug capture', () => {
  it('queues the complete semantic request and scrubs configured credentials', async () => {
    const runtime = captureRuntime();

    const receipt = captureDebugRequest({
      meta: META,
      payload: PAYLOAD,
      secrets: SECRETS,
      env: runtime.env,
      ctx: runtime.ctx,
    });
    await runtime.settle();

    expect(receipt).toMatchObject({
      phase: 'request',
      chunkCount: 1,
    });
    const document = reconstructedDocument(runtime.messages, 'request');
    expect(document).toMatchObject({
      schemaVersion: 1,
      kind: 'ai-request',
      meta: META,
      payload: {
        request: {
          system: 'SYSTEM PROMPT WITH COMPLETE INSTRUCTIONS',
          messages: [
            { content: 'COMPLETE USER SOURCE MATERIAL and [redacted]' },
            { content: 'COMPLETE PRIOR ASSISTANT CONTENT' },
          ],
        },
        structuredOutput: PAYLOAD.structuredOutput,
        operation: META.operation,
      },
    });
    expect(document.capturedAt).toEqual(expect.any(String));
    expect(JSON.stringify(runtime.messages)).not.toContain(SENTINELS.app);
  });

  it('queues the complete successful response and raw transport metadata', async () => {
    const runtime = captureRuntime();
    const content = '{"complete":"successful structured model output"}';
    const rawProviderMetadata = {
      providerRequestId: 'provider-request-123',
      finishReason: 'stop',
      nested: { providerLatencyMs: 1234 },
    };

    const receipt = captureDebugOutcome({
      meta: META,
      outcome: 'success',
      durationMs: 1_234,
      response: {
        clientPayload: {
          content,
          usage: { inputTokens: 100, outputTokens: 200 },
          finishReason: 'stop',
          sources: [{ url: 'https://source.example/full', title: 'Full source' }],
          stepCount: 2,
          toolCallCount: 1,
        },
        transportMetadata: {
          usage: { inputTokens: 100, outputTokens: 200 },
          raw: rawProviderMetadata,
          search: { queryCount: 2, resultCount: 4 },
        },
      },
      secrets: SECRETS,
      env: runtime.env,
      ctx: runtime.ctx,
    });
    await runtime.settle();

    expect(receipt).toMatchObject({ phase: 'outcome', chunkCount: 1 });
    expect(reconstructedDocument(runtime.messages, 'outcome')).toMatchObject({
      schemaVersion: 1,
      kind: 'ai-outcome',
      meta: META,
      outcome: 'success',
      durationMs: 1_234,
      response: {
        clientPayload: { content },
        transportMetadata: {
          raw: rawProviderMetadata,
          search: { queryCount: 2, resultCount: 4 },
        },
      },
    });
  });

  it('queues exact rejected model text, provider bodies, retry errors, and validation issues', async () => {
    const runtime = captureRuntime();
    const rejectedText = 'COMPLETE REJECTED MODEL TEXT { malformed-json: true';
    const providerError = new Error(`provider failure ${SENTINELS.byok}`);
    providerError.name = 'AI_APICallError';
    Object.assign(providerError, {
      statusCode: 422,
      finishReason: 'error',
      responseBody: `{"error":"COMPLETE PROVIDER BODY","key":"${SENTINELS.openai}"}`,
      responseHeaders: {
        'content-type': 'application/json',
        authorization: `Bearer ${SENTINELS.anthropic}`,
        'x-api-key': SENTINELS.google,
      },
      issues: [{
        code: 'invalid_type',
        path: ['tabs', 0, 'sections'],
        message: 'COMPLETE VALIDATION ISSUE',
      }],
    });
    const error = new Error('No object generated: response did not match schema', {
      cause: providerError,
    });
    error.name = 'AI_NoObjectGeneratedError';
    Object.assign(error, {
      text: rejectedText,
      lastError: providerError,
      errors: [providerError, new Error('second retry failure')],
    });

    captureDebugOutcome({
      meta: META,
      outcome: 'failure',
      durationMs: 456,
      error,
      secrets: SECRETS,
      env: runtime.env,
      ctx: runtime.ctx,
    });
    await runtime.settle();

    const document = reconstructedDocument(runtime.messages, 'outcome');
    expect(document).toMatchObject({
      outcome: 'failure',
      error: {
        name: 'AI_NoObjectGeneratedError',
        message: 'No object generated: response did not match schema',
        text: rejectedText,
        lastError: {
          name: 'AI_APICallError',
          message: 'provider failure [redacted]',
          statusCode: 422,
          responseBody: '{"error":"COMPLETE PROVIDER BODY","key":"[redacted]"}',
          responseHeaders: {
            'content-type': 'application/json',
          },
          issues: [{ message: 'COMPLETE VALIDATION ISSUE' }],
        },
      },
    });
    const serialized = JSON.stringify(runtime.messages);
    for (const secret of SECRETS) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('splits large UTF-8 documents into ordered, exactly reconstructable queue messages', async () => {
    const runtime = captureRuntime();
    const largeContent = `start-${'x'.repeat(120_000)}-${'火'.repeat(2_000)}-end`;
    const payload: ProxyCompletionRequest = {
      ...PAYLOAD,
      request: {
        ...PAYLOAD.request,
        messages: [{ role: 'user', content: largeContent }],
      },
    };

    const receipt = captureDebugRequest({
      meta: META,
      payload,
      secrets: SECRETS,
      env: runtime.env,
      ctx: runtime.ctx,
    });
    await runtime.settle();

    expect(receipt?.chunkCount).toBeGreaterThan(2);
    const chunks = captureChunks(runtime.messages, 'request');
    expect(chunks.every((chunk) =>
      new TextEncoder().encode(chunk.payloadJsonChunk).byteLength <= 48 * 1024
    )).toBe(true);
    expect(reconstructedDocument(runtime.messages, 'request')).toMatchObject({
      payload: {
        request: {
          messages: [{ content: largeContent }],
        },
      },
    });
  });

  it('retains complete collections and semantic auth-like fields outside header containers', async () => {
    const runtime = captureRuntime();
    const error = new Error('failure');
    Object.assign(error, {
      label: 'root',
      items: Array.from({ length: 105 }, (_, index) => index),
      password: 'password is a course concept',
      cookie: 'cookie is a browser concept',
      self: error,
    });

    captureDebugOutcome({
      meta: META,
      outcome: 'failure',
      durationMs: 1,
      error,
      secrets: SECRETS,
      env: runtime.env,
      ctx: runtime.ctx,
    });
    await runtime.settle();

    const document = reconstructedDocument(runtime.messages, 'outcome');
    expect(document).toMatchObject({
      error: {
        label: 'root',
        password: 'password is a course concept',
        cookie: 'cookie is a browser concept',
        self: '[Circular]',
      },
    });
    expect((document.error as { items: unknown[] }).items).toEqual(
      Array.from({ length: 105 }, (_, index) => index),
    );
  });

  it('keeps repeated executions with one request ID uniquely reconstructable', async () => {
    const runtime = captureRuntime();
    const retryMeta: DebugCaptureMeta = {
      ...META,
      captureAttemptId: 'capture-attempt-2',
    };

    captureDebugRequest({
      meta: META,
      payload: PAYLOAD,
      secrets: SECRETS,
      env: runtime.env,
      ctx: runtime.ctx,
    });
    captureDebugRequest({
      meta: retryMeta,
      payload: {
        ...PAYLOAD,
        request: {
          ...PAYLOAD.request,
          messages: [{ role: 'user', content: 'retry source' }],
        },
      },
      secrets: SECRETS,
      env: runtime.env,
      ctx: runtime.ctx,
    });
    await runtime.settle();

    const redeliveryAndOutOfOrder = [
      runtime.messages[1],
      runtime.messages[0],
      runtime.messages[1],
    ];
    const unique = new Map(
      redeliveryAndOutOfOrder.map((chunk) => [
        `${chunk.captureId}:${chunk.chunkIndex}`,
        chunk,
      ]),
    );
    expect([...unique.values()].map((chunk) => chunk.captureId).sort()).toEqual([
      'capture-attempt-1:request',
      'capture-attempt-2:request',
    ]);
    expect(new Set(runtime.messages.map((chunk) => chunk.requestId))).toEqual(
      new Set([REQUEST_ID]),
    );
  });

  it('never lets a missing binding or throwing diagnostics change the completion path', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {
      throw new Error('console unavailable');
    });

    expect(() => captureDebugRequest({
      meta: META,
      payload: PAYLOAD,
      secrets: SECRETS,
      env: {},
      ctx: undefined,
    })).not.toThrow();
  });

  it('swallows queue rejection and waitUntil failures without leaking credentials', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pending: Promise<unknown>[] = [];
    const env: ProxyEnv = {
      AI_DEBUG_LOG_QUEUE: {
        async send() {
          throw new Error(`queue rejected ${SENTINELS.app}`);
        },
      },
    };
    const ctx: ExecutionContext = {
      waitUntil(promise) {
        pending.push(promise);
      },
      passThroughOnException() {},
    };

    expect(() => captureDebugRequest({
      meta: META,
      payload: PAYLOAD,
      secrets: SECRETS,
      env,
      ctx,
    })).not.toThrow();
    await Promise.all(pending);
    expect(errorSpy).toHaveBeenCalledWith(expect.objectContaining({
      event: 'ai_debug_capture_error',
      errorMessage: 'queue rejected [redacted]',
    }));

    const throwingCtx: ExecutionContext = {
      waitUntil() {
        throw new Error(`waitUntil failed ${SENTINELS.byok}`);
      },
      passThroughOnException() {},
    };
    expect(() => captureDebugRequest({
      meta: META,
      payload: PAYLOAD,
      secrets: SECRETS,
      env: captureRuntime().env,
      ctx: throwingCtx,
    })).not.toThrow();
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(SENTINELS.byok);
  });
});
