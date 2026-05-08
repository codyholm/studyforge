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
