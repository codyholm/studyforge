/**
 * Shared error-body redaction utilities.
 *
 * Previously this logic existed as two byte-identical copies:
 *   - handler.ts:  SAFE_ERROR_BODY_KEYS + redactErrorBodyValue + sanitizeErrorBodySnippet
 *   - search/synthetic.ts:  SAFE_RESPONSE_SNIPPET_KEYS + redactResponseValue + sanitizeResponseSnippet
 * Both now import from here so redaction behaviour has a single source of truth and
 * every magic number is a named constant. `sanitizeJsonSnippet` supports the
 * synthetic-search API-key scrub via the optional `secretsToScrub` parameter.
 */

/** Maximum object nesting depth retained before a subtree is redacted wholesale. */
export const REDACTION_MAX_DEPTH = 2;
/** Maximum number of object entries inspected per level. */
export const REDACTION_MAX_KEYS = 20;
/** Maximum length of a sanitized JSON snippet returned for logging/diagnostics. */
export const ERROR_SNIPPET_MAX_CHARS = 1_000;
/** Maximum length of a bounded error message before truncation. */
export const ERROR_MESSAGE_MAX_CHARS = 300;
/** Maximum length of an allowlisted upstream response header value. */
export const HEADER_VALUE_MAX_CHARS = 500;

/** Placeholder substituted for every redacted value. */
export const REDACTED_VALUE = '[redacted]';
/** Placeholder substituted for scrubbed secret substrings before parsing. */
export const REDACTED_SECRET = '[REDACTED]';
/** Suffix appended to a message truncated by {@link boundErrorMessage}. */
export const TRUNCATION_SUFFIX = '…[truncated]';

/**
 * Allowlist of object keys whose (redacted) values are retained in a snippet.
 * Every other key is dropped entirely. This is the shared set that both
 * handler.ts and search/synthetic.ts previously duplicated verbatim.
 */
export const SAFE_ERROR_BODY_KEYS = new Set([
  'code',
  'detail',
  'details',
  'error',
  'errors',
  'message',
  'name',
  'reason',
  'status',
  'statusCode',
  'status_code',
  'type',
]);

/**
 * Recursively redact a parsed JSON value: strings become `[redacted]`, numbers/
 * booleans/null pass through, arrays collapse to a single-element redacted marker,
 * and objects keep only allowlisted keys (recursing up to {@link REDACTION_MAX_DEPTH},
 * inspecting at most {@link REDACTION_MAX_KEYS} entries per level).
 */
export function redactValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'string') {
    return REDACTED_VALUE;
  }

  if (Array.isArray(value)) {
    return value.length > 0 ? [REDACTED_VALUE] : [];
  }

  if (typeof value === 'object') {
    if (depth >= REDACTION_MAX_DEPTH) {
      return REDACTED_VALUE;
    }

    const redactedObject: Record<string, unknown> = {};
    for (const [key, nestedValue] of Object.entries(value).slice(0, REDACTION_MAX_KEYS)) {
      if (SAFE_ERROR_BODY_KEYS.has(key)) {
        redactedObject[key] = redactValue(nestedValue, depth + 1);
      }
    }
    return redactedObject;
  }

  return REDACTED_VALUE;
}

export interface SanitizeJsonSnippetOptions {
  /** Secret substrings scrubbed from the raw text before it is parsed/redacted. */
  secretsToScrub?: string[];
}

/**
 * Parse `text` as JSON, redact it via {@link redactValue}, and return a bounded
 * (`ERROR_SNIPPET_MAX_CHARS`) JSON string. Any secret substrings supplied via
 * `secretsToScrub` are scrubbed from the raw text first (defence in depth for
 * non-JSON bodies and object keys). Non-JSON input yields the redacted marker.
 */
export function sanitizeJsonSnippet(
  text: string,
  options: SanitizeJsonSnippetOptions = {},
): string {
  const scrubbed = (options.secretsToScrub ?? []).reduce<string>(
    (accumulated, secret) => (secret ? accumulated.replaceAll(secret, REDACTED_SECRET) : accumulated),
    text,
  );

  try {
    const parsed: unknown = JSON.parse(scrubbed);
    return JSON.stringify(redactValue(parsed)).slice(0, ERROR_SNIPPET_MAX_CHARS);
  } catch {
    return REDACTED_VALUE;
  }
}

/**
 * Trim and cap an error message to {@link ERROR_MESSAGE_MAX_CHARS}. Messages over
 * the cap are truncated with a `…[truncated]` suffix so no unbounded provider text
 * reaches logs or client payloads.
 */
export function boundErrorMessage(message: string): string {
  const trimmed = message.trim();
  if (trimmed.length <= ERROR_MESSAGE_MAX_CHARS) {
    return trimmed;
  }
  return `${trimmed.slice(0, ERROR_MESSAGE_MAX_CHARS)}${TRUNCATION_SUFFIX}`;
}
