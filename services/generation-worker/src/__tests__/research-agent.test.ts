import { describe, expect, it, vi } from 'vitest';
import type { WebSearchAdapter } from '../search/types.js';
import {
  ResearchProtocolError,
  createResearchOperationState,
  runResearchAgent,
} from '../research-agent.js';
import { AI_INFRASTRUCTURE_LIMITS } from '@studyforge/generation-core/policy';

const generateTextMock = vi.hoisted(() => vi.fn());
vi.mock('ai', () => ({
  generateText: generateTextMock,
  stepCountIs: vi.fn((count: number) => ({ count })),
  tool: vi.fn((definition: unknown) => definition),
  zodSchema: vi.fn((schema: unknown) => schema),
  Output: { object: vi.fn((definition: unknown) => definition) },
}));

function searchAdapter(results: Array<{ url: string; title?: string; text?: string }> = []) {
  return {
    search: vi.fn().mockResolvedValue({
      provider: 'synthetic',
      query: 'normalized query',
      results,
      metadata: {
        provider: 'synthetic',
        queryCount: 1,
        resultCount: results.length,
        durationMs: 5,
      },
    }),
  } satisfies WebSearchAdapter;
}

describe('research operation state', () => {
  it('returns the authoritative prepared snapshot only for research v2', async () => {
    const preparedText = 'Evidence '.repeat(100);
    const prepared = {
      text: preparedText,
      contentDigest: `sha256:${'c'.repeat(64)}` as const,
      originalTextCodeUnits: preparedText.length,
      preparedTextCodeUnits: preparedText.length,
      fetchedAt: '2026-07-30T00:00:00.000Z',
      truncated: false,
    };
    const state = createResearchOperationState({
      search: searchAdapter([{ url: 'https://example.com/article', title: 'Article' }]),
      searchApiKey: 'internal-key',
      searchBaseURL: 'https://api.synthetic.new/openai/v1',
      contractVersion: 2,
      inspect: vi.fn().mockResolvedValue({
        ok: true,
        text: preparedText.slice(0, 128),
        finalUrl: 'https://example.com/final',
        title: 'Fetched Article',
        contentType: 'text/html',
        prepared,
      }),
    });

    await state.searchWeb('topic');
    const toolResult = await state.inspectSources(['c001']);
    const report = state.compileReport({
      overview: 'Overview',
      themes: [],
      candidates: [{
        candidateId: 'c001',
        summary: 'Summary',
        usefulFor: ['Study'],
        relevance: 'Relevant',
        sourceType: 'article',
      }],
    });

    expect(toolResult.results[0]).not.toHaveProperty('prepared');
    expect(report.candidates[0]).toMatchObject({
      url: 'https://example.com/article',
      verification: {
        status: 'verified',
        finalUrl: 'https://example.com/final',
        fetchedTitle: 'Fetched Article',
      },
      prepared,
    });
  });

  it('caches normalized queries and canonical candidates in first-seen order', async () => {
    const search = searchAdapter([
      { url: 'HTTPS://Example.com:443/guide?q=1#first', title: 'First' },
      { url: 'https://example.com/guide?q=1#second', title: 'Duplicate' },
      { url: 'https://docs.example.com/topic', title: 'Second' },
    ]);
    const state = createResearchOperationState({
      search,
      searchApiKey: 'internal-key',
      searchBaseURL: 'https://api.synthetic.new/openai/v1',
      inspect: vi.fn(),
    });

    const first = await state.searchWeb('  HTTP   caching ');
    const repeated = await state.searchWeb('http caching');

    expect(search.search).toHaveBeenCalledTimes(1);
    expect(first).toEqual(repeated);
    expect(first.candidates.map((candidate) => candidate.candidateId)).toEqual(['c001', 'c002']);
    expect(first.candidates).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ url: expect.anything() }),
    ]));
    expect(state.metrics()).toMatchObject({ searchQueryCount: 1, searchResultCount: 2 });
  });

  it('rejects arbitrary candidate IDs and caches inspection results', async () => {
    const inspect = vi.fn().mockResolvedValue({
      ok: true,
      text: 'inspected evidence',
      title: 'Inspected title',
      finalUrl: 'https://example.com/final',
      contentType: 'text/html',
    });
    const state = createResearchOperationState({
      search: searchAdapter([{ url: 'https://example.com/start', title: 'Search title' }]),
      searchApiKey: 'internal-key',
      searchBaseURL: 'https://api.synthetic.new/openai/v1',
      inspect,
    });

    await state.searchWeb('topic');
    await expect(state.inspectSources(['invented'])).rejects.toBeInstanceOf(ResearchProtocolError);

    const first = await state.inspectSources(['c001']);
    const repeated = await state.inspectSources(['c001']);

    expect(inspect).toHaveBeenCalledTimes(1);
    expect(first).toEqual(repeated);
    expect(first.results[0]).toMatchObject({ candidateId: 'c001', ok: true });
  });

  it('enforces three successful searches, eight inspections, and report evidence references', async () => {
    const search = searchAdapter(Array.from({ length: 8 }, (_, index) => ({
      url: `https://example.com/${index}`,
      title: `Source ${index}`,
    })));
    const inspect = vi.fn().mockResolvedValue({
      ok: true,
      text: 'evidence',
      finalUrl: 'https://example.com/final',
      contentType: 'text/plain',
    });
    const state = createResearchOperationState({
      search,
      searchApiKey: 'internal-key',
      searchBaseURL: 'https://api.synthetic.new/openai/v1',
      inspect,
      allowedUserSourceIds: ['user-1'],
    });

    await state.searchWeb('one');
    await state.searchWeb('two');
    await state.searchWeb('three');
    await expect(state.searchWeb('four')).rejects.toBeInstanceOf(ResearchProtocolError);
    await state.inspectSources(Array.from({ length: 8 }, (_, index) => `c00${index + 1}`));

    expect(() => state.compileReport({
      overview: 'Overview',
      themes: [],
      candidates: [{
        candidateId: 'c001',
        summary: 'Summary',
        usefulFor: ['Study'],
        relevance: 'Relevant',
        sourceType: 'reference',
        relatedUserSourceId: 'invented-user',
      }],
    })).toThrow(ResearchProtocolError);

    const report = state.compileReport({
      overview: 'Overview',
      themes: [],
      candidates: [{
        candidateId: 'c001',
        summary: 'Summary',
        usefulFor: ['Study'],
        relevance: 'Relevant',
        sourceType: 'reference',
        relatedUserSourceId: 'user-1',
        relationReason: 'Related',
      }],
    });

    expect(report.candidates[0]).toMatchObject({
      id: 'c001',
      url: 'https://example.com/0',
      title: 'Source 0',
      relatedUserSourceId: 'user-1',
    });
  });

  it('allows an empty report only after a successful search with no inspected evidence', async () => {
    const state = createResearchOperationState({
      search: searchAdapter([]),
      searchApiKey: 'internal-key',
      searchBaseURL: 'https://api.synthetic.new/openai/v1',
      inspect: vi.fn(),
    });

    expect(() => state.compileReport({ overview: '', themes: [], candidates: [] }))
      .toThrow(ResearchProtocolError);
    await state.searchWeb('topic');
    expect(state.compileReport({ overview: '', themes: [], candidates: [] }).candidates).toEqual([]);
  });

  it('runs one six-step structured tool loop and returns summed model usage', async () => {
    generateTextMock.mockImplementationOnce(async (options: {
      tools: { search_web: { execute(input: { query: string }): Promise<unknown> } };
    }) => {
      await options.tools.search_web.execute({ query: 'topic' });
      return {
        output: { overview: '', themes: [], candidates: [] },
        totalUsage: { inputTokens: 90, outputTokens: 30 },
        finishReason: 'stop',
        request: { body: '{"prompt":"full request"}' },
        response: { id: 'provider-response-1', body: { output: 'full response' } },
        providerMetadata: { synthetic: { traceId: 'trace-1' } },
        steps: [
          { toolCalls: [{ toolName: 'search_web' }], toolResults: [{ output: 'full search result' }] },
          { toolCalls: [], toolResults: [], text: 'full final model text' },
        ],
      };
    });

    const result = await runResearchAgent({
      providerId: 'synthetic',
      apiKey: 'inference-key',
      modelId: 'nemotron',
      baseURL: 'https://api.synthetic.new/openai/v1',
      system: 'research',
      messages: [{ role: 'user', content: 'topic' }],
    }, {
      model: {} as never,
      search: searchAdapter([]),
      internalSearchKey: 'internal-search-key',
      internalSearchBaseURL: 'https://api.synthetic.new/openai/v1',
      timeoutMs: 60_000,
    });

    expect(generateTextMock).toHaveBeenCalledWith(expect.objectContaining({
      maxRetries: AI_INFRASTRUCTURE_LIMITS.providerSdkMaxRetries,
      stopWhen: { count: 6 },
      output: expect.anything(),
      tools: expect.objectContaining({ search_web: expect.anything(), inspect_sources: expect.anything() }),
    }));
    expect(result.usage).toEqual({ inputTokens: 90, outputTokens: 30 });
    expect(result.stepCount).toBe(2);
    expect(result.toolCallCount).toBe(1);
    expect(result.raw).toMatchObject({
      request: { body: '{"prompt":"full request"}' },
      response: { id: 'provider-response-1', body: { output: 'full response' } },
      providerMetadata: { synthetic: { traceId: 'trace-1' } },
      steps: [
        {
          toolCalls: [{ toolName: 'search_web' }],
          toolResults: [{ output: 'full search result' }],
        },
        {
          text: 'full final model text',
        },
      ],
    });
  });
});
