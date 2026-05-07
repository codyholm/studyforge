import {
  classifyReadableTextFailure,
  extractReadableText,
  extractTitle,
  normalizeReadableWhitespace,
} from '../../../lib/ai/source-readability.js';
import { classifyUnsafeSourceUrl } from '../../../lib/ai/source-url-safety.js';
import type {
  SourceVerifyFailureReason,
  SourceVerifyRequest,
  SourceVerifyResponse,
  SourceVerifyResult,
} from './types.js';

const MAX_REDIRECT_HOPS = 5;
const VERIFY_PREFIX_BYTES = 64 * 1024;
const MAX_VERIFY_RESPONSE_BYTES = 10 * 1024 * 1024;
const SOURCE_VERIFIER_USER_AGENT = 'StudyForge Source Verifier/1.0 (+https://studyforge.app)';
const ACCEPTED_CONTENT_TYPES = new Set([
  'text/html',
  'text/plain',
  'application/xhtml+xml',
]);

function failure(
  source: SourceVerifyRequest['sources'][number],
  reason: SourceVerifyFailureReason,
  message: string,
): SourceVerifyResult {
  return {
    sourceId: source.sourceId,
    ok: false,
    failure: {
      sourceId: source.sourceId,
      url: source.url,
      ...(source.title ? { title: source.title } : {}),
      origin: source.origin,
      reason,
      message,
      relatedVerifiedSourceIds: [],
    },
  };
}

function redirectLocation(response: Response, currentUrl: string): string | null {
  if (![301, 302, 303, 307, 308].includes(response.status)) {
    return null;
  }

  const location = response.headers.get('location');
  if (!location) {
    return null;
  }

  try {
    return new URL(location, currentUrl).href;
  } catch {
    return null;
  }
}

function contentTypeValue(response: Response): string | undefined {
  return response.headers.get('content-type')?.trim() || undefined;
}

function contentTypeBase(contentType: string | undefined): string {
  return contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
}

function hasExcessiveDeclaredSize(response: Response): boolean {
  const contentLengthHeader = response.headers.get('content-length');
  if (!contentLengthHeader) {
    return false;
  }

  const contentLength = Number.parseInt(contentLengthHeader, 10);
  return Number.isFinite(contentLength) && contentLength > MAX_VERIFY_RESPONSE_BYTES;
}

function failureReasonForStatus(status: number): SourceVerifyFailureReason {
  return status === 401 || status === 403 || status === 429 ? 'blocked' : 'unreachable';
}

async function readResponsePrefix(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    return '';
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (totalBytes < maxBytes) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    if (!value || value.byteLength === 0) {
      continue;
    }

    const remaining = maxBytes - totalBytes;
    const chunk = value.byteLength > remaining ? value.slice(0, remaining) : value;
    chunks.push(chunk);
    totalBytes += chunk.byteLength;

    if (value.byteLength > remaining) {
      await reader.cancel();
      break;
    }
  }

  if (totalBytes >= maxBytes) {
    await reader.cancel().catch(() => undefined);
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

export async function fetchWithManualRedirects(rawUrl: string): Promise<
  | { ok: true; response: Response; finalUrl: string }
  | { ok: false; reason: SourceVerifyFailureReason; message: string }
> {
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    if (classifyUnsafeSourceUrl(currentUrl)) {
      return { ok: false, reason: 'unsafe-url', message: 'URL is not safe to fetch.' };
    }

    let response: Response;
    try {
      response = await fetch(currentUrl, {
        redirect: 'manual',
        headers: {
          'User-Agent': SOURCE_VERIFIER_USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1',
        },
      });
    } catch {
      return { ok: false, reason: 'unreachable', message: 'Source could not be reached.' };
    }

    const location = redirectLocation(response, currentUrl);
    if (!location) {
      if (classifyUnsafeSourceUrl(currentUrl)) {
        return { ok: false, reason: 'unsafe-url', message: 'Final URL is not safe to fetch.' };
      }
      return { ok: true, response, finalUrl: currentUrl };
    }

    if (classifyUnsafeSourceUrl(location)) {
      return { ok: false, reason: 'unsafe-url', message: 'Redirect target is not safe to fetch.' };
    }

    currentUrl = location;
  }

  return { ok: false, reason: 'unreachable', message: 'Too many redirects.' };
}

export async function readResponseTextWithLimit(
  response: Response,
  maxBytes: number,
): Promise<
  | { ok: true; text: string }
  | { ok: false; reason: SourceVerifyFailureReason; message: string }
> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const contentLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      return { ok: false, reason: 'too-large', message: 'Fetched content too large' };
    }
  }

  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      return { ok: false, reason: 'too-large', message: 'Fetched content too large' };
    }

    return {
      ok: true,
      text: new TextDecoder('utf-8', { fatal: false }).decode(bytes),
    };
  }

  const reader = response.body.getReader();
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
      await reader.cancel().catch(() => undefined);
      return { ok: false, reason: 'too-large', message: 'Fetched content too large' };
    }

    chunks.push(value);
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return {
    ok: true,
    text: new TextDecoder('utf-8', { fatal: false }).decode(bytes),
  };
}

export async function scrapeReadableSourceUrl(
  rawUrl: string,
  maxBytes: number,
): Promise<
  | { ok: true; text: string; title?: string; finalUrl: string; contentType?: string }
  | { ok: false; reason: SourceVerifyFailureReason; message: string; status?: number }
> {
  if (classifyUnsafeSourceUrl(rawUrl)) {
    return { ok: false, reason: 'unsafe-url', message: 'URL is not safe to fetch.' };
  }

  const fetched = await fetchWithManualRedirects(rawUrl);
  if (!fetched.ok) {
    return fetched;
  }

  const { response, finalUrl } = fetched;
  if (!response.ok) {
    return {
      ok: false,
      reason: failureReasonForStatus(response.status),
      message: `URL returned HTTP ${response.status}`,
      status: response.status,
    };
  }

  const contentType = contentTypeValue(response);
  const baseContentType = contentTypeBase(contentType);
  if (!ACCEPTED_CONTENT_TYPES.has(baseContentType)) {
    return { ok: false, reason: 'unsupported-content-type', message: 'Source content type is not supported.' };
  }

  const body = await readResponseTextWithLimit(response, maxBytes);
  if (!body.ok) {
    return body;
  }

  const isPlainText = baseContentType === 'text/plain';
  const text = isPlainText
    ? normalizeReadableWhitespace(body.text)
    : extractReadableText(body.text);
  const readableFailure = classifyReadableTextFailure(text, body.text);
  if (readableFailure) {
    return {
      ok: false,
      reason: readableFailure,
      message: 'Source does not expose enough readable text for ingestion.',
    };
  }

  const title = isPlainText ? null : extractTitle(body.text);

  return {
    ok: true,
    text,
    ...(title ? { title } : {}),
    finalUrl,
    ...(contentType ? { contentType } : {}),
  };
}

async function verifyOneSourceUnsafe(source: SourceVerifyRequest['sources'][number]): Promise<SourceVerifyResult> {
  if (classifyUnsafeSourceUrl(source.url)) {
    return failure(source, 'unsafe-url', 'URL is not safe to fetch.');
  }

  const fetched = await fetchWithManualRedirects(source.url);
  if (!fetched.ok) {
    return failure(source, fetched.reason, fetched.message);
  }

  const { response, finalUrl } = fetched;
  if (!response.ok) {
    const reason = failureReasonForStatus(response.status);
    return failure(source, reason, 'Source returned an unsuccessful HTTP status.');
  }

  const contentType = contentTypeValue(response);
  const baseContentType = contentTypeBase(contentType);
  if (!ACCEPTED_CONTENT_TYPES.has(baseContentType)) {
    return failure(source, 'unsupported-content-type', 'Source content type is not supported.');
  }

  if (hasExcessiveDeclaredSize(response)) {
    return failure(source, 'too-large', 'Source response is too large to verify.');
  }

  const prefix = await readResponsePrefix(response, VERIFY_PREFIX_BYTES);
  const isPlainText = baseContentType === 'text/plain';
  const readableText = isPlainText
    ? normalizeReadableWhitespace(prefix)
    : extractReadableText(prefix);
  const readableFailure = classifyReadableTextFailure(readableText, prefix);

  if (readableFailure) {
    return failure(source, readableFailure, 'Source does not expose enough readable text for verification.');
  }

  const fetchedTitle = isPlainText ? null : extractTitle(prefix);

  return {
    sourceId: source.sourceId,
    ok: true,
    verified: {
      status: 'verified',
      finalUrl,
      ...(fetchedTitle ? { fetchedTitle } : {}),
      ...(contentType ? { contentType } : {}),
      textPreviewChars: readableText.length,
    },
  };
}

async function verifyOneSource(source: SourceVerifyRequest['sources'][number]): Promise<SourceVerifyResult> {
  try {
    return await verifyOneSourceUnsafe(source);
  } catch {
    return failure(source, 'unreachable', 'Source could not be verified.');
  }
}

export async function verifySourceUrls(request: SourceVerifyRequest): Promise<SourceVerifyResponse> {
  const results: SourceVerifyResult[] = [];

  for (const source of request.sources) {
    results.push(await verifyOneSource(source));
  }

  return { results };
}
