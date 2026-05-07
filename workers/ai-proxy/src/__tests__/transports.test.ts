/**
 * Transport unit tests.
 *
 * Tests for VercelAITransport and FetchTransport. The SDK packages and
 * fetch are mocked to isolate transport logic.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AI_BUDGETS } from '../budgets.js';
import type { TransportRequest } from '../transports/types.js';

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
      totalUsage: { inputTokens: 15, outputTokens: 25 },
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
      expect(result.usage).toEqual({ inputTokens: 15, outputTokens: 25 });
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

    it('does not pass tools for unknown providers even with web_search', async () => {
      const { generateText } = await import('ai');
      await transport.complete(createRequest({
        providerId: 'synthetic',
        tools: ['web_search'],
      }));

      const callArgs = (generateText as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(callArgs.tools).toBeUndefined();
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
          maxRetries: 0,
          timeout: { totalMs: AI_BUDGETS.requestTimeoutMs },
        }),
      );
    });

    it('keeps Synthetic structured output on the SDK JSON-mode path and maps completion tokens', async () => {
      const { createOpenAICompatible } = await import('@ai-sdk/openai-compatible');
      const { z } = await import('zod');
      const schema = z.object({ title: z.string() });

      await transport.generateStructured!(
        createRequest({
          providerId: 'synthetic',
          modelId: 'hf:moonshotai/Kimi-K2.6',
          maxTokens: AI_BUDGETS.generationMaxTokens,
        }),
        schema,
      );

      const { generateObject } = await import('ai');
      expect(generateObject).toHaveBeenCalledWith(
        expect.objectContaining({
          maxOutputTokens: AI_BUDGETS.generationMaxTokens,
        }),
      );

      const compatibleOptions = (createOpenAICompatible as ReturnType<typeof vi.fn>)
        .mock.calls[0][0] as {
          supportsStructuredOutputs?: boolean;
          transformRequestBody?: (body: Record<string, unknown>) => Record<string, unknown>;
        };

      expect(compatibleOptions.supportsStructuredOutputs).toBeUndefined();
      expect(compatibleOptions.transformRequestBody).toEqual(expect.any(Function));

      const transformed = compatibleOptions.transformRequestBody?.({
        model: 'hf:moonshotai/Kimi-K2.6',
        max_tokens: AI_BUDGETS.generationMaxTokens,
        response_format: { type: 'json_object' },
      });

      expect(transformed).toEqual({
        model: 'hf:moonshotai/Kimi-K2.6',
        max_completion_tokens: AI_BUDGETS.generationMaxTokens,
        response_format: { type: 'json_object' },
      });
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

    it('throws on upstream error', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        text: async () => 'Internal Server Error',
        statusText: 'Internal Server Error',
      }));

      await expect(
        transport.complete(createRequest()),
      ).rejects.toThrow(/Upstream error/);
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
