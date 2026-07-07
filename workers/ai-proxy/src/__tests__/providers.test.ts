/**
 * Unit tests for provider route resolution.
 *
 * Before this suite, providers.ts had zero direct coverage: handler.test.ts mocks
 * resolveProviderRoute entirely and its shared `defaultEnv` fixture populates all
 * four provider keys, so the missing-key throw paths were never exercised. These
 * tests use env fixtures WITHOUT keys for the throw-path cases instead of
 * inheriting that fixture.
 *
 * Enum validation of `providerId` (rejecting unrecognized ids) lives at the wire
 * boundary in handler.ts's normalizePayload(), not in this file — see
 * handler.test.ts's "returns 400 for an unrecognized providerId" test. providers.ts
 * itself keeps its default-branch fallthrough as defense-in-depth for any caller
 * that bypasses the wire; the last describe block below pins that fallback
 * behavior rather than asserting a rejection this module doesn't perform.
 */

import { describe, it, expect } from 'vitest';
import { isKnownProviderId, KNOWN_PROVIDER_IDS, resolveProviderRoute } from '../providers.js';
import type { ProxyEnv } from '../types.js';

const emptyEnv: ProxyEnv = {};

const populatedEnv: ProxyEnv = {
  SYNTHETIC_API_KEY: 'synthetic-server-key',
  ANTHROPIC_KEY: 'anthropic-server-key',
  GOOGLE_KEY: 'google-server-key',
  OPENAI_KEY: 'openai-server-key',
};

describe('KNOWN_PROVIDER_IDS', () => {
  it('pins the exact known-provider set (fails if a provider is added without updating this test)', () => {
    expect([...KNOWN_PROVIDER_IDS].sort()).toEqual(['anthropic', 'google', 'openai', 'synthetic']);
  });
});

describe('isKnownProviderId', () => {
  it('accepts every known provider id', () => {
    for (const id of KNOWN_PROVIDER_IDS) {
      expect(isKnownProviderId(id)).toBe(true);
    }
  });

  it('rejects unrecognized strings and non-string values', () => {
    expect(isKnownProviderId('nonsense')).toBe(false);
    expect(isKnownProviderId('')).toBe(false);
    expect(isKnownProviderId('Synthetic')).toBe(false); // case-sensitive, not a known id
    expect(isKnownProviderId(undefined)).toBe(false);
    expect(isKnownProviderId(null)).toBe(false);
    expect(isKnownProviderId(42)).toBe(false);
  });
});

describe('resolveProviderRoute — base URL resolution per provider', () => {
  it('resolves each known provider default base URL', () => {
    expect(resolveProviderRoute('anthropic', 'byok', 'k', emptyEnv).baseURL).toBe(
      'https://api.anthropic.com',
    );
    expect(resolveProviderRoute('google', 'byok', 'k', emptyEnv).baseURL).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai',
    );
    expect(resolveProviderRoute('openai', 'byok', 'k', emptyEnv).baseURL).toBe(
      'https://api.openai.com/v1',
    );
    expect(resolveProviderRoute('synthetic', 'byok', 'k', emptyEnv).baseURL).toBe(
      'https://api.synthetic.new/openai/v1',
    );
  });

  it('honors per-provider base URL env overrides and strips a trailing slash', () => {
    expect(
      resolveProviderRoute('anthropic', 'byok', 'k', { ANTHROPIC_BASE_URL: 'https://anthropic.example/' })
        .baseURL,
    ).toBe('https://anthropic.example');
    expect(
      resolveProviderRoute('google', 'byok', 'k', { GOOGLE_BASE_URL: 'https://google.example/' }).baseURL,
    ).toBe('https://google.example');
    expect(
      resolveProviderRoute('openai', 'byok', 'k', { OPENAI_BASE_URL: 'https://openai.example/' }).baseURL,
    ).toBe('https://openai.example');
    expect(
      resolveProviderRoute('synthetic', 'byok', 'k', { SYNTHETIC_BASE_URL: 'https://synthetic.example/' })
        .baseURL,
    ).toBe('https://synthetic.example');
  });
});

describe('resolveProviderRoute — BYOK auth uses the client key verbatim', () => {
  it('never touches env server keys when authType is byok', () => {
    const route = resolveProviderRoute('anthropic', 'byok', 'client-supplied-key', emptyEnv);
    expect(route.apiKey).toBe('client-supplied-key');
  });

  it('throws when byok auth is missing the client key', () => {
    expect(() => resolveProviderRoute('anthropic', 'byok', null, populatedEnv)).toThrow(
      'BYOK auth requires X-BYOK-Key header.',
    );
  });
});

describe('resolveProviderRoute — server-key auth (free/credits) resolves the proxy key', () => {
  const nonByokAuthTypes = ['free', 'credits'] as const;

  it.each(nonByokAuthTypes)('resolves each provider server key for authType=%s', (authType) => {
    expect(resolveProviderRoute('anthropic', authType, null, populatedEnv).apiKey).toBe(
      'anthropic-server-key',
    );
    expect(resolveProviderRoute('google', authType, null, populatedEnv).apiKey).toBe(
      'google-server-key',
    );
    expect(resolveProviderRoute('openai', authType, null, populatedEnv).apiKey).toBe(
      'openai-server-key',
    );
    expect(resolveProviderRoute('synthetic', authType, null, populatedEnv).apiKey).toBe(
      'synthetic-server-key',
    );
  });

  it.each(nonByokAuthTypes)(
    'throws the missing-key error per provider when the env key is unset (authType=%s)',
    (authType) => {
      expect(() => resolveProviderRoute('anthropic', authType, null, emptyEnv)).toThrow(
        'Missing ANTHROPIC_KEY for proxy-authenticated requests.',
      );
      expect(() => resolveProviderRoute('google', authType, null, emptyEnv)).toThrow(
        'Missing GOOGLE_KEY for proxy-authenticated requests.',
      );
      expect(() => resolveProviderRoute('openai', authType, null, emptyEnv)).toThrow(
        'Missing OPENAI_KEY for proxy-authenticated requests.',
      );
      expect(() => resolveProviderRoute('synthetic', authType, null, emptyEnv)).toThrow(
        'Missing SYNTHETIC_API_KEY for proxy-authenticated requests.',
      );
    },
  );
});

describe('resolveProviderRoute — unrecognized providerId (defense-in-depth only)', () => {
  // the provider-validation contract rejects unrecognized providerId at the wire (handler.ts normalizePayload),
  // not here. A legitimate request never reaches resolveProviderRoute with an unrecognized id
  // post-M2. This pins providers.ts's own retained default-branch fallthrough so a future edit
  // to that fallback is a deliberate, visible change.
  it('falls through to the Synthetic base URL and key for any unrecognized id', () => {
    const route = resolveProviderRoute('not-a-real-provider', 'credits', null, populatedEnv);
    expect(route.baseURL).toBe('https://api.synthetic.new/openai/v1');
    expect(route.apiKey).toBe('synthetic-server-key');
  });
});
