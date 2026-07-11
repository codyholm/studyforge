import {
  beginRequest,
  checkRateLimit,
  checkSourceVerificationRateLimit,
  completeRequest,
  recordUsage,
  type BeginRequestResult,
  type CompleteCompletionRequestParams,
} from './rate-limit.js';
import { strFromU8, unzipSync } from 'fflate';
import { isKnownProviderId, resolveProviderRoute, type ProviderRoute } from './providers.js';
import { VercelAITransport } from './transports/vercel-ai.js';
import { FetchTransport } from './transports/fetch.js';
import { GenerationCourseSchemaSchema } from './course-schema.js';
import type { Transport, TransportRequest, TransportResult } from './transports/types.js';
import { isKnownStage } from './types.js';
import type {
  AuthType,
  ExecutionContext,
  ProxyCompletionRequest,
  ProxyCompletionResponse,
  ProxyEnv,
  SourceVerifyFailureReason,
  SourceVerifyRequest,
  SourceVerifyResponse,
} from './types.js';
import { AI_BUDGETS } from './budgets.js';
import { concatChunks, readBoundedStream } from './bounded-reader.js';
import { scrapeReadableSourceUrl, verifySourceUrls } from './source-utils.js';
import { HEADER_VALUE_MAX_CHARS, boundErrorMessage, sanitizeJsonSnippet } from './redaction.js';
import { classifyCompletionFailure, type FailureKind } from './completion-failure.js';
import { captureCompletionError } from './sentry.js';

const MAX_BODY_CHARS = AI_BUDGETS.proxyRequestBodyMaxChars;
const MAX_BASE64_CHARS = 14_000_000;
const MAX_FETCHED_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_SOURCE_VERIFY_SOURCES = 25;
const MAX_SOURCE_VERIFY_BODY_BYTES = 64 * 1024;
const MAX_SCRAPE_BODY_BYTES = 16 * 1024;
// /v1/parse pre-parse body cap. The legitimate ceiling is MAX_BASE64_CHARS
// (14M base64 chars, one ASCII byte each in the JSON body) plus the JSON envelope
// ({"content":"...","mimeType":"..."}) and the mimeType string — roughly
// 14,000,200 bytes worst case. 15 MiB leaves ~1.7 MB of headroom above that while
// still rejecting a hostile multi-hundred-MB upload before it is buffered as JSON.
const MAX_PARSE_BODY_BYTES = 15 * 1024 * 1024;
const MAX_SOURCE_VERIFY_SOURCE_ID_CHARS = 128;
const MAX_SOURCE_VERIFY_URL_CHARS = 2_048;
const MAX_SOURCE_VERIFY_TITLE_CHARS = 500;

const vercelAI = new VercelAITransport();
const fetchFallback = new FetchTransport();

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Device-ID,X-Auth-Type,X-BYOK-Key,X-Request-ID,X-Admin-Bypass',
};

function hashBody(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) {
    hash = ((hash << 5) + hash) + text.charCodeAt(i);
    hash |= 0;
  }
  return String(hash >>> 0);
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function isAuthType(value: string | null): value is AuthType {
  return value === 'free' || value === 'credits' || value === 'byok';
}

interface RequestContext {
  deviceId: string;
  authType: AuthType;
  clientIp?: string;
  byokKey: string | null;
  requestId?: string;
  adminBypass?: boolean;
}

interface DiagnosticHeaders {
  accept?: string;
  contentType?: string;
  userAgent?: string;
  authType?: string;
  requestId?: string;
  deviceIdLength: number;
  hasAuthorization: boolean;
  hasByokKey: boolean;
}

interface DiagnosticResponse {
  ok: true;
  timestamp: string;
  method: string;
  path: string;
  bodyChars: number;
  bodyBytes: number;
  requestId?: string;
  httpProtocol?: string;
  headers: DiagnosticHeaders;
}

function withCors(headers?: HeadersInit): Headers {
  const merged = new Headers(headers);
  Object.entries(CORS_HEADERS).forEach(([key, value]) => merged.set(key, value));
  return merged;
}

function json(status: number, payload: unknown, headers?: HeadersInit) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: withCors({
      'Content-Type': 'application/json',
      ...(headers ?? {}),
    }),
  });
}

function normalizePayload(value: unknown): ProxyCompletionRequest | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const payload = value as Partial<ProxyCompletionRequest>;
  if (!payload.providerId || !payload.modelId || !payload.request) {
    return null;
  }

  // providerId is validated input, not an entitlement allowlist — it
  // rejects unrecognized/forged ids (typos, probing) before they can reach
  // resolveProviderRoute()'s default-branch Synthetic fallthrough, which
  // otherwise skips the required Synthetic max_tokens transform for a
  // non-Synthetic, non-{anthropic,google,openai} id. Legitimate clients only
  // ever send one of the four known ids (constants/routing.ts + BYOK provider
  // set), so no real client changes behavior. Which of these ids are actually
  // approved per deployment environment is a separate, human decision — see
  // the provider set shared with the mobile client.
  if (!isKnownProviderId(payload.providerId)) {
    return null;
  }

  if (!Array.isArray(payload.request.messages)) {
    return null;
  }

  return payload as ProxyCompletionRequest;
}

function normalizeSourceVerifyPayload(value: unknown): SourceVerifyRequest | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const sources = (value as { sources?: unknown }).sources;
  if (!Array.isArray(sources)) {
    return null;
  }

  const normalizedSources: SourceVerifyRequest['sources'] = [];
  for (const source of sources) {
    if (!source || typeof source !== 'object') {
      return null;
    }

    const candidate = source as Record<string, unknown>;
    if (
      typeof candidate.sourceId !== 'string'
      || !candidate.sourceId.trim()
      || typeof candidate.url !== 'string'
      || !candidate.url.trim()
      || (candidate.origin !== 'user' && candidate.origin !== 'research')
      || (candidate.title !== undefined && typeof candidate.title !== 'string')
    ) {
      return null;
    }

    const sourceId = candidate.sourceId.trim();
    const sourceUrl = candidate.url.trim();
    const title = candidate.title?.trim();
    if (
      sourceId.length > MAX_SOURCE_VERIFY_SOURCE_ID_CHARS
      || sourceUrl.length > MAX_SOURCE_VERIFY_URL_CHARS
      || (title !== undefined && title.length > MAX_SOURCE_VERIFY_TITLE_CHARS)
    ) {
      return null;
    }

    normalizedSources.push({
      sourceId,
      url: sourceUrl,
      ...(title ? { title } : {}),
      origin: candidate.origin,
    });
  }

  return { sources: normalizedSources };
}

function hasOversizedSourceVerifyField(value: unknown): boolean {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const sources = (value as { sources?: unknown }).sources;
  if (!Array.isArray(sources)) {
    return false;
  }

  return sources.some((source) => {
    if (!source || typeof source !== 'object') {
      return false;
    }

    const candidate = source as Record<string, unknown>;
    return (typeof candidate.sourceId === 'string' && candidate.sourceId.trim().length > MAX_SOURCE_VERIFY_SOURCE_ID_CHARS)
      || (typeof candidate.url === 'string' && candidate.url.trim().length > MAX_SOURCE_VERIFY_URL_CHARS)
      || (typeof candidate.title === 'string' && candidate.title.trim().length > MAX_SOURCE_VERIFY_TITLE_CHARS);
  });
}

function selectTransport(env: ProxyEnv): Transport {
  if (env.TRANSPORT_OVERRIDE === 'fetch') {
    return fetchFallback;
  }
  return vercelAI;
}

function toTransportRequest(
  payload: ProxyCompletionRequest,
  providerRoute: { providerId: string; baseURL: string; apiKey: string },
): TransportRequest {
  return {
    providerId: providerRoute.providerId,
    apiKey: providerRoute.apiKey,
    modelId: payload.modelId,
    baseURL: providerRoute.baseURL,
    system: payload.request.system,
    messages: payload.request.messages,
    maxTokens: payload.request.maxTokens,
    temperature: payload.request.temperature,
    responseFormat: payload.request.responseFormat,
    tools: payload.request.tools,
  };
}

function inferStage(payload: ProxyCompletionRequest): ProxyCompletionRequest['stage'] | 'unknown' {
  // payload.stage is client-supplied; normalizePayload() does not validate it,
  // so the compile-time KnownStage type is not a runtime guarantee. A malformed
  // or hostile value must fall through to inference/'unknown' rather than ride
  // uncapped into the Sentry event message and grouping key.
  if (payload.stage && isKnownStage(payload.stage)) return payload.stage;
  if (payload.structured) return 'generation';
  if (payload.request.tools?.includes('web_search')) return 'research';

  const system = payload.request.system?.toLowerCase() ?? '';
  if (system.includes('content analyzer')) return 'analysis';
  if (system.includes('quiz questions')) return 'quizGeneration';

  return 'unknown';
}

function isResearchRequest(payload: ProxyCompletionRequest): boolean {
  return inferStage(payload) === 'research';
}

function countSources(result: { sources?: Array<{ url: string; title?: string }> }): number {
  return result.sources?.length ?? 0;
}

function logCompletionUsage(options: {
  payload: ProxyCompletionRequest;
  result: Pick<TransportResult, 'usage' | 'finishReason' | 'sources' | 'search' | 'stepCount' | 'toolCallCount'>;
  authType: AuthType;
  durationMs: number;
  bodyChars: number;
  requestId?: string;
  status: number;
}) {
  const { payload, result, authType, durationMs, bodyChars, requestId, status } = options;
  const usage = result.usage;
  console.log({
    event: 'completion_usage',
    status,
    stage: inferStage(payload),
    providerId: payload.providerId,
    modelId: payload.modelId,
    authType,
    requestId,
    structured: Boolean(payload.structured),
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
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.inputTokens + usage.outputTokens,
    maxTokens: payload.request.maxTokens,
    finishReason: result.finishReason,
    bodyChars,
    durationMs,
  });
}

function logCompletionRejection(options: {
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

function logSourceVerifyUsage(options: {
  context: RequestContext;
  request: SourceVerifyRequest;
  response: SourceVerifyResponse;
  status: number;
  durationMs: number;
}) {
  const verifiedCount = options.response.results.filter((result) => result.ok).length;
  const failedCount = options.response.results.length - verifiedCount;

  console.log({
    event: 'source_verify_usage',
    status: options.status,
    authType: options.context.authType,
    requestId: options.context.requestId,
    sourceCount: options.request.sources.length,
    ...sourceOriginCounts(options.request.sources),
    verifiedCount,
    failedCount,
    failureReasonCounts: sourceVerifyFailureReasonCounts(options.response.results),
    durationMs: options.durationMs,
  });
}

function logSourceVerifyStarted(options: {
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

function logSourceVerifyRejection(options: {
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

function logSourceUtilityError(options: {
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

function logSourceScrapeUsage(options: {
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

function logSourceScrapeRejection(options: {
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

export interface CompletionErrorSummary {
  failureKind: FailureKind;
  errorName: string;
  errorMessage: string;
  statusCode?: number;
  code?: string;
  type?: string;
  isRetryable?: boolean;
  upstreamUrlHost?: string;
  upstreamUrlPath?: string;
  upstreamResponseHeaders?: Record<string, string>;
  responseBodySnippet?: string;
  /** RetryError only: number of nested per-attempt errors (count, never content). */
  retryAttempts?: number;
  /** RetryError only: one-level, fully-redacted summary of `.lastError`. */
  lastError?: CompletionErrorSummary;
  /** NoObjectGeneratedError only: length of the raw failed model output, never its content. */
  textChars?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function stringField(source: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = source?.[key];
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function recordField(source: Record<string, unknown> | undefined, key: string): Record<string, unknown> | undefined {
  const value = source?.[key];
  return isRecord(value) ? value : undefined;
}

function numberField(source: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = source?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function booleanField(source: Record<string, unknown> | undefined, key: string): boolean | undefined {
  const value = source?.[key];
  return typeof value === 'boolean' ? value : undefined;
}

function boundedHeaderValue(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
    return undefined;
  }

  const text = String(value).trim();
  if (!text) return undefined;
  return text.length > HEADER_VALUE_MAX_CHARS
    ? `${text.slice(0, HEADER_VALUE_MAX_CHARS)}...`
    : text;
}

const SAFE_UPSTREAM_ERROR_HEADER_KEYS = new Set([
  'cf-ray',
  'content-type',
  'date',
  'retry-after',
  'server',
  'via',
  'x-envoy-upstream-service-time',
  'x-request-id',
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
  'x-ratelimit-reset-requests',
  'x-ratelimit-reset-tokens',
]);

function safeUpstreamResponseHeaders(
  ...sources: Array<Record<string, unknown> | undefined>
): Record<string, string> | undefined {
  const headers = sources
    .map((source) => recordField(source, 'responseHeaders'))
    .find((candidate) => candidate && Object.keys(candidate).length > 0);
  if (!headers) return undefined;

  const safeHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const normalizedKey = key.toLowerCase();
    if (!SAFE_UPSTREAM_ERROR_HEADER_KEYS.has(normalizedKey)) {
      continue;
    }

    const safeValue = boundedHeaderValue(value);
    if (safeValue) {
      safeHeaders[normalizedKey] = safeValue;
    }
  }

  return Object.keys(safeHeaders).length > 0 ? safeHeaders : undefined;
}

function safeUpstreamUrlParts(rawUrl: string | undefined): {
  upstreamUrlHost?: string;
  upstreamUrlPath?: string;
} {
  if (!rawUrl) return {};

  try {
    const url = new URL(rawUrl);
    return {
      upstreamUrlHost: url.host,
      upstreamUrlPath: url.pathname,
    };
  } catch {
    return {};
  }
}

function sanitizeResponseBodySnippet(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return sanitizeJsonSnippet(value);
}

function summarizeCompletionError(error: unknown): CompletionErrorSummary {
  return buildCompletionErrorSummary(error, true);
}

/**
 * Build a structurally-safe summary of a completion failure. `errorMessage` is
 * ALWAYS bounded via `boundErrorMessage`, so no unbounded provider text can reach
 * logs or client payloads regardless of what the error carries. `allowDrillDown`
 * gates the one-level RetryError `.lastError` recursion so the summary is bounded.
 */
function buildCompletionErrorSummary(error: unknown, allowDrillDown: boolean): CompletionErrorSummary {
  const record = isRecord(error) ? error : undefined;
  const data = isRecord(record?.data) ? record.data : undefined;
  const cause = isRecord(record?.cause) ? record.cause : undefined;
  const failureKind = classifyCompletionFailure(error);
  const errorName = error instanceof Error
    ? error.name
    : stringField(record, 'name') ?? 'UnknownError';
  const rawErrorMessage = error instanceof Error
    ? error.message
    : stringField(record, 'message') ?? String(error);
  const upstreamUrl = stringField(record, 'url')
    ?? stringField(data, 'url')
    ?? stringField(cause, 'url');

  const summary: CompletionErrorSummary = {
    failureKind,
    errorName,
    errorMessage: boundErrorMessage(rawErrorMessage),
    statusCode:
      numberField(record, 'statusCode')
      ?? numberField(record, 'status')
      ?? numberField(data, 'statusCode')
      ?? numberField(data, 'status')
      ?? numberField(cause, 'statusCode')
      ?? numberField(cause, 'status'),
    code: stringField(record, 'code') ?? stringField(data, 'code') ?? stringField(cause, 'code'),
    type: stringField(record, 'type') ?? stringField(data, 'type') ?? stringField(cause, 'type'),
    isRetryable: booleanField(record, 'isRetryable') ?? booleanField(cause, 'isRetryable'),
    ...safeUpstreamUrlParts(upstreamUrl),
    upstreamResponseHeaders: safeUpstreamResponseHeaders(record, data, cause),
    responseBodySnippet: sanitizeResponseBodySnippet(
      stringField(record, 'responseBodySnippet')
      ?? stringField(data, 'responseBodySnippet')
      ?? stringField(cause, 'responseBodySnippet')
      ?? stringField(record, 'responseBody')
      ?? stringField(data, 'responseBody')
      ?? stringField(cause, 'responseBody'),
    ),
  };

  // NoObjectGeneratedError.text is raw model output derived from source material:
  // record its LENGTH only, never any content (not even redacted content).
  if (failureKind === 'sdk-no-object-generated' && typeof record?.text === 'string') {
    summary.textChars = record.text.length;
  }

  // RetryError: surface the actionable nested detail without becoming opaque or
  // unbounded — a count of attempts plus a one-level, fully-redacted lastError.
  if (failureKind === 'sdk-retry-error') {
    if (Array.isArray(record?.errors)) {
      summary.retryAttempts = record.errors.length;
    }
    if (allowDrillDown && record?.lastError !== undefined) {
      summary.lastError = buildCompletionErrorSummary(record.lastError, false);
    }
  }

  return summary;
}

function clientErrorDetails(summary: CompletionErrorSummary): string {
  const parts = [summary.errorName];
  if (summary.statusCode) parts.push(`status ${summary.statusCode}`);
  if (summary.code) parts.push(`code ${summary.code}`);
  if (summary.type) parts.push(`type ${summary.type}`);
  if (summary.errorMessage && summary.errorMessage !== '<none>') {
    parts.push(summary.errorMessage);
  }
  return parts.join(' | ');
}

function rawClientErrorMessage(summary: CompletionErrorSummary): string {
  if (summary.errorMessage && summary.errorMessage !== '<none>') {
    return summary.errorMessage;
  }
  return summary.errorName;
}

function completionErrorPayload(
  summary: CompletionErrorSummary,
  adminBypass: boolean,
  requestId: string | undefined,
) {
  // Additive fields only: old mobile clients read `error` (and admin `details`)
  // and ignore the extra keys, so no client change is required.
  if (!adminBypass) {
    return {
      error: 'Proxy request failed',
      requestId,
      failureKind: summary.failureKind,
    };
  }

  return {
    error: rawClientErrorMessage(summary),
    details: clientErrorDetails(summary),
    requestId,
    failureKind: summary.failureKind,
  };
}

/**
 * Emit the structured `completion_error` log for a failed /v1/complete request
 * and return the bounded completion error summary used to build the client response.
 * Shared by the pre-attempt provider-routing guard (the attempt-accounting contract) and the
 * main upstream-failure catch so the two failure paths cannot drift in either the
 * log shape or the classifier they feed into `completionErrorPayload`.
 */
function logCompletionError(options: {
  error: unknown;
  payload: ProxyCompletionRequest;
  authType: AuthType;
  requestId: string | undefined;
  bodyChars: number;
  durationMs: number;
  env: ProxyEnv;
  ctx?: ExecutionContext;
}): CompletionErrorSummary {
  const summary = summarizeCompletionError(options.error);
  const stage = inferStage(options.payload) ?? 'unknown';
  console.error({
    event: 'completion_error',
    stage,
    providerId: options.payload.providerId,
    modelId: options.payload.modelId,
    authType: options.authType,
    requestId: options.requestId,
    structured: Boolean(options.payload.structured),
    stream: Boolean(options.payload.stream),
    toolsRequested: options.payload.request.tools ?? [],
    maxTokens: options.payload.request.maxTokens,
    bodyChars: options.bodyChars,
    durationMs: options.durationMs,
    ...summary,
  });
  // Deliver the same bounded/redacted summary to Sentry, joined to the log line
  // and the client payload by requestId. No-op when SENTRY_DSN is unset.
  captureCompletionError({
    env: options.env,
    ctx: options.ctx,
    summary,
    meta: {
      requestId: options.requestId,
      stage,
      providerId: options.payload.providerId,
      modelId: options.payload.modelId,
    },
  });
  return summary;
}

async function timingSafeEqualText(left: string, right: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [leftDigest, rightDigest] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(left)),
    crypto.subtle.digest('SHA-256', encoder.encode(right)),
  ]);

  return timingSafeEqualDigest(leftDigest, rightDigest);
}

async function authenticateAppRequest(request: Request, env: ProxyEnv): Promise<Response | null> {
  const appSecret = env.APP_SECRET;
  if (!appSecret) {
    return null;
  }

  const authHeader = request.headers.get('Authorization');
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!await timingSafeEqualText(token ?? '', appSecret)) {
    return json(401, { error: 'Unauthorized' });
  }

  return null;
}

type TimingSafeSubtleCrypto = SubtleCrypto & {
  timingSafeEqual?: (a: BufferSource, b: BufferSource) => boolean;
};

function timingSafeEqualDigest(a: ArrayBuffer, b: ArrayBuffer): boolean {
  const subtle = crypto.subtle as TimingSafeSubtleCrypto;
  if (typeof subtle.timingSafeEqual === 'function') {
    return subtle.timingSafeEqual(a, b);
  }

  const left = new Uint8Array(a);
  const right = new Uint8Array(b);
  let diff = left.byteLength ^ right.byteLength;
  const length = Math.max(left.byteLength, right.byteLength);

  for (let i = 0; i < length; i += 1) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }

  return diff === 0;
}

async function isAdminBypassRequest(request: Request, env: ProxyEnv): Promise<boolean> {
  const expected = env.ADMIN_SECRET?.trim();
  const provided = request.headers.get('x-admin-bypass')?.trim();

  if (!expected || !provided) {
    return false;
  }

  const encoder = new TextEncoder();
  const [providedDigest, expectedDigest] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(provided)),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ]);

  return timingSafeEqualDigest(providedDigest, expectedDigest);
}

function getClientIp(request: Request): string | undefined {
  return request.headers.get('cf-connecting-ip')
    ?? request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
    ?? undefined;
}

function getRequestContext(request: Request): RequestContext | Response {
  const deviceId = request.headers.get('x-device-id')?.trim();
  const authTypeHeader = request.headers.get('x-auth-type');

  if (!deviceId) {
    return json(400, { error: 'Missing X-Device-ID header' });
  }

  if (!isAuthType(authTypeHeader)) {
    return json(400, { error: 'Invalid or missing X-Auth-Type header' });
  }

  return {
    deviceId,
    authType: authTypeHeader,
    clientIp: getClientIp(request),
    byokKey: request.headers.get('x-byok-key'),
    requestId: request.headers.get('x-request-id')?.trim() || undefined,
  };
}

// Returns a copy of the context with the BYOK key removed. Used by utility and
// diagnostic auth paths, which never consume a provider key — only the
// completion path (via resolveProviderRoute) legitimately reads byokKey. This
// makes the "utility routes ignore X-BYOK-Key" guarantee explicit and testable
// independent of whether the client still sends the header.
// Exported solely so the regression suite can pin its behavior directly.
export function stripByokKey(context: RequestContext): RequestContext {
  return { ...context, byokKey: null };
}

function getCfHttpProtocol(request: Request): string | undefined {
  const cf = (request as Request & { cf?: { httpProtocol?: unknown } }).cf;
  return typeof cf?.httpProtocol === 'string' ? cf.httpProtocol : undefined;
}

function getDiagnosticHeaders(request: Request): DiagnosticHeaders {
  const deviceId = request.headers.get('x-device-id')?.trim();

  return {
    accept: request.headers.get('accept') ?? undefined,
    contentType: request.headers.get('content-type') ?? undefined,
    userAgent: request.headers.get('user-agent') ?? undefined,
    authType: request.headers.get('x-auth-type') ?? undefined,
    requestId: request.headers.get('x-request-id')?.trim() || undefined,
    deviceIdLength: deviceId?.length ?? 0,
    hasAuthorization: Boolean(request.headers.get('authorization')),
    hasByokKey: Boolean(request.headers.get('x-byok-key')),
  };
}

async function authenticateDiagnosticRequest(request: Request, env: ProxyEnv): Promise<RequestContext | Response> {
  const authError = await authenticateAppRequest(request, env);
  if (authError) {
    return authError;
  }

  const context = getRequestContext(request);
  if (context instanceof Response) {
    return context;
  }

  // Diagnostics are a utility path — never surface a client-sent BYOK key into
  // the request context. Nothing downstream consumes
  // it, so this is byte-compatible with clients that still send the header.
  return stripByokKey(context);
}

async function readDiagnosticEchoBody(request: Request): Promise<string | Response> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader) {
    const contentLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_CHARS) {
      return json(413, { error: 'Diagnostic body too large' });
    }
  }

  const bodyText = await request.text();
  if (bodyText.length > MAX_BODY_CHARS) {
    return json(413, { error: 'Diagnostic body too large' });
  }

  return bodyText;
}

async function handleDiagnostic(request: Request, env: ProxyEnv, url: URL): Promise<Response> {
  const isPing = url.pathname === '/v1/diag/ping';
  const isEcho = url.pathname === '/v1/diag/echo';

  if (!isPing && !isEcho) {
    return json(404, { error: 'Not found' });
  }

  if ((isPing && request.method !== 'GET') || (isEcho && request.method !== 'POST')) {
    return json(405, { error: 'Method not allowed' });
  }

  const access = await authenticateDiagnosticRequest(request, env);
  if (access instanceof Response) {
    return access;
  }

  const bodyResult = isEcho ? await readDiagnosticEchoBody(request) : '';
  if (bodyResult instanceof Response) {
    return bodyResult;
  }

  const bodyText = bodyResult;
  const payload: DiagnosticResponse = {
    ok: true,
    timestamp: new Date().toISOString(),
    method: request.method,
    path: url.pathname,
    bodyChars: bodyText.length,
    bodyBytes: new TextEncoder().encode(bodyText).byteLength,
    requestId: access.requestId,
    httpProtocol: getCfHttpProtocol(request),
    headers: getDiagnosticHeaders(request),
  };

  console.log('[diag] proxy request', JSON.stringify(payload));

  return json(200, payload);
}

async function enforceRequestAccess(request: Request, env: ProxyEnv): Promise<RequestContext | Response> {
  const authError = await authenticateAppRequest(request, env);
  if (authError) {
    return authError;
  }

  const context = getRequestContext(request);
  if (context instanceof Response) {
    return context;
  }

  const adminBypass = await isAdminBypassRequest(request, env);
  if (adminBypass) {
    return {
      ...context,
      adminBypass: true,
    };
  }

  const rateCheck = await checkRateLimit(context.deviceId, context.authType, env.DEVICE_GUARD, context.clientIp);
  if (!rateCheck.allowed) {
    return json(
      429,
      {
        error: 'Rate limited',
        details: rateCheck.reason,
      },
      rateCheck.retryAfterSeconds ? { 'Retry-After': String(rateCheck.retryAfterSeconds) } : undefined,
    );
  }

  return context;
}

async function authenticateUtilityRequest(request: Request, env: ProxyEnv): Promise<RequestContext | Response> {
  const authError = await authenticateAppRequest(request, env);
  if (authError) {
    return authError;
  }

  const context = getRequestContext(request);
  if (context instanceof Response) {
    return context;
  }

  // Utility routes (scrape, source-verify) only need the auth tier for
  // throttling — never the BYOK key. Strip it defensively so a stale client
  // that still sends X-BYOK-Key gets byte-identical handling.
  const utilityContext = stripByokKey(context);

  if (await isAdminBypassRequest(request, env)) {
    return {
      ...utilityContext,
      adminBypass: true,
    };
  }

  return utilityContext;
}

async function throttleSourceUtilityRequest(context: RequestContext, env: ProxyEnv): Promise<Response | null> {
  if (context.adminBypass) {
    return null;
  }

  const rateCheck = await checkSourceVerificationRateLimit(
    context.deviceId,
    context.authType,
    env.DEVICE_GUARD,
    context.clientIp,
  );
  if (!rateCheck.allowed) {
    return json(
      429,
      {
        error: 'Rate limited',
        details: rateCheck.reason,
      },
      rateCheck.retryAfterSeconds ? { 'Retry-After': String(rateCheck.retryAfterSeconds) } : undefined,
    );
  }

  return null;
}

async function recordRequestUsage(context: RequestContext, env: ProxyEnv): Promise<void> {
  if (context.adminBypass) {
    return;
  }

  await recordUsage(context.deviceId, context.authType, env.DEVICE_GUARD, context.clientIp);
}

type AttemptOutcome = 'success' | 'failure';

// Quota/idempotency/concurrency accounting for /v1/complete now
// flows through rate-limit.ts's beginRequest/completeRequest (one atomic
// DeviceGuardDO round trip —. This helper keeps
// only the operator-facing "N attempts, M successes" log line, decoupled
// from accounting itself; admin bypass skips it, matching the retired
// completeAttempt's behavior.
function logCompletionAttempt(context: RequestContext, outcome: AttemptOutcome): void {
  if (context.adminBypass) {
    return;
  }

  console.log({
    event: 'completion_attempt',
    authType: context.authType,
    requestId: context.requestId,
    outcome,
  });
}

// completeRequest's RPC leg must never corrupt the
// client-visible outcome. Today, completeRequestOnce sets its one-shot
// guard BEFORE this RPC resolves — any rejection propagates the throw into
// the outer catch, whose own completeRequestOnce call is then a guaranteed
// no-op, so a SUCCESSFUL generation is returned to the client as a 500 and
// the device is wedged (eternal 202 on that requestId, 429 for every new
// one). This helper makes the RPC leg resilient instead: one internal
// retry, then log loudly and SWALLOW. A successful generation must still
// return its 200 payload even if finalization is lost — the slot heals via
// the stale-slot TTL and the in-progress idempotency entry expires via its
// own TTL. Shared by completeRequestOnce (success/failure) and the
// routing-failure path's 'not-attempted' finalize so neither can
// corrupt its caller's already-decided client response.
async function finalizeCompleteRequestResilient(
  deviceId: string,
  params: CompleteCompletionRequestParams,
  env: ProxyEnv,
  logMeta: { outcome: string; requestId: string | undefined },
): Promise<void> {
  try {
    await completeRequest(deviceId, params, env.DEVICE_GUARD);
    return;
  } catch {
    try {
      await completeRequest(deviceId, params, env.DEVICE_GUARD);
      return;
    } catch (error) {
      console.error({
        event: 'completion_finalize_error',
        deviceId,
        requestId: logMeta.requestId,
        outcome: logMeta.outcome,
        ...summarizeCompletionError(error),
      });
    }
  }
}

function extractDocxText(bytes: Uint8Array): string {
  const files = unzipSync(bytes);
  const documentXml = files['word/document.xml'];

  if (!documentXml) {
    throw new Error('DOCX missing word/document.xml');
  }

  const xml = strFromU8(documentXml);
  const parts: string[] = [];
  const tokenPattern = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:(?:tab)\b[^>]*\/>|<w:(?:br|cr)\b[^>]*\/>|<\/w:p>/g;

  for (const match of xml.matchAll(tokenPattern)) {
    if (match[1] !== undefined) {
      parts.push(decodeXmlEntities(match[1]));
      continue;
    }

    if (match[0] === '</w:p>') {
      parts.push('\n');
      continue;
    }

    if (match[0].startsWith('<w:tab')) {
      parts.push('\t');
      continue;
    }

    parts.push('\n');
  }

  return parts
    .join('')
    .replace(/[^\S\n\t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function readRequestTextWithByteLimit(
  request: Request,
  maxBytes: number,
  errorMessage: string,
): Promise<string | Response> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader) {
    const contentLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      return json(413, { error: errorMessage });
    }
  }

  if (!request.body) {
    return '';
  }

  const result = await readBoundedStream(request.body.getReader(), { maxBytes });
  if (result.overflowed) {
    return json(413, { error: errorMessage });
  }

  return new TextDecoder('utf-8', { fatal: false }).decode(
    concatChunks(result.chunks, result.totalBytes),
  );
}

type SourceVerifyPayloadReadResult =
  | { ok: true; request: SourceVerifyRequest }
  | { ok: false; response: Response; errorKind: string };

async function readSourceVerifyPayload(request: Request): Promise<SourceVerifyPayloadReadResult> {
  const bodyText = await readRequestTextWithByteLimit(
    request,
    MAX_SOURCE_VERIFY_BODY_BYTES,
    'Source verification body too large',
  );
  if (bodyText instanceof Response) {
    return { ok: false, response: bodyText, errorKind: 'body-too-large' };
  }

  let body: unknown;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return { ok: false, response: json(400, { error: 'Body must be valid JSON' }), errorKind: 'invalid-json' };
  }

  const fieldSizeError = hasOversizedSourceVerifyField(body);
  if (fieldSizeError) {
    return { ok: false, response: json(400, { error: 'Source verification field too large' }), errorKind: 'field-too-large' };
  }

  const payload = normalizeSourceVerifyPayload(body);
  if (!payload) {
    return { ok: false, response: json(400, { error: 'Malformed source verification payload' }), errorKind: 'malformed-request' };
  }

  if (payload.sources.length > MAX_SOURCE_VERIFY_SOURCES) {
    return { ok: false, response: json(400, { error: 'At most 25 sources can be verified at once' }), errorKind: 'too-many-sources' };
  }

  for (const source of payload.sources) {
    if (
      source.sourceId.length > MAX_SOURCE_VERIFY_SOURCE_ID_CHARS
      || source.url.length > MAX_SOURCE_VERIFY_URL_CHARS
      || (source.title !== undefined && source.title.length > MAX_SOURCE_VERIFY_TITLE_CHARS)
    ) {
      return { ok: false, response: json(400, { error: 'Source verification field too large' }), errorKind: 'field-too-large' };
    }
  }

  return { ok: true, request: payload };
}

async function handleScrape(
  request: Request,
  context: RequestContext,
  startedAt: number,
): Promise<Response> {
  const bodyText = await readRequestTextWithByteLimit(
    request,
    MAX_SCRAPE_BODY_BYTES,
    'Scrape body too large',
  );
  if (bodyText instanceof Response) {
    logSourceScrapeRejection({
      context,
      status: bodyText.status,
      durationMs: Date.now() - startedAt,
      errorKind: 'body-too-large',
    });
    return bodyText;
  }

  let body: unknown;
  try {
    body = JSON.parse(bodyText);
  } catch {
    logSourceScrapeRejection({
      context,
      status: 400,
      durationMs: Date.now() - startedAt,
      errorKind: 'invalid-json',
    });
    return json(400, { error: 'Body must be valid JSON' });
  }

  if (!body || typeof body !== 'object' || typeof (body as Record<string, unknown>).url !== 'string') {
    logSourceScrapeRejection({
      context,
      status: 400,
      durationMs: Date.now() - startedAt,
      errorKind: 'invalid-request',
    });
    return json(400, { error: 'Missing or invalid "url" field' });
  }

  const rawUrl = (body as Record<string, unknown>).url as string;

  let scraped: Awaited<ReturnType<typeof scrapeReadableSourceUrl>>;
  try {
    scraped = await scrapeReadableSourceUrl(rawUrl, MAX_FETCHED_RESPONSE_BYTES);
  } catch (err) {
    logSourceUtilityError({
      event: 'source_scrape_error',
      context,
      status: 502,
      durationMs: Date.now() - startedAt,
      error: err,
    });
    return json(502, { error: 'Failed to fetch URL' });
  }

  if (!scraped.ok) {
    if (scraped.reason === 'too-large') {
      logSourceScrapeUsage({
        context,
        status: 413,
        durationMs: Date.now() - startedAt,
        ok: false,
        failureReason: scraped.reason,
        upstreamStatus: scraped.status,
      });
      return json(413, { error: 'Fetched content too large' });
    }
    if (scraped.reason === 'unsafe-url' || scraped.reason === 'unsupported-content-type') {
      logSourceScrapeUsage({
        context,
        status: 400,
        durationMs: Date.now() - startedAt,
        ok: false,
        failureReason: scraped.reason,
        upstreamStatus: scraped.status,
      });
      return json(400, { error: scraped.message });
    }
    if (scraped.reason === 'timeout') {
      // A fetch/body-read timeout is a gateway-timeout upstream condition (504),
      // distinct from the 502 used for generic 'unreachable' failures below.
      logSourceScrapeUsage({
        context,
        status: 504,
        durationMs: Date.now() - startedAt,
        ok: false,
        failureReason: scraped.reason,
        upstreamStatus: scraped.status,
      });
      return json(504, { error: scraped.message });
    }
    logSourceScrapeUsage({
      context,
      status: 502,
      durationMs: Date.now() - startedAt,
      ok: false,
      failureReason: scraped.reason,
      upstreamStatus: scraped.status,
    });
    return json(502, { error: scraped.message });
  }

  logSourceScrapeUsage({
    context,
    status: 200,
    durationMs: Date.now() - startedAt,
    ok: true,
    finalUrlChanged: scraped.finalUrl !== rawUrl,
    contentType: scraped.contentType,
    textChars: scraped.text.length,
  });

  return json(200, {
    text: scraped.text,
    ...(scraped.title ? { title: scraped.title } : {}),
    finalUrl: scraped.finalUrl,
    ...(scraped.contentType ? { contentType: scraped.contentType } : {}),
  });
}

async function handleParse(request: Request): Promise<Response> {
  // Read the raw body under a byte cap BEFORE JSON.parse, mirroring
  // /v1/scrape and /v1/source/verify, so an oversized upload is rejected with a 413
  // without being buffered as parsed JSON. Auth/throttle tier is unchanged — this
  // route stays generation-tier via enforceRequestAccess at its call site.
  const bodyText = await readRequestTextWithByteLimit(
    request,
    MAX_PARSE_BODY_BYTES,
    'Parse body too large',
  );
  if (bodyText instanceof Response) {
    return bodyText;
  }

  let body: unknown;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return json(400, { error: 'Body must be valid JSON' });
  }

  const payload = body as Record<string, unknown>;
  if (typeof payload.content !== 'string' || typeof payload.mimeType !== 'string') {
    return json(400, { error: 'Missing or invalid "content" or "mimeType" fields' });
  }

  const { content: base64, mimeType } = payload;
  const normalized = mimeType.toLowerCase().trim();

  if (base64.length > MAX_BASE64_CHARS) {
    return json(413, { error: 'File too large' });
  }

  try {
    // Decode base64 to binary
    const binaryStr = atob(base64);
    const bytes = new Uint8Array(binaryStr.length);
    for (let i = 0; i < binaryStr.length; i += 1) {
      bytes[i] = binaryStr.charCodeAt(i);
    }
    if (normalized === 'application/pdf') {
      // Server-side PDF extraction using pdf-parse compatible approach via fetch to a text extractor
      // For Cloudflare Workers, we use a simple text extraction heuristic
      const textDecoder = new TextDecoder('utf-8', { fatal: false });
      const rawText = textDecoder.decode(bytes);
      // Extract readable text runs from the PDF binary (naive extraction for fallback)
      const textRuns = rawText.match(/\(([^)]{2,})\)/g) ?? [];
      const text = textRuns
        .map((run) => run.slice(1, -1))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      return json(200, { text });
    }

    if (
      normalized === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ) {
      const text = extractDocxText(bytes);
      return json(200, { text });
    }

    return json(400, { error: `Unsupported mimeType: ${mimeType}` });
  } catch (err) {
    console.error('[parse] error:', err);
    return json(500, { error: 'File could not be parsed' });
  }
}

export async function handleProxyRequest(
  request: Request,
  env: ProxyEnv,
  ctx?: ExecutionContext,
): Promise<Response> {
  const completionStartedAt = Date.now();
  const url = new URL(request.url);

  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: withCors(),
    });
  }

  if (url.pathname.startsWith('/v1/diag/')) {
    return handleDiagnostic(request, env, url);
  }

  if (request.method !== 'POST') {
    return json(405, { error: 'Method not allowed' });
  }

  if (
    url.pathname !== '/v1/complete'
    && url.pathname !== '/chat/completions'
    && url.pathname !== '/v1/scrape'
    && url.pathname !== '/v1/parse'
    && url.pathname !== '/v1/source/verify'
  ) {
    return json(404, { error: 'Not found' });
  }

  if (url.pathname === '/v1/source/verify') {
    const sourceAccess = await authenticateUtilityRequest(request, env);
    if (sourceAccess instanceof Response) {
      return sourceAccess;
    }

    const sourcePayload = await readSourceVerifyPayload(request);
    if (!sourcePayload.ok) {
      logSourceVerifyRejection({
        context: sourceAccess,
        status: sourcePayload.response.status,
        durationMs: Date.now() - completionStartedAt,
        errorKind: sourcePayload.errorKind,
      });
      return sourcePayload.response;
    }

    const sourceVerifyRequest = sourcePayload.request;
    const sourceThrottle = await throttleSourceUtilityRequest(sourceAccess, env);
    if (sourceThrottle) {
      logSourceVerifyRejection({
        context: sourceAccess,
        request: sourceVerifyRequest,
        status: sourceThrottle.status,
        durationMs: Date.now() - completionStartedAt,
        errorKind: 'throttled',
      });
      return sourceThrottle;
    }

    try {
      logSourceVerifyStarted({
        context: sourceAccess,
        request: sourceVerifyRequest,
        durationMs: Date.now() - completionStartedAt,
      });
      const response = await verifySourceUrls(sourceVerifyRequest);
      logSourceVerifyUsage({
        context: sourceAccess,
        request: sourceVerifyRequest,
        response,
        status: 200,
        durationMs: Date.now() - completionStartedAt,
      });
      return json(200, response);
    } catch (error) {
      logSourceUtilityError({
        event: 'source_verify_error',
        context: sourceAccess,
        status: 500,
        durationMs: Date.now() - completionStartedAt,
        error,
      });
      return json(500, { error: 'Source verification failed' });
    }
  }

  if (url.pathname === '/v1/scrape') {
    const scrapeAccess = await authenticateUtilityRequest(request, env);
    if (scrapeAccess instanceof Response) {
      return scrapeAccess;
    }

    const scrapeThrottle = await throttleSourceUtilityRequest(scrapeAccess, env);
    if (scrapeThrottle) {
      logSourceScrapeRejection({
        context: scrapeAccess,
        status: scrapeThrottle.status,
        durationMs: Date.now() - completionStartedAt,
        errorKind: 'throttled',
      });
      return scrapeThrottle;
    }

    return handleScrape(request, scrapeAccess, completionStartedAt);
  }

  const access = await enforceRequestAccess(request, env);
  if (access instanceof Response) {
    return access;
  }
  const context = access;

  if (url.pathname === '/v1/parse') {
    const response = await handleParse(request);
    if (response.ok) {
      await recordRequestUsage(context, env);
    }
    return response;
  }

  const { authType, byokKey, deviceId, requestId } = context;

  const bodyText = await request.text();
  if (!bodyText.trim()) {
    return json(400, { error: 'Missing request body' });
  }

  if (bodyText.length > MAX_BODY_CHARS) {
    logCompletionRejection({
      stage: 'unknown',
      authType,
      requestId,
      status: 413,
      error: 'Request body too large',
      bodyChars: bodyText.length,
      durationMs: Date.now() - completionStartedAt,
    });
    return json(413, { error: 'Request body too large' });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return json(400, { error: 'Body must be valid JSON' });
  }

  const payload = normalizePayload(parsed);
  if (!payload) {
    return json(400, { error: 'Malformed payload' });
  }

  if (env.PROXY_DISABLE_STREAMING === 'true' && payload.stream) {
    return json(503, { error: 'Streaming is temporarily disabled' });
  }

  if (
    env.PROXY_DISABLE_RESEARCH === 'true'
    && isResearchRequest(payload)
  ) {
    return json(503, { error: 'Research stage is temporarily disabled' });
  }

  const now = Date.now();
  const bodyHash = hashBody(bodyText);

  // the gate-ordering correction (restored replay-before-routing): beginRequest runs
  // BEFORE resolveProviderRoute. beginRequest's replay kinds (slot-busy,
  // conflict, in-progress, cached) and its quota-exceeded verdict have ZERO
  // dependence on provider routing and must short-circuit with the SAME
  // response regardless of whether routing would succeed on THIS attempt —
  // this is what the earlier code did (routing resolved after slot +
  // idempotency, before quota) and what the attempt-accounting contract requires ("only
  // requests that reach transport.* upstream work count",
  // The branch briefly hoisted routing above
  // beginRequest entirely, which broke a retry's byte-compatible replay
  // verdict whenever routing happened to fail on the retry (BYOK key
  // dropped, env secret transiently unset) — see the routing-failure correction.
  //
  // Routing now resolves ONLY in the 'ok' branch below. A routing throw
  // there finalizes via the 'not-attempted' outcome , which atomically
  // refunds the quota charge beginRequest just made, deletes the
  // idempotency claim, and releases the slot — so a corrected retry of the
  // same requestId runs fresh rather than replaying a stale verdict, and no
  // attempt is ever recorded for a request that never reached upstream.
  let gate: BeginRequestResult;
  try {
    gate = await beginRequest(
      deviceId,
      {
        authType,
        ip: context.clientIp,
        adminBypass: Boolean(context.adminBypass),
        requestId,
        bodyHash,
        now,
      },
      env.DEVICE_GUARD,
    );
  } catch (error) {
    console.error({
      event: 'attempt_accounting_error',
      authType,
      requestId,
      ...summarizeCompletionError(error),
    });
    return json(500, { error: 'Rate limit accounting failed' });
  }

  switch (gate.kind) {
    case 'slot-busy':
      return json(429, {
        error: 'Only one concurrent generation is allowed per device',
      });
    case 'replay-conflict':
      return json(409, { error: 'Idempotency key conflict for different payload' });
    case 'replay-in-progress':
      return json(202, { status: 'in_progress' });
    case 'replay-cached':
      return json(200, gate.response);
    case 'quota-exceeded':
      return json(
        429,
        { error: 'Rate limited', details: gate.reason },
        gate.retryAfterSeconds ? { 'Retry-After': String(gate.retryAfterSeconds) } : undefined,
      );
    case 'ok':
      break;
  }

  // resolveProviderRoute is the sole local-throw surface between here and
  // the first transport.* call — it throws with ZERO upstream work for a
  // BYOK request without X-BYOK-Key or a proxy-auth provider whose env key
  // is unset. beginRequest already committed above , so a throw here
  // must finalize as 'not-attempted' rather than leave the guard wedged.
  let providerRoute: ProviderRoute;
  try {
    providerRoute = resolveProviderRoute(payload.providerId, authType, byokKey, env);
  } catch (error) {
    await finalizeCompleteRequestResilient(
      deviceId,
      {
        adminBypass: Boolean(context.adminBypass),
        requestId,
        outcome: 'not-attempted',
        authType,
        ip: context.clientIp,
        now,
      },
      env,
      { outcome: 'not-attempted', requestId },
    );
    const summary = logCompletionError({
      error,
      payload,
      authType,
      requestId,
      bodyChars: bodyText.length,
      durationMs: Date.now() - completionStartedAt,
      env,
      ctx,
    });
    return json(500, completionErrorPayload(summary, Boolean(context.adminBypass), requestId));
  }

  let streamingResponse = false;

  // One outcome marker per request: a completion may only be finalized success
  // OR failure, never both. Guards the non-streaming success->post-success-throw
  // path (where the catch would otherwise also fire) and the streaming path's
  // multiple exit points. completeRequestOnce also finalizes the DeviceGuardDO
  // side (idempotency entry + concurrency slot) in the SAME call — replacing the
  // earlier code's separate leaveActiveRequest/idempotencyStore.set/cleanupStream
  // call sites, which are no longer needed: DeviceGuardDO's completeRequest is
  // itself idempotent, so a redundant call here is a safe no-op.
  //
  // the request-finalization correction: the guard is set BEFORE the finalize RPC resolves
  // (so the non-streaming success->catch path's redundant call is still a
  // no-op), but the RPC leg itself goes through finalizeCompleteRequestResilient
  // so a rejection can never propagate into the caller — an already-decided
  // 200/streaming response must never be corrupted into a 500 by a lost finalize.
  let attemptOutcomeMarked = false;
  const completeRequestOnce = async (outcome: AttemptOutcome, response?: ProxyCompletionResponse): Promise<void> => {
    if (attemptOutcomeMarked) {
      return;
    }
    attemptOutcomeMarked = true;
    logCompletionAttempt(context, outcome);
    await finalizeCompleteRequestResilient(
      deviceId,
      { adminBypass: Boolean(context.adminBypass), requestId, response },
      env,
      { outcome, requestId },
    );
  };

  try {
    // beginRequest ran before routing — a routing failure is handled
    // above via the 'not-attempted' finalize and never reaches this point.
    const transport = selectTransport(env);
    const transportReq = toTransportRequest(payload, providerRoute);

    let responsePayload: ProxyCompletionResponse;
    let responseMetadata: Pick<
      TransportResult,
      'usage' | 'finishReason' | 'sources' | 'search' | 'stepCount' | 'toolCallCount'
    >;

    if (payload.structured && transport.generateStructured) {
      // Structured output — use generateObject() via transport. The
      // generation-time schema variant is deliberately stricter than the
      // saved-course schema: sections must be KNOWN types only (no
      // UnknownSectionSchema arm) and meta.estimatedHours self-heals via
      // `.catch(1)` — the worker MUST match the schema the mobile generate
      // stage re-validates against (see lib/ai/stages/generate.ts).
      const result = await transport.generateStructured(transportReq, GenerationCourseSchemaSchema);
      responseMetadata = result;
      responsePayload = {
        content: result.content,
        usage: result.usage,
        finishReason: result.finishReason,
        sources: result.sources,
      };
    } else if (payload.stream) {
      // Streaming — convert transport stream to SSE format.
      // Keep the idempotency claim in-progress and the concurrency slot held
      // until the stream finishes, so concurrent requests still see the
      // in-progress/busy gate kinds. The attempt was already counted up
      // front by beginRequest — no eager record here; only the outcome is
      // finalized when the stream ends.

      const stream = transport.stream(transportReq);
      const encoder = new TextEncoder();

      const readableStream = new ReadableStream({
        async pull(controller) {
          try {
            const { value, done } = await stream.next();
            if (done) {
              await completeRequestOnce('success');
              controller.close();
              return;
            }
            const sseData = `data: ${JSON.stringify({
              done: value.done,
              delta: value.delta,
              ...(value.usage ? { usage: value.usage } : {}),
              ...(value.finishReason ? { finishReason: value.finishReason } : {}),
            })}\n\n`;
            controller.enqueue(encoder.encode(sseData));
            if (value.done) {
              if (value.usage) {
                logCompletionUsage({
                  payload,
                  result: {
                    usage: value.usage,
                    finishReason: value.finishReason,
                    search: value.search,
                    stepCount: value.stepCount,
                    toolCallCount: value.toolCallCount,
                  },
                  authType,
                  requestId,
                  status: 200,
                  bodyChars: bodyText.length,
                  durationMs: Date.now() - completionStartedAt,
                });
              }
              await completeRequestOnce('success');
              controller.close();
            }
          } catch (err) {
            await completeRequestOnce('failure');
            controller.error(err);
          }
        },
        async cancel() {
          await completeRequestOnce('failure');
        },
      });

      // The stream manages its own finalization via completeRequestOnce().
      // Signal the finally block to skip the non-streaming safety net below.
      streamingResponse = true;
      return new Response(readableStream, {
        status: 200,
        headers: withCors({
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        }),
      });
    } else {
      // Standard completion
      const result = await transport.complete(transportReq);
      responseMetadata = result;
      responsePayload = {
        content: result.content,
        usage: result.usage,
        finishReason: result.finishReason,
        sources: result.sources,
      };
    }

    // Attempt already counted up front by beginRequest; mark success and cache
    // the response for idempotent replay. Marked BEFORE the post-success
    // logging so that if it throws, the catch's failure-mark is a no-op
    // (single outcome, completeRequestOnce's own guard).
    await completeRequestOnce('success', responsePayload);
    logCompletionUsage({
      payload,
      result: responseMetadata,
      authType,
      requestId,
      status: 200,
      bodyChars: bodyText.length,
      durationMs: Date.now() - completionStartedAt,
    });

    return json(200, responsePayload);
  } catch (error) {
    // The attempt was counted up front (beginRequest); mark it a failure so
    // the failed-but-expensive call is no longer free/invisible to
    // accounting. No-op if the success path already marked it (post-success
    // throw).
    await completeRequestOnce('failure');

    const summary = logCompletionError({
      error,
      payload,
      authType,
      requestId,
      bodyChars: bodyText.length,
      durationMs: Date.now() - completionStartedAt,
      env,
      ctx,
    });
    return json(500, completionErrorPayload(summary, Boolean(context.adminBypass), requestId));
  } finally {
    // Defensive safety net for the non-streaming path: completeRequestOnce is
    // idempotent, so if the success/catch paths above already finalized this
    // request, this is a no-op. Streaming's real finalization happens later,
    // inside the ReadableStream callbacks (streamingResponse guards it here).
    if (!streamingResponse) {
      await completeRequestOnce('failure');
    }
  }
}
