import {
  checkRateLimit,
  checkSourceVerificationRateLimit,
  recordUsage,
} from '../rate-limit.js';
import type { AuthType, ProxyEnv } from '../types.js';
import { json } from './http.js';
import { AI_INFRASTRUCTURE_LIMITS } from '@studyforge/generation-core/policy';

const MAX_BODY_CHARS = AI_INFRASTRUCTURE_LIMITS.proxyRequestBodyMaxChars;

function isAuthType(value: string | null): value is AuthType {
  return value === 'free' || value === 'credits' || value === 'byok';
}

export interface RequestContext {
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

export async function handleDiagnostic(request: Request, env: ProxyEnv, url: URL): Promise<Response> {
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

export async function authenticateRequestAccess(
  request: Request,
  env: ProxyEnv,
): Promise<RequestContext | Response> {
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

  return context;
}

export async function throttleGenerationRequest(
  context: RequestContext,
  env: ProxyEnv,
): Promise<Response | null> {
  if (context.adminBypass) {
    return null;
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

  return null;
}

export async function enforceRequestAccess(request: Request, env: ProxyEnv): Promise<RequestContext | Response> {
  const context = await authenticateRequestAccess(request, env);
  if (context instanceof Response) {
    return context;
  }

  const throttleResponse = await throttleGenerationRequest(context, env);
  return throttleResponse ?? context;
}

export async function authenticateUtilityRequest(request: Request, env: ProxyEnv): Promise<RequestContext | Response> {
  const context = await authenticateRequestAccess(request, env);
  if (context instanceof Response) {
    return context;
  }

  // Utility routes (scrape, source-verify) only need the auth tier for
  // throttling — never the BYOK key. Strip it defensively so a stale client
  // that still sends X-BYOK-Key gets byte-identical handling.
  return stripByokKey(context);
}

export async function throttleSourceUtilityRequest(context: RequestContext, env: ProxyEnv): Promise<Response | null> {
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

export async function recordRequestUsage(context: RequestContext, env: ProxyEnv): Promise<void> {
  if (context.adminBypass) {
    return;
  }

  await recordUsage(context.deviceId, context.authType, env.DEVICE_GUARD, context.clientIp);
}
