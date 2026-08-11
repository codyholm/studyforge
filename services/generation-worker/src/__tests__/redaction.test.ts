/**
 * Unit tests for the shared error-redaction module.
 *
 * These pin the depth cap, key cap, secret scrub, and message-bound boundary
 * that both handler.ts and search/synthetic.ts now depend on.
 */

import { describe, it, expect } from 'vitest';
import {
  ERROR_MESSAGE_MAX_CHARS,
  ERROR_SNIPPET_MAX_CHARS,
  REDACTED_VALUE,
  REDACTION_MAX_DEPTH,
  REDACTION_MAX_KEYS,
  SAFE_ERROR_BODY_KEYS,
  TRUNCATION_SUFFIX,
  boundErrorMessage,
  redactValue,
  sanitizeJsonSnippet,
} from '../redaction.js';

describe('redactValue', () => {
  it('passes through numbers, booleans, and null but redacts strings', () => {
    expect(redactValue(42)).toBe(42);
    expect(redactValue(true)).toBe(true);
    expect(redactValue(null)).toBe(null);
    expect(redactValue('a secret value')).toBe(REDACTED_VALUE);
  });

  it('collapses non-empty arrays to a single redacted marker and keeps empty arrays empty', () => {
    expect(redactValue(['a', 'b', 'c'])).toEqual([REDACTED_VALUE]);
    expect(redactValue([])).toEqual([]);
  });

  it('drops keys outside the allowlist and redacts allowlisted string values', () => {
    const redacted = redactValue({
      error: 'boom',
      secretToken: 'sk-live-should-vanish',
      message: 'details here',
    }) as Record<string, unknown>;

    expect(redacted).toEqual({ error: REDACTED_VALUE, message: REDACTED_VALUE });
    expect('secretToken' in redacted).toBe(false);
  });

  it('redacts subtrees deeper than REDACTION_MAX_DEPTH', () => {
    // depth 0 = root object, depth 1 = error, depth 2 = details -> redacted wholesale.
    const value = {
      error: { error: { error: { message: 'deeply nested secret' } } },
    };
    const redacted = redactValue(value) as { error: { error: unknown } };
    expect(redacted.error).toEqual({ error: REDACTED_VALUE });
    expect(REDACTION_MAX_DEPTH).toBe(2);
  });

  it('inspects at most REDACTION_MAX_KEYS entries per level', () => {
    const many: Record<string, unknown> = {};
    // 25 allowlisted-looking keys, but only "code" is truly allowlisted; place it last.
    for (let i = 0; i < REDACTION_MAX_KEYS + 4; i += 1) {
      many[`filler_${i}`] = 'x';
    }
    many.code = 'this-key-is-beyond-the-cap';
    const redacted = redactValue(many) as Record<string, unknown>;
    // "code" sits past the 20-entry slice, so it is never inspected/retained.
    expect('code' in redacted).toBe(false);
  });

  it('retains an allowlisted key that sits within the key cap', () => {
    const redacted = redactValue({ code: 'gateway_timeout', extra: 'drop me' }) as Record<string, unknown>;
    expect(redacted).toEqual({ code: REDACTED_VALUE });
  });
});

describe('sanitizeJsonSnippet', () => {
  it('parses, redacts, and keeps only allowlisted keys', () => {
    const snippet = sanitizeJsonSnippet(
      JSON.stringify({ error: 'bad key', token: 'sk-live-secret', prompt: 'full user prompt' }),
    );
    expect(snippet).toBe('{"error":"[redacted]"}');
  });

  it('returns the redacted marker for non-JSON input', () => {
    expect(sanitizeJsonSnippet('not json at all')).toBe(REDACTED_VALUE);
  });

  it('scrubs secret substrings before parsing (defence in depth for keys/non-JSON)', () => {
    const apiKey = 'sk-live-abc123';
    const raw = `plain text leaking ${apiKey} inline`;
    const snippet = sanitizeJsonSnippet(raw, { secretsToScrub: [apiKey] });
    // Non-JSON -> marker, but scrub also guarantees the secret cannot survive.
    expect(snippet).toBe(REDACTED_VALUE);
    expect(snippet).not.toContain(apiKey);

    const jsonWithSecretKey = JSON.stringify({ [apiKey]: 'x', error: apiKey });
    const jsonSnippet = sanitizeJsonSnippet(jsonWithSecretKey, { secretsToScrub: [apiKey] });
    expect(jsonSnippet).not.toContain(apiKey);
  });

  it('bounds the serialized snippet to ERROR_SNIPPET_MAX_CHARS', () => {
    // Build a two-level object whose keys are all allowlisted so they survive
    // redaction: 12 root keys, each mapping to a 12-key nested object. The
    // serialized redacted form comfortably exceeds the cap, exercising the slice.
    const allowlisted = [...SAFE_ERROR_BODY_KEYS];
    const nested: Record<string, unknown> = {};
    for (const key of allowlisted) {
      nested[key] = 'redact me';
    }
    const payload: Record<string, unknown> = {};
    for (const key of allowlisted) {
      payload[key] = { ...nested };
    }
    const snippet = sanitizeJsonSnippet(JSON.stringify(payload));
    expect(snippet.length).toBe(ERROR_SNIPPET_MAX_CHARS);
    expect(snippet.length).toBeLessThanOrEqual(ERROR_SNIPPET_MAX_CHARS);
  });
});

describe('boundErrorMessage', () => {
  it('leaves a message exactly at the cap unchanged', () => {
    const atCap = 'x'.repeat(ERROR_MESSAGE_MAX_CHARS);
    const bounded = boundErrorMessage(atCap);
    expect(bounded).toBe(atCap);
    expect(bounded).not.toContain(TRUNCATION_SUFFIX);
    expect(bounded.length).toBe(ERROR_MESSAGE_MAX_CHARS);
  });

  it('truncates a message one char over the cap and appends the suffix', () => {
    const overCap = 'y'.repeat(ERROR_MESSAGE_MAX_CHARS + 1);
    const bounded = boundErrorMessage(overCap);
    expect(bounded).toBe(`${'y'.repeat(ERROR_MESSAGE_MAX_CHARS)}${TRUNCATION_SUFFIX}`);
    expect(bounded.startsWith('y'.repeat(ERROR_MESSAGE_MAX_CHARS))).toBe(true);
    expect(bounded.endsWith(TRUNCATION_SUFFIX)).toBe(true);
  });

  it('trims surrounding whitespace before measuring length', () => {
    expect(boundErrorMessage('   hello   ')).toBe('hello');
  });
});
