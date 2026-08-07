/**
 * Transport unit tests.
 *
 * Tests for VercelAITransport and FetchTransport. The SDK packages and
 * fetch are mocked to isolate transport logic.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  AI_INFRASTRUCTURE_LIMITS,
  AI_STAGE_POLICY_V1,
  resolveAIStagePolicyRevision,
} from '../shared-ai-config.js';
import { UpstreamHttpError } from '../transports/errors.js';
import type { TransportRequest } from '../transports/types.js';
import {
  SYNTHETIC_SEARCH_MAX_QUERY_CHARS,
  SYNTHETIC_SEARCH_MAX_RESULTS,
} from '../search/synthetic.js';
import type { WebSearchAdapter, WebSearchResponse } from '../search/types.js';

// Sentinel objects returned by mock tool factories
const mockOpenAIWebSearch = { type: 'provider-defined', name: 'openai-web-search' };
const mockAnthropicWebSearch = { type: 'provider-defined', name: 'anthropic-web-search' };
const mockGoogleSearch = { type: 'provider-defined', name: 'google-search' };

// Mock the entire AI SDK
vi.mock('ai', () => ({
  generateText: vi.fn().mockImplementation(async (opts: Record<string, unknown>) => {
    const toolCalls = opts.tools ? [{ toolName: 'web_search', toolCallId: 'tool-1' }] : [];
    return {
      text: 'sdk response',
      usage: { inputTokens: 10, outputTokens: 20 },
      totalUsage: {
        inputTokens: 15,
        outputTokens: 25,
        outputTokenDetails: { reasoningTokens: 7 },
      },
      finishReason: 'stop',
      toolCalls,
      steps: [{ toolCalls }],
      sources: opts.tools ? [
        { sourceType: 'url', id: 'src-1', url: 'https://example.com', title: 'Example' },
      ] : [],
    };
  }),
  streamText: vi.fn().mockReturnValue({
    textStream: (async function* () {
      yield 'Hello';
      yield ' World';
    })(),
    usage: Promise.resolve({ inputTokens: 5, outputTokens: 10 }),
    totalUsage: Promise.resolve({ inputTokens: 7, outputTokens: 14 }),
    finishReason: Promise.resolve('stop'),
    toolCalls: Promise.resolve([]),
    steps: Promise.resolve([{ toolCalls: [] }]),
  }),
  generateObject: vi.fn().mockResolvedValue({
    object: { title: 'test', count: 42 },
    usage: { inputTokens: 15, outputTokens: 25 },
    finishReason: 'stop',
  }),
  zodSchema: vi.fn((s: unknown) => s),
}));

vi.mock('@ai-sdk/anthropic', () => {
  const factory = Object.assign(
    (modelId: string) => ({ modelId, provider: 'anthropic' }),
    { tools: { webSearch_20250305: vi.fn(() => mockAnthropicWebSearch) } },
  );
  return { createAnthropic: vi.fn(() => factory) };
});

vi.mock('@ai-sdk/google', () => {
  const factory = Object.assign(
    (modelId: string) => ({ modelId, provider: 'google' }),
    { tools: { googleSearch: vi.fn(() => mockGoogleSearch) } },
  );
  return { createGoogleGenerativeAI: vi.fn(() => factory) };
});

vi.mock('@ai-sdk/openai', () => {
  const factory = Object.assign(
    (modelId: string) => ({ modelId, provider: 'openai' }),
    { tools: { webSearch: vi.fn(() => mockOpenAIWebSearch) } },
  );
  return { createOpenAI: vi.fn(() => factory) };
});

vi.mock('@ai-sdk/openai-compatible', () => ({
  createOpenAICompatible: vi.fn(() => (modelId: string) => ({ modelId, provider: 'compatible' })),
}));

function createRequest(overrides: Partial<TransportRequest> = {}): TransportRequest {
  return {
    providerId: 'anthropic',
    apiKey: 'test-key',
    modelId: 'claude-sonnet',
    baseURL: 'https://api.anthropic.com',
    messages: [{ role: 'user', content: 'Hello' }],
    maxTokens: 100,
    temperature: 0.5,
    ...overrides,
  };
}

describe('VercelAITransport', () => {
  let transport: InstanceType<typeof import('../transports/vercel-ai.js').VercelAITransport>;

  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    // Re-mock streamText per test since the generator is consumed
    const ai = await import('ai');
    (ai.streamText as ReturnType<typeof vi.fn>).mockReturnValue({
      textStream: (async function* () {
        yield 'Hello';
        yield ' World';
      })(),
      usage: Promise.resolve({ inputTokens: 5, outputTokens: 10 }),
      totalUsage: Promise.resolve({ inputTokens: 7, outputTokens: 14 }),
      finishReason: Promise.resolve('stop'),
      toolCalls: Promise.resolve([]),
      steps: Promise.resolve([{ toolCalls: [] }]),
    });
    const { VercelAITransport } = await import('../transports/vercel-ai.js');
    transport = new VercelAITransport();
  });

  it('has name "vercel-ai"', () => {
    expect(transport.name).toBe('vercel-ai');
  });

  describe('complete()', () => {
    it('calls generateText and returns TransportResult', async () => {
      const result = await transport.complete(createRequest());

      expect(result.content).toBe('sdk response');
      expect(result.usage).toEqual({ inputTokens: 15, outputTokens: 25, reasoningTokens: 7 });
      expect(result.finishReason).toBe('stop');
    });

    it('creates correct model for anthropic provider without baseURL', async () => {
      const { createAnthropic } = await import('@ai-sdk/anthropic');
      await transport.complete(createRequest({ providerId: 'anthropic' }));
      expect(createAnthropic).toHaveBeenCalledWith({ apiKey: 'test-key' });
    });

    it('creates correct model for google provider without baseURL', async () => {
      const { createGoogleGenerativeAI } = await import('@ai-sdk/google');
      await transport.complete(createRequest({ providerId: 'google' }));
      expect(createGoogleGenerativeAI).toHaveBeenCalledWith({ apiKey: 'test-key' });
    });

    it('creates correct model for openai provider without baseURL', async () => {
      const { createOpenAI } = await import('@ai-sdk/openai');
      await transport.complete(createRequest({ providerId: 'openai' }));
      expect(createOpenAI).toHaveBeenCalledWith({ apiKey: 'test-key' });
    });

    it('caps the active policy ceiling at the default OpenAI model hard limit', async () => {
      const { generateObject, generateText, streamText } = await import('ai');
      const { z } = await import('zod');
      const activePolicy = resolveAIStagePolicyRevision(2);
      if (!activePolicy) throw new Error('Expected policy revision 2');
      const request = createRequest({
        providerId: 'openai',
        modelId: 'gpt-4o-mini',
        policyRevision: 2,
        maxTokens: activePolicy.stages.section.completionTokenCeiling,
      });

      await transport.complete(request);
      expect(generateText).toHaveBeenLastCalledWith(expect.objectContaining({
        maxOutputTokens: 16_384,
      }));

      for await (const _chunk of transport.stream(request)) {
        // Exhaust the stream so the transport completes its normal lifecycle.
      }
      expect(streamText).toHaveBeenLastCalledWith(expect.objectContaining({
        maxOutputTokens: 16_384,
      }));

      await transport.generateStructured!(request, z.object({ title: z.string() }));
      expect(generateObject).toHaveBeenLastCalledWith(expect.objectContaining({
        maxOutputTokens: 16_384,
        providerOptions: undefined,
      }));
    });

    it('uses OpenAI-compatible defaults for unknown providers', async () => {
      const { createOpenAICompatible } = await import('@ai-sdk/openai-compatible');
      await transport.complete(createRequest({ providerId: 'synthetic' }));
      expect(createOpenAICompatible).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'synthetic',
          transformRequestBody: expect.any(Function),
        }),
      );
    });

    // --- Web search tool resolution ---

    it('passes OpenAI web search tool to generateText', async () => {
      const { generateText } = await import('ai');
      await transport.complete(createRequest({
        providerId: 'openai',
        tools: ['web_search'],
      }));

      expect(generateText).toHaveBeenCalledWith(
        expect.objectContaining({
          tools: { web_search: mockOpenAIWebSearch },
        }),
      );
    });

    it('passes Anthropic web search tool to generateText', async () => {
      const { generateText } = await import('ai');
      await transport.complete(createRequest({
        providerId: 'anthropic',
        tools: ['web_search'],
      }));

      expect(generateText).toHaveBeenCalledWith(
        expect.objectContaining({
          tools: { web_search: mockAnthropicWebSearch },
        }),
      );
    });

    it('passes Google search tool to generateText', async () => {
      const { generateText } = await import('ai');
      await transport.complete(createRequest({
        providerId: 'google',
        tools: ['web_search'],
      }));

      expect(generateText).toHaveBeenCalledWith(
        expect.objectContaining({
          tools: { google_search: mockGoogleSearch },
        }),
      );
    });

    it('does not pass tools when web_search is not requested', async () => {
      const { generateText } = await import('ai');
      await transport.complete(createRequest({ providerId: 'google' }));

      const callArgs = (generateText as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(callArgs.tools).toBeUndefined();
    });

    it('runs Synthetic search before generateText when web_search is requested', async () => {
      const { generateText } = await import('ai');
      const { VercelAITransport } = await import('../transports/vercel-ai.js');
      const searchResponse: WebSearchResponse = {
        provider: 'synthetic',
        query: 'Swift URLSession caching',
        results: [
          {
            url: 'https://developer.apple.com/documentation/foundation/urlsession',
            title: 'URLSession',
            text: 'Apple documentation for URLSession and URL loading APIs.',
          },
        ],
        metadata: {
          provider: 'synthetic',
          queryCount: 1,
          resultCount: 1,
          durationMs: 42,
        },
      };
      const syntheticSearch: WebSearchAdapter = {
        search: vi.fn().mockResolvedValue(searchResponse),
      };

      transport = new VercelAITransport({ syntheticSearch });
      const originalPrompt = 'Find study sources for the following topic:\n\nSwift URLSession caching';
      const request = createRequest({
        providerId: 'synthetic',
        apiKey: 'synthetic-key',
        baseURL: 'https://api.synthetic.new/openai/v1',
        system: 'Return ONLY a valid JSON object with overview, themes, and candidates.',
        messages: [
          {
            role: 'user',
            content: originalPrompt,
          },
        ],
        tools: ['web_search'],
      });
      const result = await transport.complete(request);

      expect(syntheticSearch.search).toHaveBeenCalledWith({
        apiKey: 'synthetic-key',
        baseURL: 'https://api.synthetic.new/openai/v1',
        query: 'Swift URLSession caching',
        maxResults: SYNTHETIC_SEARCH_MAX_RESULTS,
        signal: expect.any(AbortSignal),
      });

      const callArgs = (generateText as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(callArgs.tools).toBeUndefined();
      const messages = callArgs.messages as Array<{ role: string; content: string }>;
      expect(messages).toHaveLength(2);
      expect(messages[1]?.role).toBe('user');
      const mergedUserContent = messages[1]?.content ?? '';
      expect(mergedUserContent).toContain(originalPrompt);
      expect(mergedUserContent).toContain('Synthetic search context');
      expect(mergedUserContent.indexOf(originalPrompt)).toBeLessThan(
        mergedUserContent.indexOf('Synthetic search context'),
      );
      expect(mergedUserContent).toContain(
        'https://developer.apple.com/documentation/foundation/urlsession',
      );
      expect(mergedUserContent).toContain(
        'Apple documentation for URLSession and URL loading APIs.',
      );
      expect(mergedUserContent).toContain('Follow the response shape required by the system prompt');
      expect(request.messages[0]?.content).toBe(originalPrompt);
      expect(result.search).toEqual({
        provider: 'synthetic',
        queryCount: 1,
        resultCount: 1,
        durationMs: 42,
      });
      expect(result.sources).toEqual([
        {
          url: 'https://developer.apple.com/documentation/foundation/urlsession',
          title: 'URLSession',
        },
      ]);
    });

    it('caps fallback Synthetic search queries before calling the adapter', async () => {
      const { VercelAITransport } = await import('../transports/vercel-ai.js');
      const syntheticSearch: WebSearchAdapter = {
        search: vi.fn().mockResolvedValue({
          provider: 'synthetic',
          query: '',
          results: [],
          metadata: {
            provider: 'synthetic',
            queryCount: 1,
            resultCount: 0,
            durationMs: 1,
          },
        }),
      };

      transport = new VercelAITransport({ syntheticSearch });
      await transport.complete(createRequest({
        providerId: 'synthetic',
        messages: [{ role: 'user', content: `  ${'large topic\n'.repeat(1000)}  ` }],
        tools: ['web_search'],
      }));

      expect(syntheticSearch.search).toHaveBeenCalledWith(expect.objectContaining({
        query: expect.any(String),
      }));
      const [searchRequest] = (syntheticSearch.search as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(searchRequest.query).toHaveLength(SYNTHETIC_SEARCH_MAX_QUERY_CHARS);
      expect(searchRequest.query).not.toContain('\n');
    });

    it('uses only the topic text for StudyForge research prompt search queries', async () => {
      const { VercelAITransport } = await import('../transports/vercel-ai.js');
      const syntheticSearch: WebSearchAdapter = {
        search: vi.fn().mockResolvedValue({
          provider: 'synthetic',
          query: '',
          results: [],
          metadata: {
            provider: 'synthetic',
            queryCount: 1,
            resultCount: 0,
            durationMs: 1,
          },
        }),
      };

      transport = new VercelAITransport({ syntheticSearch });
      await transport.complete(createRequest({
        providerId: 'synthetic',
        messages: [{
          role: 'user',
          content: [
            'Find study sources for the following topic:',
            '',
            'Intro to data structures and algorithms',
            '',
            'User-provided URL sources (metadata only; later verification decides readability):',
            '[{"url":"https://example.com/very/long/source/url"}]',
            '',
            'User-provided text/file source previews (bounded to 500 chars each; previews are not full source content):',
            '[{"title":"dsaguide.pdf","preview":"arrays linked lists trees graphs"}]',
          ].join('\n'),
        }],
        tools: ['web_search'],
      }));

      expect(syntheticSearch.search).toHaveBeenCalledWith(expect.objectContaining({
        query: 'Intro to data structures and algorithms',
      }));
    });

    it('does not run Synthetic search for providers with native web search tools', async () => {
      const { generateText } = await import('ai');
      const { VercelAITransport } = await import('../transports/vercel-ai.js');
      const syntheticSearch: WebSearchAdapter = {
        search: vi.fn(),
      };

      transport = new VercelAITransport({ syntheticSearch });
      await transport.complete(createRequest({
        providerId: 'openai',
        tools: ['web_search'],
      }));

      expect(syntheticSearch.search).not.toHaveBeenCalled();
      expect(generateText).toHaveBeenCalledWith(
        expect.objectContaining({
          tools: { web_search: mockOpenAIWebSearch },
        }),
      );
    });

    it('uses Synthetic JSON mode for JSON complete requests', async () => {
      const { generateText } = await import('ai');
      await transport.complete(createRequest({
        providerId: 'synthetic',
        responseFormat: 'json',
      }));

      expect(generateText).toHaveBeenCalledWith(
        expect.objectContaining({
          providerOptions: {
            synthetic: {
              response_format: { type: 'json_object' },
            },
          },
        }),
      );
    });

    it('does not set Synthetic JSON mode for non-Synthetic JSON complete requests', async () => {
      const { generateText } = await import('ai');
      await transport.complete(createRequest({
        providerId: 'openai',
        responseFormat: 'json',
      }));

      const callArgs = (generateText as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(callArgs.providerOptions).toBeUndefined();
    });

    it('falls back when stalled Synthetic search times out, aborts it, and still calls generateText', async () => {
      vi.useFakeTimers();

      const { generateText } = await import('ai');
      const { VercelAITransport } = await import('../transports/vercel-ai.js');
      let searchSignal: AbortSignal | undefined;
      let aborted = false;
      const syntheticSearch: WebSearchAdapter = {
        search: vi.fn((searchRequest) => {
          if ('signal' in searchRequest && searchRequest.signal instanceof AbortSignal) {
            const signal = searchRequest.signal;
            searchSignal = signal;
            signal.addEventListener('abort', () => {
              aborted = true;
            });
          }

          return new Promise<WebSearchResponse>(() => {});
        }),
      };

      transport = new VercelAITransport({ syntheticSearch });
      const completion = transport.complete(createRequest({
        providerId: 'synthetic',
        tools: ['web_search'],
      }));

      await vi.advanceTimersByTimeAsync(AI_INFRASTRUCTURE_LIMITS.requestTimeoutMs);
      const result = await completion;

      expect(result.content).toBe('sdk response');
      expect(result.search).toMatchObject({
        provider: 'synthetic',
        queryCount: 1,
        resultCount: 0,
        error: 'Synthetic search timed out',
      });
      expect(searchSignal).toBeInstanceOf(AbortSignal);
      expect(aborted).toBe(true);
      expect(generateText).toHaveBeenCalled();
      const callArgs = (generateText as ReturnType<typeof vi.fn>).mock.calls[0][0];
      const messages = callArgs.messages as Array<{ role: string; content: string }>;
      expect(messages[messages.length - 1]?.content).toContain('Live search was unavailable');
    });

    it('does not run Synthetic search when web_search is absent', async () => {
      const { generateText } = await import('ai');
      const { VercelAITransport } = await import('../transports/vercel-ai.js');
      const syntheticSearch: WebSearchAdapter = {
        search: vi.fn(),
      };

      transport = new VercelAITransport({ syntheticSearch });
      const result = await transport.complete(createRequest({
        providerId: 'synthetic',
        tools: [],
      }));

      expect(syntheticSearch.search).not.toHaveBeenCalled();
      const callArgs = (generateText as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(callArgs.tools).toBeUndefined();
      expect(callArgs.messages).toEqual([{ role: 'user', content: 'Hello' }]);
      expect(result.search).toBeUndefined();
    });

    // --- Source extraction ---

    it('extracts sources from generateText result when tools are used', async () => {
      const result = await transport.complete(createRequest({
        providerId: 'openai',
        tools: ['web_search'],
      }));

      expect(result.sources).toEqual([
        { url: 'https://example.com', title: 'Example' },
      ]);
      expect(result.toolCallCount).toBe(1);
      expect(result.stepCount).toBe(1);
    });

    it('returns undefined sources when no tools are used', async () => {
      const result = await transport.complete(createRequest());
      expect(result.sources).toBeUndefined();
      expect(result.toolCallCount).toBe(0);
    });
  });

  describe('stream()', () => {
    it('yields text chunks then a done chunk', async () => {
      const chunks = [];
      for await (const chunk of transport.stream(createRequest())) {
        chunks.push(chunk);
      }

      expect(chunks.length).toBeGreaterThanOrEqual(2);
      expect(chunks.some(c => c.delta === 'Hello')).toBe(true);
      expect(chunks[chunks.length - 1].done).toBe(true);
      expect(chunks[chunks.length - 1].usage).toEqual({ inputTokens: 7, outputTokens: 14 });
      expect(chunks[chunks.length - 1].toolCallCount).toBe(0);
    });

    it('passes web search tools to streamText', async () => {
      const { streamText } = await import('ai');

      // Consume the stream so it runs
      const chunks = [];
      for await (const chunk of transport.stream(createRequest({
        providerId: 'openai',
        tools: ['web_search'],
      }))) {
        chunks.push(chunk);
      }

      expect(streamText).toHaveBeenCalledWith(
        expect.objectContaining({
          tools: { web_search: mockOpenAIWebSearch },
        }),
      );
    });
  });

  describe('generateStructured()', () => {
    it('calls generateObject and returns serialized result', async () => {
      const { z } = await import('zod');
      const schema = z.object({ title: z.string(), count: z.number() });

      const result = await transport.generateStructured!(createRequest(), schema);

      expect(result.content).toBe('{"title":"test","count":42}');
      expect(result.usage).toEqual({ inputTokens: 15, outputTokens: 25 });
      expect(result.stepCount).toBe(1);
      expect(result.toolCallCount).toBe(0);
    });

    it('does not pass tools to generateObject even when requested', async () => {
      const { generateObject } = await import('ai');
      const { z } = await import('zod');
      const schema = z.object({ title: z.string() });

      await transport.generateStructured!(createRequest({
        tools: ['web_search'],
      }), schema);

      const callArgs = (generateObject as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(callArgs.tools).toBeUndefined();
    });

    it('disables SDK retries and uses an extended timeout for structured output', async () => {
      const { generateObject } = await import('ai');
      const { z } = await import('zod');
      const schema = z.object({ title: z.string() });

      await transport.generateStructured!(createRequest(), schema);

      expect(generateObject).toHaveBeenCalledWith(
        expect.objectContaining({
          maxRetries: AI_INFRASTRUCTURE_LIMITS.providerSdkMaxRetries,
          timeout: { totalMs: AI_INFRASTRUCTURE_LIMITS.requestTimeoutMs },
        }),
      );
    });

    it('routes Synthetic structured output through the unified generateObject path (generateText NOT called)', async () => {
      const { generateObject, generateText } = await import('ai');
      const { z } = await import('zod');
      const schema = z.object({ title: z.string() });

      await transport.generateStructured!(
        createRequest({
          providerId: 'synthetic',
          modelId: 'hf:moonshotai/Kimi-K2.6',
          maxTokens: AI_STAGE_POLICY_V1.stages.legacyWholeCourse.completionTokenCeiling,
        }),
        schema,
      );

      expect(generateText).not.toHaveBeenCalled();
      expect(generateObject).toHaveBeenCalledWith(
        expect.objectContaining({
          schema,
          maxOutputTokens: AI_STAGE_POLICY_V1.stages.legacyWholeCourse.completionTokenCeiling,
          maxRetries: AI_INFRASTRUCTURE_LIMITS.providerSdkMaxRetries,
          timeout: { totalMs: AI_INFRASTRUCTURE_LIMITS.requestTimeoutMs },
        }),
      );
    });

    it('enables supportsStructuredOutputs on the OpenAI-compatible model and keeps the max_tokens transform', async () => {
      const { createOpenAICompatible } = await import('@ai-sdk/openai-compatible');
      const { z } = await import('zod');
      const schema = z.object({ title: z.string() });

      await transport.generateStructured!(
        createRequest({
          providerId: 'synthetic',
          modelId: 'hf:moonshotai/Kimi-K2.6',
          maxTokens: AI_STAGE_POLICY_V1.stages.legacyWholeCourse.completionTokenCeiling,
        }),
        schema,
      );

      const compatibleOptions = (createOpenAICompatible as ReturnType<typeof vi.fn>)
        .mock.calls[0][0] as {
          supportsStructuredOutputs?: boolean;
          transformRequestBody?: (body: Record<string, unknown>) => Record<string, unknown>;
        };

      expect(compatibleOptions.supportsStructuredOutputs).toBe(true);
      expect(compatibleOptions.transformRequestBody).toEqual(expect.any(Function));

      const transformed = compatibleOptions.transformRequestBody?.({
        model: 'hf:moonshotai/Kimi-K2.6',
        max_tokens: AI_STAGE_POLICY_V1.stages.legacyWholeCourse.completionTokenCeiling,
        response_format: { type: 'json_schema' },
      });

      expect(transformed).toEqual({
        model: 'hf:moonshotai/Kimi-K2.6',
        max_completion_tokens: AI_STAGE_POLICY_V1.stages.legacyWholeCourse.completionTokenCeiling,
        response_format: { type: 'json_schema' },
      });
    });

    it('passes strict json_schema providerOptions for compat-family providers only (so Synthetic decoder hard-enforces the schema)', async () => {
      // Session-6 (2026-07-09) probe: Synthetic ACCEPTS `strict: true` on the
      // full 13k-char CourseSchema JSON schema, and under strict mode Synthetic's
      // constrained decoder actually ENFORCES structure (the session-5
      // assumption that "strict likely fails on optional fields" was wrong —
      // non-strict is only a suggestion). OpenAI is the SDK whose strict mode
      // does not tolerate `.optional()`/`.passthrough()`; we never hit that
      // SDK on the compat path (Synthetic only).
      const { generateObject } = await import('ai');
      const { z } = await import('zod');
      const schema = z.object({ title: z.string() });

      await transport.generateStructured!(
        createRequest({
          providerId: 'synthetic',
          modelId: 'hf:moonshotai/Kimi-K2.6',
        }),
        schema,
      );

      expect(generateObject).toHaveBeenCalledWith(
        expect.objectContaining({
          providerOptions: { synthetic: { strictJsonSchema: true } },
        }),
      );

      (generateObject as ReturnType<typeof vi.fn>).mockClear();

      await transport.generateStructured!(
        createRequest({ providerId: 'anthropic', modelId: 'claude-sonnet' }),
        schema,
      );

      const anthropicCallArgs = (generateObject as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
        providerOptions?: unknown;
      };
      expect(anthropicCallArgs.providerOptions).toBeUndefined();
    });

    it('uses revision-aware reasoning only for built-in Synthetic analysis v2', async () => {
      const { generateObject } = await import('ai');
      const { z } = await import('zod');
      const schema = z.object({ title: z.string() });

      await transport.generateStructured!(
        createRequest({
          providerId: 'synthetic',
          modelId: 'hf:zai-org/GLM-5.2',
          builtInProvider: true,
          policyRevision: AI_STAGE_POLICY_V1.revision,
        }),
        schema,
        { kind: 'analysis-plan-draft', version: 2 },
      );
      expect(generateObject).toHaveBeenLastCalledWith(expect.objectContaining({
        providerOptions: {
          synthetic: {
            strictJsonSchema: true,
            reasoningEffort: 'low',
          },
        },
      }));

      await transport.generateStructured!(
        createRequest({
          providerId: 'synthetic',
          modelId: 'hf:zai-org/GLM-5.2',
          builtInProvider: true,
          policyRevision: 2,
        }),
        schema,
        { kind: 'analysis-plan-draft', version: 2 },
      );
      expect(generateObject).toHaveBeenLastCalledWith(expect.objectContaining({
        providerOptions: {
          synthetic: {
            strictJsonSchema: true,
            reasoningEffort: 'medium',
          },
        },
      }));

      await transport.generateStructured!(
        createRequest({
          providerId: 'synthetic',
          modelId: 'hf:zai-org/GLM-5.2',
          builtInProvider: true,
        }),
        schema,
        { kind: 'analysis-plan-draft', version: 2 },
      );
      expect(generateObject).toHaveBeenLastCalledWith(expect.objectContaining({
        providerOptions: {
          synthetic: {
            strictJsonSchema: true,
            reasoningEffort: 'low',
          },
        },
      }));

      await transport.generateStructured!(
        createRequest({
          providerId: 'synthetic',
          modelId: 'hf:zai-org/GLM-5.2',
          builtInProvider: false,
          policyRevision: 2,
        }),
        schema,
        { kind: 'analysis-plan-draft', version: 2 },
      );
      expect(generateObject).toHaveBeenLastCalledWith(expect.objectContaining({
        providerOptions: { synthetic: { strictJsonSchema: true } },
      }));

      await transport.generateStructured!(
        createRequest({
          providerId: 'synthetic',
          modelId: 'hf:zai-org/GLM-5.2',
          builtInProvider: true,
        }),
        schema,
        { kind: 'analysis-plan-draft', version: 1 },
      );
      expect(generateObject).toHaveBeenLastCalledWith(expect.objectContaining({
        providerOptions: { synthetic: { strictJsonSchema: true } },
      }));
    });

    it('appends the full-course size budget only for the retained course contract', async () => {
      const { generateObject } = await import('ai');
      const { z } = await import('zod');
      const schema = z.object({ title: z.string() });

      await transport.generateStructured!(
        createRequest({
          providerId: 'synthetic',
          modelId: 'hf:moonshotai/Kimi-K2.6',
        }),
        schema,
        { kind: 'course', version: 1 },
      );

      const syntheticCallArgs = (generateObject as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
        messages: Array<{ role: string; content: string }>;
      };
      expect(syntheticCallArgs.messages.at(-1)?.content).toContain('## Production Size Budget');
      expect(syntheticCallArgs.messages.at(-1)?.content).toContain('Generate 10 to 12 quiz questions total');

      (generateObject as ReturnType<typeof vi.fn>).mockClear();

      await transport.generateStructured!(
        createRequest({ providerId: 'anthropic', modelId: 'claude-sonnet' }),
        schema,
        { kind: 'course', version: 1 },
      );

      const anthropicCallArgs = (generateObject as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
        messages: Array<{ role: string; content: string }>;
      };
      expect(anthropicCallArgs.messages.at(-1)?.content).toContain('## Production Size Budget');
    });

    it.each([
      ['analysis', { kind: 'analysis-plan-draft', version: 1 }],
      ['section', { kind: 'generation-section-draft', version: 2, sectionType: 'overview' }],
      ['flashcards', { kind: 'generation-flashcards-draft', version: 2, requestedCount: 4 }],
      ['core quiz', { kind: 'generation-quiz-draft', version: 2, requestedCount: 4 }],
      ['extra quiz', { kind: 'extra-quiz-draft', version: 1, requestedCount: 20 }],
    ] as const)('keeps legacy full-course instructions out of %s structured requests', async (
      _label,
      contract,
    ) => {
      const { generateObject } = await import('ai');
      const { z } = await import('zod');
      const schema = z.object({ title: z.string() });
      const contractInstruction = `CONTRACT_SPECIFIC_${contract.kind}`;

      await transport.generateStructured!(
        createRequest({ messages: [{ role: 'user', content: contractInstruction }] }),
        schema,
        contract,
      );

      const callArgs = (generateObject as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
        messages: Array<{ role: string; content: string }>;
      };
      const userMessage = callArgs.messages.at(-1)?.content;
      expect(userMessage).toContain(contractInstruction);
      expect(userMessage).not.toContain('## Production Size Budget');
      expect(userMessage).not.toContain('Return one complete, valid CourseSchema JSON object');
      expect(userMessage).not.toContain('Generate 10 to 12 quiz questions total');
    });

    it('provides experimental_repairText that repairs fenced/trailing-comma JSON and returns null for unparseable prose', async () => {
      const { generateObject } = await import('ai');
      const { z } = await import('zod');
      const schema = z.object({ title: z.string() });

      await transport.generateStructured!(createRequest(), schema);

      const callArgs = (generateObject as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
        experimental_repairText?: (options: { text: string }) => Promise<string | null>;
      };
      expect(callArgs.experimental_repairText).toEqual(expect.any(Function));

      const repair = callArgs.experimental_repairText!;

      await expect(repair({ text: '```json\n{"title":"t"}\n```' })).resolves.toBe(
        '{"title":"t"}',
      );
      await expect(repair({ text: '{"title":"t",}' })).resolves.toBe('{"title":"t"}');
      await expect(
        repair({ text: 'the model refused and wrote prose instead of any JSON' }),
      ).resolves.toBeNull();
    });

    it('uses generateObject for non-Synthetic structured output', async () => {
      const { generateObject } = await import('ai');
      const { z } = await import('zod');
      const schema = z.object({ title: z.string() });

      await transport.generateStructured!(
        createRequest({
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          maxTokens: AI_STAGE_POLICY_V1.stages.legacyWholeCourse.completionTokenCeiling,
        }),
        schema,
      );

      expect(generateObject).toHaveBeenCalledWith(
        expect.objectContaining({
          maxOutputTokens: AI_STAGE_POLICY_V1.stages.legacyWholeCourse.completionTokenCeiling,
        }),
      );
    });
  });
});

describe('FetchTransport', () => {
  let transport: InstanceType<typeof import('../transports/fetch.js').FetchTransport>;

  beforeEach(async () => {
    vi.clearAllMocks();
    const { FetchTransport } = await import('../transports/fetch.js');
    transport = new FetchTransport();
  });

  it('has name "fetch"', () => {
    expect(transport.name).toBe('fetch');
  });

  describe('complete()', () => {
    it('calls Anthropic API for anthropic provider', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          content: [{ type: 'text', text: 'anthropic response' }],
          usage: { input_tokens: 10, output_tokens: 20 },
          stop_reason: 'stop',
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const result = await transport.complete(createRequest({ providerId: 'anthropic' }));

      expect(result.content).toBe('anthropic response');
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/v1/messages'),
        expect.objectContaining({
          headers: expect.objectContaining({ 'x-api-key': 'test-key' }),
        }),
      );
    });

    it('calls OpenAI-compatible API for non-anthropic providers', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: 'openai response' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 20 },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const result = await transport.complete(createRequest({ providerId: 'openai' }));

      expect(result.content).toBe('openai response');
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/chat/completions'),
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer test-key',
          }),
        }),
      );
    });

    it('throws a structured UpstreamHttpError (fixed message) on upstream error', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        text: async () => 'Internal Server Error',
        statusText: 'Internal Server Error',
      }));

      // Anthropic path (createRequest defaults to providerId 'anthropic').
      const error = await transport.complete(createRequest()).catch((e) => e);

      expect(error).toBeInstanceOf(UpstreamHttpError);
      expect(error.message).toBe('Upstream provider request failed');
      expect(error.status).toBe(500);
      expect(error.provider).toBe('anthropic');
      expect(error.debugResponseBody).toBe('Internal Server Error');
      // Non-JSON body collapses to the redacted marker — never the raw text.
      expect(error.responseBodySnippet).toBe('[redacted]');
      expect(error.responseBodySnippet).not.toContain('Internal Server Error');
    });

    it('redacts and bounds a hostile upstream body on the OpenAI complete path', async () => {
      const HOSTILE_SECRET = 'sk-live-FAKE-SECRET-doNotLog-9f8e7d';
      const hostileBody = JSON.stringify({
        error: `provider exploded: ${HOSTILE_SECRET}`,
        prompt: 'the full user prompt with private source material',
        apiKey: HOSTILE_SECRET,
        nested: { token: HOSTILE_SECRET },
      });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        text: async () => hostileBody,
        statusText: 'Bad Gateway',
      }));

      const error = await transport
        .complete(createRequest({ providerId: 'openai' }))
        .catch((e) => e);

      expect(error).toBeInstanceOf(UpstreamHttpError);
      expect(error.message).toBe('Upstream provider request failed');
      expect(error.status).toBe(502);
      // Only the allowlisted `error` key survives, and its value is redacted.
      expect(error.responseBodySnippet).toBe('{"error":"[redacted]"}');
      // The fake secret and the raw prompt appear NOWHERE on the error.
      const serialized = JSON.stringify({
        message: error.message,
        snippet: error.responseBodySnippet,
        status: error.status,
        provider: error.provider,
      });
      expect(serialized).not.toContain(HOSTILE_SECRET);
      expect(serialized).not.toContain('private source material');
      expect(error.message).not.toContain(HOSTILE_SECRET);
      expect(error.responseBodySnippet).not.toContain(HOSTILE_SECRET);
      expect(error.debugResponseBody).toBe(hostileBody);
    });

    it('scrubs the request API key from the upstream snippet even inside an allowlisted value', async () => {
      // Parity with the synthetic-search path (the error-handling review): the request's
      // own BYOK key is passed as secretsToScrub, so a key echoed by the provider
      // inside an allowlisted-key string value cannot survive on the error.
      const apiKey = 'sk-live-SMUGGLED-BYOK-KEY-abc123';
      const hostileBody = JSON.stringify({
        error: `auth rejected for ${apiKey}`,
        debug_key: apiKey,
      });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        text: async () => hostileBody,
        statusText: 'Unauthorized',
      }));

      const error: UpstreamHttpError = await transport
        .complete(createRequest({ providerId: 'openai', apiKey }))
        .catch((e) => e);

      expect(error).toBeInstanceOf(UpstreamHttpError);
      expect(error.status).toBe(401);
      expect(error.responseBodySnippet).toBe('{"error":"[redacted]"}');
      expect(error.responseBodySnippet).not.toContain(apiKey);
      expect(error.message).not.toContain(apiKey);

      // Direct construction pins the scrub wiring: the key never survives, whereas
      // omitting it (no secretsToScrub) still redacts structurally — both safe.
      const direct = new UpstreamHttpError(401, hostileBody, 'openai', apiKey);
      expect(direct.responseBodySnippet).not.toContain(apiKey);
    });

    it('throws a structured UpstreamHttpError from the OpenAI-compatible stream path', async () => {
      const HOSTILE_SECRET = 'sk-live-STREAM-SECRET-a1b2c3';
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        text: async () => JSON.stringify({ error: 'rate limited', debug_token: HOSTILE_SECRET }),
        statusText: 'Too Many Requests',
      }));

      let caught: unknown;
      try {
        // Consume the async generator so the pre-stream fetch runs.
        for await (const _chunk of transport.stream(createRequest({ providerId: 'openai' }))) {
          // no-op
        }
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(UpstreamHttpError);
      expect((caught as UpstreamHttpError).message).toBe('Upstream provider request failed');
      expect((caught as UpstreamHttpError).status).toBe(429);
      expect((caught as UpstreamHttpError).responseBodySnippet).toBe('{"error":"[redacted]"}');
      expect((caught as UpstreamHttpError).responseBodySnippet).not.toContain(HOSTILE_SECRET);
    });
  });

  describe('generateStructured()', () => {
    it('falls back to complete() with json response format', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: '{"title":"test"}' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 20 },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const { z } = await import('zod');
      const schema = z.object({ title: z.string() });

      const result = await transport.generateStructured!(
        createRequest({ providerId: 'openai' }),
        schema,
      );

      expect(result.content).toBe('{"title":"test"}');
      // Verify json response_format was passed
      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.response_format).toEqual({ type: 'json_object' });
    });
  });
});
