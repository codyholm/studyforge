import { z } from 'zod';
import {
  WebSearchError,
  type WebSearchAdapter,
  type WebSearchRequest,
  type WebSearchResponse,
  type WebSearchResult,
} from './types.js';

export const SYNTHETIC_SEARCH_MAX_RESULTS = 8;
export const SYNTHETIC_SEARCH_MAX_QUERY_CHARS = 500;
export const SYNTHETIC_SEARCH_MAX_SNIPPET_CHARS = 700;
export const SYNTHETIC_SEARCH_MAX_PUBLISHED_CHARS = 100;
export const SYNTHETIC_SEARCH_MAX_RESPONSE_CHARS = 1_000_000;
export const SYNTHETIC_SEARCH_MAX_ERROR_CHARS = 1_000;

const SYNTHETIC_SEARCH_DEFAULT_BASE_URL = 'https://api.synthetic.new/openai/v1';
const REDACTED_RESPONSE_VALUE = '[redacted]';
const SAFE_RESPONSE_SNIPPET_KEYS = new Set([
  'code',
  'detail',
  'details',
  'error',
  'errors',
  'message',
  'name',
  'reason',
  'status',
  'statusCode',
  'status_code',
  'type',
]);
const textDecoder = new TextDecoder();

const syntheticSearchResultSchema = z.object({
  url: z.string(),
  title: z.string().optional(),
  text: z.string().optional(),
  published: z.string().optional(),
}).passthrough();

const syntheticSearchResponseSchema = z.object({
  results: z.array(syntheticSearchResultSchema).optional(),
}).passthrough();

const defaultFetch: typeof fetch = (input, init) => fetch(input, init);

export function syntheticSearchEndpoint(baseURL: string): string {
  let parsedURL: URL;

  try {
    parsedURL = new URL(baseURL || SYNTHETIC_SEARCH_DEFAULT_BASE_URL);
  } catch {
    parsedURL = new URL(SYNTHETIC_SEARCH_DEFAULT_BASE_URL);
  }

  return `${parsedURL.origin}/v2/search`;
}

export class SyntheticSearchAdapter implements WebSearchAdapter {
  private readonly fetchImpl: typeof fetch;

  constructor(fetchImpl: typeof fetch = defaultFetch) {
    this.fetchImpl = fetchImpl;
  }

  async search(request: WebSearchRequest): Promise<WebSearchResponse> {
    const startedAt = Date.now();
    const query = normalizeSearchText(request.query, SYNTHETIC_SEARCH_MAX_QUERY_CHARS);

    if (query.length === 0) {
      return buildResponse(query, [], startedAt, 0);
    }

    const response = await this.fetchImpl(syntheticSearchEndpoint(request.baseURL), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${request.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query }),
      ...(request.signal ? { signal: request.signal } : {}),
    });
    const responseText = await readResponseText(response, request.apiKey);

    if (!response.ok) {
      throw new WebSearchError('Synthetic search request failed', {
        provider: 'synthetic',
        status: response.status,
        responseBodySnippet: sanitizeResponseSnippet(responseText, request.apiKey),
      });
    }

    let parsedJSON: unknown;
    try {
      parsedJSON = JSON.parse(responseText);
    } catch (error) {
      throw new WebSearchError('Synthetic search returned malformed JSON', {
        provider: 'synthetic',
        status: response.status,
        responseBodySnippet: sanitizeResponseSnippet(responseText, request.apiKey),
        cause: error,
      });
    }

    const parsedResponse = syntheticSearchResponseSchema.safeParse(parsedJSON);
    if (!parsedResponse.success) {
      throw new WebSearchError('Synthetic search returned an invalid response', {
        provider: 'synthetic',
        status: response.status,
        responseBodySnippet: sanitizeResponseSnippet(responseText, request.apiKey),
        cause: parsedResponse.error,
      });
    }

    const maxResults = Math.min(
      request.maxResults ?? SYNTHETIC_SEARCH_MAX_RESULTS,
      SYNTHETIC_SEARCH_MAX_RESULTS,
    );
    const results = normalizeResults(parsedResponse.data.results ?? [], maxResults);

    return buildResponse(query, results, startedAt, 1);
  }
}

async function readResponseText(response: Response, apiKey: string): Promise<string> {
  if (response.body) {
    return readStreamedResponseText(response, apiKey);
  }

  const contentLength = response.headers.get('Content-Length');
  if (!contentLength || !/^\d+$/.test(contentLength)) {
    throw new WebSearchError('Synthetic search response body is not streamable', {
      provider: 'synthetic',
      status: response.status,
    });
  }

  const contentLengthBytes = Number(contentLength);
  if (contentLengthBytes > SYNTHETIC_SEARCH_MAX_RESPONSE_CHARS) {
    throw new WebSearchError('Synthetic search response body is not streamable', {
      provider: 'synthetic',
      status: response.status,
    });
  }

  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > SYNTHETIC_SEARCH_MAX_RESPONSE_CHARS) {
    throw new WebSearchError('Synthetic search response exceeded maximum size', {
      provider: 'synthetic',
      status: response.status,
      responseBodySnippet: sanitizeResponseSnippet(
        textDecoder.decode(buffer.slice(0, SYNTHETIC_SEARCH_MAX_ERROR_CHARS)),
        apiKey,
      ),
    });
  }

  return textDecoder.decode(buffer);
}

async function readStreamedResponseText(response: Response, apiKey: string): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new WebSearchError('Synthetic search response body is not streamable', {
      provider: 'synthetic',
      status: response.status,
    });
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    if (value) {
      totalBytes += value.byteLength;
      if (totalBytes > SYNTHETIC_SEARCH_MAX_RESPONSE_CHARS) {
        await reader.cancel();
        throw new WebSearchError('Synthetic search response exceeded maximum size', {
          provider: 'synthetic',
          status: response.status,
          responseBodySnippet: sanitizeResponseSnippet(decodeChunks(chunks), apiKey),
        });
      }
      chunks.push(value);
    }
  }

  return decodeChunks(chunks);
}

function decodeChunks(chunks: Uint8Array[]): string {
  const totalBytes = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return textDecoder.decode(bytes);
}

function normalizeResults(
  results: z.infer<typeof syntheticSearchResultSchema>[],
  maxResults: number,
): WebSearchResult[] {
  const normalizedResults: WebSearchResult[] = [];

  for (const result of results) {
    if (normalizedResults.length >= maxResults) {
      break;
    }

    const url = normalizeURL(result.url);
    if (!url) {
      continue;
    }

    const normalizedResult: WebSearchResult = { url };
    const title = normalizeSearchText(result.title ?? '', 200);
    const text = normalizeSearchText(result.text ?? '', SYNTHETIC_SEARCH_MAX_SNIPPET_CHARS);
    const published = normalizeSearchText(result.published ?? '', SYNTHETIC_SEARCH_MAX_PUBLISHED_CHARS);

    if (title) {
      normalizedResult.title = title;
    }
    if (text) {
      normalizedResult.text = text;
    }
    if (published) {
      normalizedResult.published = published;
    }

    normalizedResults.push(normalizedResult);
  }

  return normalizedResults;
}

function normalizeURL(value: string): string | undefined {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return undefined;
    }
    return url.href;
  } catch {
    return undefined;
  }
}

function normalizeSearchText(value: string, maxChars: number): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, maxChars);
}

function buildResponse(
  query: string,
  results: WebSearchResult[],
  startedAt: number,
  queryCount: number,
): WebSearchResponse {
  return {
    provider: 'synthetic',
    query,
    results,
    metadata: {
      provider: 'synthetic',
      queryCount,
      resultCount: results.length,
      durationMs: Date.now() - startedAt,
    },
  };
}

function sanitizeResponseSnippet(responseText: string, apiKey: string): string {
  const redacted = apiKey ? responseText.replaceAll(apiKey, '[REDACTED]') : responseText;
  try {
    const parsed: unknown = JSON.parse(redacted);
    return JSON.stringify(redactResponseValue(parsed)).slice(0, SYNTHETIC_SEARCH_MAX_ERROR_CHARS);
  } catch {
    return REDACTED_RESPONSE_VALUE;
  }
}

function redactResponseValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'string') {
    return REDACTED_RESPONSE_VALUE;
  }

  if (Array.isArray(value)) {
    return value.length > 0 ? [REDACTED_RESPONSE_VALUE] : [];
  }

  if (typeof value === 'object') {
    if (depth >= 2) {
      return REDACTED_RESPONSE_VALUE;
    }

    const redactedObject: Record<string, unknown> = {};
    for (const [key, nestedValue] of Object.entries(value).slice(0, 20)) {
      if (SAFE_RESPONSE_SNIPPET_KEYS.has(key)) {
        redactedObject[key] = redactResponseValue(nestedValue, depth + 1);
      }
    }
    return redactedObject;
  }

  return REDACTED_RESPONSE_VALUE;
}
