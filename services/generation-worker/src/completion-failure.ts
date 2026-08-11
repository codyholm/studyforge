/**
 * Typed completion-failure taxonomy.
 *
 * `classifyCompletionFailure` is a pure function that buckets any error thrown
 * from the `/v1/complete` transport/search/schema paths into a closed failure kind.
 * The classifier detects by `error.name` (rather than importing the heavy `ai`
 * package) so it matches BOTH real SDK error instances — whose `.name` is set to
 * `AI_APICallError` / `AI_RetryError` / `AI_NoObjectGeneratedError` — and the
 * duck-typed fixtures used in tests. The union is exported for downstream
 * consumers.
 */

export type FailureKind =
  | 'output-length-exhaustion'
  | 'sdk-no-object-generated'
  | 'sdk-retry-error'
  | 'sdk-api-call-error'
  | 'schema-validation'
  | 'provider-http-status'
  | 'worker-timeout'
  | 'research-protocol'
  | 'unknown';

function readErrorName(error: unknown): string | undefined {
  if (error instanceof Error) {
    return error.name;
  }
  if (typeof error === 'object' && error !== null) {
    const name = (error as { name?: unknown }).name;
    if (typeof name === 'string') {
      return name;
    }
  }
  return undefined;
}

export function readCompletionFinishReason(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const record = error as Record<string, unknown>;
  const direct = record.finishReason;
  if (typeof direct === 'string') return direct.toLowerCase();
  const cause = record.cause;
  if (typeof cause === 'object' && cause !== null) {
    const nested = (cause as Record<string, unknown>).finishReason;
    if (typeof nested === 'string') return nested.toLowerCase();
  }
  return undefined;
}

/** True when the error carries a finite numeric `statusCode` or `status` field. */
function hasNumericHttpStatus(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const record = error as { statusCode?: unknown; status?: unknown };
  return (
    (typeof record.statusCode === 'number' && Number.isFinite(record.statusCode))
    || (typeof record.status === 'number' && Number.isFinite(record.status))
  );
}

/**
 * Classify a completion failure. Detection order is significant and matches the
 * Classification order:
 *   1. sdk-no-object-generated  (AI_NoObjectGeneratedError)
 *   2. sdk-retry-error          (AI_RetryError)
 *   3. sdk-api-call-error       (AI_APICallError)
 *   4. schema-validation        (ZodError from the worker's own schema.parse, or the
 *                                worker's StructuredResponseParseError for malformed JSON)
 *   5. provider-http-status     (UpstreamHttpError, or any error with numeric statusCode/status)
 *   6. worker-timeout           (DOMException named TimeoutError from AbortSignal.timeout)
 *   7. research-protocol        (Worker research evidence/state-machine guard)
 *   8. unknown                  (everything else)
 */
export function classifyCompletionFailure(error: unknown): FailureKind {
  const name = readErrorName(error);

  if (name === 'AI_NoObjectGeneratedError') {
    if (readCompletionFinishReason(error) === 'length') {
      return 'output-length-exhaustion';
    }
    return 'sdk-no-object-generated';
  }
  if (name === 'AI_RetryError') {
    return 'sdk-retry-error';
  }
  if (name === 'AI_APICallError') {
    return 'sdk-api-call-error';
  }
  if (name === 'ZodError' || name === 'StructuredResponseParseError') {
    return 'schema-validation';
  }
  if (name === 'UpstreamHttpError' || hasNumericHttpStatus(error)) {
    return 'provider-http-status';
  }
  if (name === 'TimeoutError') {
    return 'worker-timeout';
  }
  if (name === 'ResearchProtocolError') {
    return 'research-protocol';
  }
  return 'unknown';
}
