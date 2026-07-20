export type WebSearchProvider = 'synthetic';

export interface WebSearchResult {
  url: string;
  title?: string;
  text?: string;
  published?: string;
}

export interface WebSearchRequest {
  apiKey: string;
  baseURL: string;
  query: string;
  maxResults?: number;
  signal?: AbortSignal;
  consumeSubrequest?: () => boolean;
}

export interface WebSearchMetadata {
  provider: WebSearchProvider;
  queryCount: number;
  resultCount: number;
  durationMs: number;
}

export interface WebSearchResponse {
  provider: WebSearchProvider;
  query: string;
  results: WebSearchResult[];
  metadata: WebSearchMetadata;
}

export interface WebSearchAdapter {
  search(request: WebSearchRequest): Promise<WebSearchResponse>;
}

export interface WebSearchErrorOptions {
  provider: WebSearchProvider;
  status?: number;
  responseBodySnippet?: string;
  cause?: unknown;
}

export class WebSearchError extends Error {
  readonly provider: WebSearchProvider;
  readonly status?: number;
  readonly responseBodySnippet?: string;
  override readonly cause?: unknown;

  constructor(message: string, options: WebSearchErrorOptions) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'WebSearchError';
    this.provider = options.provider;
    this.status = options.status;
    this.responseBodySnippet = options.responseBodySnippet;
  }
}
