import { HEADER_VALUE_MAX_CHARS, boundErrorMessage, sanitizeJsonSnippet } from '../redaction.js';
import {
  classifyCompletionFailure,
  readCompletionFinishReason,
  type FailureKind,
} from '../completion-failure.js';
import { captureCompletionError } from '../sentry.js';
import type {
  AuthType,
  ExecutionContext,
  GenerationOperationContext,
  ProxyCompletionRequest,
  ProxyEnv,
} from '../types.js';
import { inferStage, quantitativeCompletionMetadata } from './logging.js';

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
  /** RetryError only: one-level bounded summary with an exact-secret-scrubbed message. */
  lastError?: CompletionErrorSummary;
  /** NoObjectGeneratedError only: length of the raw failed model output, never its content. */
  textChars?: number;
  finishReason?: string;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
}

type CompletionErrorTelemetryFields = Pick<
  CompletionErrorSummary,
  | 'failureKind'
  | 'errorName'
  | 'errorMessage'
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

type CompletionErrorLogFields = CompletionErrorTelemetryFields & {
  lastError?: CompletionErrorTelemetryFields;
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

function readUsageFields(...records: Array<Record<string, unknown> | undefined>): {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
} {
  for (const record of records) {
    const usage = recordField(record, 'usage') ?? recordField(record, 'totalUsage');
    if (!usage) continue;
    const outputDetails = recordField(usage, 'outputTokenDetails');
    return {
      inputTokens: numberField(usage, 'inputTokens'),
      outputTokens: numberField(usage, 'outputTokens'),
      reasoningTokens: numberField(usage, 'reasoningTokens')
        ?? numberField(outputDetails, 'reasoningTokens'),
    };
  }
  return {};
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
 * `errorMessage` remains available for client/admin compatibility and bounded
 * operator telemetry. `logCompletionError` exact-secret-scrubs it before either
 * retained destination. `allowDrillDown` gates the one-level RetryError
 * `.lastError` recursion so the summary remains bounded.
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
    finishReason: readCompletionFinishReason(error),
    ...readUsageFields(record, cause),
  };

  // NoObjectGeneratedError.text is raw model output derived from source material:
  // record its LENGTH only, never any content (not even redacted content).
  if (
    (failureKind === 'sdk-no-object-generated' || failureKind === 'output-length-exhaustion')
    && typeof record?.text === 'string'
  ) {
    summary.textChars = record.text.length;
  }

  // RetryError: surface the actionable nested detail without becoming opaque or
  // unbounded — a count of attempts plus a one-level bounded lastError. Exact
  // configured credentials are scrubbed before the message is retained.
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

function completionErrorTelemetryFields(
  summary: CompletionErrorSummary,
): CompletionErrorTelemetryFields {
  return {
    failureKind: summary.failureKind,
    errorName: summary.errorName,
    errorMessage: summary.errorMessage,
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
  const fields = completionErrorTelemetryFields(summary);
  return summary.lastError
    ? { ...fields, lastError: completionErrorTelemetryFields(summary.lastError) }
    : fields;
}

function scrubExactSecrets(value: string, secrets: string[]): string {
  let scrubbed = value;
  for (const secret of [...new Set(secrets.filter(Boolean))].sort(
    (left, right) => right.length - left.length,
  )) {
    scrubbed = scrubbed.split(secret).join('[redacted]');
  }
  return scrubbed;
}

function scrubSummarySecrets(
  summary: CompletionErrorSummary,
  secrets: string[],
): CompletionErrorSummary {
  const scrubOptional = (value: string | undefined): string | undefined =>
    value ? scrubExactSecrets(value, secrets) : undefined;
  return {
    ...summary,
    errorName: scrubExactSecrets(summary.errorName, secrets),
    errorMessage: scrubExactSecrets(summary.errorMessage, secrets),
    code: scrubOptional(summary.code),
    type: scrubOptional(summary.type),
    upstreamUrlHost: scrubOptional(summary.upstreamUrlHost),
    upstreamUrlPath: scrubOptional(summary.upstreamUrlPath),
    responseBodySnippet: scrubOptional(summary.responseBodySnippet),
    upstreamResponseHeaders: summary.upstreamResponseHeaders
      ? Object.fromEntries(
          Object.entries(summary.upstreamResponseHeaders).map(([key, value]) => [
            key,
            scrubExactSecrets(value, secrets),
          ]),
        )
      : undefined,
    lastError: summary.lastError
      ? scrubSummarySecrets(summary.lastError, secrets)
      : undefined,
  };
}

function scrubOperationSecrets(
  operation: GenerationOperationContext,
  secrets: string[],
): GenerationOperationContext {
  const scrub = (value: string): string => scrubExactSecrets(value, secrets);
  if (operation.phase === 'planning') {
    return {
      ...operation,
      generationId: scrub(operation.generationId),
      requestId: scrub(operation.requestId),
      ...(operation.courseId ? { courseId: scrub(operation.courseId) } : {}),
    };
  }
  return {
    ...operation,
    generationId: scrub(operation.generationId),
    requestId: scrub(operation.requestId),
    manifestHash: scrub(operation.manifestHash),
    milestoneId: scrub(operation.milestoneId),
    ...(operation.courseId ? { courseId: scrub(operation.courseId) } : {}),
  };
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
 * through an explicit bounded, credential-scrubbed allowlist, and return the
 * complete bounded error summary used to build the client response.
 * Shared by the pre-attempt provider-routing guard and the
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
  secrets?: string[];
}): CompletionErrorSummary {
  const summary = scrubSummarySecrets(
    summarizeCompletionError(options.error),
    options.secrets ?? [],
  );
  const secrets = options.secrets ?? [];
  const scrub = (value: string): string => scrubExactSecrets(value, secrets);
  const stage = scrub(inferStage(options.payload) ?? 'unknown');
  const providerId = scrub(options.payload.providerId);
  const modelId = scrub(options.payload.modelId);
  const requestId = options.requestId ? scrub(options.requestId) : undefined;
  const operation = options.operation
    ? scrubOperationSecrets(options.operation, secrets)
    : undefined;
  const schemaFailureCategory = summary.failureKind === 'schema-validation'
    || summary.failureKind === 'sdk-no-object-generated'
    || summary.failureKind === 'output-length-exhaustion'
    ? summary.failureKind
    : undefined;
  const quantitative = quantitativeCompletionMetadata({
    payload: options.payload,
    operation,
    usage: {
      inputTokens: summary.inputTokens,
      outputTokens: summary.outputTokens,
      reasoningTokens: summary.reasoningTokens,
    },
    finishReason: summary.finishReason,
  });
  console.error({
    event: 'completion_error',
    ...quantitative,
    providerId,
    modelId,
    authType: options.authType,
    requestId,
    stream: Boolean(options.payload.stream),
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
    failureKind: summary.failureKind,
    errorName: summary.errorName,
    statusCode: summary.statusCode,
    code: summary.code,
    type: summary.type,
    isRetryable: summary.isRetryable,
    retryAttempts: summary.retryAttempts,
    textChars: summary.textChars,
  });
  // Deliver the same bounded, credential-scrubbed summary to Sentry, whose event
  // builder applies its own explicit allowlist. No-op when SENTRY_DSN is unset.
  captureCompletionError({
    env: options.env,
    ctx: options.ctx,
    summary,
    meta: {
      requestId,
      stage,
      providerId,
      modelId,
      structuredOutputKind: options.payload.structuredOutput?.kind
        ?? (options.payload.structured ? 'course' : undefined),
      structuredOutputVersion: options.payload.structuredOutput?.version
        ?? (options.payload.structured ? 1 : undefined),
      quantitative,
      ...(operation ? { operation } : {}),
    },
  });
  return summary;
}
