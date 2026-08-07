import {
  beginGenerationOperation,
  beginRequest,
  completeGenerationOperation,
  completeRequest,
  sealGenerationManifest,
  type BeginGenerationOperationResult,
  type BeginRequestResult,
  type CompleteCompletionRequestParams,
  type CompleteGenerationOperationParams,
} from './rate-limit.js';
import { isKnownProviderId, resolveProviderRoute, type ProviderRoute } from './providers.js';
import { VercelAITransport } from './transports/vercel-ai.js';
import { FetchTransport } from './transports/fetch.js';
import { GenerationCourseSchemaSchema } from './course-schema.js';
import {
  isStageCompatibleWithStructuredOutput,
  resolveStructuredOutputSchema,
  StructuredOutputContractSchema,
  type StructuredOutputContract,
} from './structured-output-catalog.js';
import { normalizeOperationContext } from './operation-context.js';
import type { Transport, TransportRequest, TransportResult } from './transports/types.js';
import {
  captureDebugOutcome,
  captureDebugRequest,
  type DebugCaptureMeta,
} from './debug-capture.js';
import type {
  AuthType,
  ExecutionContext,
  ProxyCompletionRequest,
  ProxyCompletionResponse,
  ProxyEnv,
  SourceVerifyRequest,
} from './types.js';
import { isKnownStage } from './types.js';
import {
  AI_INFRASTRUCTURE_LIMITS,
  resolveAIStagePolicyRevision,
} from './shared-ai-config.js';
import { concatChunks, readBoundedStream } from './bounded-reader.js';
import { scrapeReadableSourceUrl, verifySourceUrls } from './source-utils.js';
import { extractDocxText } from './parsers/docx.js';
import { withCors, json } from './handler/http.js';
import {
  summarizeCompletionError,
  logCompletionError,
  completionErrorPayload,
} from './handler/error-summary.js';
import {
  type RequestContext,
  authenticateRequestAccess,
  handleDiagnostic,
  enforceRequestAccess,
  authenticateUtilityRequest,
  throttleGenerationRequest,
  throttleSourceUtilityRequest,
  recordRequestUsage,
} from './handler/auth.js';
import {
  isResearchRequest,
  inferStage,
  logCompletionUsage,
  logCompletionRejection,
  logSourceVerifyUsage,
  logSourceVerifyStarted,
  logSourceVerifyRejection,
  logSourceUtilityError,
  logSourceScrapeUsage,
  logSourceScrapeRejection,
  quantitativeCompletionMetadata,
} from './handler/logging.js';

export type { CompletionErrorSummary } from './handler/error-summary.js';
export { stripByokKey } from './handler/auth.js';

const MAX_BODY_CHARS = AI_INFRASTRUCTURE_LIMITS.proxyRequestBodyMaxChars;
// Worker-only parsing, fetch, and security ceilings. These fail-closed
// infrastructure bounds do not describe model output quality or breadth.
const MAX_BASE64_CHARS = 14_000_000;
const MAX_FETCHED_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_SOURCE_VERIFY_SOURCES = AI_INFRASTRUCTURE_LIMITS.maxVerificationUrls;
const MAX_SOURCE_VERIFY_BODY_BYTES = 64 * 1024;
const MAX_SCRAPE_BODY_BYTES = 16 * 1024;
const MAX_GENERATION_SEAL_BODY_BYTES = 64 * 1024;
// /v1/parse pre-parse body cap. The legitimate ceiling is MAX_BASE64_CHARS
// (14M base64 chars, one ASCII byte each in the JSON body) plus the JSON envelope
// ({"content":"...","mimeType":"..."}) and the mimeType string — roughly
// 14,000,200 bytes worst case. 15 MiB leaves ~1.7 MB of headroom above that while
// still rejecting a hostile multi-hundred-MB upload before it is buffered as JSON.
const MAX_PARSE_BODY_BYTES = 15 * 1024 * 1024;
const MAX_SOURCE_VERIFY_SOURCE_ID_CHARS = 128;
const MAX_SOURCE_VERIFY_URL_CHARS = 2_048;
const MAX_SOURCE_VERIFY_TITLE_CHARS = 500;
const GENERATION_IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const MANIFEST_HASH_PATTERN = /^[a-f0-9]{64}$/;

const vercelAI = new VercelAITransport();
const fetchFallback = new FetchTransport();

function legacyDjb2Hash(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) {
    hash = ((hash << 5) + hash) + text.charCodeAt(i);
    hash |= 0;
  }
  return String(hash >>> 0);
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

async function versionedSha256(text: string): Promise<string> {
  return `sha256:${await sha256Hex(text)}`;
}

function canonicalJson(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${entries.join(',')}}`;
  }
  throw new TypeError('Unsupported semantic digest input');
}

function canonicalSemanticPayload(payload: ProxyCompletionRequest): string {
  if (!payload.operation) {
    throw new TypeError('Operation context is required for a semantic digest');
  }

  const semanticOperation: Record<string, unknown> = { ...payload.operation };
  delete semanticOperation.requestId;
  return canonicalJson({ ...payload, operation: semanticOperation });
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

  if (
    Object.prototype.hasOwnProperty.call(payload, 'policyRevision')
    && resolveAIStagePolicyRevision(payload.policyRevision) === null
  ) {
    return null;
  }

  return payload as ProxyCompletionRequest;
}

type StructuredOutputValidation =
  | { ok: true; contract?: StructuredOutputContract }
  | { ok: false; failureKind: string; error: string };

function validateStructuredOutputPayload(
  raw: unknown,
  payload: ProxyCompletionRequest,
): StructuredOutputValidation {
  const candidate = raw as Record<string, unknown>;
  const hasLegacyStructured = Object.prototype.hasOwnProperty.call(candidate, 'structured');
  const hasStructuredOutput = Object.prototype.hasOwnProperty.call(candidate, 'structuredOutput');

  if (hasLegacyStructured && typeof candidate.structured !== 'boolean') {
    return {
      ok: false,
      failureKind: 'invalid-structured-output-contract',
      error: 'Legacy structured must be boolean.',
    };
  }
  if (hasLegacyStructured && hasStructuredOutput) {
    return {
      ok: false,
      failureKind: 'invalid-structured-output-contract',
      error: 'Legacy and versioned structured output cannot be combined.',
    };
  }

  const requestCandidate = candidate.request as Record<string, unknown> | undefined;
  const hasArbitrarySchema = ['schema', 'jsonSchema', 'responseSchema'].some(
    (key) => Object.prototype.hasOwnProperty.call(candidate, key)
      || Boolean(requestCandidate && Object.prototype.hasOwnProperty.call(requestCandidate, key)),
  );
  if (hasArbitrarySchema) {
    return {
      ok: false,
      failureKind: 'invalid-structured-output-contract',
      error: 'Client-authored schemas are not accepted.',
    };
  }

  let contract: StructuredOutputContract | undefined;
  if (hasStructuredOutput) {
    const parsedContract = StructuredOutputContractSchema.safeParse(candidate.structuredOutput);
    if (!parsedContract.success) {
      return {
        ok: false,
        failureKind: 'invalid-structured-output-contract',
        error: 'Unknown or malformed structured output contract.',
      };
    }
    if (payload.stream) {
      return {
        ok: false,
        failureKind: 'invalid-structured-output-contract',
        error: 'Structured output cannot be streamed.',
      };
    }
    if (payload.request.responseFormat !== undefined) {
      return {
        ok: false,
        failureKind: 'invalid-structured-output-contract',
        error: 'Structured output owns the response format.',
      };
    }
    contract = parsedContract.data;
  } else if (candidate.structured === true) {
    contract = { kind: 'course', version: 1 };
  }

  if (contract) {
    const stage = isKnownStage(payload.stage) ? payload.stage : undefined;
    const isLegacyCourseWithoutStage = !hasStructuredOutput
      && contract.kind === 'course'
      && stage === undefined;
    if (!isLegacyCourseWithoutStage && !isStageCompatibleWithStructuredOutput(stage, contract)) {
      return {
        ok: false,
        failureKind: 'stage-contract-mismatch',
        error: 'Structured output contract is not valid for this stage.',
      };
    }
  }

  return { ok: true, ...(contract ? { contract } : {}) };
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

function selectTransport(
  env: ProxyEnv,
  structuredContract?: StructuredOutputContract,
): Transport {
  if (
    env.TRANSPORT_OVERRIDE === 'fetch'
    && structuredContract?.kind !== 'research-report-draft'
  ) {
    return fetchFallback;
  }
  return vercelAI;
}

function toTransportRequest(
  payload: ProxyCompletionRequest,
  providerRoute: { providerId: string; baseURL: string; apiKey: string },
  authType: AuthType,
): TransportRequest {
  return {
    providerId: providerRoute.providerId,
    ...(payload.policyRevision !== undefined
      ? { policyRevision: payload.policyRevision }
      : {}),
    apiKey: providerRoute.apiKey,
    modelId: payload.modelId,
    baseURL: providerRoute.baseURL,
    system: payload.request.system,
    messages: payload.request.messages,
    maxTokens: payload.request.maxTokens,
    temperature: payload.request.temperature,
    responseFormat: payload.request.responseFormat,
    tools: payload.request.tools,
    ...(authType !== 'byok' ? { builtInProvider: true } : {}),
  };
}

function debugCaptureSecrets(
  env: ProxyEnv,
  providerRouteKey?: string,
  byokKey?: string | null,
): string[] {
  return [
    env.APP_SECRET,
    env.ADMIN_SECRET,
    env.SYNTHETIC_API_KEY,
    env.ANTHROPIC_KEY,
    env.GOOGLE_KEY,
    env.OPENAI_KEY,
    env.SENTRY_DSN,
    providerRouteKey,
    byokKey ?? undefined,
  ].filter((secret): secret is string => Boolean(secret));
}

function transportMetadataForCapture(
  result: Pick<
    TransportResult,
    | 'usage'
    | 'finishReason'
    | 'sources'
    | 'search'
    | 'research'
    | 'stepCount'
    | 'toolCallCount'
    | 'raw'
  >,
  options?: { researchV2?: boolean },
): Record<string, unknown> {
  if (options?.researchV2) {
    return {
      usage: result.usage,
      finishReason: result.finishReason,
      search: result.search,
      research: result.research,
      stepCount: result.stepCount,
      toolCallCount: result.toolCallCount,
    };
  }
  return {
    usage: result.usage,
    finishReason: result.finishReason,
    sources: result.sources,
    search: result.search,
    research: result.research,
    stepCount: result.stepCount,
    toolCallCount: result.toolCallCount,
    raw: result.raw,
  };
}

function captureRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function captureNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function researchV2ContentForCapture(content: string): string {
  const report = captureRecord(JSON.parse(content));
  if (!report) {
    throw new Error('Research v2 response is not an object.');
  }

  const candidates = Array.isArray(report.candidates)
    ? report.candidates.map((candidateValue) => {
        const candidate = captureRecord(candidateValue);
        const verification = captureRecord(candidate?.verification);
        const prepared = captureRecord(candidate?.prepared);
        return {
          ...(typeof candidate?.id === 'string' ? { id: candidate.id } : {}),
          verification: {
            ...(typeof verification?.status === 'string' ? { status: verification.status } : {}),
            ...(typeof verification?.contentType === 'string'
              ? { contentType: verification.contentType }
              : {}),
            ...(captureNumber(verification?.textPreviewChars) === undefined
              ? {}
              : { textPreviewChars: verification?.textPreviewChars }),
          },
          prepared: {
            ...(typeof prepared?.contentDigest === 'string'
              ? { contentDigest: prepared.contentDigest }
              : {}),
            ...(captureNumber(prepared?.originalTextCodeUnits) === undefined
              ? {}
              : { originalTextCodeUnits: prepared?.originalTextCodeUnits }),
            ...(captureNumber(prepared?.preparedTextCodeUnits) === undefined
              ? {}
              : { preparedTextCodeUnits: prepared?.preparedTextCodeUnits }),
            ...(typeof prepared?.truncated === 'boolean'
              ? { truncated: prepared.truncated }
              : {}),
          },
        };
      })
    : [];
  const diagnostics = captureRecord(report.diagnostics);

  return JSON.stringify({
    redacted: 'research-v2-response',
    overviewChars: typeof report.overview === 'string' ? report.overview.length : 0,
    themeCount: Array.isArray(report.themes) ? report.themes.length : 0,
    candidateCount: candidates.length,
    candidates,
    diagnostics: {
      ...(captureNumber(diagnostics?.searchQueryCount) === undefined
        ? {}
        : { searchQueryCount: diagnostics?.searchQueryCount }),
      ...(captureNumber(diagnostics?.searchResultCount) === undefined
        ? {}
        : { searchResultCount: diagnostics?.searchResultCount }),
      ...(captureNumber(diagnostics?.inspectedSuccessCount) === undefined
        ? {}
        : { inspectedSuccessCount: diagnostics?.inspectedSuccessCount }),
      ...(captureNumber(diagnostics?.inspectedFailureCount) === undefined
        ? {}
        : { inspectedFailureCount: diagnostics?.inspectedFailureCount }),
      ...(captureNumber(diagnostics?.evidenceBytes) === undefined
        ? {}
        : { evidenceBytes: diagnostics?.evidenceBytes }),
    },
  });
}

function clientPayloadForCapture(
  responsePayload: ProxyCompletionResponse,
  structuredContract: StructuredOutputContract | undefined,
): ProxyCompletionResponse {
  const isResearchV2 = structuredContract?.kind === 'research-report-draft'
    && structuredContract.version === 2;
  if (!isResearchV2) {
    return responsePayload;
  }

  try {
    return {
      ...responsePayload,
      content: researchV2ContentForCapture(responsePayload.content),
    };
  } catch {
    return {
      ...responsePayload,
      content: JSON.stringify({
        redacted: 'research-v2-response',
        originalContentChars: responsePayload.content.length,
      }),
    };
  }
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

function accountingFailureClassification(error: unknown): { failureKind: string } {
  return { failureKind: summarizeCompletionError(error).failureKind };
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
        requestId: logMeta.requestId,
        outcome: logMeta.outcome,
        failureKind: summarizeCompletionError(error).failureKind,
      });
    }
  }
}

async function finalizeGenerationOperationResilient(
  deviceId: string,
  params: CompleteGenerationOperationParams,
  env: ProxyEnv,
  logMeta: { outcome: string; requestId: string },
): Promise<void> {
  try {
    await completeGenerationOperation(deviceId, params, env.DEVICE_GUARD);
    return;
  } catch {
    try {
      await completeGenerationOperation(deviceId, params, env.DEVICE_GUARD);
      return;
    } catch (error) {
      console.error({
        event: 'generation_operation_finalize_error',
        requestId: logMeta.requestId,
        outcome: logMeta.outcome,
        failureKind: summarizeCompletionError(error).failureKind,
      });
    }
  }
}

function generationOperationGateResponse(gate: BeginGenerationOperationResult): Response | null {
  switch (gate.kind) {
    case 'execute':
      return null;
    case 'completed':
      return json(200, gate.response);
    case 'in_progress':
      return json(202, gate.recoveryAfterSeconds === undefined
        ? { status: 'in_progress' }
        : {
            status: 'in_progress',
            recoveryAfterSeconds: gate.recoveryAfterSeconds,
          });
    case 'conflict':
      return json(409, { error: 'Generation operation conflict' });
    case 'quota_exceeded':
      return json(
        429,
        { error: 'Rate limited', details: gate.reason },
        gate.retryAfterSeconds ? { 'Retry-After': String(gate.retryAfterSeconds) } : undefined,
      );
    case 'slot_busy':
      return json(429, { error: 'Only one concurrent generation is allowed per device' });
  }

  const exhaustiveGate: never = gate;
  return exhaustiveGate;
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

interface GenerationSealPayload {
  generationId: string;
  requestId: string;
  manifestHash: string;
  milestoneIds: string[];
  milestoneCount: number;
  maxAttempts: number;
}

const GENERATION_SEAL_KEYS: ReadonlyArray<keyof GenerationSealPayload> = [
  'generationId',
  'requestId',
  'manifestHash',
  'milestoneIds',
  'milestoneCount',
  'maxAttempts',
];

function isGenerationIdentifier(value: unknown): value is string {
  return typeof value === 'string'
    && value.length <= 64
    && GENERATION_IDENTIFIER_PATTERN.test(value);
}

function isGenerationIdentifierList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => isGenerationIdentifier(item));
}

function normalizeGenerationSealPayload(value: unknown): GenerationSealPayload | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }

  const candidate = value as Record<string, unknown>;
  if (
    Object.keys(candidate).length !== GENERATION_SEAL_KEYS.length
    || !GENERATION_SEAL_KEYS.every((key) => Object.prototype.hasOwnProperty.call(candidate, key))
  ) {
    return null;
  }

  const {
    generationId,
    requestId,
    manifestHash,
    milestoneIds,
    milestoneCount,
    maxAttempts,
  } = candidate;
  if (
    !isGenerationIdentifier(generationId)
    || !isGenerationIdentifier(requestId)
    || typeof manifestHash !== 'string'
    || !MANIFEST_HASH_PATTERN.test(manifestHash)
    || !isGenerationIdentifierList(milestoneIds)
    || typeof milestoneCount !== 'number'
    || !Number.isInteger(milestoneCount)
    || milestoneCount < 3
    || milestoneCount > 34
    || milestoneIds.length !== milestoneCount
    || new Set(milestoneIds).size !== milestoneIds.length
    || typeof maxAttempts !== 'number'
    || !Number.isInteger(maxAttempts)
    || maxAttempts < 1
    || maxAttempts > 3
  ) {
    return null;
  }

  return {
    generationId,
    requestId,
    manifestHash,
    milestoneIds,
    milestoneCount,
    maxAttempts,
  };
}

async function handleGenerationSeal(
  request: Request,
  context: RequestContext,
  env: ProxyEnv,
): Promise<Response> {
  const bodyText = await readRequestTextWithByteLimit(
    request,
    MAX_GENERATION_SEAL_BODY_BYTES,
    'Generation seal body too large',
  );
  if (bodyText instanceof Response) {
    return bodyText;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return json(400, { error: 'Body must be valid JSON' });
  }

  const payload = normalizeGenerationSealPayload(parsed);
  if (!payload) {
    return json(400, { error: 'Malformed generation seal payload' });
  }
  if (context.requestId !== payload.requestId) {
    return json(400, { error: 'X-Request-ID must match body.requestId' });
  }

  try {
    const result = await sealGenerationManifest(
      context.deviceId,
      {
        ...payload,
        bodyHash: await versionedSha256(bodyText),
        legacyBodyHash: legacyDjb2Hash(bodyText),
        now: Date.now(),
      },
      env.DEVICE_GUARD,
    );

    switch (result.kind) {
      case 'sealed':
        return json(200, { status: 'sealed' });
      case 'replay':
        return json(200, { status: 'replay' });
      case 'conflict':
        return json(409, { error: 'Generation manifest conflict' });
    }

    const exhaustiveResult: never = result;
    return exhaustiveResult;
  } catch (error) {
    console.error({
      event: 'generation_seal_accounting_error',
      requestId: context.requestId,
      ...accountingFailureClassification(error),
    });
    return json(500, { error: 'Generation manifest accounting failed' });
  }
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
      // This is a regex heuristic over the raw PDF bytes, not real pdf-parse
      // (no PDF object/stream parsing) — a lightweight fallback that works for
      // simple, uncompressed text PDFs on Cloudflare Workers.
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
    && url.pathname !== '/v1/generation/seal'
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

  if (url.pathname === '/v1/generation/seal') {
    const sealAccess = await authenticateUtilityRequest(request, env);
    if (sealAccess instanceof Response) {
      return sealAccess;
    }
    return handleGenerationSeal(request, sealAccess, env);
  }

  if (url.pathname === '/v1/parse') {
    const access = await enforceRequestAccess(request, env);
    if (access instanceof Response) {
      return access;
    }
    const response = await handleParse(request);
    if (response.ok) {
      await recordRequestUsage(access, env);
    }
    return response;
  }

  const access = await authenticateRequestAccess(request, env);
  if (access instanceof Response) {
    return access;
  }
  const context = access;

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

  const operationCandidate = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>).operation
    : undefined;
  const operation = normalizeOperationContext(operationCandidate);
  if (operation === null) {
    return json(400, { error: 'Malformed operation context' });
  }

  if (!operation) {
    const throttleResponse = await throttleGenerationRequest(context, env);
    if (throttleResponse) {
      return throttleResponse;
    }
  }

  const payload = normalizePayload(parsed);
  if (!payload) {
    return json(400, { error: 'Malformed payload' });
  }

  const structuredOutputValidation = validateStructuredOutputPayload(parsed, payload);
  if (!structuredOutputValidation.ok) {
    return json(400, {
      error: structuredOutputValidation.error,
      requestId,
      failureKind: structuredOutputValidation.failureKind,
    });
  }
  if (structuredOutputValidation.contract && !payload.structured) {
    payload.structuredOutput = structuredOutputValidation.contract;
  }

  if (operation) {
    payload.operation = operation;
    if (requestId !== operation.requestId) {
      return json(400, { error: 'X-Request-ID must match operation.requestId' });
    }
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
  const bodyHash = await versionedSha256(bodyText);
  const legacyBodyHash = legacyDjb2Hash(bodyText);
  const pendingOperationAccounting = operation
    ? {
        operation,
        semanticDigest: await sha256Hex(canonicalSemanticPayload(payload)),
      }
    : undefined;
  let operationAccounting: (typeof pendingOperationAccounting & {
    executionEpoch: number;
  }) | undefined;

  // Authentication and closed payload validation have completed before this
  // point. Operation-aware requests use their logical generation gate;
  // operation-absent clients stay on the legacy per-request gate. Both gates
  // run before provider routing so cached/in-progress/conflict verdicts never
  // depend on provider credentials being available during a retry.
  if (pendingOperationAccounting) {
    let gate: BeginGenerationOperationResult;
    try {
      gate = await beginGenerationOperation(
        deviceId,
        {
          authType,
          ip: context.clientIp,
          adminBypass: Boolean(context.adminBypass),
          requestId: pendingOperationAccounting.operation.requestId,
          bodyHash,
          legacyBodyHash,
          semanticDigest: pendingOperationAccounting.semanticDigest,
          operation: pendingOperationAccounting.operation,
          now,
        },
        env.DEVICE_GUARD,
      );
    } catch (error) {
      console.error({
        event: 'generation_operation_accounting_error',
        ...quantitativeCompletionMetadata({ payload, operation }),
        authType,
        requestId,
        ...accountingFailureClassification(error),
      });
      return json(500, { error: 'Generation operation accounting failed' });
    }

    if (gate.kind !== 'execute') {
      return generationOperationGateResponse(gate) as Response;
    }
    operationAccounting = {
      ...pendingOperationAccounting,
      executionEpoch: gate.executionEpoch,
    };
  } else {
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
          legacyBodyHash,
          now,
        },
        env.DEVICE_GUARD,
      );
    } catch (error) {
      console.error({
        event: 'attempt_accounting_error',
        ...quantitativeCompletionMetadata({ payload }),
        authType,
        requestId,
        ...accountingFailureClassification(error),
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
  }

  // resolveProviderRoute is the sole local-throw surface between admission
  // and the first transport call. A routing failure did no upstream work, so
  // finalize it as not-attempted through the same gate that admitted it.
  let providerRoute: ProviderRoute;
  try {
    providerRoute = resolveProviderRoute(payload.providerId, authType, byokKey, env);
  } catch (error) {
    if (operationAccounting) {
      await finalizeGenerationOperationResilient(
        deviceId,
        {
          adminBypass: Boolean(context.adminBypass),
          requestId: operationAccounting.operation.requestId,
          semanticDigest: operationAccounting.semanticDigest,
          operation: operationAccounting.operation,
          executionEpoch: operationAccounting.executionEpoch,
          outcome: 'not-attempted',
          authType,
          ip: context.clientIp,
          now: Date.now(),
        },
        env,
        { outcome: 'not-attempted', requestId: operationAccounting.operation.requestId },
      );
    } else {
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
    }
    const summary = logCompletionError({
      error,
      payload,
      authType,
      requestId,
      operation,
      bodyChars: bodyText.length,
      durationMs: Date.now() - completionStartedAt,
      env,
      ctx,
      secrets: debugCaptureSecrets(env, undefined, byokKey),
    });
    return json(500, completionErrorPayload(summary, Boolean(context.adminBypass), requestId));
  }

  const structuredContract = payload.structuredOutput
    ?? (payload.structured ? { kind: 'course', version: 1 } as const : undefined);
  // The raw-fetch fallback has no bounded search/inspection tool loop.
  // Research therefore stays on the Vercel AI transport even when ordinary
  // completions are forced through TRANSPORT_OVERRIDE=fetch.
  const transport = selectTransport(env, structuredContract);
  const transportReq = toTransportRequest(payload, providerRoute, authType);
  const captureSecrets = debugCaptureSecrets(env, providerRoute.apiKey, byokKey);
  const captureMeta: DebugCaptureMeta | undefined = requestId
    ? {
        captureAttemptId: crypto.randomUUID(),
        requestId,
        stage: inferStage(payload) ?? 'unknown',
        authType,
        providerId: providerRoute.providerId,
        modelId: payload.modelId,
        transport: transport.name,
        ...(operation ? { operation } : {}),
      }
    : undefined;
  if (!payload.stream && captureMeta) {
    captureDebugRequest({
      meta: captureMeta,
      payload,
      secrets: captureSecrets,
      env,
      ctx,
    });
  }

  let streamingResponse = false;

  // A completion may only be finalized as success OR failure, never both.
  // The marker is set before the resilient RPC so a post-success throw cannot
  // overwrite a successful logical or legacy completion with a failure.
  let attemptOutcomeMarked = false;
  const completeRequestOnce = async (outcome: AttemptOutcome, response?: ProxyCompletionResponse): Promise<void> => {
    if (attemptOutcomeMarked) {
      return;
    }
    attemptOutcomeMarked = true;
    logCompletionAttempt(context, outcome);
    if (operationAccounting) {
      await finalizeGenerationOperationResilient(
        deviceId,
        {
          adminBypass: Boolean(context.adminBypass),
          requestId: operationAccounting.operation.requestId,
          semanticDigest: operationAccounting.semanticDigest,
          operation: operationAccounting.operation,
          executionEpoch: operationAccounting.executionEpoch,
          response,
          now: Date.now(),
        },
        env,
        { outcome, requestId: operationAccounting.operation.requestId },
      );
    } else {
      await finalizeCompleteRequestResilient(
        deviceId,
        { adminBypass: Boolean(context.adminBypass), requestId, response },
        env,
        { outcome, requestId },
      );
    }
  };

  try {
    // beginRequest ran before routing — a routing failure is handled
    // above via the 'not-attempted' finalize and never reaches this point.
    let responsePayload: ProxyCompletionResponse;
    let responseMetadata: Pick<
      TransportResult,
      | 'usage'
      | 'finishReason'
      | 'sources'
      | 'search'
      | 'research'
      | 'stepCount'
      | 'toolCallCount'
      | 'raw'
    >;

    if (structuredContract?.kind === 'research-report-draft') {
      if (!transport.runResearch) {
        throw new Error('Selected transport does not support research operations.');
      }
      const internalSearchKey = env.SYNTHETIC_API_KEY;
      if (!internalSearchKey) {
        throw new Error('Internal Synthetic search key is not configured.');
      }
      const result = await transport.runResearch(transportReq, {
        internalSearchKey,
        internalSearchBaseURL: env.SYNTHETIC_BASE_URL ?? 'https://api.synthetic.new/openai/v1',
        timeoutMs: AI_INFRASTRUCTURE_LIMITS.requestTimeoutMs,
        contract: structuredContract,
      });
      responseMetadata = result;
      responsePayload = {
        content: result.content,
        usage: result.usage,
        finishReason: result.finishReason,
        stepCount: result.stepCount,
        toolCallCount: result.toolCallCount,
      };
    } else if (structuredContract && transport.generateStructured) {
      // Structured output — the transport streams the upstream call
      // through transport.generateStructured so bytes keep flowing and the
      // CF origin-timeout can't fire. The generic strict structured endpoint
      // uses the generation-time schema variant, which is deliberately
      // stricter than the saved-course schema: sections must be KNOWN types
      // only (no UnknownSectionSchema arm), and meta.estimatedHours self-heals
      // via `.catch(1)`.
      const schema = structuredContract.kind === 'course'
        ? GenerationCourseSchemaSchema
        : resolveStructuredOutputSchema(structuredContract);
      const result = await transport.generateStructured(transportReq, schema, structuredContract);
      responseMetadata = result;
      responsePayload = {
        content: result.content,
        usage: result.usage,
        finishReason: result.finishReason,
        sources: result.sources,
        stepCount: result.stepCount,
        toolCallCount: result.toolCallCount,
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
                  operation,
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
        stepCount: result.stepCount,
        toolCallCount: result.toolCallCount,
      };
    }

    // Attempt already counted up front by beginRequest; mark success and cache
    // the response for idempotent replay. Marked BEFORE the post-success
    // logging so that if it throws, the catch's failure-mark is a no-op
    // (single outcome, completeRequestOnce's own guard).
    await completeRequestOnce('success', responsePayload);
    if (captureMeta) {
      captureDebugOutcome({
        meta: captureMeta,
        outcome: 'success',
        durationMs: Date.now() - completionStartedAt,
        response: {
          clientPayload: clientPayloadForCapture(responsePayload, structuredContract),
          transportMetadata: transportMetadataForCapture(responseMetadata, {
            researchV2: structuredContract?.kind === 'research-report-draft'
              && structuredContract.version === 2,
          }),
        },
        secrets: captureSecrets,
        env,
        ctx,
      });
    }
    logCompletionUsage({
      payload,
      result: responseMetadata,
      authType,
      requestId,
      operation,
      status: 200,
      bodyChars: bodyText.length,
      durationMs: Date.now() - completionStartedAt,
    });

    return json(200, responsePayload);
  } catch (error) {
    const recoverySummary = summarizeCompletionError(error);
    const isReplayableLengthExhaustion = !payload.stream
      && payload.policyRevision === 2
      && recoverySummary.failureKind === 'output-length-exhaustion';
    const recoveryPayload: ProxyCompletionResponse | undefined = isReplayableLengthExhaustion
      ? {
          content: '',
          usage: {
            inputTokens: recoverySummary.inputTokens ?? 0,
            outputTokens: recoverySummary.outputTokens ?? 0,
            ...(recoverySummary.reasoningTokens === undefined
              ? {}
              : { reasoningTokens: recoverySummary.reasoningTokens }),
          },
          finishReason: 'length',
          failureKind: 'output-length-exhaustion',
        }
      : undefined;
    // The attempt was counted up front (beginRequest); mark it a failure so
    // the failed-but-expensive call is no longer free/invisible to
    // accounting. No-op if the success path already marked it (post-success
    // throw).
    await completeRequestOnce('failure', recoveryPayload);

    if (captureMeta) {
      captureDebugOutcome({
        meta: captureMeta,
        outcome: 'failure',
        durationMs: Date.now() - completionStartedAt,
        error,
        secrets: captureSecrets,
        env,
        ctx,
      });
    }
    const summary = logCompletionError({
      error,
      payload,
      authType,
      requestId,
      operation,
      bodyChars: bodyText.length,
      durationMs: Date.now() - completionStartedAt,
      env,
      ctx,
      secrets: captureSecrets,
    });
    if (recoveryPayload) {
      return json(200, recoveryPayload);
    }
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
