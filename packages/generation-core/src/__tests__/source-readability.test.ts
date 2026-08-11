import { describe, expect, it } from 'vitest';
import {
  classifyReadableTextFailure,
  extractReadableText,
  extractTitle,
  hasEnoughUsefulText,
  normalizePreparedText,
} from '../source.js';

function words(count: number): string {
  return Array.from({ length: count }, (_, index) => `word${index}`).join(' ');
}

describe('source readability', () => {
  it('extracts title text and removes markup that is not readable content', () => {
    expect(extractTitle('<title>Docs &amp; Guides</title>')).toBe('Docs & Guides');
    const text = extractReadableText([
      '<header>discard</header>',
      '<main><h1>Guide</h1><p>Visible <a href="https://private.example">link</a></p></main>',
      '<script>discard</script>',
    ].join(''));

    expect(text).toContain('# Guide');
    expect(text).toContain('Visible link');
    expect(text).not.toContain('private.example');
    expect(text).not.toContain('discard');
  });

  it('normalizes prepared text without removing separated repeated prose', () => {
    expect(normalizePreparedText('First\n\n\n\nSecond')).toBe('First\n\n\nSecond');
    expect(normalizePreparedText('Repeated\n\nRepeated\nDifferent\n\nRepeated'))
      .toBe('Repeated\nDifferent\n\nRepeated');
  });

  it('requires useful content and classifies blocked, browser-only, and thin pages', () => {
    expect(hasEnoughUsefulText(words(74))).toBe(false);
    expect(hasEnoughUsefulText(words(90))).toBe(true);
    expect(classifyReadableTextFailure('Access denied. Please sign in.')).toBe('blocked');
    expect(classifyReadableTextFailure('', '<div id="root"></div><script src="/app.js"></script>'))
      .toBe('needs-browser-rendering');
    expect(classifyReadableTextFailure('Short public page')).toBe('too-little-readable-text');
  });
});
