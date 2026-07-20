/**
 * Zero-dependency Sentry delivery for completion failures.
 *
 * The worker already builds a `CompletionErrorSummary` for every failed
 * /v1/complete, but not every field on it carries the same safety guarantee:
 * `errorMessage` (and a nested RetryError's `lastError.errorMessage`) is only
 * length-bounded, never content-redacted, and AI-SDK errors commonly build that
 * message from the parsed upstream body. This module therefore does NOT forward
 * the summary verbatim — `buildCompletionErrorEvent` sends an explicit allowlist
 * of the fields that ARE safe (classification fields plus the content-redacted
 * `responseBodySnippet`), tagged with the same requestId so a single id joins the
 * mobile event, the worker event, and the Cloudflare Workers Logs line. The log
 * path applies a sibling explicit allowlist and also excludes `errorMessage`.
 *
 * We hand-roll the envelope rather than depend on `@sentry/cloudflare`:
 * the SDK requires the `nodejs_compat` flag and
 * auto-instruments requests whose headers carry BYOK keys / device ids, which
 * would be a new PII-capture surface. Here nothing but the allowlisted summary
 * fields and a fixed tag set is ever sent.
 */

import type { CompletionErrorSummary } from './handler.js';
import type {
  ExecutionContext,
  GenerationOperationContext,
  ProxyEnv,
} from './types.js';

/** Request-scoped context for a completion failure (not carried by the summary). */
export interface SentryEventMeta {
  requestId?: string;
  stage: string;
  providerId: string;
  modelId: string;
  structuredOutputKind?: string;
  structuredOutputVersion?: number;
  operation?: GenerationOperationContext;
}

export interface SentryEvent {
  event_id: string;
  timestamp: number;
  platform: string;
  level: 'error';
  logger: string;
  message: string;
  tags: Record<string, string>;
  contexts: {
    completion_error: Record<string, unknown>;
    generation_operation?: Record<string, unknown>;
  };
}

interface ParsedDsn {
  endpoint: string;
  publicKey: string;
}

/** Sentry tag values are capped so a hostile/oversized value can't blow the event's payload limit. */
const TAG_VALUE_MAX_CHARS = 64;

function capTagValue(value: string): string {
  return value.slice(0, TAG_VALUE_MAX_CHARS);
}

/**
 * Parse a Sentry DSN into its envelope endpoint and public key. Returns null for
 * anything malformed or missing a public key / project id so callers can no-op.
 */
export function parseSentryDsn(dsn: string): ParsedDsn | null {
  let url: URL;
  try {
    url = new URL(dsn);
  } catch {
    return null;
  }

  const publicKey = url.username;
  const segments = url.pathname.split('/').filter(Boolean);
  const projectId = segments.pop();
  if (!publicKey || !projectId) {
    return null;
  }

  const prefix = segments.length > 0 ? `/${segments.join('/')}` : '';
  return {
    endpoint: `${url.protocol}//${url.host}${prefix}/api/${projectId}/envelope/`,
    publicKey,
  };
}

/**
 * Build a Sentry event from a completion-error summary. `upstream_host` and
 * `upstream_status` are surfaced as searchable tags, and all tag values are
 * capped at 64 chars — they are the fields that make the recurring full-tier
 * `sdk-api-call-error` diagnosable without risking an oversized tag silently
 * dropping the event.
 *
 * `contexts.completion_error` is an EXPLICIT allowlist, not `{ ...summary }`:
 * `summary.errorMessage` (and a nested RetryError's `lastError.errorMessage`) is
 * only length-bounded (`boundErrorMessage`, 300 chars) — unlike `responseBodySnippet`,
 * it is never content-redacted, and AI-SDK errors commonly build `.message` from the
 * parsed upstream body. An explicit field list (rather than spread-minus-delete) means
 * a future field added to `CompletionErrorSummary` cannot silently start flowing here.
 */
export function buildCompletionErrorEvent(
  summary: CompletionErrorSummary,
  meta: SentryEventMeta,
): SentryEvent {
  const tags: Record<string, string> = {
    source: capTagValue('worker'),
    failure_kind: capTagValue(summary.failureKind),
    stage: capTagValue(meta.stage),
    provider_id: capTagValue(meta.providerId),
    model_id: capTagValue(meta.modelId),
  };
  if (meta.requestId) {
    tags.request_id = capTagValue(meta.requestId);
  }
  if (meta.structuredOutputKind) {
    tags.structured_output_kind = capTagValue(meta.structuredOutputKind);
  }
  if (meta.structuredOutputVersion !== undefined) {
    tags.structured_output_version = capTagValue(String(meta.structuredOutputVersion));
  }
  if (summary.upstreamUrlHost) {
    tags.upstream_host = capTagValue(summary.upstreamUrlHost);
  }
  if (
    summary.failureKind === 'schema-validation'
    || summary.failureKind === 'sdk-no-object-generated'
  ) {
    tags.schema_failure_category = capTagValue(summary.failureKind);
  }
  if (typeof summary.statusCode === 'number') {
    tags.upstream_status = String(summary.statusCode);
  }

  const operation = meta.operation;
  if (operation) {
    tags.generation_id = capTagValue(operation.generationId);
    tags.operation_phase = capTagValue(operation.phase);
    tags.operation_ordinal = capTagValue(String(
      operation.phase === 'planning'
        ? operation.planningOrdinal
        : operation.milestoneOrdinal,
    ));
    tags.operation_attempt = capTagValue(String(operation.attempt));
    if (operation.phase === 'milestone') {
      tags.milestone_id = capTagValue(operation.milestoneId);
    }
  }

  return {
    event_id: crypto.randomUUID().replace(/-/g, ''),
    timestamp: Date.now() / 1000,
    platform: 'node',
    level: 'error',
    logger: 'worker.completion',
    message: `Worker completion failure: ${meta.stage} - ${summary.failureKind}`,
    tags,
    contexts: {
      completion_error: {
        failureKind: summary.failureKind,
        errorName: summary.errorName,
        statusCode: summary.statusCode,
        code: summary.code,
        type: summary.type,
        isRetryable: summary.isRetryable,
        upstreamUrlHost: summary.upstreamUrlHost,
        responseBodySnippet: summary.responseBodySnippet,
      },
      ...(operation
        ? {
            generation_operation: operation.phase === 'planning'
              ? {
                  phase: 'planning',
                  generationId: operation.generationId,
                  requestId: operation.requestId,
                  ordinal: operation.planningOrdinal,
                  attempt: operation.attempt,
                }
              : {
                  phase: 'milestone',
                  generationId: operation.generationId,
                  requestId: operation.requestId,
                  milestoneId: operation.milestoneId,
                  ordinal: operation.milestoneOrdinal,
                  attempt: operation.attempt,
                },
          }
        : {}),
    },
  };
}

/**
 * POST a single Sentry envelope. Best-effort: any parse or network failure is
 * swallowed so telemetry delivery can never surface into the request path.
 */
export async function sendSentryEvent(dsn: string, event: SentryEvent): Promise<void> {
  const parsed = parseSentryDsn(dsn);
  if (!parsed) {
    return;
  }

  const envelopeHeader = JSON.stringify({
    event_id: event.event_id,
    sent_at: new Date().toISOString(),
  });
  const itemHeader = JSON.stringify({ type: 'event' });
  const body = `${envelopeHeader}\n${itemHeader}\n${JSON.stringify(event)}`;

  try {
    await fetch(parsed.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-sentry-envelope',
        'X-Sentry-Auth': `Sentry sentry_version=7, sentry_key=${parsed.publicKey}, sentry_client=studyforge-worker/1.0`,
      },
      body,
    });
  } catch {
    // Best-effort telemetry — never let a delivery failure affect the response.
  }
}

/**
 * Emit a completion failure to Sentry when `SENTRY_DSN` is configured; otherwise
 * no-op. Delivery is fire-and-forget via `ctx.waitUntil` when a ctx is available,
 * so it never adds foreground latency to the failure response.
 */
export function captureCompletionError(options: {
  env: ProxyEnv;
  ctx?: ExecutionContext;
  summary: CompletionErrorSummary;
  meta: SentryEventMeta;
}): void {
  const dsn = options.env.SENTRY_DSN;
  if (!dsn) {
    return;
  }

  const delivery = sendSentryEvent(dsn, buildCompletionErrorEvent(options.summary, options.meta));
  if (options.ctx) {
    options.ctx.waitUntil(delivery);
  } else {
    void delivery;
  }
}
