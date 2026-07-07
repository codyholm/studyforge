import type { AuthType, ProxyEnv } from './types.js';
import { normalizeBaseURL } from './env.js';

export interface ProviderRoute {
  providerId: string;
  baseURL: string;
  apiKey: string;
}

// The explicit provider set is shared with the mobile client.
// The mobile app mirrors this same set. handler.ts's normalizePayload() rejects any
// providerId outside this set at the wire (400 Malformed payload) before it
// ever reaches resolveProviderRoute() below.
export const KNOWN_PROVIDER_IDS = ['synthetic', 'anthropic', 'google', 'openai'] as const;

export type KnownProviderId = (typeof KNOWN_PROVIDER_IDS)[number];

export function isKnownProviderId(value: unknown): value is KnownProviderId {
  return typeof value === 'string'
    && (KNOWN_PROVIDER_IDS as readonly string[]).includes(value);
}

const DEFAULT_SYNTHETIC_BASE_URL = 'https://api.synthetic.new/openai/v1';
const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
const DEFAULT_GOOGLE_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';
const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';

function baseURLForProvider(providerId: string, env: ProxyEnv): string {
  if (providerId === 'anthropic') {
    return normalizeBaseURL(env.ANTHROPIC_BASE_URL ?? DEFAULT_ANTHROPIC_BASE_URL);
  }
  if (providerId === 'google') {
    return normalizeBaseURL(env.GOOGLE_BASE_URL ?? DEFAULT_GOOGLE_BASE_URL);
  }
  if (providerId === 'openai') {
    return normalizeBaseURL(env.OPENAI_BASE_URL ?? DEFAULT_OPENAI_BASE_URL);
  }
  // Default/unrecognized branch: unreachable via the wire now that
  // normalizePayload() enum-validates providerId, but retained as
  // defense-in-depth for any caller that reaches this module directly
  // (tests, future non-HTTP callers) — falls through to Synthetic.
  return normalizeBaseURL(env.SYNTHETIC_BASE_URL ?? DEFAULT_SYNTHETIC_BASE_URL);
}

function proxyApiKeyForProvider(providerId: string, env: ProxyEnv): string {
  if (providerId === 'anthropic') {
    if (!env.ANTHROPIC_KEY) {
      throw new Error('Missing ANTHROPIC_KEY for proxy-authenticated requests.');
    }
    return env.ANTHROPIC_KEY;
  }
  if (providerId === 'google') {
    if (!env.GOOGLE_KEY) {
      throw new Error('Missing GOOGLE_KEY for proxy-authenticated requests.');
    }
    return env.GOOGLE_KEY;
  }
  if (providerId === 'openai') {
    if (!env.OPENAI_KEY) {
      throw new Error('Missing OPENAI_KEY for proxy-authenticated requests.');
    }
    return env.OPENAI_KEY;
  }
  // Default/unrecognized branch: same defense-in-depth note as
  // baseURLForProvider above — unreachable via the wire after validation.
  if (!env.SYNTHETIC_API_KEY) {
    throw new Error('Missing SYNTHETIC_API_KEY for proxy-authenticated requests.');
  }
  return env.SYNTHETIC_API_KEY;
}

export function resolveProviderRoute(
  providerId: string,
  authType: AuthType,
  byokKey: string | null,
  env: ProxyEnv,
): ProviderRoute {
  if (authType === 'byok') {
    if (!byokKey) {
      throw new Error('BYOK auth requires X-BYOK-Key header.');
    }

    return {
      providerId,
      baseURL: baseURLForProvider(providerId, env),
      apiKey: byokKey,
    };
  }

  return {
    providerId,
    baseURL: baseURLForProvider(providerId, env),
    apiKey: proxyApiKeyForProvider(providerId, env),
  };
}
