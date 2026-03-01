import { checkRateLimit, enterActiveRequest, leaveActiveRequest, recordUsage } from './rate-limit.js';
import { resolveProviderRoute } from './providers.js';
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

const idempotencyStore = new Map<string, IdempotencyEntry>();
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_BODY_CHARS = 100_000;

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

function mapOpenAIResponse(payload: Record<string, unknown>): ProxyCompletionResponse {
  const choices = (payload.choices as Array<Record<string, unknown>> | undefined) ?? [];
  const firstChoice = choices[0] ?? {};
  const message = (firstChoice.message as Record<string, unknown> | undefined) ?? {};
  const usage = (payload.usage as Record<string, unknown> | undefined) ?? {};

  return {
    content: (message.content as string | undefined) ?? '',
    usage: {
      inputTokens: Number(usage.prompt_tokens ?? 0),
      outputTokens: Number(usage.completion_tokens ?? 0),
    },
    finishReason: (firstChoice.finish_reason as string | undefined) ?? 'stop',
  };
}

function mapAnthropicResponse(payload: Record<string, unknown>): ProxyCompletionResponse {
  const contentBlocks = (payload.content as Array<Record<string, unknown>> | undefined) ?? [];
  const usage = (payload.usage as Record<string, unknown> | undefined) ?? {};

  const content = contentBlocks
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => String(block.text))
    .join('');

  return {
    content,
    usage: {
      inputTokens: Number(usage.input_tokens ?? 0),
      outputTokens: Number(usage.output_tokens ?? 0),
    },
    finishReason: (payload.stop_reason as string | undefined) ?? 'stop',
  };
}

function toAnthropicMessages(messages: ProxyCompletionRequest['request']['messages']) {
  return messages.map((message) => ({
    role: message.role === 'assistant' ? 'assistant' : 'user',
    content: message.content,
  }));
}

function toSSEPayload(responsePayload: ProxyCompletionResponse): string {
  const chunks: string[] = [];
  if (responsePayload.content) {
    chunks.push(`data: ${JSON.stringify({ done: false, delta: responsePayload.content })}\n\n`);
  }
  chunks.push(
    `data: ${JSON.stringify({
      done: true,
      delta: '',
      usage: responsePayload.usage,
      finishReason: responsePayload.finishReason,
    })}\n\n`,
  );
  return chunks.join('');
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

  try {
    const providerRoute = resolveProviderRoute(payload.providerId, authType, byokKey, env);
    const isAnthropic = providerRoute.providerId === 'anthropic';

    if (isAnthropic) {
      const upstreamResponse = await fetch(`${providerRoute.baseURL}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': providerRoute.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: payload.modelId,
          system: payload.request.system,
          messages: toAnthropicMessages(payload.request.messages),
          max_tokens: payload.request.maxTokens ?? 4096,
          temperature: payload.request.temperature,
          stream: false,
        }),
      });

      if (!upstreamResponse.ok) {
        const errorText = await upstreamResponse.text();
        throw new Error(`Upstream error (${upstreamResponse.status}): ${errorText || upstreamResponse.statusText}`);
      }

      const raw = (await upstreamResponse.json()) as Record<string, unknown>;
      const responsePayload = mapAnthropicResponse(raw);
      await recordUsage(deviceId, authType, env.RATE_LIMIT, clientIp);

      if (idempotencyKey) {
        idempotencyStore.set(idempotencyKey, {
          hash: bodyHash,
          expiresAt: now + IDEMPOTENCY_TTL_MS,
          inProgress: false,
          response: responsePayload,
        });
      }

      if (payload.stream) {
        return new Response(toSSEPayload(responsePayload), {
          status: 200,
          headers: withCors({
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          }),
        });
      }

      return json(200, responsePayload);
    }

    const messages = payload.request.system
      ? [{ role: 'system', content: payload.request.system }, ...payload.request.messages]
      : payload.request.messages;

    const upstreamResponse = await fetch(`${providerRoute.baseURL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${providerRoute.apiKey}`,
      },
      body: JSON.stringify({
        model: payload.modelId,
        messages,
        max_tokens: payload.request.maxTokens,
        temperature: payload.request.temperature,
        response_format: payload.request.responseFormat === 'json' ? { type: 'json_object' } : undefined,
        stream: Boolean(payload.stream),
      }),
    });

    if (!upstreamResponse.ok) {
      const errorText = await upstreamResponse.text();
      throw new Error(`Upstream error (${upstreamResponse.status}): ${errorText || upstreamResponse.statusText}`);
    }

    if (payload.stream) {
      await recordUsage(deviceId, authType, env.RATE_LIMIT, clientIp);

      if (idempotencyKey) {
        idempotencyStore.set(idempotencyKey, {
          hash: bodyHash,
          expiresAt: now + IDEMPOTENCY_TTL_MS,
          inProgress: false,
        });
      }

      const streamHeaders = withCors({
        'Content-Type': upstreamResponse.headers.get('content-type') ?? 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });

      return new Response(upstreamResponse.body, {
        status: 200,
        headers: streamHeaders,
      });
    }

    const raw = (await upstreamResponse.json()) as Record<string, unknown>;
    const responsePayload = mapOpenAIResponse(raw);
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
      details: message,
    });
  } finally {
    leaveActiveRequest(deviceId);
  }
}
