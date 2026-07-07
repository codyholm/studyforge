export type UnsafeSourceUrlReason =
  | 'invalid-url'
  | 'unsupported-protocol'
  | 'embedded-credentials'
  | 'private-host';

export interface UnsafeSourceUrlClassification {
  reason: UnsafeSourceUrlReason;
  message: string;
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
}

function parseIpv4Address(hostname: string): [number, number, number, number] | null {
  const parts = hostname.split('.');
  if (parts.length !== 4 || !parts.every((part) => /^\d+$/.test(part))) {
    return null;
  }

  const octets = parts.map((part) => Number.parseInt(part, 10));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return null;
  }

  return octets as [number, number, number, number];
}

function isPrivateIpv4([a, b]: [number, number, number, number]): boolean {
  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 240) return true;
  return false;
}

function parseMappedIpv4(hostname: string): [number, number, number, number] | null {
  const lower = stripIpv6Brackets(hostname).toLowerCase();
  if (!lower.startsWith('::ffff:')) return null;

  const suffix = lower.slice('::ffff:'.length);
  const dotted = parseIpv4Address(suffix);
  if (dotted) return dotted;

  const hexParts = suffix.split(':');
  if (hexParts.length !== 2 || hexParts.some((part) => !/^[0-9a-f]{1,4}$/i.test(part))) {
    return null;
  }

  const high = Number.parseInt(hexParts[0], 16);
  const low = Number.parseInt(hexParts[1], 16);
  return [(high >> 8) & 255, high & 255, (low >> 8) & 255, low & 255];
}

function firstIpv6Hextet(hostname: string): number | null {
  const stripped = stripIpv6Brackets(hostname).toLowerCase();
  if (!stripped.includes(':')) return null;
  const first = stripped.split(':').find((part) => part.length > 0);
  if (!first || !/^[0-9a-f]{1,4}$/i.test(first)) return null;
  return Number.parseInt(first, 16);
}

function isPrivateIpv6(hostname: string): boolean {
  const stripped = stripIpv6Brackets(hostname).toLowerCase();
  if (stripped === '::1' || stripped === '0:0:0:0:0:0:0:1') return true;

  const mapped = parseMappedIpv4(stripped);
  if (mapped) return isPrivateIpv4(mapped);

  const first = firstIpv6Hextet(stripped);
  if (first === null) return false;

  if (first >= 0xfc00 && first <= 0xfdff) return true;
  if (first >= 0xfe80 && first <= 0xfebf) return true;
  return false;
}

function normalizeHostname(hostname: string): string {
  return stripIpv6Brackets(hostname).toLowerCase().replace(/\.+$/g, '');
}

function isLocalHostname(hostname: string): boolean {
  const lower = normalizeHostname(hostname);
  return lower === 'localhost'
    || lower.endsWith('.localhost')
    || lower.endsWith('.local')
    || lower.endsWith('.internal')
    || lower.endsWith('.lan');
}

export function classifyUnsafeSourceUrl(rawUrl: string): UnsafeSourceUrlClassification | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { reason: 'invalid-url', message: 'URL is not valid.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { reason: 'unsupported-protocol', message: 'Only HTTP and HTTPS URLs are allowed.' };
  }

  if (parsed.username || parsed.password) {
    return { reason: 'embedded-credentials', message: 'URLs with embedded credentials are not allowed.' };
  }

  const hostname = parsed.hostname;
  if (!hostname || isLocalHostname(hostname)) {
    return { reason: 'private-host', message: 'URLs pointing to private or local hosts are not allowed.' };
  }

  const ipv4 = parseIpv4Address(hostname);
  if (ipv4 && isPrivateIpv4(ipv4)) {
    return { reason: 'private-host', message: 'URLs pointing to private or local networks are not allowed.' };
  }

  if (isPrivateIpv6(hostname)) {
    return { reason: 'private-host', message: 'URLs pointing to private or local networks are not allowed.' };
  }

  return null;
}

export function isSafeSourceUrl(rawUrl: string): boolean {
  return classifyUnsafeSourceUrl(rawUrl) === null;
}

/**
 * Resolves a hostname to its IP addresses (both IPv4 and IPv6, as strings).
 * Returns an empty array when the host does not resolve. May throw on a
 * transport failure — callers treat a throw as "fail open" (see below).
 */
export type SourceHostResolver = (hostname: string) => Promise<string[]>;

function isIpLiteralHostname(hostname: string): boolean {
  if (parseIpv4Address(hostname)) {
    return true;
  }
  // IPv6 literals contain a colon (bracketed or not); a real DNS hostname never does.
  return stripIpv6Brackets(hostname).includes(':');
}

function isResolvedAddressPrivate(address: string): boolean {
  const trimmed = address.trim();
  const ipv4 = parseIpv4Address(trimmed);
  if (ipv4) {
    return isPrivateIpv4(ipv4);
  }
  // isPrivateIpv6 also unwraps IPv4-mapped IPv6 back through the IPv4 checks.
  return isPrivateIpv6(trimmed);
}

/**
 * DNS-aware variant of {@link classifyUnsafeSourceUrl}. Runs every synchronous
 * string/literal check first, then — only when a `resolve` function is injected
 * and the host is a real hostname (not an IP literal) — resolves the hostname
 * and rejects the URL if ANY resolved address is private/link-local. This closes
 * the SSRF gap where a public-looking hostname or CNAME resolves to private
 * infrastructure (e.g. `metadata.example.com` -> 169.254.169.254).
 *
 * Fail-open policy: the URL is rejected ONLY on positive detection of a private
 * resolved address. A resolver that throws (DNS transport failure) or returns no
 * addresses (NXDOMAIN) results in ALLOW — the synchronous checks already ran, DNS
 * enforcement is best-effort, and an unresolvable host cannot be reached anyway.
 *
 * Mobile callers do not inject a resolver, so this behaves exactly like the
 * synchronous `classifyUnsafeSourceUrl` for them (the worker is the SSRF boundary).
 *
 * Residual risk: platforms whose `fetch` cannot pin the pre-resolved IP (e.g.
 * Cloudflare Workers) retain a time-of-check-to-time-of-use gap — an active DNS
 * rebinding attacker can still race resolution against the real fetch. This check
 * blocks the common static case, not active rebinding.
 */
export async function classifyUnsafeSourceUrlResolved(
  rawUrl: string,
  options?: { resolve?: SourceHostResolver },
): Promise<UnsafeSourceUrlClassification | null> {
  const stringResult = classifyUnsafeSourceUrl(rawUrl);
  if (stringResult) {
    return stringResult;
  }

  const resolve = options?.resolve;
  if (!resolve) {
    return null;
  }

  // classifyUnsafeSourceUrl already proved this parses as an http/https URL.
  const hostname = new URL(rawUrl).hostname;
  if (isIpLiteralHostname(hostname)) {
    // Literal IPs are fully covered by the synchronous checks above; no DNS needed.
    return null;
  }

  let addresses: string[];
  try {
    addresses = await resolve(hostname);
  } catch {
    // Fail open: synchronous checks passed and DNS resolution is best-effort.
    return null;
  }

  for (const address of addresses) {
    if (isResolvedAddressPrivate(address)) {
      return {
        reason: 'private-host',
        message: 'URL resolves to a private or local network address.',
      };
    }
  }

  return null;
}
