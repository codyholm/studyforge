/** Unit tests for provider route resolution below the request-validation boundary. */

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

describe('isKnownProviderId', () => {
  it('accepts every known provider id', () => {
    for (const id of KNOWN_PROVIDER_IDS) {
      expect(isKnownProviderId(id)).toBe(true);
    }
  });

  it('rejects unrecognized strings and non-string values', () => {
    expect(isKnownProviderId('nonsense')).toBe(false);
    expect(isKnownProviderId('')).toBe(false);
    expect(isKnownProviderId('Synthetic')).toBe(false);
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
