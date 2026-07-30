import type {
  AuthType,
  ExecutionContext,
  GenerationOperationContext,
  ProxyCompletionRequest,
  ProxyCompletionResponse,
  ProxyEnv,
} from './types.js';

export type DebugCaptureOutcome = 'success' | 'failure';
export type DebugCapturePhase = 'request' | 'outcome';

export interface DebugCaptureMeta {
  captureAttemptId: string;
  requestId: string;
  stage: string;
  authType: AuthType;
  providerId: string;
  modelId: string;
  transport: string;
  operation?: GenerationOperationContext;
}

export interface DebugCaptureRequestDocument {
  schemaVersion: 1;
  kind: 'ai-request';
  capturedAt: string;
  meta: DebugCaptureMeta;
  payload: ProxyCompletionRequest;
}

export interface DebugCaptureOutcomeDocument {
  schemaVersion: 1;
  kind: 'ai-outcome';
  capturedAt: string;
  meta: DebugCaptureMeta;
  outcome: DebugCaptureOutcome;
  durationMs: number;
  response?: {
    clientPayload: ProxyCompletionResponse;
    transportMetadata: Record<string, unknown>;
  };
  error?: Record<string, unknown>;
}

export interface DebugCaptureChunk {
  event: 'ai_debug_capture';
  captureId: string;
  captureAttemptId: string;
  requestId: string;
  phase: DebugCapturePhase;
  severity: 'log' | 'error';
  chunkIndex: number;
  chunkCount: number;
  payloadJsonChunk: string;
}

export interface DebugCaptureReceipt {
  phase: DebugCapturePhase;
  chunkCount: number;
  byteLength: number;
}

const MAX_LOG_CHUNK_BYTES = 48 * 1024;
const CIRCULAR_VALUE = '[Circular]';

const AUTHENTICATION_HEADER_NAMES = new Set([
  'authorization',
  'proxyauthorization',
  'cookie',
  'setcookie',
  'apikey',
  'xapikey',
  'accesskey',
  'secretkey',
  'providerkey',
  'byokkey',
  'appsecret',
  'adminsecret',
  'clientsecret',
  'sentrydsn',
  'xauthtoken',
  'accesstoken',
  'refreshtoken',
  'password',
]);

interface SerializationState {
  readonly secrets: string[];
  readonly ancestors: Set<object>;
}

function normalizedFieldName(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isAuthenticationHeader(key: string): boolean {
  return AUTHENTICATION_HEADER_NAMES.has(normalizedFieldName(key));
}

function isHeaderContainer(key: string): boolean {
  return normalizedFieldName(key).endsWith('headers');
}

function scrubString(value: string, secrets: string[]): string {
  let scrubbed = value;
  for (const secret of secrets) {
    scrubbed = scrubbed.split(secret).join('[redacted]');
  }
  return scrubbed;
}

function normalizedSecrets(secrets: string[]): string[] {
  return [...new Set(secrets.filter((secret) => secret.length > 0))]
    .sort((left, right) => right.length - left.length);
}

function propertyValue(source: object, key: string): unknown {
  try {
    return (source as Record<string, unknown>)[key];
  } catch (error) {
    return error instanceof Error
      ? `[Property access failed: ${error.name}: ${error.message}]`
      : '[Property access failed]';
  }
}

function serializeError(
  error: Error,
  state: SerializationState,
): Record<string, unknown> {
  const result: Record<string, unknown> = {
    name: scrubString(error.name, state.secrets),
    message: scrubString(error.message, state.secrets),
  };
  if (error.stack) {
    result.stack = scrubString(error.stack, state.secrets);
  }

  const keys = new Set(Object.keys(error));
  if ('cause' in error) {
    keys.add('cause');
  }

  for (const key of keys) {
    if (key === 'name' || key === 'message' || key === 'stack') {
      continue;
    }

    const serialized = serializeValue(
      propertyValue(error, key),
      state,
      isHeaderContainer(key),
    );
    if (serialized !== undefined) {
      result[scrubString(key, state.secrets)] = serialized;
    }
  }
  return result;
}

function serializeObject(
  value: object,
  state: SerializationState,
  insideHeaders: boolean,
): unknown {
  if (state.ancestors.has(value)) {
    return CIRCULAR_VALUE;
  }

  state.ancestors.add(value);
  try {
    if (value instanceof Error) {
      return serializeError(value, state);
    }
    if (value instanceof Date) {
      return value.toISOString();
    }
    if (Array.isArray(value)) {
      return value.map((item) => serializeValue(item, state, false) ?? null);
    }

    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (insideHeaders && isAuthenticationHeader(key)) {
        continue;
      }

      const serialized = serializeValue(
        propertyValue(value, key),
        state,
        isHeaderContainer(key),
      );
      if (serialized !== undefined) {
        result[scrubString(key, state.secrets)] = serialized;
      }
    }
    return result;
  } finally {
    state.ancestors.delete(value);
  }
}

function serializeValue(
  value: unknown,
  state: SerializationState,
  insideHeaders: boolean,
): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return Number.isFinite(value as number) || typeof value !== 'number' ? value : String(value);
  }
  if (typeof value === 'string') {
    return scrubString(value, state.secrets);
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') {
    return undefined;
  }
  return serializeObject(value, state, insideHeaders);
}

function captureDocumentJson(value: unknown, secrets: string[]): string {
  const serialized = serializeValue(value, {
    secrets: normalizedSecrets(secrets),
    ancestors: new Set<object>(),
  }, false);
  return JSON.stringify(serialized);
}

function captureErrorFields(error: unknown, secrets: string[]): {
  errorName: string;
  errorMessage: string;
} {
  const scrubbedSecrets = normalizedSecrets(secrets);
  if (error instanceof Error) {
    return {
      errorName: scrubString(error.name, scrubbedSecrets),
      errorMessage: scrubString(error.message, scrubbedSecrets),
    };
  }
  return {
    errorName: 'UnknownError',
    errorMessage: scrubString(String(error), scrubbedSecrets),
  };
}

function safeLogCaptureError(options: {
  requestId: string;
  phase: DebugCapturePhase;
  error: unknown;
  secrets: string[];
}): void {
  try {
    console.error({
      event: 'ai_debug_capture_error',
      requestId: options.requestId,
      phase: options.phase,
      ...captureErrorFields(options.error, options.secrets),
    });
  } catch {
    // Debug telemetry is deliberately fail-open and cannot alter a Forge run.
  }
}

function splitUtf8(value: string): string[] {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const bytes = encoder.encode(value);
  const chunks: string[] = [];

  for (let offset = 0; offset < bytes.length;) {
    let end = Math.min(offset + MAX_LOG_CHUNK_BYTES, bytes.length);
    if (end < bytes.length) {
      while (end > offset && (bytes[end] & 0xc0) === 0x80) {
        end -= 1;
      }
    }
    chunks.push(decoder.decode(bytes.subarray(offset, end)));
    offset = end;
  }

  return chunks.length > 0 ? chunks : [''];
}

function enqueueCapture(options: {
  captureAttemptId: string;
  requestId: string;
  phase: DebugCapturePhase;
  document: unknown;
  secrets: string[];
  severity: 'log' | 'error';
  env: ProxyEnv;
  ctx?: ExecutionContext;
}): DebugCaptureReceipt | undefined {
  try {
    const queue = options.env.AI_DEBUG_LOG_QUEUE;
    if (!queue || !options.ctx) {
      // The Express development shim intentionally has neither binding nor a
      // Workers ExecutionContext. Wrangler validates the production binding.
      return undefined;
    }

    const serialized = captureDocumentJson(options.document, options.secrets);
    const chunks = splitUtf8(serialized);
    const scrubbedSecrets = normalizedSecrets(options.secrets);
    const requestId = scrubString(options.requestId, scrubbedSecrets);
    if (!options.captureAttemptId) {
      throw new Error('AI debug capture attempt ID is unavailable.');
    }
    const captureId = `${options.captureAttemptId}:${options.phase}`;
    const delivery = Promise.all(chunks.map((payloadJsonChunk, chunkIndex) =>
      Promise.resolve().then(() => queue.send({
        event: 'ai_debug_capture',
        captureId,
        captureAttemptId: options.captureAttemptId,
        requestId,
        phase: options.phase,
        severity: options.severity,
        chunkIndex,
        chunkCount: chunks.length,
        payloadJsonChunk,
      }))
    )).catch((error) => {
      safeLogCaptureError({ ...options, error });
    });

    try {
      options.ctx.waitUntil(delivery);
    } catch (error) {
      safeLogCaptureError({ ...options, error });
      return undefined;
    }

    return {
      phase: options.phase,
      chunkCount: chunks.length,
      byteLength: new TextEncoder().encode(serialized).byteLength,
    };
  } catch (error) {
    safeLogCaptureError({ ...options, error });
    return undefined;
  }
}

export function captureDebugRequest(options: {
  meta: DebugCaptureMeta;
  payload: ProxyCompletionRequest;
  secrets: string[];
  env: ProxyEnv;
  ctx?: ExecutionContext;
}): DebugCaptureReceipt | undefined {
  const document: DebugCaptureRequestDocument = {
    schemaVersion: 1,
    kind: 'ai-request',
    capturedAt: new Date().toISOString(),
    meta: options.meta,
    payload: options.payload,
  };
  return enqueueCapture({
    captureAttemptId: options.meta.captureAttemptId,
    requestId: options.meta.requestId,
    phase: 'request',
    document,
    secrets: options.secrets,
    severity: 'log',
    env: options.env,
    ctx: options.ctx,
  });
}

export function captureDebugOutcome(options: {
  meta: DebugCaptureMeta;
  outcome: DebugCaptureOutcome;
  durationMs: number;
  response?: DebugCaptureOutcomeDocument['response'];
  error?: unknown;
  secrets: string[];
  env: ProxyEnv;
  ctx?: ExecutionContext;
}): DebugCaptureReceipt | undefined {
  const document = {
    schemaVersion: 1,
    kind: 'ai-outcome',
    capturedAt: new Date().toISOString(),
    meta: options.meta,
    outcome: options.outcome,
    durationMs: options.durationMs,
    ...(options.response ? { response: options.response } : {}),
    ...(options.error === undefined ? {} : { error: options.error }),
  };
  return enqueueCapture({
    captureAttemptId: options.meta.captureAttemptId,
    requestId: options.meta.requestId,
    phase: 'outcome',
    document,
    secrets: options.secrets,
    severity: options.outcome === 'failure' ? 'error' : 'log',
    env: options.env,
    ctx: options.ctx,
  });
}
