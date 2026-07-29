import { describe, expect, it } from 'vitest';

import { utf8Prefix } from '../source-utils.js';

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
