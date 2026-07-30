/**
 * Handler integration tests — /v1/complete transport dispatch.
 *
 * Split from handler.test.ts (the handler-test split): the streaming/research
 * feature flags and the core completion transport dispatch (including
 * Sentry emission on upstream failures). The transport layer is mocked
 * to isolate handler logic.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleProxyRequest } from '../handler.js';
import { ERROR_MESSAGE_MAX_CHARS, TRUNCATION_SUFFIX } from '../redaction.js';
import { VercelAITransport } from '../transports/vercel-ai.js';
import { FetchTransport } from '../transports/fetch.js';
import * as rateLimit from '../rate-limit.js';
import * as dnsResolve from '../dns-resolve.js';
import type { DebugCaptureChunk } from '../debug-capture.js';
import type {
  ExecutionContext,
  ProxyCompletionRequest,
  ProxyEnv,
  QueueSendResponse,
} from '../types.js';
import { createRequest, defaultEnv } from './handler-test-utils.js';


// A re-armable rendezvous used to deterministically park a completion inside
// the transport (after it has claimed the idempotency key, before it resolves)
// so a second concurrent request can observe the in-progress (202) replay path.
const { hang, telemetrySentinels } = vi.hoisted(() => {
  const hang = {
    reached: () => {},
    reachedPromise: Promise.resolve<void>(undefined),
    gate: Promise.resolve<void>(undefined),
    release: () => {},
    arm() {
      hang.reachedPromise = new Promise<void>((resolve) => { hang.reached = resolve; });
      hang.gate = new Promise<void>((resolve) => { hang.release = resolve; });
    },
  };
  const telemetrySentinels = {
    topLevel: {
      providerKey: 'sk-live-IN-BOUND-SECRET-doNotLog-9f8e7d6c5b4a',
      privateSource: 'TOP-LEVEL-PRIVATE-SOURCE-doNotLog-7f6e5d4c',
      privatePrompt: 'TOP-LEVEL-PRIVATE-PROMPT-doNotLog-3c2b1a',
    },
    nested: {
      providerKey: 'sk-live-NESTED-SECRET-doNotLog-0a1b2c3d4e5f',
      privateSource: 'NESTED-PRIVATE-SOURCE-doNotLog-6a7b8c9d',
      privatePrompt: 'NESTED-PRIVATE-PROMPT-doNotLog-0d1e2f3a',
    },
  } as const;
  return { hang, telemetrySentinels };
});

function debugCaptureDocument(
  messages: DebugCaptureChunk[],
  phase: 'request' | 'outcome',
): Record<string, unknown> {
  const chunks = messages
    .filter((value) => value.event === 'ai_debug_capture' && value.phase === phase)
    .sort((left, right) => left.chunkIndex - right.chunkIndex);

  if (chunks.length === 0) {
    throw new Error(`Missing ${phase} debug capture`);
  }
  return JSON.parse(chunks.map((chunk) => chunk.payloadJsonChunk).join('')) as Record<string, unknown>;
}

function debugCaptureRuntime(options?: { rejectWith?: Error }) {
  const messages: DebugCaptureChunk[] = [];
  const pending: Promise<unknown>[] = [];
  const env: Pick<ProxyEnv, 'AI_DEBUG_LOG_QUEUE'> = {
    AI_DEBUG_LOG_QUEUE: {
      async send(message): Promise<QueueSendResponse> {
        if (options?.rejectWith) {
          throw options.rejectWith;
        }
        messages.push(message);
        return {
          metadata: {
            metrics: {
              backlogCount: 0,
              backlogBytes: 0,
            },
          },
        };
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

// Mock transports and rate limiting
vi.mock('../transports/vercel-ai.js', () => ({
  VercelAITransport: class {
    name = 'vercel-ai';
    async complete(request: { providerId: string; modelId: string }) {
      if (request.modelId === 'hang-until-released') {
        // Signal that the idempotency key is already claimed and we are parked
        // upstream, then block until the test releases us.
        hang.reached();
        await hang.gate;
        return {
          content: 'released response',
          usage: { inputTokens: 1, outputTokens: 1 },
          finishReason: 'stop',
          stepCount: 1,
          toolCallCount: 0,
        };
      }

      if (request.modelId === 'throw-synthetic-search') {
        const error = new Error('Synthetic search failed with HTTP 401');
        error.name = 'WebSearchError';
        Object.assign(error, {
          status: 401,
          responseBodySnippet: '{"error":"bad key","token":"[redacted]"}',
        });
        throw error;
      }

      if (request.providerId === 'synthetic') {
        return {
          content: 'synthetic response',
          usage: { inputTokens: 10, outputTokens: 20 },
          finishReason: 'stop',
          sources: [{
            url: 'https://example.test/search-result',
            title: 'Synthetic private source title',
            snippet: 'Synthetic private source snippet',
          }],
          search: {
            provider: 'synthetic',
            queryCount: 1,
            resultCount: 1,
            durationMs: 33,
          },
          stepCount: 1,
          toolCallCount: 0,
        };
      }

      return {
        content: 'mock response',
        usage: { inputTokens: 10, outputTokens: 20 },
        finishReason: 'stop',
        stepCount: 1,
        toolCallCount: 0,
      };
    }
    async *stream() {
      yield { done: false, delta: 'hello' };
      yield {
        done: true,
        delta: '',
        usage: { inputTokens: 5, outputTokens: 10 },
        finishReason: 'stop',
        stepCount: 1,
        toolCallCount: 0,
      };
    }
    async runResearch(
      _request: unknown,
      options: { internalSearchKey: string; internalSearchBaseURL: string },
    ) {
      if (options.internalSearchKey !== 'proxy-key') {
        throw new Error('wrong internal search key');
      }
      return {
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
    }
    async generateStructured(request: { modelId: string }, schema: { parse(value: unknown): unknown }) {
      if (request.modelId === 'throw-structured') {
        const error = new Error('upstream timed out');
        error.name = 'AI_APICallError';
        Object.assign(error, {
          statusCode: 504,
          code: 'gateway_timeout',
          isRetryable: true,
          url: 'https://api.synthetic.new/openai/v1/chat/completions?prompt=Generate%20secret%20prompt',
          responseHeaders: {
            'cf-ray': 'test-ray-123-SEA',
            'content-type': 'application/json',
            server: 'cloudflare',
            authorization: 'Bearer should-not-log',
            'set-cookie': 'session=should-not-log',
          },
          responseBody: JSON.stringify({
            error: 'provider timeout',
            prompt: 'Generate secret prompt',
            sourceTitle: 'Private source title',
            sourceText: 'Private source text',
          }),
        });
        throw error;
      }

      if (request.modelId === 'throw-hostile-upstream') {
        // Simulates an error whose message embeds a long fake-secret-bearing
        // upstream body (the before the error-handling hardening FetchTransport leak vector). The secret
        // sits far beyond the 300-char message bound and inside a redacted body.
        const secret = 'sk-live-HOSTILE-SECRET-doNotLog-9f8e7d6c5b4a';
        const longFiller = 'x'.repeat(600);
        const error = new Error(`Upstream provider error: ${longFiller} ${secret}`);
        error.name = 'AI_APICallError';
        Object.assign(error, {
          statusCode: 500,
          responseBody: JSON.stringify({
            error: 'boom',
            apiKey: secret,
            prompt: 'the full user prompt and private source material',
          }),
        });
        throw error;
      }

      if (request.modelId === 'throw-hostile-upstream-in-bound') {
        // Same threat model as `throw-hostile-upstream`, but every sentinel sits
        // WITHIN the 300-char `errorMessage` bound. This proves configured
        // credentials are scrubbed rather than hidden by truncation.
        const { providerKey, privateSource, privatePrompt } = telemetrySentinels.topLevel;
        const error = new Error(
          `Upstream provider error: key=${providerKey}; source=${privateSource}; prompt=${privatePrompt}`,
        );
        error.name = 'AI_APICallError';
        Object.assign(error, {
          statusCode: 500,
          code: 'invalid_request',
          type: 'invalid_request_error',
          isRetryable: false,
          url: 'https://api.synthetic.new/openai/v1/chat/completions',
          responseBody: JSON.stringify({ error: 'boom' }),
        });
        throw error;
      }

      if (request.modelId === 'throw-retry-error') {
        const { providerKey, privateSource, privatePrompt } = telemetrySentinels.nested;
        const lastError = new Error(
          `Final provider attempt failed: key=${providerKey}; source=${privateSource}; prompt=${privatePrompt}`,
        );
        lastError.name = 'AI_APICallError';
        Object.assign(lastError, {
          statusCode: 529,
          code: 'overloaded_error',
          responseBody: JSON.stringify({ error: 'overloaded', prompt: 'nested secret prompt' }),
        });
        const error = new Error('Failed after 3 attempts');
        error.name = 'AI_RetryError';
        Object.assign(error, {
          reason: 'maxRetriesExceeded',
          errors: [lastError, lastError, lastError],
          lastError,
        });
        throw error;
      }

      if (request.modelId === 'throw-no-object') {
        const error = new Error('No object generated: response did not match schema');
        error.name = 'AI_NoObjectGeneratedError';
        Object.assign(error, {
          text: 'PRIVATE MODEL OUTPUT DERIVED FROM SOURCE MATERIAL '.repeat(10),
        });
        throw error;
      }

      if (request.modelId === 'malformed-model-sources') {
        const parsed = schema.parse({
          schemaVersion: '1.0',
          meta: {
            id: 'test-1',
            title: 'Worker Structured Course',
            description: 'A generated course.',
            icon: '📚',
            courseType: 'full-course',
            difficulty: 'beginner',
            tags: [],
            createdAt: '2026-05-08T00:00:00.000Z',
            generatedBy: 'ai',
          },
          competencies: [{ id: 'general', name: 'General', color: '#3b82f6' }],
          tabs: [{
            id: 'main',
            label: 'Main',
            icon: '📖',
            sections: [{
              type: 'overview',
              title: 'Overview',
              data: { keyPoints: ['Useful point'] },
            }],
          }],
          flashcards: { groups: [] },
          quiz: { questions: [] },
          sources: [{ title: '', url: 42, reliability: 'invented' }],
        });

        return {
          content: JSON.stringify(parsed),
          usage: { inputTokens: 10, outputTokens: 20 },
          finishReason: 'stop',
          stepCount: 1,
          toolCallCount: 0,
        };
      }

      return {
        content: '{"test": true}',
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
    async *stream() {
      yield { done: true, delta: '' };
    }
  },
}));

vi.mock('../rate-limit.js', () => ({
  checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
  checkSourceVerificationRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
  // the atomic /v1/complete gate (DeviceGuardDO beginRequest/
  // completeRequest RPC pair). Default 'ok' so most tests never think about
  // accounting; tests that exercise gate behavior (idempotency replay,
  // concurrency, quota) override these per-test — see useRealAccountingGate.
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

// the DNS-over-HTTPS resolver is mocked so tests never make real DoH
// requests and so existing globalThis.fetch call-count assertions stay stable.
// Default resolves to no addresses (allow); individual tests override per call.
vi.mock('../dns-resolve.js', () => ({
  resolveHostIps: vi.fn(),
}));

vi.mock('../providers.js', () => {
  // Mirrors providers.ts's real KNOWN_PROVIDER_IDS. This file fully mocks
  // ../providers.js, so nothing pins this literal to the real export the way
  // providers.test.ts pins the actual array — if providers.ts's KNOWN_PROVIDER_IDS
  // ever changes, this literal must be updated too.
  const knownProviderIds = ['synthetic', 'anthropic', 'google', 'openai'];
  return {
    resolveProviderRoute: vi.fn((providerId: string) => ({
      providerId,
      baseURL: 'https://api.anthropic.com',
      apiKey: 'test-key',
    })),
    KNOWN_PROVIDER_IDS: knownProviderIds,
    isKnownProviderId: (value: unknown) =>
      typeof value === 'string' && knownProviderIds.includes(value),
  };
});

const tinyDiagnosticCompletionPayload = {
  stage: 'analysis',
  providerId: 'synthetic',
  modelId: 'hf:moonshotai/Kimi-K2.6',
  request: {
    system: 'Reply with one short sentence for a StudyForge network diagnostic.',
    messages: [{ role: 'user', content: 'Say diagnostic ok.' }],
    maxTokens: 24,
    temperature: 0,
    responseFormat: 'text',
  },
  stream: false,
} satisfies ProxyCompletionRequest;

const planningOperation = {
  phase: 'planning',
  generationId: 'generation.1',
  requestId: 'request:transport-planning',
  planningOrdinal: 0,
  attempt: 0,
  maxAttempts: 3,
  courseId: 'course_1',
} as const;

const operationAwareCompletionPayload = {
  providerId: 'anthropic',
  modelId: 'claude-sonnet',
  request: {
    messages: [{ role: 'user', content: 'Hello' }],
    maxTokens: 100,
  },
  operation: planningOperation,
} satisfies ProxyCompletionRequest;

const milestoneOperation = {
  phase: 'milestone',
  generationId: 'generation.1',
  requestId: 'request:transport-milestone',
  manifestHash: 'a'.repeat(64),
  milestoneId: 'milestone:study-1',
  milestoneOrdinal: 2,
  milestoneCount: 5,
  attempt: 1,
  maxAttempts: 3,
  courseId: 'course_1',
} as const;

const LEGACY_COMPLETION_USAGE_KEYS = [
  'event',
  'status',
  'stage',
  'providerId',
  'modelId',
  'authType',
  'requestId',
  'structured',
  'stream',
  'toolsRequested',
  'toolCallCount',
  'sourceCount',
  'searchProvider',
  'searchQueryCount',
  'searchResultCount',
  'searchDurationMs',
  'searchError',
  'stepCount',
  'inputTokens',
  'outputTokens',
  'totalTokens',
  'maxTokens',
  'finishReason',
  'bodyChars',
  'durationMs',
] as const;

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
    vi.mocked(rateLimit.beginGenerationOperation).mockResolvedValue({
      kind: 'execute',
      executionEpoch: 1_700_000_000_123,
    });
    vi.mocked(rateLimit.completeGenerationOperation).mockResolvedValue(undefined);
    vi.mocked(rateLimit.sealGenerationManifest).mockResolvedValue({ kind: 'sealed' });
    vi.mocked(dnsResolve.resolveHostIps).mockResolvedValue([]);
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
          stage: 'research',
          providerId: 'google',
          modelId: 'gemini-2.0-flash',
          request: {
            system: 'Return ONLY a valid JSON research report.',
            messages: [{ role: 'user', content: 'Hello' }],
            tools: ['web_search'],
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
    it('logs per-call usage metadata without prompt content', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const req = createRequest({
        body: {
          stage: 'research',
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          request: {
            messages: [{ role: 'user', content: 'Hello' }],
            maxTokens: 32000,
            tools: ['web_search'],
          },
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(200);

      const usageCall = logSpy.mock.calls.find(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'completion_usage',
      );
      expect(usageCall).toBeDefined();

      const payload = usageCall?.[0] as Record<string, unknown>;
      expect(payload).toMatchObject({
        event: 'completion_usage',
        status: 200,
        stage: 'research',
        providerId: 'anthropic',
        modelId: 'claude-sonnet',
        authType: 'byok',
        structured: false,
        stream: false,
        toolCallCount: 0,
        sourceCount: 0,
        searchProvider: undefined,
        searchQueryCount: 0,
        searchResultCount: 0,
        searchDurationMs: undefined,
        stepCount: 1,
        inputTokens: 10,
        outputTokens: 20,
        totalTokens: 30,
        maxTokens: 32000,
        finishReason: 'stop',
      });
      expect(Object.keys(payload).sort()).toEqual([...LEGACY_COMPLETION_USAGE_KEYS].sort());
      expect(JSON.stringify(payload)).not.toContain('Hello');
      logSpy.mockRestore();
    });

    it.each([
      {
        label: 'planning',
        operation: planningOperation,
        operationFields: {
          generationId: planningOperation.generationId,
          operationPhase: 'planning',
          operationOrdinal: planningOperation.planningOrdinal,
          operationAttempt: planningOperation.attempt,
        },
      },
      {
        label: 'milestone',
        operation: milestoneOperation,
        operationFields: {
          generationId: milestoneOperation.generationId,
          operationPhase: 'milestone',
          milestoneId: milestoneOperation.milestoneId,
          operationOrdinal: milestoneOperation.milestoneOrdinal,
          operationAttempt: milestoneOperation.attempt,
        },
      },
    ])('logs only allowlisted $label operation identity on successful usage', async ({
      operation,
      operationFields,
    }) => {
      const privatePrompt = 'private operation prompt sf-private-success-prompt-123';
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const req = createRequest({
        headers: { 'X-Request-ID': operation.requestId },
        body: {
          stage: 'research',
          providerId: 'synthetic',
          modelId: 'synthetic-research-model',
          request: {
            messages: [{ role: 'user', content: privatePrompt }],
            maxTokens: 32000,
            tools: ['web_search'],
          },
          operation,
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(200);

      const usageCall = logSpy.mock.calls.find(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'completion_usage',
      );
      expect(usageCall).toBeDefined();

      const payload = usageCall?.[0] as Record<string, unknown>;
      expect(payload).toMatchObject({
        requestId: operation.requestId,
        ...operationFields,
      });
      expect(Object.keys(payload).sort()).toEqual(
        [...LEGACY_COMPLETION_USAGE_KEYS, ...Object.keys(operationFields)].sort(),
      );

      const serializedPayload = JSON.stringify(payload);
      for (const sensitiveValue of [
        'courseId',
        operation.courseId,
        'manifestHash',
        milestoneOperation.manifestHash,
        'milestoneCount',
        'maxAttempts',
        'planningOrdinal',
        'milestoneOrdinal',
        privatePrompt,
        'https://example.test/search-result',
        'Synthetic private source title',
        'Synthetic private source snippet',
        'test-key',
        'synthetic response',
      ]) {
        expect(serializedPayload).not.toContain(sensitiveValue);
      }
      logSpy.mockRestore();
    });

    it('logs Synthetic search metadata without logging prompt or snippets', async () => {
      const privatePrompt = 'private prompt token sf-private-prompt-123';
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const req = createRequest({
        body: {
          stage: 'research',
          providerId: 'synthetic',
          modelId: 'synthetic-research-model',
          request: {
            messages: [{ role: 'user', content: privatePrompt }],
            maxTokens: 32000,
            tools: ['web_search'],
          },
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(200);

      const usageCall = logSpy.mock.calls.find(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'completion_usage',
      );
      expect(usageCall).toBeDefined();

      const payload = usageCall?.[0] as Record<string, unknown>;
      expect(payload).toMatchObject({
        event: 'completion_usage',
        providerId: 'synthetic',
        modelId: 'synthetic-research-model',
        searchProvider: 'synthetic',
        searchQueryCount: 1,
        searchResultCount: 1,
        searchDurationMs: 33,
      });

      const serializedPayload = JSON.stringify(payload);
      expect(serializedPayload).not.toContain(privatePrompt);
      expect(serializedPayload).not.toContain('Synthetic private source title');
      expect(serializedPayload).not.toContain('Synthetic private source snippet');
      logSpy.mockRestore();
    });

    it('returns 200 with completion response', async () => {
      const req = createRequest();
      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(200);

      const body = await res.json() as Record<string, unknown>;
      expect(body.content).toBe('mock response');
      expect(body.usage).toEqual({ inputTokens: 10, outputTokens: 20 });
    });

    it('keeps legacy and operation-aware completion transport requests and responses semantically identical', async () => {
      const completeSpy = vi.spyOn(VercelAITransport.prototype, 'complete');
      const legacyPayload = {
        providerId: operationAwareCompletionPayload.providerId,
        modelId: operationAwareCompletionPayload.modelId,
        request: operationAwareCompletionPayload.request,
      } satisfies ProxyCompletionRequest;

      const legacyResponse = await handleProxyRequest(
        createRequest({ body: legacyPayload }),
        defaultEnv,
      );
      const operationResponse = await handleProxyRequest(
        createRequest({
          headers: { 'X-Request-ID': planningOperation.requestId },
          body: operationAwareCompletionPayload,
        }),
        defaultEnv,
      );

      expect(legacyResponse.status).toBe(200);
      expect(operationResponse.status).toBe(200);
      const legacyResponseText = await legacyResponse.text();
      const operationResponseText = await operationResponse.text();
      expect(operationResponseText).toBe(legacyResponseText);
      expect(JSON.parse(operationResponseText)).toEqual({
        content: 'mock response',
        usage: { inputTokens: 10, outputTokens: 20 },
        finishReason: 'stop',
        stepCount: 1,
        toolCallCount: 0,
      });
      expect(completeSpy).toHaveBeenCalledTimes(2);

      const legacyTransportRequest = completeSpy.mock.calls[0][0];
      const operationTransportRequest = completeSpy.mock.calls[1][0];
      expect(operationTransportRequest).toEqual(legacyTransportRequest);
      expect(operationTransportRequest).toEqual({
        providerId: 'anthropic',
        apiKey: 'test-key',
        modelId: 'claude-sonnet',
        baseURL: 'https://api.anthropic.com',
        system: undefined,
        messages: [{ role: 'user', content: 'Hello' }],
        maxTokens: 100,
        temperature: undefined,
        responseFormat: undefined,
        tools: undefined,
      });
    });

    it('keeps operation metadata out of streaming and structured TransportRequest values', async () => {
      const streamSpy = vi.spyOn(VercelAITransport.prototype, 'stream');
      const structuredSpy = vi.spyOn(VercelAITransport.prototype, 'generateStructured');
      const expectedTransportRequest = {
        providerId: 'anthropic',
        apiKey: 'test-key',
        modelId: 'claude-sonnet',
        baseURL: 'https://api.anthropic.com',
        system: undefined,
        messages: [{ role: 'user', content: 'Hello' }],
        maxTokens: 100,
        temperature: undefined,
        responseFormat: undefined,
        tools: undefined,
      };

      const streamResponse = await handleProxyRequest(
        createRequest({
          headers: { 'X-Request-ID': planningOperation.requestId },
          body: { ...operationAwareCompletionPayload, stream: true },
        }),
        defaultEnv,
      );
      expect(streamResponse.status).toBe(200);
      await streamResponse.text();

      const structuredResponse = await handleProxyRequest(
        createRequest({
          headers: { 'X-Request-ID': milestoneOperation.requestId },
          body: {
            ...operationAwareCompletionPayload,
            operation: milestoneOperation,
            structured: true,
          },
        }),
        defaultEnv,
      );
      expect(structuredResponse.status).toBe(200);

      expect(streamSpy).toHaveBeenCalledWith(expectedTransportRequest);
      expect(structuredSpy).toHaveBeenCalledWith(
        expectedTransportRequest,
        expect.anything(),
        { kind: 'course', version: 1 },
      );
    });

    it('routes a tiny valid network diagnostic completion probe through the non-streaming handler', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const req = createRequest({
        headers: { 'X-Request-ID': 'netdiag-test-valid' },
        body: tinyDiagnosticCompletionPayload,
      });

      const res = await handleProxyRequest(req, defaultEnv);
      const body = await res.json() as Record<string, unknown>;

      expect(res.status).toBe(200);
      expect(body.content).toBe('synthetic response');
      expect(body.usage).toEqual({ inputTokens: 10, outputTokens: 20 });
      // the completion path counts the attempt up front via the
      // atomic beginRequest gate (one timing) rather than recordUsage-on-success.
      expect(rateLimit.checkRateLimit).toHaveBeenCalledWith('test-device', 'byok', undefined, undefined);
      expect(rateLimit.beginRequest).toHaveBeenCalledWith(
        'test-device',
        expect.objectContaining({ authType: 'byok', adminBypass: false, requestId: 'netdiag-test-valid' }),
        undefined,
      );
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();

      const usageCall = logSpy.mock.calls.find(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'completion_usage',
      );
      expect(usageCall).toBeDefined();

      const payload = usageCall?.[0] as Record<string, unknown>;
      expect(payload).toMatchObject({
        event: 'completion_usage',
        status: 200,
        stage: 'analysis',
        providerId: 'synthetic',
        modelId: 'hf:moonshotai/Kimi-K2.6',
        authType: 'byok',
        requestId: 'netdiag-test-valid',
        structured: false,
        stream: false,
        toolCallCount: 0,
        sourceCount: 1,
        searchProvider: 'synthetic',
        searchQueryCount: 1,
        searchResultCount: 1,
        searchDurationMs: 33,
        stepCount: 1,
        inputTokens: 10,
        outputTokens: 20,
        totalTokens: 30,
        maxTokens: 24,
        finishReason: 'stop',
      });
      expect(JSON.stringify(payload)).not.toContain('Say diagnostic ok.');
      logSpy.mockRestore();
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

    it('uses a pre-normalization schema for structured model sources', async () => {
      const req = createRequest({
        body: {
          providerId: 'anthropic',
          modelId: 'malformed-model-sources',
          request: { messages: [{ role: 'user', content: 'Generate' }], maxTokens: 1000 },
          structured: true,
        },
      });
      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(200);

      const body = await res.json() as Record<string, unknown>;
      expect(String(body.content)).toContain('"sources"');
    });

    it('masks provider error messages for normal structured failures', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const req = createRequest({
        body: {
          providerId: 'anthropic',
          modelId: 'throw-structured',
          request: { messages: [{ role: 'user', content: 'Generate secret prompt' }], maxTokens: 1000 },
          structured: true,
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(500);

      const body = await res.json() as Record<string, unknown>;
      // Masking string is unchanged; requestId/failureKind are additive only.
      expect(body.error).toBe('Proxy request failed');
      expect(body.failureKind).toBe('sdk-api-call-error');
      expect(body.details).toBeUndefined();

      const errorCall = errorSpy.mock.calls.find(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'completion_error',
      );
      expect(errorCall).toBeDefined();

      const payload = errorCall?.[0] as Record<string, unknown>;
      expect(payload).toMatchObject({
        event: 'completion_error',
        stage: 'generation',
        providerId: 'anthropic',
        modelId: 'throw-structured',
        authType: 'byok',
        structured: true,
        stream: false,
        maxTokens: 1000,
        failureKind: 'sdk-api-call-error',
        errorName: 'AI_APICallError',
        statusCode: 504,
        code: 'gateway_timeout',
        isRetryable: true,
        upstreamUrlHost: 'api.synthetic.new',
        upstreamUrlPath: '/openai/v1/chat/completions',
        upstreamResponseHeaders: {
          'cf-ray': 'test-ray-123-SEA',
          'content-type': 'application/json',
          server: 'cloudflare',
        },
        responseBodySnippet: '{"error":"[redacted]"}',
        errorMessage: 'upstream timed out',
      });
      expect(JSON.stringify(payload)).not.toContain('Generate secret prompt');
      expect(JSON.stringify(payload)).not.toContain('Private source title');
      expect(JSON.stringify(payload)).not.toContain('Private source text');
      expect(JSON.stringify(payload)).not.toContain('authorization');
      expect(JSON.stringify(payload)).not.toContain('should-not-log');
      expect(JSON.stringify(payload)).not.toContain('set-cookie');
      errorSpy.mockRestore();
    });

    it('logs sanitized Synthetic search error snippets', async () => {
      const unsanitizedPromptKey = 'sf-unsanitized-prompt-key-456';
      const unsanitizedByokKey = 'sk-live-unsanitized-search-key';
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const req = createRequest({
        headers: { 'X-BYOK-Key': unsanitizedByokKey },
        body: {
          stage: 'research',
          providerId: 'synthetic',
          modelId: 'throw-synthetic-search',
          request: {
            messages: [{ role: 'user', content: `Search with ${unsanitizedPromptKey}` }],
            maxTokens: 32000,
            tools: ['web_search'],
          },
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(500);

      const errorCall = errorSpy.mock.calls.find(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'completion_error',
      );
      expect(errorCall).toBeDefined();

      const payload = errorCall?.[0] as Record<string, unknown>;
      expect(payload).toMatchObject({
        event: 'completion_error',
        providerId: 'synthetic',
        modelId: 'throw-synthetic-search',
        errorName: 'WebSearchError',
        statusCode: 401,
        responseBodySnippet: '{"error":"[redacted]"}',
      });

      const serializedPayload = JSON.stringify(payload);
      expect(serializedPayload).not.toContain(unsanitizedPromptKey);
      expect(serializedPayload).not.toContain(unsanitizedByokKey);
      errorSpy.mockRestore();
    });

    it('includes requestId and failureKind in the masked failure payload', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const req = createRequest({
        headers: { 'X-Request-ID': 'req-masked-123' },
        body: {
          providerId: 'anthropic',
          modelId: 'throw-structured',
          request: { messages: [{ role: 'user', content: 'Generate secret prompt' }], maxTokens: 1000 },
          structured: true,
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(500);

      const body = await res.json() as Record<string, unknown>;
      expect(body).toEqual({
        error: 'Proxy request failed',
        requestId: 'req-masked-123',
        failureKind: 'sdk-api-call-error',
      });
      errorSpy.mockRestore();
    });

    it('uses the validated caller request ID for an operation-aware error reference', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const req = createRequest({
        headers: { 'X-Request-ID': milestoneOperation.requestId },
        body: {
          providerId: 'anthropic',
          modelId: 'throw-structured',
          request: { messages: [{ role: 'user', content: 'Generate' }], maxTokens: 1000 },
          structured: true,
          operation: milestoneOperation,
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);

      expect(res.status).toBe(500);
      await expect(res.json()).resolves.toEqual({
        error: 'Proxy request failed',
        requestId: milestoneOperation.requestId,
        failureKind: 'sdk-api-call-error',
      });
      const errorCall = errorSpy.mock.calls.find(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'completion_error',
      );
      expect(errorCall?.[0]).toMatchObject({ requestId: milestoneOperation.requestId });
      errorSpy.mockRestore();
    });

    it('returns bounded provider details plus requestId/failureKind for admin-bypassed structured failures', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const req = createRequest({
        headers: { 'X-Admin-Bypass': 'debug-secret', 'X-Request-ID': 'req-admin-benign' },
        body: {
          providerId: 'anthropic',
          modelId: 'throw-structured',
          request: { messages: [{ role: 'user', content: 'Generate secret prompt' }], maxTokens: 1000 },
          structured: true,
        },
      });

      const res = await handleProxyRequest(req, { ...defaultEnv, ADMIN_SECRET: 'debug-secret' });
      expect(res.status).toBe(500);

      const body = await res.json() as Record<string, unknown>;
      // For a benign short provider message the error/details values are UNCHANGED
      // (mobile adapters.test.ts mirrors this exact shape); requestId + failureKind
      // are additive only, so old mobile clients parse the response unchanged.
      expect(body).toEqual({
        error: 'upstream timed out',
        details: 'AI_APICallError | status 504 | code gateway_timeout | upstream timed out',
        requestId: 'req-admin-benign',
        failureKind: 'sdk-api-call-error',
      });
      expect(rateLimit.checkRateLimit).not.toHaveBeenCalled();
      expect(rateLimit.recordUsage).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    it('bounds and redacts a hostile provider error on the admin-bypass path and in logs', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const secret = 'sk-live-HOSTILE-SECRET-doNotLog-9f8e7d6c5b4a';
      const req = createRequest({
        headers: {
          'X-Admin-Bypass': 'debug-secret',
          'X-Request-ID': 'req-admin-hostile',
          'X-BYOK-Key': secret,
        },
        body: {
          providerId: 'anthropic',
          modelId: 'throw-hostile-upstream',
          request: { messages: [{ role: 'user', content: 'x' }], maxTokens: 1000 },
          structured: true,
        },
      });

      const res = await handleProxyRequest(req, { ...defaultEnv, ADMIN_SECRET: 'debug-secret' });
      expect(res.status).toBe(500);

      const body = await res.json() as Record<string, unknown>;
      // Shape preserved (error + details keys), values bounded/redacted, fields additive.
      expect(typeof body.error).toBe('string');
      expect(typeof body.details).toBe('string');
      expect(body.failureKind).toBe('sdk-api-call-error');
      expect(body.requestId).toBe('req-admin-hostile');
      // The fake secret appears NOWHERE in the response body.
      expect(JSON.stringify(body)).not.toContain(secret);
      // The client `error` message is bounded (length-capped with the truncation suffix).
      expect((body.error as string).length).toBeLessThanOrEqual(
        ERROR_MESSAGE_MAX_CHARS + TRUNCATION_SUFFIX.length,
      );

      // The fake secret appears NOWHERE in the structured log line either.
      const errorCall = errorSpy.mock.calls.find(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'completion_error',
      );
      expect(errorCall).toBeDefined();
      const logPayload = errorCall?.[0] as Record<string, unknown>;
      expect(JSON.stringify(logPayload)).not.toContain(secret);
      expect(logPayload.failureKind).toBe('sdk-api-call-error');
      expect(logPayload.errorMessage).toEqual(expect.any(String));
      expect(logPayload.responseBodySnippet).toBe('{"error":"[redacted]"}');
      errorSpy.mockRestore();
    });

    it('retains RetryError classification, bounded nested messages, and credential scrubbing', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const req = createRequest({
        headers: { 'X-BYOK-Key': telemetrySentinels.nested.providerKey },
        body: {
          providerId: 'anthropic',
          modelId: 'throw-retry-error',
          request: { messages: [{ role: 'user', content: 'x' }], maxTokens: 1000 },
          structured: true,
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(500);

      const errorCall = errorSpy.mock.calls.find(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'completion_error',
      );
      const logPayload = errorCall?.[0] as Record<string, unknown>;
      expect(logPayload).toMatchObject({
        failureKind: 'sdk-retry-error',
        errorName: 'AI_RetryError',
        retryAttempts: 3,
      });

      const lastError = logPayload.lastError as Record<string, unknown>;
      expect(lastError).toBeDefined();
      expect(lastError).toMatchObject({
        failureKind: 'sdk-api-call-error',
        errorName: 'AI_APICallError',
        statusCode: 529,
      });
      expect(lastError.responseBodySnippet).toBe('{"error":"[redacted]"}');
      // The nested lastError never drills down further (one level only).
      expect(lastError.lastError).toBeUndefined();
      const serializedLog = JSON.stringify(logPayload);
      expect(serializedLog).not.toContain(telemetrySentinels.nested.providerKey);
      expect(serializedLog).toContain(telemetrySentinels.nested.privateSource);
      expect(serializedLog).toContain(telemetrySentinels.nested.privatePrompt);
      errorSpy.mockRestore();
    });

    it('records NoObjectGeneratedError output as a length only, never content', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const rawOutput = 'PRIVATE MODEL OUTPUT DERIVED FROM SOURCE MATERIAL '.repeat(10);
      const req = createRequest({
        body: {
          providerId: 'anthropic',
          modelId: 'throw-no-object',
          request: { messages: [{ role: 'user', content: 'x' }], maxTokens: 1000 },
          structured: true,
        },
      });

      const res = await handleProxyRequest(req, defaultEnv);
      expect(res.status).toBe(500);

      const errorCall = errorSpy.mock.calls.find(([payload]) =>
        typeof payload === 'object'
        && payload !== null
        && (payload as Record<string, unknown>).event === 'completion_error',
      );
      const logPayload = errorCall?.[0] as Record<string, unknown>;
      expect(logPayload.failureKind).toBe('sdk-no-object-generated');
      expect(logPayload.textChars).toBe(rawOutput.length);
      // The raw model output content never appears in the log.
      expect(JSON.stringify(logPayload)).not.toContain('PRIVATE MODEL OUTPUT');
      errorSpy.mockRestore();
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

    it('keeps operation metadata out of the fetch-fallback TransportRequest', async () => {
      const completeSpy = vi.spyOn(FetchTransport.prototype, 'complete');
      const req = createRequest({
        headers: { 'X-Request-ID': planningOperation.requestId },
        body: operationAwareCompletionPayload,
      });

      const res = await handleProxyRequest(req, {
        ...defaultEnv,
        TRANSPORT_OVERRIDE: 'fetch',
      });

      expect(res.status).toBe(200);
      expect(completeSpy).toHaveBeenCalledWith({
        providerId: 'anthropic',
        apiKey: 'test-key',
        modelId: 'claude-sonnet',
        baseURL: 'https://api.anthropic.com',
        system: undefined,
        messages: [{ role: 'user', content: 'Hello' }],
        maxTokens: 100,
        temperature: undefined,
        responseFormat: undefined,
        tools: undefined,
      });
    });

    describe('closed structured output descriptors', () => {
      it('dispatches research descriptors to the bounded research operation', async () => {
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        const response = await handleProxyRequest(createRequest({
          body: {
            stage: 'research',
            providerId: 'synthetic',
            modelId: 'nemotron',
            structuredOutput: { kind: 'research-report-draft', version: 1 },
            request: { messages: [{ role: 'user', content: 'topic' }] },
          },
        }), defaultEnv);

        expect(response.status).toBe(200);
        const body = await response.json() as { content: string; usage: unknown };
        expect(JSON.parse(body.content)).toMatchObject({ overview: '', candidates: [] });
        expect(body.usage).toEqual({ inputTokens: 30, outputTokens: 10 });
        const usage = logSpy.mock.calls.find(([payload]) => (
          typeof payload === 'object'
          && payload !== null
          && (payload as Record<string, unknown>).event === 'completion_usage'
        ))?.[0] as Record<string, unknown>;
        expect(usage).toMatchObject({
          stage: 'research',
          providerId: 'synthetic',
          modelId: 'nemotron',
          structuredOutputKind: 'research-report-draft',
          structuredOutputVersion: 1,
          stepCount: 2,
          toolCallCount: 1,
          researchSearchSuccessCount: 1,
          researchSearchFailureCount: 0,
          researchInspectedSuccessCount: 0,
          researchInspectedFailureCount: 0,
        });
      });

      it('keeps bounded research on its tool-capable transport under the fetch override', async () => {
        const researchSpy = vi.spyOn(VercelAITransport.prototype, 'runResearch');
        const fetchSpy = vi.spyOn(FetchTransport.prototype, 'complete');
        const response = await handleProxyRequest(createRequest({
          body: {
            stage: 'research',
            providerId: 'synthetic',
            modelId: 'nemotron',
            structuredOutput: { kind: 'research-report-draft', version: 1 },
            request: { messages: [{ role: 'user', content: 'topic' }] },
          },
        }), {
          ...defaultEnv,
          TRANSPORT_OVERRIDE: 'fetch',
        });

        expect(response.status).toBe(200);
        expect(researchSpy).toHaveBeenCalledTimes(1);
        expect(fetchSpy).not.toHaveBeenCalled();
      });

      it('resolves a valid stage-compatible descriptor before provider dispatch', async () => {
        const structuredSpy = vi.spyOn(VercelAITransport.prototype, 'generateStructured');
        const req = createRequest({
          body: {
            stage: 'analysis',
            providerId: 'anthropic',
            modelId: 'claude-sonnet',
            structuredOutput: { kind: 'analysis-plan-draft', version: 1 },
            request: { messages: [{ role: 'user', content: 'Plan' }], maxTokens: 1000 },
          },
        });

        const res = await handleProxyRequest(req, defaultEnv);

        expect(res.status).toBe(200);
        expect(structuredSpy).toHaveBeenCalledTimes(1);
        expect(structuredSpy.mock.calls[0][1]).toBeDefined();
      });

      it.each([
        [{ kind: 'analysis-plan-draft', version: 1, schema: {} }, 'invalid-structured-output-contract'],
        [{ kind: 'generation-flashcards-draft', version: 2, requestedCount: 13 }, 'invalid-structured-output-contract'],
        [{ kind: 'unknown', version: 1 }, 'invalid-structured-output-contract'],
      ])('rejects malformed descriptor %j before provider dispatch', async (structuredOutput, failureKind) => {
        const structuredSpy = vi.spyOn(VercelAITransport.prototype, 'generateStructured');
        const res = await handleProxyRequest(createRequest({
          body: {
            stage: 'analysis',
            providerId: 'anthropic',
            modelId: 'claude-sonnet',
            structuredOutput,
            request: { messages: [{ role: 'user', content: 'Plan' }] },
          },
        }), defaultEnv);

        expect(res.status).toBe(400);
        await expect(res.json()).resolves.toMatchObject({ failureKind });
        expect(structuredSpy).not.toHaveBeenCalled();
      });

      it('rejects stage mismatch, mixed legacy flags, and client-authored schemas', async () => {
        const structuredSpy = vi.spyOn(VercelAITransport.prototype, 'generateStructured');
        const bodies = [
          {
            stage: 'research',
            structuredOutput: { kind: 'analysis-plan-draft', version: 1 },
          },
          {
            stage: 'analysis',
            structured: true,
            structuredOutput: { kind: 'analysis-plan-draft', version: 1 },
          },
          {
            stage: 'analysis',
            structured: 'true',
          },
          {
            stage: 'analysis',
            structuredOutput: { kind: 'analysis-plan-draft', version: 1 },
            jsonSchema: { type: 'object' },
          },
        ];

        for (const body of bodies) {
          const res = await handleProxyRequest(createRequest({
            body: {
              providerId: 'anthropic',
              modelId: 'claude-sonnet',
              request: { messages: [{ role: 'user', content: 'Plan' }] },
              ...body,
            },
          }), defaultEnv);
          expect(res.status).toBe(400);
        }
        expect(structuredSpy).not.toHaveBeenCalled();
      });
    });

    describe('Sentry emission', () => {
      it('emits a Sentry envelope carrying requestId and failureKind when SENTRY_DSN is set', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const fetchSpy = vi
          .spyOn(globalThis, 'fetch')
          .mockResolvedValue(new Response(null, { status: 200 }));
        const req = createRequest({
          headers: { 'X-Request-ID': 'req-sentry-1' },
          body: {
            providerId: 'anthropic',
            modelId: 'throw-structured',
            request: { messages: [{ role: 'user', content: 'Generate secret prompt' }], maxTokens: 1000 },
            structured: true,
          },
        });

        const res = await handleProxyRequest(req, {
          ...defaultEnv,
          SENTRY_DSN: 'https://pub@o1.ingest.sentry.io/9',
        });
        expect(res.status).toBe(500);

        // The client response body is byte-identical to the no-DSN masked failure.
        const body = await res.json() as Record<string, unknown>;
        expect(body).toEqual({
          error: 'Proxy request failed',
          requestId: 'req-sentry-1',
          failureKind: 'sdk-api-call-error',
        });

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        const [endpoint, init] = fetchSpy.mock.calls[0];
        expect(endpoint).toBe('https://o1.ingest.sentry.io/api/9/envelope/');
        const envelope = String(init?.body);
        const event = JSON.parse(envelope.split('\n')[2]) as {
          tags: Record<string, string>;
          contexts: { completion_error: Record<string, unknown> };
        };
        expect(event.tags).toMatchObject({
          source: 'worker',
          request_id: 'req-sentry-1',
          failure_kind: 'sdk-api-call-error',
          stage: 'generation',
          provider_id: 'anthropic',
          model_id: 'throw-structured',
          upstream_host: 'api.synthetic.new',
          upstream_status: '504',
        });
        expect(event.contexts.completion_error).toMatchObject({ statusCode: 504 });
        // The envelope carries only the bounded/redacted summary — no prompt text.
        expect(envelope).not.toContain('Generate secret prompt');
        expect(envelope).not.toContain('Private source title');
        expect(envelope).not.toContain('should-not-log');

        fetchSpy.mockRestore();
        errorSpy.mockRestore();
      });

      it('keeps private provider messages in Workers Logs but out of Sentry', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const fetchSpy = vi
          .spyOn(globalThis, 'fetch')
          .mockResolvedValue(new Response(null, { status: 200 }));
        const req = createRequest({
          headers: {
            'X-Request-ID': 'req-sentry-bound',
            'X-BYOK-Key': telemetrySentinels.topLevel.providerKey,
          },
          body: {
            providerId: 'anthropic',
            modelId: 'throw-hostile-upstream-in-bound',
            request: { messages: [{ role: 'user', content: 'x' }], maxTokens: 1000 },
            structured: true,
          },
        });

        const res = await handleProxyRequest(req, {
          ...defaultEnv,
          SENTRY_DSN: 'https://pub@o1.ingest.sentry.io/9',
        });
        expect(res.status).toBe(500);

        const errorCall = errorSpy.mock.calls.find(([payload]) =>
          typeof payload === 'object'
          && payload !== null
          && (payload as Record<string, unknown>).event === 'completion_error',
        );
        expect(errorCall).toBeDefined();
        const logPayload = errorCall?.[0] as Record<string, unknown>;
        expect(logPayload).toMatchObject({
          failureKind: 'sdk-api-call-error',
          errorName: 'AI_APICallError',
          statusCode: 500,
        });
        const serializedLog = JSON.stringify(logPayload);
        expect(serializedLog).not.toContain(telemetrySentinels.topLevel.providerKey);
        expect(serializedLog).toContain(telemetrySentinels.topLevel.privateSource);
        expect(serializedLog).toContain(telemetrySentinels.topLevel.privatePrompt);

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        const [, init] = fetchSpy.mock.calls[0];
        const envelope = String(init?.body);
        // Sentry stays classification-only; private provider text is retained
        // exclusively by the credential-scrubbed Workers Logs capture.
        expect(envelope).not.toContain(telemetrySentinels.topLevel.providerKey);
        expect(envelope).not.toContain(telemetrySentinels.topLevel.privateSource);
        expect(envelope).not.toContain(telemetrySentinels.topLevel.privatePrompt);
        expect(envelope).not.toContain('Upstream provider error');

        const event = JSON.parse(envelope.split('\n')[2]) as {
          contexts: { completion_error: Record<string, unknown> };
        };
        // Explicit allowlist, not `{ ...summary }`: bounded actionable messages
        // are present, and no future summary field rides along unannounced.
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
        expect(event.contexts.completion_error).toMatchObject({
          failureKind: 'sdk-api-call-error',
          errorName: 'AI_APICallError',
          statusCode: 500,
          code: 'invalid_request',
          type: 'invalid_request_error',
          isRetryable: false,
          upstreamUrlHost: 'api.synthetic.new',
        });

        fetchSpy.mockRestore();
        errorSpy.mockRestore();
      });

    describe('Workers Logs AI debug capture', () => {
      const requestId = '0198f704-78d2-7f4e-82d3-0242ac120002';

      it('logs the complete successful structured request, response, and transport metadata', async () => {
        const capture = debugCaptureRuntime();
        const byokKey = 'capture-byok-secret';
        const req = createRequest({
          headers: {
            'X-Request-ID': requestId,
            'X-BYOK-Key': byokKey,
            Authorization: 'Bearer app-secret',
          },
          body: {
            stage: 'generation',
            providerId: 'anthropic',
            modelId: 'claude-sonnet',
            request: {
              system: 'COMPLETE SYSTEM PROMPT',
              messages: [{
                role: 'user',
                content: `COMPLETE SOURCE MATERIAL ${byokKey}`,
              }],
              maxTokens: 1_000,
            },
            structured: true,
          },
        });

        const res = await handleProxyRequest(req, {
          ...defaultEnv,
          APP_SECRET: 'app-secret',
          ADMIN_SECRET: 'admin-secret',
          SENTRY_DSN: 'https://public@sentry.example/1',
          ...capture.env,
        }, capture.ctx);
        await capture.settle();

        expect(res.status).toBe(200);
        const clientPayload = await res.json() as Record<string, unknown>;
        expect(clientPayload.content).toBe('{"test": true}');
        expect(debugCaptureDocument(capture.messages, 'request')).toMatchObject({
          kind: 'ai-request',
          meta: {
            requestId,
            stage: 'generation',
            transport: 'vercel-ai',
          },
          payload: {
            request: {
              system: 'COMPLETE SYSTEM PROMPT',
              messages: [{ content: 'COMPLETE SOURCE MATERIAL [redacted]' }],
            },
            structured: true,
          },
        });
        expect(debugCaptureDocument(capture.messages, 'outcome')).toMatchObject({
          kind: 'ai-outcome',
          outcome: 'success',
          response: {
            clientPayload,
            transportMetadata: {
              usage: { inputTokens: 10, outputTokens: 20 },
              finishReason: 'stop',
              stepCount: 1,
              toolCallCount: 0,
            },
          },
        });
        const serialized = JSON.stringify(capture.messages);
        expect(serialized).not.toContain(byokKey);
        expect(serialized).not.toContain('app-secret');
        expect(serialized).not.toContain('admin-secret');
      });

      it('redacts research-v2 prepared bodies and raw tool evidence from successful captures', async () => {
        const capture = debugCaptureRuntime();
        const sourceBodySentinel = 'PRIVATE-PREPARED-SOURCE-BODY-DO-NOT-CAPTURE';
        const digest = `sha256:${'a'.repeat(64)}`;
        const report = {
          overview: 'Safe overview',
          themes: [],
          candidates: [{
            id: 'candidate-1',
            url: 'https://example.com/original',
            title: 'Public reference',
            domain: 'example.com',
            summary: 'Safe summary',
            usefulFor: ['Reference'],
            relevance: 'Relevant',
            sourceType: 'reference',
            verification: {
              status: 'verified',
              finalUrl: 'https://example.com/final',
              contentType: 'text/html',
              textPreviewChars: sourceBodySentinel.length,
            },
            prepared: {
              text: sourceBodySentinel,
              contentDigest: digest,
              originalTextCodeUnits: sourceBodySentinel.length,
              preparedTextCodeUnits: sourceBodySentinel.length,
              fetchedAt: '2026-07-30T00:00:00.000Z',
              truncated: false,
            },
          }],
          diagnostics: {
            searchQueryCount: 1,
            searchResultCount: 1,
            inspectedSuccessCount: 1,
            inspectedFailureCount: 0,
            evidenceBytes: sourceBodySentinel.length,
            parsedResearchCandidateCount: 1,
            mergedResearchCandidateCount: 1,
          },
        };
        vi.spyOn(VercelAITransport.prototype, 'runResearch').mockResolvedValueOnce({
          content: JSON.stringify(report),
          usage: { inputTokens: 30, outputTokens: 10 },
          finishReason: 'stop',
          stepCount: 2,
          toolCallCount: 1,
          research: {
            searchQueryCount: 1,
            searchResultCount: 1,
            inspectedSuccessCount: 1,
            inspectedFailureCount: 0,
            evidenceBytes: sourceBodySentinel.length,
          },
          raw: {
            steps: [{ toolResult: sourceBodySentinel }],
          },
        });
        const req = createRequest({
          headers: { 'X-Request-ID': requestId },
          body: {
            stage: 'research',
            providerId: 'synthetic',
            modelId: 'nemotron',
            structuredOutput: { kind: 'research-report-draft', version: 2 },
            request: {
              messages: [{ role: 'user', content: 'Public research topic' }],
            },
          },
        });

        const res = await handleProxyRequest(req, {
          ...defaultEnv,
          ...capture.env,
        }, capture.ctx);
        await capture.settle();

        expect(res.status).toBe(200);
        const productPayload = await res.json() as { content: string };
        expect(productPayload.content).toContain(sourceBodySentinel);

        const outcome = debugCaptureDocument(capture.messages, 'outcome') as {
          response: {
            clientPayload: { content: string };
            transportMetadata: Record<string, unknown>;
          };
        };
        const capturedReport = JSON.parse(outcome.response.clientPayload.content) as {
          redacted: string;
          candidates: Array<{ prepared: Record<string, unknown> }>;
        };
        expect(capturedReport.redacted).toBe('research-v2-response');
        expect(capturedReport.candidates[0].prepared).toMatchObject({
          contentDigest: digest,
          originalTextCodeUnits: sourceBodySentinel.length,
          preparedTextCodeUnits: sourceBodySentinel.length,
          truncated: false,
        });
        expect(capturedReport.candidates[0].prepared).not.toHaveProperty('text');
        expect(outcome.response.clientPayload.content).not.toContain('Safe overview');
        expect(outcome.response.clientPayload.content).not.toContain('Public reference');
        expect(outcome.response.clientPayload.content).not.toContain('https://example.com');
        expect(outcome.response.transportMetadata).toMatchObject({
          research: {
            inspectedSuccessCount: 1,
            evidenceBytes: sourceBodySentinel.length,
          },
          stepCount: 2,
          toolCallCount: 1,
        });
        expect(outcome.response.transportMetadata).not.toHaveProperty('raw');
        expect(JSON.stringify(capture.messages)).not.toContain(sourceBodySentinel);
      });

      it('logs exact rejected NoObjectGeneratedError text beside the correlated completion error', async () => {
        const capture = debugCaptureRuntime();
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const rawOutput = 'PRIVATE MODEL OUTPUT DERIVED FROM SOURCE MATERIAL '.repeat(10);
        const req = createRequest({
          headers: { 'X-Request-ID': requestId },
          body: {
            providerId: 'anthropic',
            modelId: 'throw-no-object',
            request: {
              system: 'FULL FAILURE SYSTEM PROMPT',
              messages: [{ role: 'user', content: 'FULL FAILURE SOURCE MATERIAL' }],
              maxTokens: 1_000,
            },
            structured: true,
          },
        });

        const res = await handleProxyRequest(req, {
          ...defaultEnv,
          ...capture.env,
        }, capture.ctx);
        await capture.settle();

        expect(res.status).toBe(500);
        await expect(res.json()).resolves.toEqual({
          error: 'Proxy request failed',
          requestId,
          failureKind: 'sdk-no-object-generated',
        });
        expect(debugCaptureDocument(capture.messages, 'request')).toMatchObject({
          payload: {
            request: {
              system: 'FULL FAILURE SYSTEM PROMPT',
              messages: [{ content: 'FULL FAILURE SOURCE MATERIAL' }],
            },
          },
        });
        expect(debugCaptureDocument(capture.messages, 'outcome')).toMatchObject({
          outcome: 'failure',
          error: {
            name: 'AI_NoObjectGeneratedError',
            message: 'No object generated: response did not match schema',
            text: rawOutput,
          },
        });
        const completionLog = errorSpy.mock.calls
          .map(([value]) => value)
          .find((value) =>
            typeof value === 'object'
            && value !== null
            && (value as Record<string, unknown>).event === 'completion_error'
          ) as Record<string, unknown>;
        expect(completionLog).toMatchObject({
          requestId,
          failureKind: 'sdk-no-object-generated',
          errorMessage: 'No object generated: response did not match schema',
        });
        expect(JSON.stringify(completionLog)).not.toContain(rawOutput);
      });

      it('keeps a successful response and accounting finalization unchanged when logging throws', async () => {
        const capture = debugCaptureRuntime({
          rejectWith: new Error('capture unavailable'),
        });
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const req = createRequest({
          headers: { 'X-Request-ID': requestId },
        });

        const res = await handleProxyRequest(req, {
          ...defaultEnv,
          ...capture.env,
        }, capture.ctx);
        await capture.settle();

        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toMatchObject({ content: 'mock response' });
        expect(rateLimit.completeRequest).toHaveBeenCalledTimes(1);
        expect(rateLimit.completeRequest).toHaveBeenCalledWith(
          'test-device',
          expect.objectContaining({
            requestId,
            response: expect.objectContaining({ content: 'mock response' }),
          }),
          undefined,
        );
        expect(errorSpy.mock.calls.filter(([value]) =>
          typeof value === 'object'
          && value !== null
          && (value as Record<string, unknown>).event === 'ai_debug_capture_error'
        )).toHaveLength(2);
      });
    });

      it('normalizes a hostile client-supplied stage to "unknown" before it reaches Sentry', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const fetchSpy = vi
          .spyOn(globalThis, 'fetch')
          .mockResolvedValue(new Response(null, { status: 200 }));
        const hostileStage = 'x'.repeat(500);
        // No `structured`, no `tools`, no `system` — none of inferStage's heuristic
        // fallbacks fire, so an invalid `stage` must fall all the way to 'unknown'.
        const req = createRequest({
          headers: { 'X-Request-ID': 'req-sentry-stage' },
          body: {
            providerId: 'anthropic',
            modelId: 'throw-synthetic-search',
            request: { messages: [{ role: 'user', content: 'Search' }], maxTokens: 1000 },
            stage: hostileStage,
          },
        });

        const res = await handleProxyRequest(req, {
          ...defaultEnv,
          SENTRY_DSN: 'https://pub@o1.ingest.sentry.io/9',
        });
        expect(res.status).toBe(500);

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        const [, init] = fetchSpy.mock.calls[0];
        const envelope = String(init?.body);
        const event = JSON.parse(envelope.split('\n')[2]) as {
          message: string;
          tags: Record<string, string>;
        };
        expect(event.tags.stage).toBe('unknown');
        expect(event.message).toBe(`Worker completion failure: unknown - ${event.tags.failure_kind}`);
        expect(envelope).not.toContain(hostileStage);

        fetchSpy.mockRestore();
        errorSpy.mockRestore();
      });

      it('does not emit to Sentry when SENTRY_DSN is unset, and keeps the body identical', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const fetchSpy = vi
          .spyOn(globalThis, 'fetch')
          .mockResolvedValue(new Response(null, { status: 200 }));
        const req = createRequest({
          headers: { 'X-Request-ID': 'req-none' },
          body: {
            providerId: 'anthropic',
            modelId: 'throw-structured',
            request: { messages: [{ role: 'user', content: 'Generate secret prompt' }], maxTokens: 1000 },
            structured: true,
          },
        });

        const res = await handleProxyRequest(req, defaultEnv);
        expect(res.status).toBe(500);
        const body = await res.json() as Record<string, unknown>;
        expect(body).toEqual({
          error: 'Proxy request failed',
          requestId: 'req-none',
          failureKind: 'sdk-api-call-error',
        });
        expect(fetchSpy).not.toHaveBeenCalled();

        fetchSpy.mockRestore();
        errorSpy.mockRestore();
      });

      it('does not emit to Sentry on a successful completion', async () => {
        const fetchSpy = vi
          .spyOn(globalThis, 'fetch')
          .mockResolvedValue(new Response(null, { status: 200 }));

        const res = await handleProxyRequest(createRequest(), {
          ...defaultEnv,
          SENTRY_DSN: 'https://pub@o1.ingest.sentry.io/9',
        });
        expect(res.status).toBe(200);
        expect(fetchSpy).not.toHaveBeenCalled();

        fetchSpy.mockRestore();
      });
    });
  });
});
