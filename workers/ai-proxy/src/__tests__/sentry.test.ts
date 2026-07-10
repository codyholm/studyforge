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
import type { CompletionErrorSummary } from '../handler.js';
import type { ExecutionContext, ProxyEnv } from '../types.js';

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
      upstream_host: 'api.synthetic.new',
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

  it('caps request_id/failure_kind/stage/provider_id/model_id/source/upstream_host tag values at 64 chars', () => {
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
    expect(event.tags.upstream_host).toBe(oversized.slice(0, 64));
  });

  it('builds contexts.completion_error as an explicit allowlist, dropping errorMessage', () => {
    const event = buildCompletionErrorEvent(SUMMARY, META);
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
    expect(event.contexts.completion_error).not.toHaveProperty('errorMessage');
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
