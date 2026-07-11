import {
  generateText,
  streamText,
  zodSchema,
  Output,
  NoObjectGeneratedError,
  APICallError,
  type LanguageModelUsage,
  type ToolSet,
} from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { ZodSchema } from 'zod';
import { parseLlmJsonObject } from '../llm-json.js';
import { AI_BUDGETS } from '../budgets.js';
import {
  SyntheticSearchAdapter,
  SYNTHETIC_SEARCH_MAX_QUERY_CHARS,
  SYNTHETIC_SEARCH_MAX_RESULTS,
} from '../search/synthetic.js';
import type {
  WebSearchAdapter,
  WebSearchResponse,
  WebSearchResult,
} from '../search/types.js';
import { WebSearchError } from '../search/types.js';
import type {
  Transport,
  TransportRequest,
  TransportResult,
  StreamChunk,
  TransportSearchMetadata,
} from './types.js';

const AI_SDK_MAX_RETRIES = 0;
const AI_SDK_CALL_TIMEOUT_MS = AI_BUDGETS.requestTimeoutMs;
// Search happens before the AI SDK call, so it needs its own abort guard.
// Keep that guard aligned with the app/proxy request budget instead of a
// short web-search-specific timeout.
const SYNTHETIC_SEARCH_TIMEOUT_MS = AI_BUDGETS.requestTimeoutMs;
// Applied uniformly to every provider's structured-generation call (not just
// Synthetic) — the cause is worker-level latency/CPU limits (524s/upstream
// read window, Worker CPU kill), not a Synthetic-specific quirk.
const STRUCTURED_SIZE_BUDGET = [
  '',
  '## Production Size Budget',
  'This generation runs through a latency-limited production proxy. This budget overrides any earlier full-course quiz target, flashcard estimate, or 200+ word section target.',
  '- Keep the planned tab/topic structure, but generate at most 8 total sections.',
  '- Generate 10 to 12 quiz questions total. Prioritize broad competency coverage over two questions per competency when those conflict.',
  '- Generate 12 to 18 explicit top-level flashcards total. Section flashcardConfig may create additional practice cards.',
  '- Keep section content concise and substantive. Prefer compact reference cards, tables, glossaries, and code labs over long prose.',
  '- Return one complete, valid CourseSchema JSON object. Do not truncate.',
].join('\n');

// Native-SDK providers (own first-party SDK packages, not the openai-compatible
// generic client) don't read a `providerOptions[providerId].strictJsonSchema`
// key and must not receive one — unknown provider-options keys risk SDK
// validation errors. Only the openai-compatible family (Synthetic today, any
// future compat provider) consumes `strictJsonSchema`.
const NATIVE_SDK_PROVIDERS = new Set(['anthropic', 'google', 'openai']);

function compatStructuredOutputProviderOptions(
  providerId: string,
): Record<string, { strictJsonSchema: boolean }> | undefined {
  if (NATIVE_SDK_PROVIDERS.has(providerId)) {
    return undefined;
  }

  // Strict is REQUIRED for Synthetic's constrained decoder to actually
  // enforce the JSON schema (session-6 probes, 2026-07-09: under non-strict
  // the decoder treats the schema as a suggestion and known-type sections
  // get routed through the permissive Unknown arm of the union; under strict
  // the full 13k-char CourseSchema is accepted and structure is enforced).
  // The earlier session-5 concern — "strict likely fails on optional fields"
  // — turned out to be wrong; Synthetic's strict mode handles
  // `.optional()`/`.passthrough()` fine. (OpenAI is the SDK whose strict mode
  // cannot tolerate those — but we never hit OpenAI on this code path, only
  // Synthetic.)
  return {
    [providerId]: { strictJsonSchema: true },
  };
}

function transformSyntheticRequestBody(body: Record<string, unknown>): Record<string, unknown> {
  const transformed = { ...body };

  if (typeof transformed.max_tokens === 'number') {
    transformed.max_completion_tokens = transformed.max_tokens;
    delete transformed.max_tokens;
  }

  return transformed;
}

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
        // Provider-family capability flag (not a model special-case): lets
        // the compat SDK emit `response_format: {type:'json_schema', ...}`
        // instead of the loose `json_object` mode whenever generateObject()
        // supplies a schema. See compatStructuredOutputProviderOptions() for
        // the paired strict providerOptions this depends on (strict is
        // required for Synthetic's decoder to enforce structure —
        // non-strict is only a suggestion).
        supportsStructuredOutputs: true,
        ...(providerId === 'synthetic'
          ? { transformRequestBody: transformSyntheticRequestBody }
          : {}),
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

function syntheticJsonModeProviderOptions(providerId: string) {
  if (providerId !== 'synthetic') {
    return undefined;
  }

  return {
    synthetic: {
      response_format: { type: 'json_object' },
    },
  };
}

function countToolCalls(result: {
  toolCalls?: ReadonlyArray<unknown>;
  steps?: ReadonlyArray<{ toolCalls?: ReadonlyArray<unknown> }>;
}): number {
  if (result.steps) {
    return result.steps.reduce((total, step) => total + (step.toolCalls?.length ?? 0), 0);
  }

  return result.toolCalls?.length ?? 0;
}

function countSteps(result: { steps?: ReadonlyArray<unknown> }): number {
  return result.steps?.length ?? 1;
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

type ModelMessage = ReturnType<typeof buildMessages>[number];

function appendToLastUserMessage(
  messages: ModelMessage[],
  content: string,
  separator: string,
): ModelMessage[] {
  let lastUserIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'user') {
      lastUserIndex = index;
      break;
    }
  }

  if (lastUserIndex === -1) {
    return [
      ...messages.map((message) => ({ ...message })),
      { role: 'user', content },
    ];
  }

  return messages.map((message, index) => {
    if (index !== lastUserIndex) {
      return { ...message };
    }

    return {
      ...message,
      content: `${message.content}${separator}${content}`,
    };
  });
}

export interface VercelAITransportOptions {
  syntheticSearch?: WebSearchAdapter;
}

function syntheticSearchRequested(request: TransportRequest): boolean {
  return request.providerId === 'synthetic' && (request.tools?.includes('web_search') ?? false);
}

function normalizeSyntheticSearchQuery(value: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, SYNTHETIC_SEARCH_MAX_QUERY_CHARS);
}

function deriveSyntheticSearchQuery(messages: ModelMessage[]): string {
  let lastUserMessage: ModelMessage | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'user') {
      lastUserMessage = messages[index];
      break;
    }
  }

  if (!lastUserMessage) {
    return '';
  }

  const prefix = 'Find study sources for the following topic:';
  const content = lastUserMessage.content;
  const topic = content.startsWith(prefix)
    ? content.slice(prefix.length)
    : content;
  const metadataMarkers = [
    '\nUser-provided URL sources',
    '\nUser-provided text/file source previews',
  ];
  const markerIndex = metadataMarkers.reduce<number | undefined>((lowest, marker) => {
    const index = topic.indexOf(marker);
    if (index === -1) return lowest;
    return lowest === undefined ? index : Math.min(lowest, index);
  }, undefined);

  if (markerIndex !== undefined) {
    return normalizeSyntheticSearchQuery(topic.slice(0, markerIndex));
  }

  return normalizeSyntheticSearchQuery(topic);
}

function formatSyntheticSearchContext(response: WebSearchResponse): string {
  const candidateSources = response.results.map((result, index) => {
    const parts = [
      `${index + 1}. ${result.title ? `${result.title} - ` : ''}${result.url}`,
    ];

    if (result.text) {
      parts.push(`Snippet: ${result.text}`);
    }

    if (result.published) {
      parts.push(`Published: ${result.published}`);
    }

    return parts.join('\n');
  });

  return [
    'Synthetic search context',
    'Use only the listed candidate sources below. Do not add unlisted URLs.',
    'Follow the response shape required by the system prompt. Do not invent a different schema.',
    '',
    candidateSources.length > 0 ? candidateSources.join('\n\n') : 'No candidate sources were found.',
  ].join('\n');
}

function searchResultsToSources(results: WebSearchResult[]): Array<{ url: string; title?: string }> {
  return results.map((result) => ({
    url: result.url,
    ...(result.title ? { title: result.title } : {}),
  }));
}

function mergeSources(
  primary: Array<{ url: string; title?: string }> | undefined,
  secondary: Array<{ url: string; title?: string }> | undefined,
): Array<{ url: string; title?: string }> | undefined {
  const merged: Array<{ url: string; title?: string }> = [];
  const seenURLs = new Set<string>();

  for (const source of [...(primary ?? []), ...(secondary ?? [])]) {
    if (seenURLs.has(source.url)) {
      continue;
    }

    seenURLs.add(source.url);
    merged.push(source);
  }

  return merged.length > 0 ? merged : undefined;
}

async function searchSyntheticWithTimeout(
  request: TransportRequest,
  messages: ModelMessage[],
  syntheticSearch: WebSearchAdapter,
): Promise<WebSearchResponse> {
  const abortController = new AbortController();
  const timeoutError = new WebSearchError('Synthetic search timed out', {
    provider: 'synthetic',
  });
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeoutId = setTimeout(() => {
      abortController.abort(timeoutError);
      reject(timeoutError);
    }, SYNTHETIC_SEARCH_TIMEOUT_MS);
  });

  try {
    return await Promise.race([
      syntheticSearch.search({
        apiKey: request.apiKey,
        baseURL: request.baseURL,
        query: deriveSyntheticSearchQuery(messages),
        maxResults: SYNTHETIC_SEARCH_MAX_RESULTS,
        signal: abortController.signal,
      }),
      timeoutPromise,
    ]);
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
  }
}

async function augmentSyntheticSearch(
  request: TransportRequest,
  messages: ModelMessage[],
  syntheticSearch: WebSearchAdapter,
): Promise<{
  messages: ModelMessage[];
  sources?: Array<{ url: string; title?: string }>;
  search?: TransportSearchMetadata;
}> {
  if (!syntheticSearchRequested(request)) {
    return { messages };
  }

  const startedAt = Date.now();
  let response: WebSearchResponse;
  try {
    response = await searchSyntheticWithTimeout(request, messages, syntheticSearch);
  } catch (error) {
    if (!(error instanceof WebSearchError)) {
      throw error;
    }

    return {
      messages: appendToLastUserMessage(
        messages,
        [
          'Synthetic search context',
          'Live search was unavailable. Suggest well-known authoritative public sources only; StudyForge will verify URLs before using them.',
        ].join('\n'),
        '\n\n',
      ),
      search: {
        provider: 'synthetic',
        queryCount: 1,
        resultCount: 0,
        durationMs: Date.now() - startedAt,
        error: error.message,
      },
    };
  }

  return {
    messages: appendToLastUserMessage(
      messages,
      formatSyntheticSearchContext(response),
      '\n\n',
    ),
    sources: searchResultsToSources(response.results),
    search: response.metadata,
  };
}

/**
 * Repair-and-validate fully-buffered model text into a schema-valid object.
 * streamText has no experimental_repairText hook, so the structured-output repair safety
 * net (markdown fences, trailing commas) runs here, manually, before the Zod
 * schema check. Returns a discriminated result so the single caller can throw
 * one classified error for both the unparseable and schema-invalid cases.
 */
function parseStructuredObject<T>(
  text: string,
  schema: ZodSchema<T>,
): { ok: true; value: T } | { ok: false; cause?: Error } {
  const repaired = parseLlmJsonObject(text);
  if (!repaired.ok) {
    return { ok: false };
  }

  const parsed = schema.safeParse(repaired.value);
  if (!parsed.success) {
    return { ok: false, cause: parsed.error };
  }

  return { ok: true, value: parsed.data };
}

/**
 * Turn a captured stream error into the error the handler should classify.
 * The openai-compatible stream transform emits `{type:'error'}` parts and
 * CONTINUES rather than throwing, so an upstream SSE failure never propagates
 * out of `await result.text` on its own — we capture it via streamText's
 * onError and re-raise it here once parsing has failed. Already-classified SDK
 * errors (name starts with `AI_`) pass through untouched; upstream payloads
 * (which arrive as a bare string) get wrapped in the real APICallError so the
 * handler classifies them as `sdk-api-call-error`, exactly as the previous
 * non-streaming generateObject() path did.
 */
function classifyStreamError(captured: unknown, upstreamUrl: string): Error {
  if (captured instanceof Error && captured.name.startsWith('AI_')) {
    return captured;
  }

  const message = captured instanceof Error ? captured.message : String(captured);
  return new APICallError({
    message,
    url: upstreamUrl,
    requestBodyValues: {},
    isRetryable: false,
    ...(captured instanceof Error ? { cause: captured } : {}),
  });
}

export class VercelAITransport implements Transport {
  readonly name = 'vercel-ai';
  private readonly syntheticSearch: WebSearchAdapter;

  constructor(options: VercelAITransportOptions = {}) {
    this.syntheticSearch = options.syntheticSearch ?? new SyntheticSearchAdapter();
  }

  async complete(request: TransportRequest): Promise<TransportResult> {
    const wantsWebSearch = request.tools?.includes('web_search') ?? false;
    const model = getModel(request.providerId, request.apiKey, request.modelId, request.baseURL);
    const tools = buildWebSearchTools(request.providerId, request.apiKey, wantsWebSearch);
    const messages = buildMessages(request);
    const augmentedSearch = await augmentSyntheticSearch(request, messages, this.syntheticSearch);
    const providerOptions = request.responseFormat === 'json'
      ? syntheticJsonModeProviderOptions(request.providerId)
      : undefined;

    const result = await generateText({
      model,
      messages: augmentedSearch.messages,
      maxOutputTokens: request.maxTokens,
      temperature: request.temperature,
      maxRetries: AI_SDK_MAX_RETRIES,
      timeout: { totalMs: AI_SDK_CALL_TIMEOUT_MS },
      ...(tools ? { tools } : {}),
      ...(providerOptions ? { providerOptions } : {}),
    });

    return {
      content: result.text,
      usage: mapUsage(result.totalUsage),
      finishReason: result.finishReason,
      sources: mergeSources(extractSources(result.sources), augmentedSearch.sources),
      search: augmentedSearch.search,
      stepCount: countSteps(result),
      toolCallCount: countToolCalls(result),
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
      maxRetries: AI_SDK_MAX_RETRIES,
      timeout: { totalMs: AI_SDK_CALL_TIMEOUT_MS },
      ...(tools ? { tools } : {}),
    });

    for await (const part of result.textStream) {
      yield { done: false, delta: part };
    }

    const finalUsage = await result.totalUsage;
    const finalReason = await result.finishReason;
    const finalSteps = await result.steps;
    const finalToolCalls = await result.toolCalls;

    yield {
      done: true,
      delta: '',
      usage: mapUsage(finalUsage),
      finishReason: finalReason,
      stepCount: countSteps({ steps: finalSteps }),
      toolCallCount: countToolCalls({ steps: finalSteps, toolCalls: finalToolCalls }),
    };
  }

  async generateStructured<T>(
    request: TransportRequest,
    schema: ZodSchema<T>,
  ): Promise<TransportResult> {
    // Web search tools are incompatible with structured output. Structured
    // output is used for generation, not research, so no tools here.
    const model = getModel(request.providerId, request.apiKey, request.modelId, request.baseURL);
    const messages = appendToLastUserMessage(
      buildMessages(request),
      STRUCTURED_SIZE_BUDGET,
      '\n',
    );

    // Stream the upstream structured call instead of one silent non-streaming
    // request. A non-streaming generateObject() is a single ~2-minute upstream
    // read with no bytes on the wire, and the Cloudflare CDN in front of the
    // upstream provider closes an idle origin response at ~100s — surfacing as
    // HTTP 524. That is a worker/CDN origin-timeout, NOT a Synthetic limit
    // (Synthetic itself streams for 60+ minutes). streamText drives
    // `stream: true` on the wire so bytes keep flowing; we buffer-concat via
    // `result.text` and parse once at the end.
    //
    // `Output.object` supplies the schema to the SDK, which — with
    // supportsStructuredOutputs set in getModel() — emits
    // `response_format: json_schema`; the paired compat providerOptions below
    // keep that strict, which is what makes Synthetic's constrained decoder
    // actually enforce the schema (session-6 probes, 2026-07-09; non-strict is
    // only a suggestion).
    //
    // CPU note (honest): with `output: Output.object` the SDK wires an output
    // transform into the base stream and runs parsePartialJson(cumulativeText)
    // on EVERY delta during the `result.text` drain. Draining via `result.text`
    // rather than partialOutputStream only avoids ADDING a second consumer — it
    // does not avoid the per-delta parse. We keep Output.object regardless: it
    // is what drives the strict `response_format: json_schema` constrained
    // decoder (the alternatives lose that or use the deprecated streamObject),
    // and the cost is bounded. workerd CPU headroom is proven by the deployed
    // post-merge smoke — Gate 0 ran on the Node dev server, which proves
    // streaming defeats the CF origin-timeout but says nothing about workerd's
    // CPU budget.
    //
    // The openai-compatible stream transform emits upstream failures as
    // `{type:'error'}` parts and CONTINUES rather than throwing, so a genuine
    // upstream error would otherwise leave `result.text` resolving with partial
    // text and misreport as no-object. Capture the first such error via onError
    // and re-raise it (classified) only if parsing then fails.
    let capturedStreamError: unknown;
    const result = streamText({
      model,
      messages,
      output: Output.object({ schema: zodSchema(schema) }),
      maxOutputTokens: request.maxTokens,
      temperature: request.temperature,
      maxRetries: AI_SDK_MAX_RETRIES,
      timeout: { totalMs: AI_SDK_CALL_TIMEOUT_MS },
      providerOptions: compatStructuredOutputProviderOptions(request.providerId),
      onError({ error }) {
        if (capturedStreamError === undefined) {
          capturedStreamError = error;
        }
      },
    });

    // Drain the stream via `result.text`; the SDK concatenates deltas into the
    // full string. Stream-time upstream errors are captured by onError above
    // (the transform does not throw them) and surface below only if parsing
    // fails — keeping them inside the handler's try/catch reach.
    const text = await result.text;
    const usage = await result.totalUsage;
    const finishReason = await result.finishReason;

    // Parse-wins ordering: a schema-valid object is a successful generation even
    // if a transient stream error part was captured — failing it would regress
    // real successes.
    const parsed = parseStructuredObject(text, schema);
    if (parsed.ok) {
      return {
        content: JSON.stringify(parsed.value),
        usage: mapUsage(usage),
        finishReason,
        stepCount: 1,
        toolCallCount: 0,
      };
    }

    // Parse failed with a captured upstream error → preserve its classification
    // (e.g. `sdk-api-call-error`) rather than reporting no-object, matching the
    // pre-streaming generateObject() taxonomy.
    if (capturedStreamError !== undefined) {
      throw classifyStreamError(capturedStreamError, request.baseURL ?? '');
    }

    // Genuine no-object case: unparseable or schema-invalid response, no
    // upstream error. NoObjectGeneratedError → `sdk-no-object-generated`
    // (completion-failure.ts keys on error.name), unchanged from before.
    throw new NoObjectGeneratedError({
      message: 'Structured generation did not produce a schema-valid object',
      text,
      response: await result.response,
      usage,
      finishReason,
      ...(parsed.cause ? { cause: parsed.cause } : {}),
    });
  }
}
