import { sanitizeJsonSnippet } from '../redaction.js';

/**
 * Structured error for non-2xx upstream responses in the fallback FetchTransport.
 *
 * The message is ALWAYS the fixed, non-secret string `'Upstream provider request
 * failed'` — raw upstream response text is NEVER embedded in `Error.message`.
 * The normal telemetry path uses the redacted, bounded `responseBodySnippet`.
 * `debugResponseBody` retains the complete body in memory for the
 * credential-scrubbed Workers Logs debug capture and must never be spread into
 * the bounded completion summary.
 */
export class UpstreamHttpError extends Error {
  readonly status: number;
  readonly responseBodySnippet: string;
  readonly debugResponseBody: string;
  readonly provider?: string;

  constructor(status: number, rawResponseBody: string, provider?: string, apiKey?: string) {
    super('Upstream provider request failed');
    this.name = 'UpstreamHttpError';
    this.status = status;
    // Scrub the request's own API key from the raw body for parity with the
    // synthetic-search path (defence in depth: structural redaction already
    // strips string values, but the scrub guards against future passthrough).
    this.responseBodySnippet = sanitizeJsonSnippet(rawResponseBody, {
      secretsToScrub: apiKey ? [apiKey] : [],
    });
    this.debugResponseBody = rawResponseBody;
    this.provider = provider;
  }
}

/**
 * Raised when a structured-generation response body cannot be parsed as JSON
 * (the malformed-model-output failure mode that sits alongside the schema.parse
 * ZodError). The message is a FIXED, non-secret string — the raw model output is
 * never embedded. Named so `classifyCompletionFailure` buckets it as
 * `schema-validation`, consistent with the adjacent ZodError path.
 */
export class StructuredResponseParseError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'StructuredResponseParseError';
  }
}
