// DNS-over-HTTPS (DoH) resolver for source URL SSRF hardening.
//
// This module is worker-only: it uses the global `fetch` and Cloudflare's public
// DoH endpoint. The mobile app never imports it. Its single export is injected
// into `classifyUnsafeSourceUrlResolved`
// (packages/generation-core/src/source-url-safety.ts) so that a
// public-looking hostname or CNAME that resolves to private/link-local
// infrastructure is rejected before the worker fetches it.
//
// Why DoH instead of a raw DNS lookup: Cloudflare Workers do not expose a DNS
// resolution API. The DoH JSON endpoint returns the fully-recursed answer set
// (CNAME chains are followed server-side and the terminal A/AAAA records are
// included), which is exactly what we need to validate resolved addresses.
//
// Residual risk: Workers' `fetch` cannot be
// pinned to the pre-resolved IP, so a DNS-rebinding attacker can still race the
// resolution against the real fetch. This precheck blocks the common static case.

const DOH_ENDPOINT = 'https://cloudflare-dns.com/dns-query';

const A_RECORD_TYPE = 1;
const AAAA_RECORD_TYPE = 28;

// DoH resolution runs before every source-fetch hop, so a slow or hostile
// authoritative nameserver must not extend the per-hop source-fetch budget. 3s is
// generous for a single DoH round trip. A timeout aborts the query, which
// resolveHostIps treats as a sub-query failure under the documented
// fail-open policy (a resolve failure never adds a new block or allow, it just
// stops hanging).
const DNS_RESOLVE_TIMEOUT_MS = 3_000;

interface DohAnswer {
  name: string;
  type: number;
  TTL?: number;
  data: string;
}

interface DohResponse {
  Status: number;
  Answer?: DohAnswer[];
}

async function queryDoh(hostname: string, recordType: 'A' | 'AAAA'): Promise<string[]> {
  const url = `${DOH_ENDPOINT}?name=${encodeURIComponent(hostname)}&type=${recordType}`;
  const response = await fetch(url, {
    headers: { accept: 'application/dns-json' },
    signal: AbortSignal.timeout(DNS_RESOLVE_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`DoH query for ${recordType} failed with status ${response.status}`);
  }

  const body = (await response.json()) as DohResponse;
  const wantedType = recordType === 'A' ? A_RECORD_TYPE : AAAA_RECORD_TYPE;

  return (body.Answer ?? [])
    .filter((answer) => answer.type === wantedType && typeof answer.data === 'string')
    .map((answer) => answer.data.trim())
    .filter((data) => data.length > 0);
}

/**
 * Resolves a hostname to its A and AAAA addresses via Cloudflare DNS-over-HTTPS.
 *
 * Returns the union of resolved IPv4 and IPv6 addresses (empty when the host does
 * not resolve — DoH reports NXDOMAIN as a 200 response with no `Answer`). If BOTH
 * record-type queries fail at the transport layer we throw, which callers treat as
 * fail-open. If only one sub-query fails we still return the other's addresses so a
 * private result is never masked by an unrelated transport hiccup.
 */
export async function resolveHostIps(hostname: string): Promise<string[]> {
  const settled = await Promise.allSettled([
    queryDoh(hostname, 'A'),
    queryDoh(hostname, 'AAAA'),
  ]);

  const addresses: string[] = [];
  let anyFulfilled = false;
  for (const result of settled) {
    if (result.status === 'fulfilled') {
      anyFulfilled = true;
      addresses.push(...result.value);
    }
  }

  if (!anyFulfilled) {
    throw new Error(`DoH resolution failed for ${hostname}`);
  }

  return addresses;
}
