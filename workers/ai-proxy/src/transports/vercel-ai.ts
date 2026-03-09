import {
  generateText,
  streamText,
  generateObject,
  zodSchema,
  type LanguageModelUsage,
  type ToolSet,
} from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { ZodSchema } from 'zod';
import type {
  Transport,
  TransportRequest,
  TransportResult,
  StreamChunk,
} from './types.js';

function getModel(
  providerId: string,
  apiKey: string,
  modelId: string,
  baseURL?: string,
) {
  // Built-in provider SDKs know their own correct base URLs.
  // Don't pass baseURL here — providers.ts defaults are designed for
  // FetchTransport (e.g., Google's /openai compat endpoint breaks the
  // native SDK which constructs /models/{id}:generateContent paths).
  switch (providerId) {
    case 'anthropic':
      return createAnthropic({ apiKey })(modelId);
    case 'google':
      return createGoogleGenerativeAI({ apiKey })(modelId);
    case 'openai':
      return createOpenAI({ apiKey })(modelId);
    default:
      return createOpenAICompatible({
        name: providerId,
        baseURL: baseURL ?? 'https://api.synthetic.new/openai/v1',
        apiKey,
      })(modelId);
  }
}

/**
 * Resolve the 'web_search' capability flag into the correct provider-specific
 * tool object. Each provider has its own SDK tool for web search:
 *
 *   OpenAI:    openai.tools.webSearch({})
 *   Anthropic: anthropic.tools.webSearch_20250305({})
 *   Google:    google.tools.googleSearch({})
 *
 * Returns undefined for providers without native search (e.g., openai-compatible).
 * The model still answers from training data — the research prompt handles this.
 */
function buildWebSearchTools(
  providerId: string,
  apiKey: string,
  wantsWebSearch: boolean,
): ToolSet | undefined {
  if (!wantsWebSearch) return undefined;

  switch (providerId) {
    case 'openai':
      return { web_search: createOpenAI({ apiKey }).tools.webSearch({}) };
    case 'anthropic':
      return { web_search: createAnthropic({ apiKey }).tools.webSearch_20250305({}) };
    case 'google':
      return { google_search: createGoogleGenerativeAI({ apiKey }).tools.googleSearch({}) };
    default:
      return undefined;
  }
}

/**
 * Map SDK source objects to our transport source shape.
 * The SDK returns sources with { sourceType, id, url, title, providerMetadata }.
 * We only need { url, title } for the client.
 */
function extractSources(
  sources: Array<{ sourceType?: string; url?: string; title?: string }> | undefined,
): Array<{ url: string; title?: string }> | undefined {
  if (!sources || sources.length === 0) return undefined;

  return sources
    .filter((s): s is { url: string; title?: string } =>
      s.sourceType === 'url' && typeof s.url === 'string',
    )
    .map((s) => ({ url: s.url, ...(s.title ? { title: s.title } : {}) }));
}

function mapUsage(usage: LanguageModelUsage) {
  return {
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
  };
}

function buildMessages(request: TransportRequest) {
  const msgs: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [];
  if (request.system) {
    msgs.push({ role: 'system', content: request.system });
  }
  for (const m of request.messages) {
    if (m.role === 'tool') continue;
    msgs.push({ role: m.role as 'user' | 'assistant', content: m.content });
  }
  return msgs;
}

export class VercelAITransport implements Transport {
  readonly name = 'vercel-ai';

  async complete(request: TransportRequest): Promise<TransportResult> {
    const wantsWebSearch = request.tools?.includes('web_search') ?? false;
    const model = getModel(request.providerId, request.apiKey, request.modelId, request.baseURL);
    const tools = buildWebSearchTools(request.providerId, request.apiKey, wantsWebSearch);
    const messages = buildMessages(request);

    const result = await generateText({
      model,
      messages,
      maxOutputTokens: request.maxTokens,
      temperature: request.temperature,
      ...(tools ? { tools } : {}),
    });

    return {
      content: result.text,
      usage: mapUsage(result.usage),
      finishReason: result.finishReason,
      sources: extractSources(result.sources),
    };
  }

  async *stream(request: TransportRequest): AsyncGenerator<StreamChunk> {
    const wantsWebSearch = request.tools?.includes('web_search') ?? false;
    const model = getModel(request.providerId, request.apiKey, request.modelId, request.baseURL);
    const tools = buildWebSearchTools(request.providerId, request.apiKey, wantsWebSearch);
    const messages = buildMessages(request);

    const result = streamText({
      model,
      messages,
      maxOutputTokens: request.maxTokens,
      temperature: request.temperature,
      ...(tools ? { tools } : {}),
    });

    for await (const part of result.textStream) {
      yield { done: false, delta: part };
    }

    const finalUsage = await result.usage;
    const finalReason = await result.finishReason;

    yield {
      done: true,
      delta: '',
      usage: mapUsage(finalUsage),
      finishReason: finalReason,
    };
  }

  async generateStructured<T>(
    request: TransportRequest,
    schema: ZodSchema<T>,
  ): Promise<TransportResult> {
    // Web search tools are incompatible with generateObject(). Structured
    // output is used for generation, not research, so no tools here.
    const model = getModel(request.providerId, request.apiKey, request.modelId, request.baseURL);
    const messages = buildMessages(request);

    const result = await generateObject({
      model,
      messages,
      schema: zodSchema(schema),
      maxOutputTokens: request.maxTokens,
      temperature: request.temperature,
    });

    return {
      content: JSON.stringify(result.object),
      usage: mapUsage(result.usage),
      finishReason: result.finishReason,
    };
  }
}
