export const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Device-ID,X-Auth-Type,X-BYOK-Key,X-Request-ID,X-Admin-Bypass',
};

export function withCors(headers?: HeadersInit): Headers {
  const merged = new Headers(headers);
  Object.entries(CORS_HEADERS).forEach(([key, value]) => merged.set(key, value));
  return merged;
}

export function json(status: number, payload: unknown, headers?: HeadersInit) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: withCors({
      'Content-Type': 'application/json',
      ...(headers ?? {}),
    }),
  });
}
