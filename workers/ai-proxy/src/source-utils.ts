import {
  classifyReadableTextFailure,
  extractReadableText,
  extractTitle,
  normalizeReadableWhitespace,
} from './source-readability.js';
import {
  classifyUnsafeSourceUrl,
  classifyUnsafeSourceUrlResolved,
  type SourceHostResolver,
} from './source-url-safety.js';
import { resolveHostIps } from './dns-resolve.js';
import { concatChunks, readBoundedStream } from './bounded-reader.js';
import type {
  SourceVerifyFailureReason,
  SourceVerifyRequest,
  SourceVerifyResponse,
  SourceVerifyResult,
} from './types.js';

const MAX_REDIRECT_HOPS = 5;
const VERIFY_PREFIX_BYTES = 64 * 1024;
const SOURCE_VERIFIER_USER_AGENT = 'StudyForge Source Verifier/1.0 (+https://studyforge.app)';
const ACCEPTED_CONTENT_TYPES = new Set([
  'text/html',
  'text/plain',
  'application/xhtml+xml',
]);

// Per-source upstream fetch budget, applied as one shared AbortSignal across
// the entire redirect chain (see fetchWithManualRedirects) — NOT per hop — so a
// multi-hop chain cannot multiply it (a 6-hop chain is still bounded to ~10s of fetch
// time, not 6 x 10s). The WHATWG `fetch` signal aborts the WHOLE operation —
// connection, headers, AND the response-body stream read the caller performs on the
// returned response — so this one signal bounds a slow server AND a stalled body
// stream (verified: a signal-wired ReadableStream errors its pending read on abort).
// NOTE: unlike /v1/complete (whose transports apply AI_BUDGETS.requestTimeoutMs=600s),
// verifySourceUrls/handleScrape have NO outer request wrap — this per-chain bound plus
// the batch budget below are the ONLY app-level limits on these routes; Cloudflare
// platform wall-time is the backstop.
const SOURCE_FETCH_TIMEOUT_MS = 10_000;

// Cumulative wall-clock budget for one /v1/source/verify batch (<=25 sources).
// Each source's fetch time is bounded to ~SOURCE_FETCH_TIMEOUT_MS by the per-chain
// signal; this caps the sequential SUM. The check runs BETWEEN sources (a start-gate,
// not a hard per-source deadline: a source already in flight still runs to its own
// per-chain bound, and DoH resolution per hop adds up to MAX_REDIRECT_HOPS x
// DNS_RESOLVE_TIMEOUT_MS), so the batch worst case is roughly this budget plus one more
// source's chain bound — well within Cloudflare wall-time. Uses Date.now() elapsed —
// normal Worker runtime, not the workflow sandbox, so wall-clock reads are fine.
export const SOURCE_VERIFY_TOTAL_BUDGET_MS = 25_000;

// The worker enforces its own Cloudflare subrequest budget for a
// /v1/source/verify batch so a large batch degrades to partial per-source results
// instead of dying with a platform "too many subrequests" resource error. Every
// fetch() is a subrequest: each fresh host costs an A + AAAA DoH pair (2, see
// dns-resolve.ts resolveHostIps) plus one source fetch; hosts repeated across the
// batch reuse the ONE batch-scoped resolver below (0 extra DoH). 45 = the documented
// Free-tier cap (50) minus headroom for the batch's 2 KV throttle ops plus margin
// (KV binding ops are NOT counted here). On a paid plan the higher cap simply never
// trips this; it stays as graceful-degradation insurance. Exported for its tests.
export const SOURCE_VERIFY_SUBREQUEST_BUDGET = 45;

// A DoH resolution issues an A + AAAA pair, so it costs 2 subrequests; a source or
// redirect fetch costs 1. A brand-new source therefore needs at least a DoH pair plus
// one fetch = 3 subrequests before it can be verified.
const DOH_SUBREQUEST_COST = 2;
const SOURCE_FETCH_SUBREQUEST_COST = 1;
const MIN_SOURCE_SUBREQUEST_COST = DOH_SUBREQUEST_COST + SOURCE_FETCH_SUBREQUEST_COST;

// Shared mutable subrequest budget threaded through one verify batch. `remaining` is
// decremented at the moment a subrequest is actually ISSUED — a DoH pair inside the
// resolver, a source fetch at the fetch site — never speculatively, so it can never go
// negative. `exhausted` is a sticky flag the resolver raises when it has to REFUSE a
// DoH pair it cannot afford: the caller must then abort that source with 'timeout'
// BEFORE fetching, so we never fetch a URL whose DNS we could not check. A refused
// resolve must NOT silently become a fail-open (that would drop the SSRF
// precheck to save budget).
export interface SourceSubrequestBudget {
  remaining: number;
  exhausted: boolean;
}

export function createSourceSubrequestBudget(
  remaining = SOURCE_VERIFY_SUBREQUEST_BUDGET,
): SourceSubrequestBudget {
  return { remaining, exhausted: false };
}

export function consumeSourceSubrequest(budget: SourceSubrequestBudget): boolean {
  if (budget.remaining < 1) {
    budget.exhausted = true;
    return false;
  }
  budget.remaining -= 1;
  return true;
}

// AbortSignal.timeout rejects a fetch (or aborts a body-stream read) with a
// TimeoutError; a manual abort surfaces as AbortError. Both mean "we hit our own
// deadline", distinct from an upstream connection failure.
function isFetchTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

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

// Memoizes DoH resolution per hostname so following redirects across the same host
// does not re-resolve it. Caching the in-flight promise also collapses concurrent
// lookups for the same host. When a batch `budget` is threaded in through
// verifySourceUrls, the same resolver is shared across every source, so a host
// repeated across the batch resolves once; the scrape path passes no budget and gets
// a fresh per-chain resolver (today's behavior, unchanged).
//
// This closure is the single DoH accounting point: classifyUnsafeSourceUrlResolved
// only calls it for a real (non-IP-literal) hostname, and the cache collapses repeats,
// so a cache MISS is exactly the cost-2 case and a cache HIT is exactly cost-0 — no
// need to re-derive IP-literal-ness here.
export function createRequestHostResolver(budget?: SourceSubrequestBudget): SourceHostResolver {
  const cache = new Map<string, Promise<string[]>>();
  return (hostname: string) => {
    const cached = cache.get(hostname);
    if (cached) {
      return cached; // cache hit: 0 subrequests
    }
    if (budget) {
      if (budget.remaining < DOH_SUBREQUEST_COST) {
        // Can't afford the A + AAAA pair. Raise the sticky flag and refuse: the caller
        // sees it and fails the source 'timeout' before any fetch, so a budget-refused
        // resolve never degrades into a silent SSRF fail-open.
        budget.exhausted = true;
        return Promise.reject(new Error('source-verify subrequest budget exhausted'));
      }
      budget.remaining -= DOH_SUBREQUEST_COST; // reserve the A + AAAA subrequests
    }
    // Cache the in-flight promise so redirects/repeats within the batch reuse it, but
    // evict it if it REJECTS: a transport-level DoH failure must not stay cached and
    // fail-open for every later same-host source in the batch — dropping it lets a
    // later same-host source retry (reserving a fresh DoH pair through the guard
    // above). The 2 already reserved are NOT refunded: those fetches were genuinely
    // issued, so the budget must keep counting them (a retry reserves a fresh 2 and
    // still cannot overrun). Successful resolutions stay cached for the batch.
    const pending = resolveHostIps(hostname).catch((error) => {
      cache.delete(hostname);
      throw error;
    });
    cache.set(hostname, pending);
    return pending;
  };
}

export async function fetchWithManualRedirects(
  rawUrl: string,
  options?: { resolve?: SourceHostResolver; budget?: SourceSubrequestBudget },
): Promise<
  | { ok: true; response: Response; finalUrl: string }
  | { ok: false; reason: SourceVerifyFailureReason; message: string }
> {
  let currentUrl = rawUrl;
  // Reuse the batch-scoped resolver when provided (verifySourceUrls) so hosts
  // repeated across the whole batch share one DoH resolution; otherwise (scrape path)
  // a fresh per-chain resolver keeps today's behavior exactly. The optional batch
  // budget bounds this chain's fetch subrequests; when absent, no budget is enforced.
  const resolve = options?.resolve ?? createRequestHostResolver();
  const budget = options?.budget;
  // One budget for the WHOLE redirect chain: every hop's fetch (and the final hop's
  // body-stream read, which the caller performs on the returned response) shares this
  // signal, so a multi-hop chain can't multiply the per-fetch budget. The elapsed
  // check below also stops starting further hops (and their DoH lookups) once the
  // budget is spent, bounding a DoH-heavy chain too.
  const chainDeadline = Date.now() + SOURCE_FETCH_TIMEOUT_MS;
  const chainSignal = AbortSignal.timeout(SOURCE_FETCH_TIMEOUT_MS);

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    if (Date.now() >= chainDeadline) {
      return { ok: false, reason: 'timeout', message: 'Source fetch timed out.' };
    }

    const classification = await classifyUnsafeSourceUrlResolved(currentUrl, { resolve });
    // The resolver refused a DoH pair it couldn't afford: abort BEFORE fetching so we
    // never fetch a URL whose DNS we could not check. Checked before `classification`
    // because a refused resolve fails open (null), so it must not fall through to fetch.
    if (budget?.exhausted) {
      return { ok: false, reason: 'timeout', message: 'Source verification subrequest budget exhausted.' };
    }
    if (classification) {
      return { ok: false, reason: 'unsafe-url', message: 'URL is not safe to fetch.' };
    }

    // Reserve this hop's source fetch. Never issue a fetch that would take the count
    // past the budget (the batch-budget invariant).
    if (budget) {
      if (budget.remaining < SOURCE_FETCH_SUBREQUEST_COST) {
        return { ok: false, reason: 'timeout', message: 'Source verification subrequest budget exhausted.' };
      }
      budget.remaining -= SOURCE_FETCH_SUBREQUEST_COST;
    }

    let response: Response;
    try {
      response = await fetch(currentUrl, {
        redirect: 'manual',
        signal: chainSignal,
        headers: {
          'User-Agent': SOURCE_VERIFIER_USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1',
        },
      });
    } catch (error) {
      if (isFetchTimeoutError(error)) {
        return { ok: false, reason: 'timeout', message: 'Source fetch timed out.' };
      }
      return { ok: false, reason: 'unreachable', message: 'Source could not be reached.' };
    }

    const location = redirectLocation(response, currentUrl);
    if (!location) {
      return { ok: true, response, finalUrl: currentUrl };
    }

    const redirectClassification = await classifyUnsafeSourceUrlResolved(location, { resolve });
    if (budget?.exhausted) {
      return { ok: false, reason: 'timeout', message: 'Source verification subrequest budget exhausted.' };
    }
    if (redirectClassification) {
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

  const result = await readBoundedStream(response.body.getReader(), { maxBytes });
  if (result.overflowed) {
    return { ok: false, reason: 'too-large', message: 'Fetched content too large' };
  }

  return {
    ok: true,
    text: new TextDecoder('utf-8', { fatal: false }).decode(
      concatChunks(result.chunks, result.totalBytes),
    ),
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

  let body: Awaited<ReturnType<typeof readResponseTextWithLimit>>;
  try {
    body = await readResponseTextWithLimit(response, maxBytes);
  } catch (error) {
    // A stalled body stream is aborted by the fetch's timeout signal (see
    // SOURCE_FETCH_TIMEOUT_MS) — surface it as 'timeout', not a generic error.
    if (isFetchTimeoutError(error)) {
      return { ok: false, reason: 'timeout', message: 'Source fetch timed out.' };
    }
    throw error;
  }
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

export interface ResearchInspectionOptions {
  resolve: SourceHostResolver;
  budget: SourceSubrequestBudget;
  deadline: number;
  maxFetchBytes: number;
  maxExcerptBytes: number;
}

export type ResearchInspectionResult =
  | { ok: true; text: string; title?: string; finalUrl: string; contentType?: string }
  | { ok: false; reason: SourceVerifyFailureReason; message: string; status?: number };

export function utf8Prefix(text: string, maxBytes: number): string {
  const encoded = new TextEncoder().encode(text);
  if (encoded.byteLength <= maxBytes) {
    return text;
  }

  const decoder = new TextDecoder('utf-8', { fatal: true });
  let prefixBytes = Math.max(0, maxBytes);
  while (prefixBytes > 0) {
    try {
      return decoder.decode(encoded.subarray(0, prefixBytes));
    } catch {
      prefixBytes -= 1;
    }
  }
  return '';
}

export async function inspectReadableSourceUrl(
  rawUrl: string,
  options: ResearchInspectionOptions,
): Promise<ResearchInspectionResult> {
  if (Date.now() >= options.deadline) {
    return { ok: false, reason: 'timeout', message: 'Source inspection budget exceeded.' };
  }
  if (classifyUnsafeSourceUrl(rawUrl)) {
    return { ok: false, reason: 'unsafe-url', message: 'URL is not safe to fetch.' };
  }

  const fetched = await fetchWithManualRedirects(rawUrl, {
    resolve: options.resolve,
    budget: options.budget,
  });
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

  let body: Awaited<ReturnType<typeof readResponseTextWithLimit>>;
  try {
    body = await readResponseTextWithLimit(response, options.maxFetchBytes);
  } catch (error) {
    if (isFetchTimeoutError(error)) {
      return { ok: false, reason: 'timeout', message: 'Source fetch timed out.' };
    }
    throw error;
  }
  if (!body.ok) {
    return body;
  }

  const isPlainText = baseContentType === 'text/plain';
  const readableText = isPlainText
    ? normalizeReadableWhitespace(body.text)
    : extractReadableText(body.text);
  const readableFailure = classifyReadableTextFailure(readableText, body.text);
  if (readableFailure) {
    return {
      ok: false,
      reason: readableFailure,
      message: 'Source does not expose enough readable text for inspection.',
    };
  }

  const title = isPlainText ? null : extractTitle(body.text);
  return {
    ok: true,
    text: utf8Prefix(readableText, options.maxExcerptBytes),
    ...(title ? { title } : {}),
    finalUrl,
    ...(contentType ? { contentType } : {}),
  };
}

async function verifyOneSourceUnsafe(
  source: SourceVerifyRequest['sources'][number],
  resolve: SourceHostResolver,
  budget: SourceSubrequestBudget,
): Promise<SourceVerifyResult> {
  if (classifyUnsafeSourceUrl(source.url)) {
    return failure(source, 'unsafe-url', 'URL is not safe to fetch.');
  }

  const fetched = await fetchWithManualRedirects(source.url, { resolve, budget });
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

  let prefix: string;
  try {
    prefix = await readResponsePrefix(response, VERIFY_PREFIX_BYTES);
  } catch (error) {
    // A stalled body stream is aborted by the fetch's timeout signal — surface it
    // as 'timeout'. Other read errors re-throw to the 'unreachable' catch below.
    if (isFetchTimeoutError(error)) {
      return failure(source, 'timeout', 'Source fetch timed out.');
    }
    throw error;
  }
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

async function verifyOneSource(
  source: SourceVerifyRequest['sources'][number],
  resolve: SourceHostResolver,
  budget: SourceSubrequestBudget,
): Promise<SourceVerifyResult> {
  try {
    return await verifyOneSourceUnsafe(source, resolve, budget);
  } catch {
    return failure(source, 'unreachable', 'Source could not be verified.');
  }
}

export async function verifySourceUrls(request: SourceVerifyRequest): Promise<SourceVerifyResponse> {
  const results: SourceVerifyResult[] = [];
  // Cumulative deadline for the whole batch. Order and the 25-source cap
  // (enforced upstream) are preserved; once the budget is spent, remaining sources
  // return a 'timeout' failure WITHOUT being fetched, yielding a partial result set
  // instead of a total failure or a stack of sequential per-source timeouts.
  const deadline = Date.now() + SOURCE_VERIFY_TOTAL_BUDGET_MS;
  // Use one resolver for the whole batch so hosts repeated across
  // sources cost a single DoH resolution. One mutable subrequest budget is threaded
  // into every source's fetch chain so the batch cannot overrun Cloudflare's
  // per-invocation subrequest cap.
  const budget = createSourceSubrequestBudget();
  const resolve = createRequestHostResolver(budget);

  for (const source of request.sources) {
    if (Date.now() >= deadline) {
      results.push(failure(source, 'timeout', 'Source verification budget exceeded before this source was checked.'));
      continue;
    }
    // A fresh source needs at least a DoH pair plus one source fetch. Once we can
    // no longer afford that, every remaining source fails 'timeout' un-fetched — the
    // same graceful partial-result degradation as the wall-clock deadline above,
    // reusing the existing 'timeout' reason (no new wire-contract member).
    if (budget.remaining < MIN_SOURCE_SUBREQUEST_COST) {
      results.push(failure(source, 'timeout', 'Source verification subrequest budget exhausted before this source was checked.'));
      continue;
    }
    results.push(await verifyOneSource(source, resolve, budget));
  }

  return { results };
}
