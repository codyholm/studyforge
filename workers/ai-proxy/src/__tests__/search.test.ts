import { describe, it, expect, vi } from 'vitest';
import {
  SYNTHETIC_SEARCH_MAX_QUERY_CHARS,
  SYNTHETIC_SEARCH_MAX_PUBLISHED_CHARS,
  SYNTHETIC_SEARCH_MAX_RESPONSE_CHARS,
  SYNTHETIC_SEARCH_MAX_RESULTS,
  SYNTHETIC_SEARCH_MAX_SNIPPET_CHARS,
  SyntheticSearchAdapter,
  syntheticSearchEndpoint,
} from '../search/synthetic.js';
import { WebSearchError } from '../search/types.js';

type FetchMock = ReturnType<typeof vi.fn<typeof fetch>>;

function createFetch(response: Response): FetchMock {
  const fetchImpl = vi.fn<typeof fetch>();
  fetchImpl.mockResolvedValue(response);
  return fetchImpl;
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
}

describe('SyntheticSearchAdapter', () => {
  it('derives /v2/search from the Synthetic OpenAI-compatible base URL', () => {
    expect(syntheticSearchEndpoint('https://api.synthetic.new/openai/v1')).toBe(
      'https://api.synthetic.new/v2/search',
    );
    expect(syntheticSearchEndpoint('not a url')).toBe('https://api.synthetic.new/v2/search');
  });

  it('does not call the default global fetch with the adapter as this', async () => {
    const originalFetch = globalThis.fetch;
    const fetchImpl = vi.fn(function fetchWithReceiverCheck(this: unknown) {
      if (this instanceof SyntheticSearchAdapter) {
        throw new TypeError('Illegal invocation');
      }

      return Promise.resolve(jsonResponse({ results: [] }));
    }) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchImpl);

    try {
      const adapter = new SyntheticSearchAdapter();

      await adapter.search({
        apiKey: 'synthetic-key',
        baseURL: 'https://api.synthetic.new/openai/v1',
        query: 'Swift URLSession caching',
      });

      expect(fetchImpl).toHaveBeenCalled();
    } finally {
      vi.stubGlobal('fetch', originalFetch);
    }
  });

  it('posts the documented request shape and returns a normalized result', async () => {
    const fetchImpl = createFetch(jsonResponse({
      results: [{
        url: 'https://developer.apple.com/documentation/foundation/urlsession',
        title: '  URLSession   docs  ',
        text: '  Apple   URL loading\n\nreference. ',
        published: '2026-01-02T00:00:00.000Z',
        ignored: true,
      }],
      extra: 'ignored',
    }));
    const adapter = new SyntheticSearchAdapter(fetchImpl);

    const result = await adapter.search({
      apiKey: 'synthetic-key',
      baseURL: 'https://api.synthetic.new/openai/v1',
      query: '  Swift\n\nURLSession   caching  ',
    });

    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api.synthetic.new/v2/search',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer synthetic-key',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ query: 'Swift URLSession caching' }),
      },
    );
    expect(result).toEqual({
      provider: 'synthetic',
      query: 'Swift URLSession caching',
      results: [{
        url: 'https://developer.apple.com/documentation/foundation/urlsession',
        title: 'URLSession docs',
        text: 'Apple URL loading reference.',
        published: '2026-01-02T00:00:00.000Z',
      }],
      metadata: {
        provider: 'synthetic',
        queryCount: 1,
        resultCount: 1,
        durationMs: expect.any(Number),
      },
    });
  });

  it('passes the request AbortSignal to Synthetic search fetch', async () => {
    const fetchImpl = createFetch(jsonResponse({ results: [] }));
    const adapter = new SyntheticSearchAdapter(fetchImpl);
    const abortController = new AbortController();
    const request = {
      apiKey: 'synthetic-key',
      baseURL: 'https://api.synthetic.new/openai/v1',
      query: 'Swift URLSession caching',
      signal: abortController.signal,
    };

    await adapter.search(request);

    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api.synthetic.new/v2/search',
      expect.objectContaining({
        signal: abortController.signal,
      }),
    );
  });

  it('caps query length, snippets, title, and result count while dropping invalid URLs', async () => {
    const validResults = Array.from({ length: SYNTHETIC_SEARCH_MAX_RESULTS + 2 }, (_, index) => ({
      url: `https://example.com/${index}`,
      title: ` ${'T'.repeat(240)} `,
      text: ` ${'S'.repeat(760)} `,
      published: ` ${'P'.repeat(160)} `,
    }));
    const fetchImpl = createFetch(jsonResponse({
      results: [
        { url: 'notaurl', title: 'invalid' },
        { url: 'ftp://example.com/file', title: 'invalid scheme' },
        ...validResults,
      ],
    }));
    const adapter = new SyntheticSearchAdapter(fetchImpl);

    const result = await adapter.search({
      apiKey: 'synthetic-key',
      baseURL: 'https://api.synthetic.new/openai/v1',
      query: ` ${'word '.repeat(140)} `,
    });

    const requestBody = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body)) as {
      query: string;
    };
    expect(requestBody.query).toHaveLength(SYNTHETIC_SEARCH_MAX_QUERY_CHARS);
    expect(result.results).toHaveLength(SYNTHETIC_SEARCH_MAX_RESULTS);
    expect(result.results.every(searchResult => searchResult.url.startsWith('https://'))).toBe(true);
    expect(result.results[0].title).toHaveLength(200);
    expect(result.results[0].text).toHaveLength(SYNTHETIC_SEARCH_MAX_SNIPPET_CHARS);
    expect(result.results[0].published).toHaveLength(SYNTHETIC_SEARCH_MAX_PUBLISHED_CHARS);
    expect(result.metadata.resultCount).toBe(SYNTHETIC_SEARCH_MAX_RESULTS);
  });

  it('returns an empty response without fetch when the normalized query is empty', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const adapter = new SyntheticSearchAdapter(fetchImpl);

    const result = await adapter.search({
      apiKey: 'synthetic-key',
      baseURL: 'https://api.synthetic.new/openai/v1',
      query: ' \n\t ',
    });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.results).toEqual([]);
    expect(result.metadata.queryCount).toBe(0);
    expect(result.metadata.resultCount).toBe(0);
  });

  it('throws sanitized WebSearchError for non-2xx responses', async () => {
    const fetchImpl = createFetch(new Response(
      JSON.stringify({
        error: 'bad synthetic-key failure',
        query: 'private query Swift URLSession caching',
        private_query_Swift_URLSession_caching: 'private key value',
        results: [{
          title: 'Private Source Title',
          text: 'Private source snippet',
        }],
      }),
      { status: 401, headers: { 'Content-Type': 'application/json' } },
    ));
    const adapter = new SyntheticSearchAdapter(fetchImpl);

    let caughtError: unknown;
    try {
      await adapter.search({
        apiKey: 'synthetic-key',
        baseURL: 'https://api.synthetic.new/openai/v1',
        query: 'Swift URLSession caching',
      });
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toMatchObject({
      name: 'WebSearchError',
      provider: 'synthetic',
      status: 401,
      responseBodySnippet: '{"error":"[redacted]"}',
    });
    const snippet = caughtError instanceof WebSearchError
      ? caughtError.responseBodySnippet
      : undefined;
    expect(snippet).not.toContain('synthetic-key');
    expect(snippet).not.toContain('Private Source Title');
    expect(snippet).not.toContain('Private source snippet');
    expect(snippet).not.toContain('private query');
    expect(snippet).not.toContain('private_query_Swift_URLSession_caching');
  });

  it('throws WebSearchError for malformed response JSON', async () => {
    const fetchImpl = createFetch(new Response('{not json', { status: 200 }));
    const adapter = new SyntheticSearchAdapter(fetchImpl);

    await expect(adapter.search({
      apiKey: 'synthetic-key',
      baseURL: 'https://api.synthetic.new/openai/v1',
      query: 'Swift URLSession caching',
    })).rejects.toBeInstanceOf(WebSearchError);
  });

  it('returns an empty result array when results are missing from valid JSON', async () => {
    const fetchImpl = createFetch(jsonResponse({ ok: true }));
    const adapter = new SyntheticSearchAdapter(fetchImpl);

    const result = await adapter.search({
      apiKey: 'synthetic-key',
      baseURL: 'https://api.synthetic.new/openai/v1',
      query: 'Swift URLSession caching',
    });

    expect(result.results).toEqual([]);
    expect(result.metadata.resultCount).toBe(0);
  });

  it('cancels and throws when a streamed response exceeds the configured body limit', async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(SYNTHETIC_SEARCH_MAX_RESPONSE_CHARS));
        controller.enqueue(new Uint8Array(1));
      },
      cancel,
    });
    const fetchImpl = createFetch(new Response(stream, { status: 200 }));
    const adapter = new SyntheticSearchAdapter(fetchImpl);

    await expect(adapter.search({
      apiKey: 'synthetic-key',
      baseURL: 'https://api.synthetic.new/openai/v1',
      query: 'Swift URLSession caching',
    })).rejects.toMatchObject({
      name: 'WebSearchError',
      provider: 'synthetic',
    });
    expect(cancel).toHaveBeenCalled();
  });

  it('throws non-streamable WebSearchError for non-stream responses without Content-Length', async () => {
    const response = {
      ok: true,
      status: 200,
      headers: new Headers(),
      body: null,
      arrayBuffer: vi.fn<() => Promise<ArrayBuffer>>(),
    } as unknown as Response;
    const fetchImpl = createFetch(response);
    const adapter = new SyntheticSearchAdapter(fetchImpl);

    await expect(adapter.search({
      apiKey: 'synthetic-key',
      baseURL: 'https://api.synthetic.new/openai/v1',
      query: 'Swift URLSession caching',
    })).rejects.toMatchObject({
      name: 'WebSearchError',
      provider: 'synthetic',
      message: 'Synthetic search response body is not streamable',
    });
    expect(response.arrayBuffer).not.toHaveBeenCalled();
  });
});
