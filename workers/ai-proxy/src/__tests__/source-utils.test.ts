import { describe, expect, it } from 'vitest';

import {
  createPreparedSourceSnapshot,
  utf8Prefix,
} from '../source-utils.js';
import { PREPARED_SOURCE_TRUNCATION_NOTICE } from '../../../../lib/ai/source-readability.js';

const encodedBytes = (value: string): number => new TextEncoder().encode(value).byteLength;

describe('UTF-8 excerpt truncation', () => {
  it.each([
    ['per-source', 8 * 1024],
    ['total', 48 * 1024],
  ])('does not split a multibyte code point at the %s budget boundary', (_label, budget) => {
    const input = `${'a'.repeat(budget - 1)}😀tail`;
    const result = utf8Prefix(input, budget);

    expect(result).toBe('a'.repeat(budget - 1));
    expect(result).not.toContain('\uFFFD');
    expect(encodedBytes(result)).toBeLessThanOrEqual(budget);
  });
});

describe('prepared source snapshots', () => {
  it('preserves structure, produces a deterministic digest, and counts UTF-16 code units', async () => {
    const html = [
      '<html><body>',
      '<nav>discard navigation</nav>',
      '<h1>Cache validators</h1>',
      '<p>ETags preserve cache identity.</p>',
      '<ul><li>Strong validator</li><li>Weak validator</li></ul>',
      '<pre><code>if (etag) return cached;</code></pre>',
      '</body></html>',
    ].join('');
    const first = await createPreparedSourceSnapshot(
      `${html}<p>${'Evidence word '.repeat(80)}😀</p>`,
      'text/html',
      '2026-07-30T00:00:00.000Z',
    );
    const second = await createPreparedSourceSnapshot(
      `${html}<p>${'Evidence word '.repeat(80)}😀</p>`,
      'text/html',
      '2026-07-30T00:01:00.000Z',
    );

    expect(first.text).toContain('# Cache validators');
    expect(first.text).toContain('- Strong validator');
    expect(first.text).toContain('if (etag) return cached;');
    expect(first.text).not.toContain('discard navigation');
    expect(first.text).toBe(second.text);
    expect(first.contentDigest).toBe(second.contentDigest);
    expect(first.preparedTextCodeUnits).toBe(first.text.length);
    expect(first.contentDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('keeps the canonical notice inside the bound without splitting an astral code point', async () => {
    const snapshot = await createPreparedSourceSnapshot(
      `${'a'.repeat(80)}😀tail`,
      'text/plain',
      '2026-07-30T00:00:00.000Z',
      80,
    );

    expect(snapshot.truncated).toBe(true);
    expect(snapshot.text.length).toBeLessThanOrEqual(80);
    expect(snapshot.text).toContain(PREPARED_SOURCE_TRUNCATION_NOTICE.trim());
    expect(snapshot.text).not.toContain('\uFFFD');
    expect(snapshot.preparedTextCodeUnits).toBe(snapshot.text.length);
    expect(snapshot.originalTextCodeUnits).toBe(86);
  });
});
