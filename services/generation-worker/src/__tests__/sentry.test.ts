/**
 * Sentry emission tests — DSN parsing, event building, and envelope delivery.
 *
 * The worker sends a single, already-bounded/redacted completion-error summary
 * to Sentry via a zero-dependency envelope POST rather than
 * `@sentry/cloudflare`. These tests pin the wire format and the no-op
 * behaviour when SENTRY_DSN is absent.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  parseSentryDsn,
  buildCompletionErrorEvent,
  sendSentryEvent,
  captureCompletionError,
} from '../sentry.js';
import { normalizeOperationContext } from '../operation-context.js';
import { logCompletionError } from '../handler/error-summary.js';
import type { CompletionErrorSummary } from '../handler.js';
import type {
  ExecutionContext,
  GenerationOperationContext,
  ProxyCompletionRequest,
  ProxyEnv,
} from '../types.js';

const SUMMARY: CompletionErrorSummary = {
  failureKind: 'sdk-api-call-error',
  errorName: 'AI_APICallError',
  errorMessage: 'upstream timed out',
  statusCode: 504,
  code: 'gateway_timeout',
  isRetryable: true,
  upstreamUrlHost: 'api.synthetic.new',
  upstreamUrlPath: '/openai/v1/chat/completions',
};

const META = {
  requestId: 'req-xyz',
  stage: 'generation',
  providerId: 'synthetic',
  modelId: 'MiniMax-M3',
};

const DSN = 'https://pub-key@o123.ingest.sentry.io/456';

const PRIVATE_COURSE_ID = 'course.private-do-not-capture';
const PRIVATE_PROMPT = 'prompt-private-do-not-capture';
const PRIVATE_SOURCE = 'source-private-do-not-capture';
const PRIVATE_PROVIDER_KEY = 'sk-live-private-do-not-capture';
const PRIVATE_RESPONSE_BODY = 'response-body-private-do-not-capture';

const PLANNING_OPERATION = {
  phase: 'planning',
  generationId: 'generation.planning-1',
  requestId: META.requestId,
  planningOrdinal: 7,
  attempt: 2,
  maxAttempts: 3,
  courseId: PRIVATE_COURSE_ID,
} satisfies GenerationOperationContext;

const MILESTONE_OPERATION = {
  phase: 'milestone',
  generationId: 'generation.milestone-1',
  requestId: 'req-milestone-error',
  manifestHash: 'b'.repeat(64),
  milestoneId: 'milestone.study-2',
  milestoneOrdinal: 2,
  milestoneCount: 5,
  attempt: 1,
  maxAttempts: 3,
  courseId: PRIVATE_COURSE_ID,
} satisfies GenerationOperationContext;

function requireNormalizedOperation(
  operation: GenerationOperationContext,
): GenerationOperationContext {
  const normalized = normalizeOperationContext(operation);
  if (!normalized) {
    throw new Error('Test fixture must satisfy the Worker operation contract');
  }
  return normalized;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('parseSentryDsn', () => {
  it('parses a hosted DSN into an envelope endpoint and public key', () => {
    expect(parseSentryDsn(DSN)).toEqual({
      endpoint: 'https://o123.ingest.sentry.io/api/456/envelope/',
      publicKey: 'pub-key',
    });
  });

  it('returns null for a malformed DSN or one missing a public key', () => {
    expect(parseSentryDsn('not a url')).toBeNull();
    expect(parseSentryDsn('https://o123.ingest.sentry.io/456')).toBeNull();
  });
});

describe('buildCompletionErrorEvent', () => {
  it('tags schema failures with their privacy-safe category', () => {
    const event = buildCompletionErrorEvent({
      ...SUMMARY,
      failureKind: 'schema-validation',
    }, META);
    expect(event.tags.schema_failure_category).toBe('schema-validation');
  });

  it('tags the event with request/failure context and carries the bounded summary', () => {
    const event = buildCompletionErrorEvent(SUMMARY, META);

    expect(event.level).toBe('error');
    expect(event.event_id).toMatch(/^[0-9a-f]{32}$/);
    expect(event.tags).toMatchObject({
      source: 'worker',
      request_id: 'req-xyz',
      failure_kind: 'sdk-api-call-error',
      stage: 'generation',
      provider_id: 'synthetic',
      model_id: 'MiniMax-M3',
      upstream_status: '504',
    });
    expect(event.contexts.completion_error).toMatchObject({
      errorName: 'AI_APICallError',
      statusCode: 504,
    });
  });

  it('omits request_id when no requestId is present', () => {
    const event = buildCompletionErrorEvent(SUMMARY, { ...META, requestId: undefined });
    expect(event.tags.request_id).toBeUndefined();
  });

  it('caps request_id/failure_kind/stage/provider_id/model_id/source tag values at 64 chars', () => {
    const oversized = 'x'.repeat(100);
    const event = buildCompletionErrorEvent(
      {
        ...SUMMARY,
        failureKind: oversized as CompletionErrorSummary['failureKind'],
        upstreamUrlHost: oversized,
      },
      {
        requestId: oversized,
        stage: oversized,
        providerId: oversized,
        modelId: oversized,
      },
    );
    expect(event.tags.request_id).toBe(oversized.slice(0, 64));
    expect(event.tags.failure_kind).toBe(oversized.slice(0, 64));
    expect(event.tags.stage).toBe(oversized.slice(0, 64));
    expect(event.tags.provider_id).toBe(oversized.slice(0, 64));
    expect(event.tags.model_id).toBe(oversized.slice(0, 64));
    expect(event.tags.source).toBe('worker');
    expect(event.tags.upstream_host).toBeUndefined();
  });

  it('builds contexts.completion_error as an explicit content-safe bounded allowlist', () => {
    const event = buildCompletionErrorEvent(SUMMARY, META);
    expect(Object.keys(event.contexts.completion_error).sort()).toEqual(
      [
        'code',
        'errorName',
        'failureKind',
        'isRetryable',
        'retryAttempts',
        'statusCode',
        'textChars',
        'type',
      ].sort(),
    );
    expect(event.contexts.completion_error.errorMessage).toBeUndefined();
  });

  it('adds only allowlisted quantitative policy and usage fields', () => {
    const event = buildCompletionErrorEvent({
      ...SUMMARY,
      errorMessage: PRIVATE_PROMPT,
      upstreamUrlHost: PRIVATE_SOURCE,
      responseBodySnippet: PRIVATE_RESPONSE_BODY,
    }, {
      ...META,
      quantitative: {
        stage: 'generation',
        effectivePolicyRevision: 2,
        contractKind: 'quiz',
        contractRevision: 1,
        configuredCompletionTokenCeiling: 32_000,
        requestedItemCount: 12,
        operationAttempt: 0,
        finishReason: 'length',
        inputTokens: 123,
        outputTokens: 32_000,
        reasoningTokens: 456,
      },
    });

    expect(event.contexts.completion_error).toMatchObject({
      stage: 'generation',
      effectivePolicyRevision: 2,
      contractKind: 'quiz',
      contractRevision: 1,
      configuredCompletionTokenCeiling: 32_000,
      requestedItemCount: 12,
      operationAttempt: 0,
      finishReason: 'length',
      inputTokens: 123,
      outputTokens: 32_000,
      reasoningTokens: 456,
    });
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain(PRIVATE_PROMPT);
    expect(serialized).not.toContain(PRIVATE_SOURCE);
    expect(serialized).not.toContain(PRIVATE_RESPONSE_BODY);
  });

  it('keeps legacy tags and contexts unchanged when operation context is omitted', () => {
    const event = buildCompletionErrorEvent(SUMMARY, META);

    expect(Object.keys(event.tags).sort()).toEqual(
      [
        'failure_kind',
        'model_id',
        'provider_id',
        'request_id',
        'source',
        'stage',
        'upstream_status',
      ].sort(),
    );
    expect(Object.keys(event.contexts)).toEqual(['completion_error']);
    expect(event.contexts).not.toHaveProperty('generation_operation');
  });

  it('adds only selected planning identities to Sentry tags and context', () => {
    const operation = requireNormalizedOperation(PLANNING_OPERATION);
    const event = buildCompletionErrorEvent(SUMMARY, { ...META, operation });

    expect(event.tags).toMatchObject({
      request_id: PLANNING_OPERATION.requestId,
      generation_id: PLANNING_OPERATION.generationId,
      operation_phase: 'planning',
      operation_ordinal: '7',
      operation_attempt: '2',
    });
    expect(Object.keys(event.tags).sort()).toEqual(
      [
        'failure_kind',
        'generation_id',
        'model_id',
        'operation_attempt',
        'operation_ordinal',
        'operation_phase',
        'provider_id',
        'request_id',
        'source',
        'stage',
        'upstream_status',
      ].sort(),
    );
    expect(event.tags.milestone_id).toBeUndefined();
    expect(event.contexts.generation_operation).toEqual({
      phase: 'planning',
      generationId: PLANNING_OPERATION.generationId,
      requestId: PLANNING_OPERATION.requestId,
      ordinal: 7,
      attempt: 2,
    });

    const serializedEvent = JSON.stringify(event);
    expect(serializedEvent).not.toContain(PRIVATE_COURSE_ID);
    expect(serializedEvent).not.toContain('courseId');
    expect(serializedEvent).not.toContain('maxAttempts');
  });

  it('ignores an invalid raw operation object instead of spreading or capturing it', () => {
    const rawInvalidOperation = {
      phase: 'milestone',
      generationId: 'generation.invalid-raw',
      requestId: META.requestId,
      planningOrdinal: 0,
      prompt: PRIVATE_PROMPT,
      source: PRIVATE_SOURCE,
      providerKey: PRIVATE_PROVIDER_KEY,
      responseBody: PRIVATE_RESPONSE_BODY,
      courseId: PRIVATE_COURSE_ID,
    };
    expect(normalizeOperationContext(rawInvalidOperation)).toBeNull();

    const metaWithRawOperation = { ...META, rawOperation: rawInvalidOperation };
    const event = buildCompletionErrorEvent(SUMMARY, metaWithRawOperation);
    const serializedEvent = JSON.stringify(event);

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const payload = {
      providerId: 'synthetic',
      modelId: 'MiniMax-M3',
      request: { messages: [{ role: 'user', content: 'safe prompt' }] },
    } satisfies ProxyCompletionRequest;
    const errorOptions = {
      error: new Error('safe upstream failure'),
      payload,
      authType: 'byok' as const,
      requestId: META.requestId,
      bodyChars: 128,
      durationMs: 10,
      env: {} as ProxyEnv,
      rawOperation: rawInvalidOperation,
    };
    logCompletionError(errorOptions);
    const errorCall = errorSpy.mock.calls.find(([value]) =>
      typeof value === 'object'
      && value !== null
      && (value as Record<string, unknown>).event === 'completion_error',
    );
    expect(errorCall).toBeDefined();
    const serializedLog = JSON.stringify(errorCall?.[0]);

    expect(event.tags).not.toHaveProperty('generation_id');
    expect(event.tags).not.toHaveProperty('operation_phase');
    expect(event.contexts).not.toHaveProperty('generation_operation');
    expect(errorCall?.[0]).not.toHaveProperty('generationId');
    expect(errorCall?.[0]).not.toHaveProperty('operationPhase');
    expect(serializedEvent).not.toContain('generation.invalid-raw');
    expect(serializedEvent).not.toContain(PRIVATE_PROMPT);
    expect(serializedEvent).not.toContain(PRIVATE_SOURCE);
    expect(serializedEvent).not.toContain(PRIVATE_PROVIDER_KEY);
    expect(serializedEvent).not.toContain(PRIVATE_RESPONSE_BODY);
    expect(serializedEvent).not.toContain(PRIVATE_COURSE_ID);
    expect(serializedLog).not.toContain('generation.invalid-raw');
    expect(serializedLog).not.toContain(PRIVATE_PROMPT);
    expect(serializedLog).not.toContain(PRIVATE_SOURCE);
    expect(serializedLog).not.toContain(PRIVATE_PROVIDER_KEY);
    expect(serializedLog).not.toContain(PRIVATE_RESPONSE_BODY);
    expect(serializedLog).not.toContain(PRIVATE_COURSE_ID);
  });
});

describe('operation-aware completion error telemetry', () => {
  it('logs and captures only selected milestone identities and excludes raw content', () => {
    const operation = requireNormalizedOperation(MILESTONE_OPERATION);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 200 }));
    const upstreamError = new Error('upstream request failed');
    upstreamError.name = 'AI_APICallError';
    Object.assign(upstreamError, {
      statusCode: 500,
      responseBody: JSON.stringify({
        apiKey: PRIVATE_PROVIDER_KEY,
        source: PRIVATE_SOURCE,
        response: PRIVATE_RESPONSE_BODY,
      }),
    });
    const payload = {
      providerId: 'synthetic',
      modelId: 'MiniMax-M3',
      request: {
        messages: [{
          role: 'user',
          content: `${PRIVATE_PROMPT} ${PRIVATE_SOURCE}`,
        }],
        maxTokens: 1_000,
      },
      structured: true,
    } satisfies ProxyCompletionRequest;

    logCompletionError({
      error: upstreamError,
      payload,
      authType: 'byok',
      requestId: MILESTONE_OPERATION.requestId,
      operation,
      bodyChars: 512,
      durationMs: 25,
      env: { SENTRY_DSN: DSN } as ProxyEnv,
    });

    const errorCall = errorSpy.mock.calls.find(([value]) =>
      typeof value === 'object'
      && value !== null
      && (value as Record<string, unknown>).event === 'completion_error',
    );
    expect(errorCall).toBeDefined();
    const logPayload = errorCall?.[0] as Record<string, unknown>;
    expect(logPayload).toMatchObject({
      requestId: MILESTONE_OPERATION.requestId,
      generationId: MILESTONE_OPERATION.generationId,
      operationPhase: 'milestone',
      milestoneId: MILESTONE_OPERATION.milestoneId,
      operationOrdinal: 2,
      operationAttempt: 1,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0];
    const envelope = String(init?.body);
    const event = JSON.parse(envelope.split('\n')[2]) as {
      tags: Record<string, string>;
      contexts: Record<string, Record<string, unknown>>;
    };
    expect(event.tags).toMatchObject({
      request_id: MILESTONE_OPERATION.requestId,
      generation_id: MILESTONE_OPERATION.generationId,
      operation_phase: 'milestone',
      milestone_id: MILESTONE_OPERATION.milestoneId,
      operation_ordinal: '2',
      operation_attempt: '1',
    });
    expect(Object.keys(event.tags).sort()).toEqual(
      [
        'failure_kind',
        'generation_id',
        'milestone_id',
        'model_id',
        'operation_attempt',
        'operation_ordinal',
        'operation_phase',
        'provider_id',
        'request_id',
        'source',
        'stage',
        'structured_output_kind',
        'structured_output_version',
        'upstream_status',
      ].sort(),
    );
    expect(event.contexts.generation_operation).toEqual({
      phase: 'milestone',
      generationId: MILESTONE_OPERATION.generationId,
      requestId: MILESTONE_OPERATION.requestId,
      milestoneId: MILESTONE_OPERATION.milestoneId,
      ordinal: 2,
      attempt: 1,
    });

    const serializedTelemetry = `${JSON.stringify(logPayload)}\n${envelope}`;
    expect(serializedTelemetry).not.toContain(MILESTONE_OPERATION.manifestHash);
    expect(serializedTelemetry).not.toContain('manifestHash');
    expect(serializedTelemetry).not.toContain('milestoneCount');
    expect(serializedTelemetry).not.toContain('maxAttempts');
    expect(serializedTelemetry).not.toContain(PRIVATE_COURSE_ID);
    expect(serializedTelemetry).not.toContain(PRIVATE_PROMPT);
    expect(serializedTelemetry).not.toContain(PRIVATE_SOURCE);
    expect(serializedTelemetry).not.toContain(PRIVATE_PROVIDER_KEY);
    expect(serializedTelemetry).not.toContain(PRIVATE_RESPONSE_BODY);
    expect(logPayload).not.toHaveProperty('manifestHash');
    expect(logPayload).not.toHaveProperty('milestoneCount');
    expect(logPayload).not.toHaveProperty('maxAttempts');
    expect(logPayload).not.toHaveProperty('courseId');
  });
});

describe('sendSentryEvent', () => {
  it('POSTs a newline-delimited envelope to the DSN endpoint', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 200 }));
    const event = buildCompletionErrorEvent(SUMMARY, META);

    await sendSentryEvent(DSN, event);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [endpoint, init] = fetchSpy.mock.calls[0];
    expect(endpoint).toBe('https://o123.ingest.sentry.io/api/456/envelope/');
    expect(init?.method).toBe('POST');
    const lines = String(init?.body).split('\n');
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0]).event_id).toBe(event.event_id);
    expect(JSON.parse(lines[1])).toEqual({ type: 'event' });
    expect(JSON.parse(lines[2]).tags.request_id).toBe('req-xyz');
  });

  it('never throws when the network fetch rejects', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'));
    const event = buildCompletionErrorEvent(SUMMARY, META);

    await expect(sendSentryEvent(DSN, event)).resolves.toBeUndefined();
  });
});

describe('captureCompletionError', () => {
  it('emits nothing when SENTRY_DSN is unset', () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 200 }));

    captureCompletionError({ env: {} as ProxyEnv, summary: SUMMARY, meta: META });

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('emits exactly one envelope when SENTRY_DSN is set', () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 200 }));

    captureCompletionError({
      env: { SENTRY_DSN: DSN } as ProxyEnv,
      summary: SUMMARY,
      meta: META,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('routes delivery through ctx.waitUntil when a ctx is provided', () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }));
    const waitUntil = vi.fn();
    const ctx: ExecutionContext = { waitUntil, passThroughOnException: vi.fn() };

    captureCompletionError({
      env: { SENTRY_DSN: DSN } as ProxyEnv,
      ctx,
      summary: SUMMARY,
      meta: META,
    });

    expect(waitUntil).toHaveBeenCalledTimes(1);
  });
});
