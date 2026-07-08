/**
 * DNS hardening: `/v1/source/verify` must enforce its OWN Cloudflare subrequest
 * budget so a full 25-source batch degrades to partial per-source results instead of
 * dying with a platform "too many subrequests" error. Every `fetch()` is a
 * subrequest: each unique host costs an A + AAAA DoH pair (2) plus one source fetch;
 * repeated hosts across the batch must reuse a single DoH resolution.
 *
 * These tests drive `verifySourceUrls` directly with a mocked `globalThis.fetch`
 * (same pattern as dns-resolve.test.ts) so they observe the REAL DoH + source fetch
 * subrequests — the handler suite mocks `resolveHostIps` and never exercises them.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { verifySourceUrls } from '../source-utils.js';
import type { SourceVerifyRequest } from '../types.js';

// Mirrors SOURCE_VERIFY_SUBREQUEST_BUDGET in source-utils.ts. Kept as a local literal
// so the pre-implementation (red) run compiles against the current module surface.
const SUBREQUEST_BUDGET = 45;

// >= 500 useful chars and >= 75 words after extractReadableText, no blocked/login/JS
// signals — so a fetched body classifies as 'verified'.
function readableHtml(title = 'Verification Article'): string {
  const paragraph =
    'This article explains how the source verification subrequest budget keeps a large batch safe. '.repeat(12);
  return `<html><head><title>${title}</title></head><body><article><p>${paragraph}</p></article></body></html>`;
}

// Public addresses (example.com's real A/AAAA) so the resolved-address SSRF check
// passes — the point of these tests is subrequest accounting, not private-host
// rejection.
function dohResponse(url: string): Response {
  const answer = url.includes('type=AAAA')
    ? { name: 'host', type: 28, data: '2606:2800:220:1:248:1893:25c8:1946' }
    : { name: 'host', type: 1, data: '93.184.216.34' };
  return new Response(JSON.stringify({ Status: 0, Answer: [answer] }), {
    status: 200,
    headers: { 'content-type': 'application/dns-json' },
  });
}

function htmlResponse(): Response {
  return new Response(readableHtml(), { status: 200, headers: { 'content-type': 'text/html' } });
}

function redirectResponse(location: string): Response {
  return new Response(null, { status: 302, headers: { location } });
}

function installFetch(router: (url: string) => Response): string[] {
  const calls: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : (input as Request).url;
    calls.push(url);
    return router(url);
  });
  return calls;
}

const isDoh = (url: string): boolean => url.includes('cloudflare-dns.com');
const dohCount = (calls: string[]): number => calls.filter(isDoh).length;
const sourceCount = (calls: string[]): number => calls.filter((u) => !isDoh(u)).length;

function src(
  sourceId: string,
  url: string,
  origin: 'user' | 'research' = 'research',
): SourceVerifyRequest['sources'][number] {
  return { sourceId, url, origin };
}

describe('verifySourceUrls subrequest budget', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('resolves each unique host once per batch — repeated hosts and literal IPs cost fewer subrequests', async () => {
    const calls = installFetch((url) => (isDoh(url) ? dohResponse(url) : htmlResponse()));

    const response = await verifySourceUrls({
      sources: [
        src('h1', 'https://host1.example.com/a'),
        src('h2', 'https://host2.example.com/a'),
        src('h3', 'https://host3.example.com/a'),
        src('r1', 'https://repeat.example.com/one'),
        src('r2', 'https://repeat.example.com/two'),
        src('r3', 'https://repeat.example.com/three'),
        src('ip1', 'https://93.184.216.34/a'),
        src('ip2', 'https://198.51.100.7/a'),
      ],
    });

    expect(response.results).toHaveLength(8);
    expect(response.results.every((r) => r.ok)).toBe(true);

    // DoH: 3 unique real hosts + repeat.example.com's FIRST source = 4 resolutions,
    // each an A + AAAA pair = 8 DoH fetches. repeat's 2nd/3rd sources reuse the
    // batch-scoped resolver (0 DoH); the two literal-IP sources skip DoH entirely.
    expect(dohCount(calls)).toBe(8);
    // Exactly one source fetch per source.
    expect(sourceCount(calls)).toBe(8);
    expect(calls.length).toBe(16);
  });

  it('degrades to partial results — verified head, timeout tail — when a batch would exceed the budget', async () => {
    const calls = installFetch((url) => (isDoh(url) ? dohResponse(url) : htmlResponse()));

    const sources = Array.from({ length: 25 }, (_, i) =>
      src(`s${i}`, `https://host${i}.example.com/a`));

    const response = await verifySourceUrls({ sources });

    expect(response.results).toHaveLength(25);
    // Budget 45 / 3 subrequests per fresh unique-host source = 15 verified.
    const verified = response.results.filter((r) => r.ok);
    expect(verified).toHaveLength(15);
    // Head verified (order preserved), tail skipped with the existing 'timeout' reason.
    expect(response.results.slice(0, 15).every((r) => r.ok)).toBe(true);
    for (const result of response.results.slice(15)) {
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.failure.reason).toBe('timeout');
      }
    }
    // 200 with a full result set, never a throw, never past the budget.
    expect(calls.length).toBe(45);
    expect(calls.length).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
  });

  it('fails a redirect-heavy source with timeout when its chain exhausts the budget mid-flight', async () => {
    const calls = installFetch((url) => {
      if (isDoh(url)) return dohResponse(url);
      if (url.startsWith('https://redir0.example.com')) {
        return redirectResponse('https://redir1.example.com/next');
      }
      if (url.startsWith('https://redir1.example.com')) {
        return redirectResponse('https://redir2.example.com/next');
      }
      return htmlResponse();
    });

    // 13 plain unique-host sources drain 13 x 3 = 39 subrequests, leaving 6.
    const preceding = Array.from({ length: 13 }, (_, i) =>
      src(`p${i}`, `https://plain${i}.example.com/a`));
    const sources = [...preceding, src('redir', 'https://redir0.example.com/start')];

    const response = await verifySourceUrls({ sources });

    expect(response.results).toHaveLength(14);
    expect(response.results.slice(0, 13).every((r) => r.ok)).toBe(true);

    // Starting with 6 left, the chain spends a DoH pair + fetch at redir0 and a DoH
    // pair at redir1, then cannot afford the redir2 DoH pair — so the source fails
    // 'timeout' mid-flight WITHOUT fetching redir2 (SSRF precheck never skipped).
    const last = response.results[13];
    expect(last.ok).toBe(false);
    if (!last.ok) {
      expect(last.failure.reason).toBe('timeout');
    }
    expect(calls.length).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
  });

  it('never issues more fetch subrequests than the budget (the count never goes negative)', async () => {
    const calls = installFetch((url) => (isDoh(url) ? dohResponse(url) : htmlResponse()));

    // 25 unique hosts WANT 75 subrequests (25 x 3); the budget must cap actual fetches.
    const sources = Array.from({ length: 25 }, (_, i) =>
      src(`s${i}`, `https://uniq${i}.example.com/a`));

    const response = await verifySourceUrls({ sources });

    expect(response.results).toHaveLength(25);
    expect(calls.length).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
  });

  it('does not cache a rejected DoH resolution — a later same-host source re-resolves', async () => {
    let flakyDohAttempts = 0;
    const calls = installFetch((url) => {
      if (isDoh(url)) {
        // The first resolution attempt for flaky.example.com (its A + AAAA pair) fails
        // at the transport layer; every later attempt for the same host succeeds.
        if (url.includes('flaky.example.com')) {
          flakyDohAttempts += 1;
          if (flakyDohAttempts <= 2) {
            throw new Error('DoH transport failure');
          }
        }
        return dohResponse(url);
      }
      return htmlResponse();
    });

    const response = await verifySourceUrls({
      sources: [
        src('one', 'https://flaky.example.com/one'),
        src('two', 'https://flaky.example.com/two'),
      ],
    });

    // Both verify: a DoH transport failure fails open (the documented DNS fail-open policy).
    expect(response.results).toHaveLength(2);
    expect(response.results.every((r) => r.ok)).toBe(true);

    // The rejected resolution was NOT cached fail-open: source 2 re-resolved the same
    // host, so the DoH fetch count reflects BOTH attempts (2 failed + 2 succeeded),
    // not the 2 a cached-failure would have left.
    const flakyDoh = calls.filter((u) => isDoh(u) && u.includes('flaky.example.com'));
    expect(flakyDoh).toHaveLength(4);
    // No refund on failure: the budget kept counting the genuinely-issued DoH fetches
    // (2 attempts x 2) plus the 2 source fetches = 6 subrequests total.
    expect(calls.length).toBe(6);
  });
});
