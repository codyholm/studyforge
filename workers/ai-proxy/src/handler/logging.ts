import { isKnownStage } from '../types.js';
import type {
  AuthType,
  GenerationOperationContext,
  ProxyCompletionRequest,
  SourceVerifyFailureReason,
  SourceVerifyRequest,
  SourceVerifyResponse,
} from '../types.js';
import type { TransportResult } from '../transports/types.js';
import type { RequestContext } from './auth.js';

export function inferStage(payload: ProxyCompletionRequest): ProxyCompletionRequest['stage'] | 'unknown' {
  // payload.stage is client-supplied; normalizePayload() does not validate it,
  // so the compile-time KnownStage type is not a runtime guarantee. A malformed
  // or hostile value must fall through to inference/'unknown' rather than ride
  // uncapped into the Sentry event message and grouping key.
  if (payload.stage && isKnownStage(payload.stage)) return payload.stage;
  if (payload.structured || payload.structuredOutput?.kind === 'course') return 'generation';
  if (payload.request.tools?.includes('web_search')) return 'research';

  const system = payload.request.system?.toLowerCase() ?? '';
  if (system.includes('content analyzer')) return 'analysis';
  if (system.includes('quiz questions')) return 'quizGeneration';

  return 'unknown';
}

export function isResearchRequest(payload: ProxyCompletionRequest): boolean {
  return inferStage(payload) === 'research';
}

function countSources(result: { sources?: Array<{ url: string; title?: string }> }): number {
  return result.sources?.length ?? 0;
}

export function logCompletionUsage(options: {
  payload: ProxyCompletionRequest;
  result: Pick<TransportResult, 'usage' | 'finishReason' | 'sources' | 'search' | 'research' | 'stepCount' | 'toolCallCount'>;
  authType: AuthType;
  durationMs: number;
  bodyChars: number;
  requestId?: string;
  operation?: GenerationOperationContext;
  status: number;
}) {
  const {
    payload,
    result,
    authType,
    durationMs,
    bodyChars,
    requestId,
    operation,
    status,
  } = options;
  const usage = result.usage;
  console.log({
    event: 'completion_usage',
    status,
    stage: inferStage(payload),
    providerId: payload.providerId,
    modelId: payload.modelId,
    authType,
    requestId,
    ...(operation
      ? {
          generationId: operation.generationId,
          operationPhase: operation.phase,
          ...(operation.phase === 'milestone' ? { milestoneId: operation.milestoneId } : {}),
          operationOrdinal: operation.phase === 'planning'
            ? operation.planningOrdinal
            : operation.milestoneOrdinal,
          operationAttempt: operation.attempt,
        }
      : {}),
    structured: Boolean(payload.structured || payload.structuredOutput),
    ...((payload.structured || payload.structuredOutput)
      ? {
          structuredOutputKind: payload.structuredOutput?.kind ?? 'course',
          structuredOutputVersion: payload.structuredOutput?.version ?? 1,
        }
      : {}),
    stream: Boolean(payload.stream),
    toolsRequested: payload.request.tools ?? [],
    toolCallCount: result.toolCallCount ?? 0,
    sourceCount: countSources(result),
    searchProvider: result.search?.provider,
    searchQueryCount: result.search?.queryCount ?? 0,
    searchResultCount: result.search?.resultCount ?? 0,
    searchDurationMs: result.search?.durationMs,
    searchError: result.search?.error,
    stepCount: result.stepCount ?? 1,
    ...(result.research
      ? {
          researchSearchQueryCount: result.research.searchQueryCount,
          researchSearchSuccessCount: result.research.searchQueryCount,
          researchSearchFailureCount: 0,
          researchSearchResultCount: result.research.searchResultCount,
          researchInspectedSuccessCount: result.research.inspectedSuccessCount,
          researchInspectedFailureCount: result.research.inspectedFailureCount,
          researchEvidenceBytes: result.research.evidenceBytes,
        }
      : {}),
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.inputTokens + usage.outputTokens,
    maxTokens: payload.request.maxTokens,
    finishReason: result.finishReason,
    bodyChars,
    durationMs,
  });
}

export function logCompletionRejection(options: {
  stage: ProxyCompletionRequest['stage'] | 'unknown';
  authType: AuthType;
  requestId?: string;
  status: number;
  error: string;
  bodyChars: number;
  durationMs: number;
}) {
  console.warn({ event: 'completion_rejected', ...options });
}

function sourceOriginCounts(sources: SourceVerifyRequest['sources']) {
  return sources.reduce(
    (counts, source) => ({
      userSourceCount: counts.userSourceCount + (source.origin === 'user' ? 1 : 0),
      researchSourceCount: counts.researchSourceCount + (source.origin === 'research' ? 1 : 0),
    }),
    { userSourceCount: 0, researchSourceCount: 0 },
  );
}

function sourceVerifyFailureReasonCounts(results: SourceVerifyResponse['results']) {
  const counts: Partial<Record<SourceVerifyFailureReason, number>> = {};

  for (const result of results) {
    if (result.ok) continue;
    counts[result.failure.reason] = (counts[result.failure.reason] ?? 0) + 1;
  }

  return counts;
}

export function logSourceVerifyUsage(options: {
  context: RequestContext;
  request: SourceVerifyRequest;
  response: SourceVerifyResponse;
  status: number;
  durationMs: number;
}) {
  const verifiedCount = options.response.results.filter((result) => result.ok).length;
  const failedCount = options.response.results.length - verifiedCount;
  const preparedResults = options.response.results.filter(
    (result) => result.ok && result.prepared,
  );

  console.log({
    event: 'source_verify_usage',
    status: options.status,
    authType: options.context.authType,
    requestId: options.context.requestId,
    sourceCount: options.request.sources.length,
    ...sourceOriginCounts(options.request.sources),
    verifiedCount,
    failedCount,
    preparedSourceCount: preparedResults.length,
    preparedTextCodeUnits: preparedResults.reduce(
      (count, result) => count + (result.ok ? result.prepared?.preparedTextCodeUnits ?? 0 : 0),
      0,
    ),
    preparedTruncatedCount: preparedResults.filter(
      (result) => result.ok && result.prepared?.truncated,
    ).length,
    failureReasonCounts: sourceVerifyFailureReasonCounts(options.response.results),
    durationMs: options.durationMs,
  });
}

export function logSourceVerifyStarted(options: {
  context: RequestContext;
  request: SourceVerifyRequest;
  durationMs: number;
}) {
  console.log({
    event: 'source_verify_started',
    authType: options.context.authType,
    requestId: options.context.requestId,
    sourceCount: options.request.sources.length,
    ...sourceOriginCounts(options.request.sources),
    durationMs: options.durationMs,
  });
}

export function logSourceVerifyRejection(options: {
  context: RequestContext;
  request?: SourceVerifyRequest;
  status: number;
  durationMs: number;
  errorKind: string;
}) {
  console.warn({
    event: 'source_verify_rejected',
    status: options.status,
    authType: options.context.authType,
    requestId: options.context.requestId,
    errorKind: options.errorKind,
    ...(options.request
      ? {
          sourceCount: options.request.sources.length,
          ...sourceOriginCounts(options.request.sources),
        }
      : {}),
    durationMs: options.durationMs,
  });
}

export function logSourceUtilityError(options: {
  event: 'source_verify_error' | 'source_scrape_error';
  context: RequestContext;
  status: number;
  durationMs: number;
  error: unknown;
}) {
  console.error({
    event: options.event,
    status: options.status,
    authType: options.context.authType,
    requestId: options.context.requestId,
    errorName: options.error instanceof Error ? options.error.name : 'UnknownError',
    durationMs: options.durationMs,
  });
}

export function logSourceScrapeUsage(options: {
  context: RequestContext;
  status: number;
  durationMs: number;
  ok: boolean;
  errorKind?: string;
  failureReason?: SourceVerifyFailureReason;
  upstreamStatus?: number;
  finalUrlChanged?: boolean;
  contentType?: string;
  textChars?: number;
}) {
  console.log({
    event: 'source_scrape_usage',
    status: options.status,
    authType: options.context.authType,
    requestId: options.context.requestId,
    ok: options.ok,
    errorKind: options.errorKind,
    failureReason: options.failureReason,
    upstreamStatus: options.upstreamStatus,
    finalUrlChanged: options.finalUrlChanged,
    contentType: options.contentType,
    textChars: options.textChars,
    durationMs: options.durationMs,
  });
}

export function logSourceScrapeRejection(options: {
  context: RequestContext;
  status: number;
  durationMs: number;
  errorKind: string;
}) {
  console.warn({
    event: 'source_scrape_rejected',
    status: options.status,
    authType: options.context.authType,
    requestId: options.context.requestId,
    errorKind: options.errorKind,
    durationMs: options.durationMs,
  });
}
