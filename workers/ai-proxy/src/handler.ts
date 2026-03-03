import { checkRateLimit, enterActiveRequest, leaveActiveRequest, recordUsage } from './rate-limit.js';
import { resolveProviderRoute } from './providers.js';
import { VercelAITransport } from './transports/vercel-ai.js';
import { FetchTransport } from './transports/fetch.js';
import { CourseSchemaSchema } from './schema/course.schema.js';
import type { Transport, TransportRequest } from './transports/types.js';
import type {
  AuthType,
  ProxyCompletionRequest,
  ProxyCompletionResponse,
  ProxyEnv,
} from './types.js';

interface IdempotencyEntry {
  hash: string;
  expiresAt: number;
  inProgress: boolean;
  response?: ProxyCompletionResponse;
}

// Per-isolate on Cloudflare Workers — not shared across isolates.
const idempotencyStore = new Map<string, IdempotencyEntry>();
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_BODY_CHARS = 100_000;

const vercelAI = new VercelAITransport();
const fetchFallback = new FetchTransport();

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Device-ID,X-Auth-Type,X-BYOK-Key,X-Request-ID',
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

function isAuthType(value: string | null): value is AuthType {
  return value === 'free' || value === 'credits' || value === 'byok';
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

export async function handleProxyRequest(request: Request, env: ProxyEnv): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: withCors(),
    });
  }

  if (request.method !== 'POST') {
    return json(405, { error: 'Method not allowed' });
  }

  if (url.pathname !== '/v1/complete' && url.pathname !== '/chat/completions') {
    return json(404, { error: 'Not found' });
  }

  // Validate app-level authentication when APP_SECRET is configured.
  // Skipped in local dev (no secret set) so devs can test without secrets.
  const appSecret = env.APP_SECRET;
  if (appSecret) {
    const authHeader = request.headers.get('Authorization');
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (token !== appSecret) {
      return json(401, { error: 'Unauthorized' });
    }
  }

  const deviceId = request.headers.get('x-device-id')?.trim();
  const authTypeHeader = request.headers.get('x-auth-type');
  const byokKey = request.headers.get('x-byok-key');
  const requestId = request.headers.get('x-request-id')?.trim();

  if (!deviceId) {
    return json(400, { error: 'Missing X-Device-ID header' });
  }

  if (!isAuthType(authTypeHeader)) {
    return json(400, { error: 'Invalid or missing X-Auth-Type header' });
  }

  const authType = authTypeHeader;

  const bodyText = await request.text();
  if (!bodyText.trim()) {
    return json(400, { error: 'Missing request body' });
  }

  if (bodyText.length > MAX_BODY_CHARS) {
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

  const clientIp = request.headers.get('cf-connecting-ip')
    ?? request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
    ?? undefined;

  const rateCheck = await checkRateLimit(deviceId, authType, env.RATE_LIMIT, clientIp);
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

  if (!enterActiveRequest(deviceId)) {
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
        leaveActiveRequest(deviceId);
        return json(409, { error: 'Idempotency key conflict for different payload' });
      }

      if (existing.inProgress) {
        leaveActiveRequest(deviceId);
        return json(202, { status: 'in_progress' });
      }

      if (existing.response) {
        leaveActiveRequest(deviceId);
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

    if (payload.structured && transport.generateStructured) {
      // Structured output — use generateObject() via transport
      const result = await transport.generateStructured(transportReq, CourseSchemaSchema);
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
      await recordUsage(deviceId, authType, env.RATE_LIMIT, clientIp);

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
        leaveActiveRequest(deviceId);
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
      responsePayload = {
        content: result.content,
        usage: result.usage,
        finishReason: result.finishReason,
        sources: result.sources,
      };
    }

    await recordUsage(deviceId, authType, env.RATE_LIMIT, clientIp);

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

    const message = error instanceof Error ? error.message : String(error);
    return json(500, {
      error: 'Proxy request failed',
      details: message.slice(0, 200),
    });
  } finally {
    if (!streamingResponse) {
      leaveActiveRequest(deviceId);
    }
  }
}
