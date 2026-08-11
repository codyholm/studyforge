import type { ProxyEnv } from './types.js';

export function normalizeBaseURL(baseURL: string): string {
  return baseURL.endsWith('/') ? baseURL.slice(0, -1) : baseURL;
}

export function readNodeEnv(): ProxyEnv {
  return {
    SYNTHETIC_API_KEY: process.env.SYNTHETIC_API_KEY,
    SYNTHETIC_BASE_URL: process.env.SYNTHETIC_BASE_URL,
    ANTHROPIC_KEY: process.env.ANTHROPIC_KEY,
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
    GOOGLE_KEY: process.env.GOOGLE_KEY,
    GOOGLE_BASE_URL: process.env.GOOGLE_BASE_URL,
    OPENAI_KEY: process.env.OPENAI_KEY,
    OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
    PROXY_DISABLE_STREAMING: process.env.PROXY_DISABLE_STREAMING,
    PROXY_DISABLE_RESEARCH: process.env.PROXY_DISABLE_RESEARCH,
    TRANSPORT_OVERRIDE: process.env.TRANSPORT_OVERRIDE,
    APP_SECRET: process.env.APP_SECRET,
    ADMIN_SECRET: process.env.ADMIN_SECRET,
    SENTRY_DSN: process.env.SENTRY_DSN,
  };
}
