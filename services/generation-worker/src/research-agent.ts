import {
  Output,
  generateText,
  stepCountIs,
  tool,
  zodSchema,
  type LanguageModel,
  type LanguageModelUsage,
} from 'ai';
import type { ProviderOptions } from '@ai-sdk/provider-utils';
import { z } from 'zod';
import {
  ResearchReportDraftSchema,
  type ResearchReportDraft,
} from '@studyforge/generation-core/contracts';
import type { PreparedSourceSnapshot } from '@studyforge/generation-core/source';
import { AI_INFRASTRUCTURE_LIMITS } from '@studyforge/generation-core/policy';
import {
  SOURCE_VERIFY_TOTAL_BUDGET_MS,
  createRequestHostResolver,
  createSourceSubrequestBudget,
  consumeSourceSubrequest,
  inspectReadableSourceUrl,
  type ResearchInspectionOptions,
  type ResearchInspectionResult,
} from './source-utils.js';
import type { WebSearchAdapter, WebSearchResult } from './search/types.js';
import type {
  ResearchAgentOptions,
  ResearchAgentResult,
  TransportRequest,
} from './transports/types.js';

// Worker agent-loop, source-fetch, and evidence-size hard limits remain
// separate from the research stage's completion/reasoning policy.
const MAX_SUCCESSFUL_SEARCHES = 3;
const MAX_CANDIDATES = 15;
const MAX_INSPECTED_CANDIDATES = 8;
const MAX_MODEL_STEPS = 6;
const MAX_FETCH_BYTES = 2 * 1024 * 1024;
const MAX_EXCERPT_BYTES = 8 * 1024;
const MAX_TOTAL_EXCERPT_BYTES = 48 * 1024;
const USER_SOURCE_IDS_MARKER = 'ALLOWED_RELATED_USER_SOURCE_IDS_JSON:';

interface AuthoritativeCandidate {
  candidateId: string;
  url: string;
  canonicalUrl: string;
  title?: string;
  domain: string;
  snippet?: string;
  published?: string;
}

interface InspectedEvidence {
  candidate: AuthoritativeCandidate;
  result: ResearchInspectionResult;
}

export class ResearchProtocolError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ResearchProtocolError';
    this.code = code;
  }
}

export interface ResearchOperationMetrics {
  searchQueryCount: number;
  searchResultCount: number;
  inspectedSuccessCount: number;
  inspectedFailureCount: number;
  evidenceBytes: number;
}

export interface ResearchOperationState {
  searchWeb(query: string): Promise<{
    candidates: Array<{
      candidateId: string;
      title?: string;
      domain: string;
      snippet?: string;
      published?: string;
    }>;
  }>;
  inspectSources(candidateIds: string[]): Promise<{
    results: Array<
      | {
          candidateId: string;
          ok: true;
          title: string;
          domain: string;
          excerpt: string;
          contentType?: string;
        }
      | { candidateId: string; ok: false; reason: string; message: string }
    >;
  }>;
  compileReport(draft: ResearchReportDraft): MobileResearchReport;
  metrics(): ResearchOperationMetrics;
}

export interface MobileResearchReport {
  overview: string;
  themes: ResearchReportDraft['themes'];
  candidates: Array<{
    id: string;
    url: string;
    title: string;
    domain: string;
    summary: string;
    usefulFor: string[];
    relevance: string;
    sourceType: ResearchReportDraft['candidates'][number]['sourceType'];
    relatedUserSourceId?: string;
    relationReason?: string;
    verification?: {
      status: 'verified';
      finalUrl: string;
      fetchedTitle?: string;
      contentType?: string;
      textPreviewChars: number;
    };
    prepared?: PreparedSourceSnapshot;
  }>;
  diagnostics: ResearchOperationMetrics & {
    parsedResearchCandidateCount: number;
    mergedResearchCandidateCount: number;
  };
}

interface CreateResearchOperationStateOptions {
  search: WebSearchAdapter;
  searchApiKey: string;
  searchBaseURL: string;
  inspect: (url: string, options: ResearchInspectionOptions) => Promise<ResearchInspectionResult>;
  allowedUserSourceIds?: string[];
  contractVersion?: 1 | 2;
}

function normalizeQuery(query: string): string {
  return query.replace(/\s+/g, ' ').trim().slice(0, 500);
}

function canonicalizeUrl(rawUrl: string): { href: string; key: string; domain: string } | undefined {
  try {
    const url = new URL(rawUrl.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return undefined;
    }
    url.hash = '';
    url.protocol = url.protocol.toLowerCase();
    url.hostname = url.hostname.toLowerCase();
    if ((url.protocol === 'https:' && url.port === '443') || (url.protocol === 'http:' && url.port === '80')) {
      url.port = '';
    }
    return {
      href: url.href,
      key: url.href,
      domain: url.hostname.replace(/^www\./, ''),
    };
  } catch {
    return undefined;
  }
}

function boundedCandidate(result: WebSearchResult, candidateId: string): AuthoritativeCandidate | undefined {
  const canonical = canonicalizeUrl(result.url);
  if (!canonical) {
    return undefined;
  }
  return {
    candidateId,
    url: result.url,
    canonicalUrl: canonical.key,
    domain: canonical.domain,
    ...(result.title ? { title: result.title } : {}),
    ...(result.text ? { snippet: result.text } : {}),
    ...(result.published ? { published: result.published } : {}),
  };
}

function boundedTitle(value: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, 500);
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

export function createResearchOperationState(
  options: CreateResearchOperationStateOptions,
): ResearchOperationState {
  const queryCache = new Map<string, AuthoritativeCandidate[]>();
  const candidatesByUrl = new Map<string, AuthoritativeCandidate>();
  const candidatesById = new Map<string, AuthoritativeCandidate>();
  const evidenceById = new Map<string, InspectedEvidence>();
  const allowedUserSourceIds = new Set(options.allowedUserSourceIds ?? []);
  const budget = createSourceSubrequestBudget();
  const resolve = createRequestHostResolver(budget);
  let successfulSearches = 0;
  let totalExcerptBytes = 0;
  let inspectionDeadline: number | undefined;

  const publicCandidate = (candidate: AuthoritativeCandidate) => ({
    candidateId: candidate.candidateId,
    ...(candidate.title ? { title: candidate.title } : {}),
    domain: candidate.domain,
    ...(candidate.snippet ? { snippet: candidate.snippet } : {}),
    ...(candidate.published ? { published: candidate.published } : {}),
  });

  const searchWeb: ResearchOperationState['searchWeb'] = async (rawQuery) => {
    const query = normalizeQuery(rawQuery);
    if (!query) {
      throw new ResearchProtocolError('empty-query', 'Search query must not be empty.');
    }
    const queryKey = query.toLocaleLowerCase('en-US');
    const cached = queryCache.get(queryKey);
    if (cached) {
      return { candidates: cached.map(publicCandidate) };
    }
    if (successfulSearches >= MAX_SUCCESSFUL_SEARCHES) {
      throw new ResearchProtocolError('search-limit', 'Research search limit exceeded.');
    }

    const response = await options.search.search({
      apiKey: options.searchApiKey,
      baseURL: options.searchBaseURL,
      query,
      consumeSubrequest: () => consumeSourceSubrequest(budget),
    });
    successfulSearches += 1;

    const searchCandidates: AuthoritativeCandidate[] = [];
    for (const result of response.results) {
      if (candidatesById.size >= MAX_CANDIDATES) {
        break;
      }
      const normalized = boundedCandidate(result, `c${String(candidatesById.size + 1).padStart(3, '0')}`);
      if (!normalized) {
        continue;
      }
      const existing = candidatesByUrl.get(normalized.canonicalUrl);
      if (existing) {
        if (!searchCandidates.includes(existing)) {
          searchCandidates.push(existing);
        }
        continue;
      }
      candidatesByUrl.set(normalized.canonicalUrl, normalized);
      candidatesById.set(normalized.candidateId, normalized);
      searchCandidates.push(normalized);
    }
    queryCache.set(queryKey, searchCandidates);
    return { candidates: searchCandidates.map(publicCandidate) };
  };

  const inspectSources: ResearchOperationState['inspectSources'] = async (candidateIds) => {
    const uniqueIds = [...new Set(candidateIds)];
    for (const candidateId of uniqueIds) {
      if (!candidatesById.has(candidateId)) {
        throw new ResearchProtocolError('unknown-candidate', 'Inspection referenced an unknown candidate ID.');
      }
    }
    const uncached = uniqueIds.filter((candidateId) => !evidenceById.has(candidateId));
    if (evidenceById.size + uncached.length > MAX_INSPECTED_CANDIDATES) {
      throw new ResearchProtocolError('inspection-limit', 'Research inspection limit exceeded.');
    }

    inspectionDeadline ??= Date.now() + SOURCE_VERIFY_TOTAL_BUDGET_MS;
    for (const candidateId of uncached) {
      const candidate = candidatesById.get(candidateId);
      if (!candidate) {
        throw new ResearchProtocolError('unknown-candidate', 'Inspection referenced an unknown candidate ID.');
      }
      const remainingExcerptBytes = MAX_TOTAL_EXCERPT_BYTES - totalExcerptBytes;
      const result = remainingExcerptBytes <= 0
        ? { ok: false, reason: 'too-large', message: 'Research evidence excerpt budget exhausted.' } as const
        : await options.inspect(candidate.url, {
            resolve,
            budget,
            deadline: inspectionDeadline,
            maxFetchBytes: MAX_FETCH_BYTES,
            maxExcerptBytes: Math.min(MAX_EXCERPT_BYTES, remainingExcerptBytes),
          });
      evidenceById.set(candidateId, { candidate, result });
      if (result.ok) {
        totalExcerptBytes += utf8Length(result.text);
      }
    }

    return {
      results: uniqueIds.map((candidateId) => {
        const evidence = evidenceById.get(candidateId);
        if (!evidence) {
          throw new ResearchProtocolError('missing-evidence', 'Inspection evidence is missing.');
        }
        if (!evidence.result.ok) {
          return {
            candidateId,
            ok: false as const,
            reason: evidence.result.reason,
            message: evidence.result.message,
          };
        }
        const final = canonicalizeUrl(evidence.result.finalUrl);
        return {
          candidateId,
          ok: true as const,
          title: boundedTitle(
            evidence.result.title ?? evidence.candidate.title ?? evidence.candidate.domain,
          ),
          domain: final?.domain ?? evidence.candidate.domain,
          excerpt: evidence.result.text,
          ...(evidence.result.contentType ? { contentType: evidence.result.contentType } : {}),
        };
      }),
    };
  };

  const compileReport: ResearchOperationState['compileReport'] = (draft) => {
    const successfulEvidence = [...evidenceById.values()].filter((entry) => entry.result.ok);
    const diagnostics = {
      searchQueryCount: successfulSearches,
      searchResultCount: candidatesById.size,
      inspectedSuccessCount: successfulEvidence.length,
      inspectedFailureCount: evidenceById.size - successfulEvidence.length,
      evidenceBytes: totalExcerptBytes,
      parsedResearchCandidateCount: draft.candidates.length,
      mergedResearchCandidateCount: draft.candidates.length,
    };
    if (draft.candidates.length === 0) {
      if (successfulSearches === 0 || successfulEvidence.length > 0) {
        throw new ResearchProtocolError('invalid-empty-report', 'Empty research report violates the evidence protocol.');
      }
      return { overview: draft.overview, themes: draft.themes, candidates: [], diagnostics };
    }

    const candidates = draft.candidates.map((annotation) => {
      const evidence = evidenceById.get(annotation.candidateId);
      if (!evidence?.result.ok) {
        throw new ResearchProtocolError('uninspected-report-candidate', 'Research report referenced uninspected evidence.');
      }
      if (
        annotation.relatedUserSourceId
        && !allowedUserSourceIds.has(annotation.relatedUserSourceId)
      ) {
        throw new ResearchProtocolError('unknown-user-source', 'Research report referenced an unknown user source ID.');
      }
      const final = canonicalizeUrl(evidence.result.finalUrl);
      const candidate = {
        id: annotation.candidateId,
        url: evidence.candidate.url,
        title: boundedTitle(
          evidence.result.title ?? evidence.candidate.title ?? evidence.candidate.domain,
        ),
        domain: final?.domain ?? evidence.candidate.domain,
        summary: annotation.summary,
        usefulFor: annotation.usefulFor,
        relevance: annotation.relevance,
        sourceType: annotation.sourceType,
        ...(annotation.relatedUserSourceId
          ? { relatedUserSourceId: annotation.relatedUserSourceId }
          : {}),
        ...(annotation.relationReason ? { relationReason: annotation.relationReason } : {}),
      };
      if (options.contractVersion !== 2) {
        return candidate;
      }
      return {
        ...candidate,
        verification: {
          status: 'verified' as const,
          finalUrl: evidence.result.finalUrl,
          ...(evidence.result.title ? { fetchedTitle: evidence.result.title } : {}),
          ...(evidence.result.contentType ? { contentType: evidence.result.contentType } : {}),
          textPreviewChars: evidence.result.prepared.preparedTextCodeUnits,
        },
        prepared: evidence.result.prepared,
      };
    });
    return { overview: draft.overview, themes: draft.themes, candidates, diagnostics };
  };

  return {
    searchWeb,
    inspectSources,
    compileReport,
    metrics: () => {
      const inspected = [...evidenceById.values()];
      return {
        searchQueryCount: successfulSearches,
        searchResultCount: candidatesById.size,
        inspectedSuccessCount: inspected.filter((entry) => entry.result.ok).length,
        inspectedFailureCount: inspected.filter((entry) => !entry.result.ok).length,
        evidenceBytes: totalExcerptBytes,
      };
    },
  };
}

function extractAllowedUserSourceIds(messages: TransportRequest['messages']): string[] {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const content = messages[index].content;
    const markerIndex = content.lastIndexOf(USER_SOURCE_IDS_MARKER);
    if (markerIndex < 0) {
      continue;
    }
    const json = content.slice(markerIndex + USER_SOURCE_IDS_MARKER.length).split('\n')[0].trim();
    try {
      const parsed = z.array(z.string().trim().min(1).max(128)).max(20).safeParse(JSON.parse(json));
      return parsed.success ? parsed.data : [];
    } catch {
      return [];
    }
  }
  return [];
}

function mapUsage(usage: LanguageModelUsage) {
  const reasoningTokens = usage.outputTokenDetails?.reasoningTokens;
  return {
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    ...(typeof reasoningTokens === 'number' && Number.isFinite(reasoningTokens)
      ? { reasoningTokens }
      : {}),
  };
}

export async function runResearchAgent(
  request: TransportRequest,
  options: ResearchAgentOptions & {
    model: LanguageModel;
    search: WebSearchAdapter;
    providerOptions?: ProviderOptions;
  },
): Promise<ResearchAgentResult> {
  const state = createResearchOperationState({
    search: options.search,
    searchApiKey: options.internalSearchKey,
    searchBaseURL: options.internalSearchBaseURL,
    inspect: inspectReadableSourceUrl,
    allowedUserSourceIds: extractAllowedUserSourceIds(request.messages),
    contractVersion: options.contract?.version ?? 1,
  });
  const searchWebInput = z.object({ query: z.string().trim().min(1).max(500) }).strict();
  const inspectSourcesInput = z.object({
    candidateIds: z.array(z.string().trim().min(1).max(64)).min(1).max(8),
  }).strict();

  const result = await generateText({
    model: options.model,
    system: request.system,
    messages: request.messages
      .filter((message): message is typeof message & { role: 'user' | 'assistant' } =>
        message.role === 'user' || message.role === 'assistant')
      .map((message) => ({ role: message.role, content: message.content })),
    maxOutputTokens: request.maxTokens,
    temperature: request.temperature,
    maxRetries: AI_INFRASTRUCTURE_LIMITS.providerSdkMaxRetries,
    timeout: { totalMs: options.timeoutMs },
    stopWhen: stepCountIs(MAX_MODEL_STEPS),
    prepareStep: () => {
      const metrics = state.metrics();
      if (metrics.searchQueryCount === 0) {
        return {
          activeTools: ['search_web'] as const,
          toolChoice: { type: 'tool' as const, toolName: 'search_web' as const },
        };
      }
      if (
        metrics.searchResultCount > 0
        && metrics.inspectedSuccessCount + metrics.inspectedFailureCount === 0
      ) {
        return {
          activeTools: ['inspect_sources'] as const,
          toolChoice: { type: 'tool' as const, toolName: 'inspect_sources' as const },
        };
      }
      return {
        activeTools: ['search_web', 'inspect_sources'] as const,
        toolChoice: 'auto' as const,
      };
    },
    tools: {
      search_web: tool({
        description: 'Search the public web and return opaque candidate IDs. Search before inspecting.',
        inputSchema: zodSchema(searchWebInput),
        execute: async ({ query }) => state.searchWeb(query),
      }),
      inspect_sources: tool({
        description: 'Safely inspect candidates returned by search_web. Only candidate IDs are accepted.',
        inputSchema: zodSchema(inspectSourcesInput),
        execute: async ({ candidateIds }) => state.inspectSources(candidateIds),
      }),
    },
    output: Output.object({ schema: zodSchema(ResearchReportDraftSchema) }),
    ...(options.providerOptions ? { providerOptions: options.providerOptions } : {}),
  });

  const report = state.compileReport(result.output);
  const metrics = state.metrics();
  return {
    content: JSON.stringify(report),
    usage: mapUsage(result.totalUsage),
    finishReason: result.finishReason,
    stepCount: result.steps.length,
    toolCallCount: result.steps.reduce((count, step) => count + step.toolCalls.length, 0),
    research: metrics,
    raw: {
      request: result.request,
      response: result.response,
      providerMetadata: result.providerMetadata,
      steps: result.steps,
    },
  };
}
