import {
  checkRateLimit,
  checkSourceVerificationRateLimit,
  enterActiveRequest,
  leaveActiveRequest,
  recordUsage,
} from './rate-limit.js';
import { strFromU8, unzipSync } from 'fflate';
import { resolveProviderRoute } from './providers.js';
import { VercelAITransport } from './transports/vercel-ai.js';
import { FetchTransport } from './transports/fetch.js';
import { CourseSchemaSchema } from '../../../data/schema/course.schema.js';
import type { Transport, TransportRequest, TransportResult } from './transports/types.js';
import type {
  AuthType,
  ProxyCompletionRequest,
  ProxyCompletionResponse,
  ProxyEnv,
  SourceVerifyRequest,
} from './types.js';
import { AI_BUDGETS } from './budgets.js';
import { verifySourceUrls } from './source-utils.js';

interface IdempotencyEntry {
  hash: string;
  expiresAt: number;
  inProgress: boolean;
  response?: ProxyCompletionResponse;
}

// Per-isolate on Cloudflare Workers — not shared across isolates.
const idempotencyStore = new Map<string, IdempotencyEntry>();
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_BODY_CHARS = AI_BUDGETS.proxyRequestBodyMaxChars;
const MAX_BASE64_CHARS = 14_000_000;
const MAX_FETCHED_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_SOURCE_VERIFY_SOURCES = 25;
const MAX_SOURCE_VERIFY_BODY_BYTES = 64 * 1024;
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

function cleanIdempotencyStore(now = Date.now()) {
  for (const [key, entry] of idempotencyStore.entries()) {
    if (entry.expiresAt <= now) {
      idempotencyStore.delete(key);
    }
  }
}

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
  if (payload.stage) return payload.stage;
  if (payload.structured) return 'generation';
  if (payload.request.tools?.includes('web_search')) return 'research';

  const system = payload.request.system?.toLowerCase() ?? '';
  if (system.includes('content analyzer')) return 'analysis';
  if (system.includes('quiz questions')) return 'quizGeneration';

  return 'unknown';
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

interface CompletionErrorSummary {
  errorName: string;
  errorMessage: string;
  statusCode?: number;
  code?: string;
  type?: string;
  isRetryable?: boolean;
  responseBodySnippet?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function stringField(source: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = source?.[key];
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function numberField(source: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = source?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function booleanField(source: Record<string, unknown> | undefined, key: string): boolean | undefined {
  const value = source?.[key];
  return typeof value === 'boolean' ? value : undefined;
}

function snippet(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return value.length > 1_000 ? `${value.slice(0, 1_000)}...` : value;
}

const SAFE_ERROR_BODY_KEYS = new Set([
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
const REDACTED_ERROR_BODY_VALUE = '[redacted]';

function redactErrorBodyValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'string') {
    return REDACTED_ERROR_BODY_VALUE;
  }

  if (Array.isArray(value)) {
    return value.length > 0 ? [REDACTED_ERROR_BODY_VALUE] : [];
  }

  if (typeof value === 'object') {
    if (depth >= 2) {
      return REDACTED_ERROR_BODY_VALUE;
    }

    const redactedObject: Record<string, unknown> = {};
    for (const [key, nestedValue] of Object.entries(value).slice(0, 20)) {
      if (SAFE_ERROR_BODY_KEYS.has(key)) {
        redactedObject[key] = redactErrorBodyValue(nestedValue, depth + 1);
      }
    }
    return redactedObject;
  }

  return REDACTED_ERROR_BODY_VALUE;
}

function sanitizeErrorBodySnippet(value: string | undefined): string | undefined {
  if (!value) return undefined;

  try {
    return JSON.stringify(redactErrorBodyValue(JSON.parse(value)));
  } catch {
    return REDACTED_ERROR_BODY_VALUE;
  }
}

function summarizeCompletionError(error: unknown): CompletionErrorSummary {
  const record = isRecord(error) ? error : undefined;
  const data = isRecord(record?.data) ? record.data : undefined;
  const cause = isRecord(record?.cause) ? record.cause : undefined;
  const errorName = error instanceof Error
    ? error.name
    : stringField(record, 'name') ?? 'UnknownError';
  const errorMessage = error instanceof Error
    ? error.message
    : stringField(record, 'message') ?? String(error);

  return {
    errorName,
    errorMessage,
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
    responseBodySnippet: snippet(
      sanitizeErrorBodySnippet(
        stringField(record, 'responseBodySnippet')
        ?? stringField(data, 'responseBodySnippet')
        ?? stringField(cause, 'responseBodySnippet')
        ?? stringField(record, 'responseBody')
        ?? stringField(data, 'responseBody')
        ?? stringField(cause, 'responseBody'),
      ),
    ),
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

function completionErrorPayload(summary: CompletionErrorSummary, adminBypass: boolean) {
  if (!adminBypass) {
    return { error: 'Proxy request failed' };
  }

  return {
    error: rawClientErrorMessage(summary),
    details: clientErrorDetails(summary),
  };
}

function isPrivateHost(hostname: string): boolean {
  // Block common private/reserved ranges and localhost
  if (hostname === 'localhost' || hostname === '[::1]') return true;
  if (hostname.endsWith('.local') || hostname.endsWith('.internal')) return true;
  const parts = hostname.split('.');
  if (parts.length === 4 && parts.every((p) => /^\d+$/.test(p))) {
    const [a, b] = parts.map(Number);
    if (a === 10) return true;                           // 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true;    // 172.16.0.0/12
    if (a === 192 && b === 168) return true;              // 192.168.0.0/16
    if (a === 127) return true;                           // 127.0.0.0/8
    if (a === 169 && b === 254) return true;              // link-local
    if (a === 0) return true;                             // 0.0.0.0/8
  }
  return false;
}

function authenticateAppRequest(request: Request, env: ProxyEnv): Response | null {
  const appSecret = env.APP_SECRET;
  if (!appSecret) {
    return null;
  }

  const authHeader = request.headers.get('Authorization');
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (token !== appSecret) {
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

function authenticateDiagnosticRequest(request: Request, env: ProxyEnv): RequestContext | Response {
  const authError = authenticateAppRequest(request, env);
  if (authError) {
    return authError;
  }

  return getRequestContext(request);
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

  const access = authenticateDiagnosticRequest(request, env);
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
  const authError = authenticateAppRequest(request, env);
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

  const rateCheck = await checkRateLimit(context.deviceId, context.authType, env.RATE_LIMIT, context.clientIp);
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

function authenticateSourceVerificationRequest(request: Request, env: ProxyEnv): RequestContext | Response {
  const authError = authenticateAppRequest(request, env);
  if (authError) {
    return authError;
  }

  return getRequestContext(request);
}

async function throttleSourceVerificationRequest(context: RequestContext, env: ProxyEnv): Promise<Response | null> {
  const rateCheck = await checkSourceVerificationRateLimit(
    context.deviceId,
    context.authType,
    env.RATE_LIMIT,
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

  await recordUsage(context.deviceId, context.authType, env.RATE_LIMIT, context.clientIp);
}

async function readResponseTextWithLimit(fetchResponse: Response, maxBytes: number): Promise<string | Response> {
  const contentLengthHeader = fetchResponse.headers.get('content-length');
  if (contentLengthHeader) {
    const contentLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      return json(413, { error: 'Fetched content too large' });
    }
  }

  if (!fetchResponse.body) {
    const bytes = new Uint8Array(await fetchResponse.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      return json(413, { error: 'Fetched content too large' });
    }

    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }

  const reader = fetchResponse.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    if (!value) {
      continue;
    }

    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel();
      return json(413, { error: 'Fetched content too large' });
    }

    chunks.push(value);
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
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

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    if (!value || value.byteLength === 0) {
      continue;
    }

    if (totalBytes + value.byteLength > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return json(413, { error: errorMessage });
    }

    chunks.push(value);
    totalBytes += value.byteLength;
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

async function readSourceVerifyPayload(request: Request): Promise<SourceVerifyRequest | Response> {
  const bodyText = await readRequestTextWithByteLimit(
    request,
    MAX_SOURCE_VERIFY_BODY_BYTES,
    'Source verification body too large',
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

  const fieldSizeError = hasOversizedSourceVerifyField(body);
  if (fieldSizeError) {
    return json(400, { error: 'Source verification field too large' });
  }

  const payload = normalizeSourceVerifyPayload(body);
  if (!payload) {
    return json(400, { error: 'Malformed source verification payload' });
  }

  if (payload.sources.length > MAX_SOURCE_VERIFY_SOURCES) {
    return json(400, { error: 'At most 25 sources can be verified at once' });
  }

  for (const source of payload.sources) {
    if (
      source.sourceId.length > MAX_SOURCE_VERIFY_SOURCE_ID_CHARS
      || source.url.length > MAX_SOURCE_VERIFY_URL_CHARS
      || (source.title !== undefined && source.title.length > MAX_SOURCE_VERIFY_TITLE_CHARS)
    ) {
      return json(400, { error: 'Source verification field too large' });
    }
  }

  return payload;
}

async function handleScrape(request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json(400, { error: 'Body must be valid JSON' });
  }

  if (!body || typeof body !== 'object' || typeof (body as Record<string, unknown>).url !== 'string') {
    return json(400, { error: 'Missing or invalid "url" field' });
  }

  const rawUrl = (body as Record<string, unknown>).url as string;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return json(400, { error: 'Invalid URL format' });
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return json(400, { error: 'Only HTTP and HTTPS URLs are allowed' });
  }

  if (isPrivateHost(parsed.hostname)) {
    return json(400, { error: 'URLs pointing to private/internal networks are not allowed' });
  }

  let fetchResponse: Response;
  try {
    fetchResponse = await fetch(parsed.href, {
      headers: { 'User-Agent': 'StudyForge/1.0 (+https://studyforge.app)' },
    });
  } catch (err) {
    console.error('[scrape] fetch error:', err);
    return json(502, { error: 'Failed to fetch URL' });
  }

  if (!fetchResponse.ok) {
    return json(502, { error: `URL returned HTTP ${fetchResponse.status}` });
  }

  const html = await readResponseTextWithLimit(fetchResponse, MAX_FETCHED_RESPONSE_BYTES);
  if (html instanceof Response) {
    return html;
  }

  // Strip HTML server-side — duplicating the client logic to keep the worker self-contained.
  let text = html;
  text = text.replace(/<script[\s\S]*?<\/script>/gi, ' ');
  text = text.replace(/<style[\s\S]*?<\/style>/gi, ' ');
  text = text.replace(/<nav[\s\S]*?<\/nav>/gi, ' ');
  text = text.replace(/<header[\s\S]*?<\/header>/gi, ' ');
  text = text.replace(/<footer[\s\S]*?<\/footer>/gi, ' ');
  text = text.replace(/<[^>]+>/g, ' ');
  text = decodeXmlEntities(text).replace(/&nbsp;/g, ' ');
  text = text.replace(/\s+/g, ' ').trim();

  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeXmlEntities(titleMatch[1].trim()) : undefined;

  return json(200, { text, ...(title ? { title } : {}) });
}

async function handleParse(request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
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

export async function handleProxyRequest(request: Request, env: ProxyEnv): Promise<Response> {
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
    const sourceAccess = authenticateSourceVerificationRequest(request, env);
    if (sourceAccess instanceof Response) {
      return sourceAccess;
    }

    const sourcePayload = await readSourceVerifyPayload(request);
    if (sourcePayload instanceof Response) {
      return sourcePayload;
    }

    const sourceThrottle = await throttleSourceVerificationRequest(sourceAccess, env);
    if (sourceThrottle) {
      return sourceThrottle;
    }

    return json(200, await verifySourceUrls(sourcePayload));
  }

  const access = await enforceRequestAccess(request, env);
  if (access instanceof Response) {
    return access;
  }
  const context = access;

  if (url.pathname === '/v1/scrape') {
    const response = await handleScrape(request);
    if (response.ok) {
      await recordRequestUsage(context, env);
    }
    return response;
  }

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
    && payload.request.system?.toLowerCase().includes('supplementary')
  ) {
    return json(503, { error: 'Research stage is temporarily disabled' });
  }

  const activeRequestEntered = context.adminBypass ? false : enterActiveRequest(deviceId);
  const leaveActiveRequestIfNeeded = () => {
    if (activeRequestEntered) {
      leaveActiveRequest(deviceId);
    }
  };

  if (!context.adminBypass && !activeRequestEntered) {
    return json(429, {
      error: 'Only one concurrent generation is allowed per device',
    });
  }

  const now = Date.now();
  cleanIdempotencyStore(now);

  const idempotencyKey = requestId ? `${deviceId}:${requestId}` : null;
  const bodyHash = hashBody(bodyText);

  if (idempotencyKey) {
    const existing = idempotencyStore.get(idempotencyKey);
    if (existing) {
      if (existing.hash !== bodyHash) {
        leaveActiveRequestIfNeeded();
        return json(409, { error: 'Idempotency key conflict for different payload' });
      }

      if (existing.inProgress) {
        leaveActiveRequestIfNeeded();
        return json(202, { status: 'in_progress' });
      }

      if (existing.response) {
        leaveActiveRequestIfNeeded();
        return json(200, existing.response);
      }
    }

    idempotencyStore.set(idempotencyKey, {
      hash: bodyHash,
      expiresAt: now + IDEMPOTENCY_TTL_MS,
      inProgress: true,
    });
  }

  let streamingResponse = false;

  try {
    const providerRoute = resolveProviderRoute(payload.providerId, authType, byokKey, env);
    const transport = selectTransport(env);
    const transportReq = toTransportRequest(payload, providerRoute);

    let responsePayload: ProxyCompletionResponse;
    let responseMetadata: Pick<
      TransportResult,
      'usage' | 'finishReason' | 'sources' | 'search' | 'stepCount' | 'toolCallCount'
    >;

    if (payload.structured && transport.generateStructured) {
      // Structured output — use generateObject() via transport
      const result = await transport.generateStructured(transportReq, CourseSchemaSchema);
      responseMetadata = result;
      responsePayload = {
        content: result.content,
        usage: result.usage,
        finishReason: result.finishReason,
        sources: result.sources,
      };
    } else if (payload.stream) {
      // Streaming — convert transport stream to SSE format.
      // Keep idempotency inProgress=true and active-request held until
      // the stream finishes, so concurrent requests get 202 / rejected.
      await recordRequestUsage(context, env);

      const stream = transport.stream(transportReq);
      const encoder = new TextEncoder();

      const cleanupStream = () => {
        if (idempotencyKey) {
          idempotencyStore.set(idempotencyKey, {
            hash: bodyHash,
            expiresAt: now + IDEMPOTENCY_TTL_MS,
            inProgress: false,
          });
        }
        leaveActiveRequestIfNeeded();
      };

      const readableStream = new ReadableStream({
        async pull(controller) {
          try {
            const { value, done } = await stream.next();
            if (done) {
              cleanupStream();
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
              cleanupStream();
              controller.close();
            }
          } catch (err) {
            cleanupStream();
            controller.error(err);
          }
        },
        cancel() {
          cleanupStream();
        },
      });

      // The stream manages its own cleanup via cleanupStream().
      // Signal the finally block to skip leaveActiveRequest.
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

    await recordRequestUsage(context, env);
    logCompletionUsage({
      payload,
      result: responseMetadata,
      authType,
      requestId,
      status: 200,
      bodyChars: bodyText.length,
      durationMs: Date.now() - completionStartedAt,
    });

    if (idempotencyKey) {
      idempotencyStore.set(idempotencyKey, {
        hash: bodyHash,
        expiresAt: now + IDEMPOTENCY_TTL_MS,
        inProgress: false,
        response: responsePayload,
      });
    }

    return json(200, responsePayload);
  } catch (error) {
    if (idempotencyKey) {
      const existing = idempotencyStore.get(idempotencyKey);
      if (existing) {
        existing.inProgress = false;
        idempotencyStore.set(idempotencyKey, existing);
      }
    }

    const summary = summarizeCompletionError(error);
    console.error({
      event: 'completion_error',
      stage: inferStage(payload),
      providerId: payload.providerId,
      modelId: payload.modelId,
      authType,
      requestId,
      structured: Boolean(payload.structured),
      stream: Boolean(payload.stream),
      toolsRequested: payload.request.tools ?? [],
      maxTokens: payload.request.maxTokens,
      bodyChars: bodyText.length,
      durationMs: Date.now() - completionStartedAt,
      ...summary,
    });
    return json(500, completionErrorPayload(summary, Boolean(context.adminBypass)));
  } finally {
    if (!streamingResponse) {
      leaveActiveRequestIfNeeded();
    }
  }
}
