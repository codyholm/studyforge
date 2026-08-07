/**
 * Unit tests for the completion-failure classifier.
 *
 * Where the `ai` package exports a constructor we build a REAL error instance to
 * prove name-based detection works on the shapes production actually throws;
 * otherwise (UpstreamHttpError, WebSearchError, duck-typed statusCode carriers)
 * we use fixtures mirroring the introspected shapes. The DOMException timeout
 * shape was captured empirically in timeout experiments.
 */

import { describe, it, expect } from 'vitest';
import { APICallError, NoObjectGeneratedError, RetryError } from 'ai';
import { z } from 'zod';
import { classifyCompletionFailure } from '../completion-failure.js';
import { StructuredResponseParseError, UpstreamHttpError } from '../transports/errors.js';

describe('classifyCompletionFailure', () => {
  it('classifies a real AI_NoObjectGeneratedError as sdk-no-object-generated', () => {
    const error = new NoObjectGeneratedError({
      message: 'no object generated',
      cause: new Error('bad json'),
      text: 'raw model output',
      response: {} as never,
      usage: {} as never,
      finishReason: 'stop',
    });
    expect(classifyCompletionFailure(error)).toBe('sdk-no-object-generated');
  });

  it('classifies a length-finished no-object result as output-length-exhaustion', () => {
    const error = new NoObjectGeneratedError({
      message: 'no object generated',
      cause: new Error('truncated json'),
      text: 'private partial output',
      response: {} as never,
      usage: { inputTokens: 12, outputTokens: 32_000 } as never,
      finishReason: 'length',
    });
    expect(classifyCompletionFailure(error)).toBe('output-length-exhaustion');
  });

  it('classifies a real AI_RetryError as sdk-retry-error (checked before api-call)', () => {
    const inner = new APICallError({
      message: 'attempt failed',
      url: 'https://api.example.com/v1/chat',
      requestBodyValues: {},
      statusCode: 500,
    });
    const error = new RetryError({
      message: 'failed after 3 attempts',
      reason: 'maxRetriesExceeded',
      errors: [inner, inner],
    });
    expect(classifyCompletionFailure(error)).toBe('sdk-retry-error');
  });

  it('classifies a real AI_APICallError as sdk-api-call-error even though it carries a statusCode', () => {
    const error = new APICallError({
      message: 'gateway timeout',
      url: 'https://api.example.com/v1/chat',
      requestBodyValues: {},
      statusCode: 504,
      isRetryable: true,
    });
    // name is matched before the numeric-status fallback, so this is NOT provider-http-status.
    expect(classifyCompletionFailure(error)).toBe('sdk-api-call-error');
  });

  it('classifies a real ZodError as schema-validation', () => {
    const result = z.object({ a: z.string() }).safeParse({ a: 1 });
    expect(result.success).toBe(false);
    expect(classifyCompletionFailure((result as { error: unknown }).error)).toBe('schema-validation');
  });

  it('classifies a StructuredResponseParseError (malformed JSON) as schema-validation', () => {
    // The worker's own wrapped invalid-JSON structured-parse error must land in
    // the same bucket as the adjacent schema.parse ZodError (the error-handling review).
    const error = new StructuredResponseParseError(
      'Synthetic structured generation returned invalid JSON',
      { cause: new SyntaxError('Unexpected token < in JSON at position 0') },
    );
    expect(error.name).toBe('StructuredResponseParseError');
    expect(classifyCompletionFailure(error)).toBe('schema-validation');
  });

  it('classifies a real UpstreamHttpError as provider-http-status', () => {
    const error = new UpstreamHttpError(502, JSON.stringify({ error: 'bad gateway' }), 'openai');
    expect(classifyCompletionFailure(error)).toBe('provider-http-status');
    expect(error.message).toBe('Upstream provider request failed');
  });

  it('classifies a WebSearchError-shaped error carrying a numeric status as provider-http-status', () => {
    // Duck-typed fixture mirroring WebSearchError (name is not one of the SDK names,
    // but it carries a numeric `status`).
    const error = Object.assign(new Error('Synthetic search request failed'), {
      name: 'WebSearchError',
      status: 401,
    });
    expect(classifyCompletionFailure(error)).toBe('provider-http-status');
  });

  it('classifies an arbitrary error carrying a numeric statusCode as provider-http-status', () => {
    const error = Object.assign(new Error('boom'), { statusCode: 503 });
    expect(classifyCompletionFailure(error)).toBe('provider-http-status');
  });

  it('classifies a DOMException named TimeoutError as worker-timeout (from AbortSignal.timeout)', () => {
    // Empirically captured shape: SDK timeout: { totalMs } rejects with this.
    const error = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    expect(classifyCompletionFailure(error)).toBe('worker-timeout');
  });

  it('does NOT classify a caller AbortError as worker-timeout', () => {
    const error = new DOMException('The operation was aborted', 'AbortError');
    expect(classifyCompletionFailure(error)).toBe('unknown');
  });

  it('classifies fixed-code research protocol failures without inspecting content', () => {
    const error = Object.assign(new Error('fixed protocol message'), {
      name: 'ResearchProtocolError',
      code: 'uninspected-report-candidate',
    });
    expect(classifyCompletionFailure(error)).toBe('research-protocol');
  });

  it('classifies a plain Error with no status as unknown', () => {
    expect(classifyCompletionFailure(new Error('something broke'))).toBe('unknown');
  });

  it('classifies non-error values as unknown', () => {
    expect(classifyCompletionFailure('a string error')).toBe('unknown');
    expect(classifyCompletionFailure(null)).toBe('unknown');
    expect(classifyCompletionFailure(undefined)).toBe('unknown');
    expect(classifyCompletionFailure(42)).toBe('unknown');
  });
});
