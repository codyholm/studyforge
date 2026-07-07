/**
 * The DoH resolver's outbound fetch must be bounded by a timeout
 * so a slow/hostile authoritative nameserver cannot hold the per-hop source-fetch
 * budget open. A DoH timeout is a sub-query failure, which resolveHostIps already
 * treats as the documented DNS fail-open (never a new block/allow) — this suite
 * pins that the timeout signal is wired and that a timed-out resolution does not
 * hang.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { resolveHostIps } from '../dns-resolve.js';

function dohResponse(type: number, data: string): Response {
  return new Response(
    JSON.stringify({ Status: 0, Answer: [{ name: 'example.com', type, data }] }),
    { status: 200, headers: { 'content-type': 'application/dns-json' } },
  );
}

describe('resolveHostIps DoH timeout', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('bounds each DoH query with a timeout signal and still resolves addresses', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      return url.includes('type=AAAA')
        ? dohResponse(28, '2606:2800:220:1:248:1893:25c8:1946')
        : dohResponse(1, '93.184.216.34');
    });

    const addresses = await resolveHostIps('example.com');

    expect(addresses).toContain('93.184.216.34');
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining('cloudflare-dns.com'),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('fails open (throws) without hanging when both DoH queries time out', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' }),
    );

    await expect(resolveHostIps('sneaky.example.com')).rejects.toThrow();
  });
});
