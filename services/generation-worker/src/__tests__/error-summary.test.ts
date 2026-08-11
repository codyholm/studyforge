import { describe, expect, it, vi } from 'vitest';
import { logCompletionError } from '../handler/error-summary.js';
import type { ExecutionContext } from '../types.js';

describe('completion error credential scrubbing', () => {
  it('scrubs configured credentials from every string-valued log and Sentry field', async () => {
    const secret = 'secret-token';
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 200 }),
    );
    const pending: Promise<unknown>[] = [];
    const ctx: ExecutionContext = {
      waitUntil(promise) {
        pending.push(promise);
      },
      passThroughOnException() {},
    };
    const error = new Error(`message ${secret}`);
    error.name = `Error-${secret}`;
    Object.assign(error, {
      code: `code-${secret}`,
      type: `type-${secret}`,
      url: `https://${secret}.example/${secret}/complete`,
      responseHeaders: {
        'x-request-id': `request-${secret}`,
      },
      responseBody: JSON.stringify({ error: secret }),
    });

    const summary = logCompletionError({
      error,
      payload: {
        stage: 'generation',
        providerId: 'synthetic',
        modelId: `test-model-${secret}`,
        request: {
          messages: [{ role: 'user', content: 'source' }],
          tools: [`tool-${secret}`],
        },
      },
      authType: 'free',
      requestId: `request-${secret}`,
      operation: {
        phase: 'milestone',
        generationId: `generation-${secret}`,
        requestId: `operation-request-${secret}`,
        manifestHash: `manifest-${secret}`,
        milestoneId: `milestone-${secret}`,
        milestoneOrdinal: 1,
        milestoneCount: 1,
        attempt: 1,
        maxAttempts: 1,
        courseId: `course-${secret}`,
      },
      bodyChars: 1,
      durationMs: 1,
      env: {
        SENTRY_DSN: 'https://public@sentry.example/1',
      },
      ctx,
      secrets: [secret],
    });
    await Promise.all(pending);

    expect(JSON.stringify(summary)).not.toContain(secret);
    const completionLog = errorSpy.mock.calls
      .map(([value]) => value)
      .find((value) =>
        typeof value === 'object'
        && value !== null
        && (value as Record<string, unknown>).event === 'completion_error'
    );
    expect(JSON.stringify(completionLog)).not.toContain(secret);
    expect(fetchSpy).toHaveBeenCalledOnce();
    const sentryEnvelope = String(fetchSpy.mock.calls[0][1]?.body);
    expect(sentryEnvelope).not.toContain(secret);
    expect(summary).toMatchObject({
      errorName: 'Error-[redacted]',
      errorMessage: 'message [redacted]',
      code: 'code-[redacted]',
      type: 'type-[redacted]',
      upstreamUrlHost: '[redacted].example',
      upstreamUrlPath: '/[redacted]/complete',
      upstreamResponseHeaders: {
        'x-request-id': 'request-[redacted]',
      },
      responseBodySnippet: '{"error":"[redacted]"}',
    });
  });
});
