import { HEADER_VALUE_MAX_CHARS, boundErrorMessage, sanitizeJsonSnippet } from '../redaction.js';
import { classifyCompletionFailure, type FailureKind } from '../completion-failure.js';
import { captureCompletionError } from '../sentry.js';
import type {
  AuthType,
  ExecutionContext,
  GenerationOperationContext,
  ProxyCompletionRequest,
  ProxyEnv,
} from '../types.js';
import { inferStage } from './logging.js';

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
  /** RetryError only: one-level bounded summary; retained telemetry omits its message content. */
  lastError?: CompletionErrorSummary;
  /** NoObjectGeneratedError only: length of the raw failed model output, never its content. */
  textChars?: number;
}

type ContentSafeCompletionErrorFields = Pick<
  CompletionErrorSummary,
  | 'failureKind'
  | 'errorName'
  | 'statusCode'
  | 'code'
  | 'type'
  | 'isRetryable'
  | 'upstreamUrlHost'
  | 'upstreamUrlPath'
  | 'upstreamResponseHeaders'
  | 'responseBodySnippet'
  | 'retryAttempts'
  | 'textChars'
>;

type CompletionErrorLogFields = ContentSafeCompletionErrorFields & {
  lastError?: ContentSafeCompletionErrorFields;
};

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

export function summarizeCompletionError(error: unknown): CompletionErrorSummary {
  return buildCompletionErrorSummary(error, true);
}

/**
 * Build the bounded completion summary used by client/admin error construction.
 * `errorMessage` remains available for that compatibility contract, but retained
 * telemetry projects it out explicitly below because bounding does not make raw
 * provider content safe to store. `allowDrillDown` gates the one-level RetryError
 * `.lastError` recursion so the in-memory summary itself remains bounded.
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
  // unbounded — a count of attempts plus a one-level bounded lastError. The log
  // projection below removes its content-bearing errorMessage before retention.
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

function contentSafeCompletionErrorFields(
  summary: CompletionErrorSummary,
): ContentSafeCompletionErrorFields {
  return {
    failureKind: summary.failureKind,
    errorName: summary.errorName,
    statusCode: summary.statusCode,
    code: summary.code,
    type: summary.type,
    isRetryable: summary.isRetryable,
    upstreamUrlHost: summary.upstreamUrlHost,
    upstreamUrlPath: summary.upstreamUrlPath,
    upstreamResponseHeaders: summary.upstreamResponseHeaders,
    responseBodySnippet: summary.responseBodySnippet,
    retryAttempts: summary.retryAttempts,
    textChars: summary.textChars,
  };
}

function completionErrorLogFields(summary: CompletionErrorSummary): CompletionErrorLogFields {
  const fields = contentSafeCompletionErrorFields(summary);
  return summary.lastError
    ? { ...fields, lastError: contentSafeCompletionErrorFields(summary.lastError) }
    : fields;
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

export function completionErrorPayload(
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
 * through an explicit content-safe allowlist, and return the complete bounded
 * completion error summary used to build the client response.
 * Shared by the pre-attempt provider-routing guard (the attempt-accounting contract) and the
 * main upstream-failure catch so the two failure paths cannot drift in either the
 * log shape or the classifier they feed into `completionErrorPayload`.
 */
export function logCompletionError(options: {
  error: unknown;
  payload: ProxyCompletionRequest;
  authType: AuthType;
  requestId: string | undefined;
  operation?: GenerationOperationContext;
  bodyChars: number;
  durationMs: number;
  env: ProxyEnv;
  ctx?: ExecutionContext;
}): CompletionErrorSummary {
  const summary = summarizeCompletionError(options.error);
  const stage = inferStage(options.payload) ?? 'unknown';
  const operation = options.operation;
  const schemaFailureCategory = summary.failureKind === 'schema-validation'
    || summary.failureKind === 'sdk-no-object-generated'
    ? summary.failureKind
    : undefined;
  console.error({
    event: 'completion_error',
    stage,
    providerId: options.payload.providerId,
    modelId: options.payload.modelId,
    authType: options.authType,
    requestId: options.requestId,
    structured: Boolean(options.payload.structured || options.payload.structuredOutput),
    ...((options.payload.structured || options.payload.structuredOutput)
      ? {
          structuredOutputKind: options.payload.structuredOutput?.kind ?? 'course',
          structuredOutputVersion: options.payload.structuredOutput?.version ?? 1,
        }
      : {}),
    stream: Boolean(options.payload.stream),
    toolsRequested: options.payload.request.tools ?? [],
    maxTokens: options.payload.request.maxTokens,
    bodyChars: options.bodyChars,
    durationMs: options.durationMs,
    schemaFailureCategory,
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
    ...completionErrorLogFields(summary),
  });
  // Deliver the same bounded summary to Sentry, whose event builder applies its
  // own explicit content-safe allowlist. No-op when SENTRY_DSN is unset.
  captureCompletionError({
    env: options.env,
    ctx: options.ctx,
    summary,
    meta: {
      requestId: options.requestId,
      stage,
      providerId: options.payload.providerId,
      modelId: options.payload.modelId,
      structuredOutputKind: options.payload.structuredOutput?.kind
        ?? (options.payload.structured ? 'course' : undefined),
      structuredOutputVersion: options.payload.structuredOutput?.version
        ?? (options.payload.structured ? 1 : undefined),
      ...(operation ? { operation } : {}),
    },
  });
  return summary;
}
