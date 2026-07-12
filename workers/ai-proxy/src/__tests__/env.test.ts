/**
 * env.ts wiring — readNodeEnv() must surface every ProxyEnv secret/var the
 * The Node dev shim reads from process.env. Local development exposes ADMIN_SECRET and
 * SENTRY_DSN are typed on ProxyEnv (types.ts) but were unreachable through
 * the shim, so a local `npm run dev` session could never exercise the admin
 * bypass or Sentry emission paths.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readNodeEnv } from '../env.js';

describe('readNodeEnv', () => {
  const keys = [
    'SYNTHETIC_API_KEY',
    'SYNTHETIC_BASE_URL',
    'ANTHROPIC_KEY',
    'ANTHROPIC_BASE_URL',
    'GOOGLE_KEY',
    'GOOGLE_BASE_URL',
    'OPENAI_KEY',
    'OPENAI_BASE_URL',
    'PROXY_DISABLE_STREAMING',
    'PROXY_DISABLE_RESEARCH',
    'TRANSPORT_OVERRIDE',
    'APP_SECRET',
    'ADMIN_SECRET',
    'SENTRY_DSN',
  ] as const;

  const originals: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of keys) {
      originals[key] = process.env[key];
      process.env[key] = `test-${key.toLowerCase()}`;
    }
  });

  afterEach(() => {
    for (const key of keys) {
      if (originals[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = originals[key];
      }
    }
  });

  it('surfaces every ProxyEnv key from process.env', () => {
    const env = readNodeEnv();
    for (const key of keys) {
      expect(env[key]).toBe(`test-${key.toLowerCase()}`);
    }
  });

  it('surfaces ADMIN_SECRET specifically (previously unreachable via the shim)', () => {
    expect(readNodeEnv().ADMIN_SECRET).toBe('test-admin_secret');
  });

  it('surfaces SENTRY_DSN specifically (previously unreachable via the shim)', () => {
    expect(readNodeEnv().SENTRY_DSN).toBe('test-sentry_dsn');
  });

  it('returns undefined for ADMIN_SECRET when unset', () => {
    delete process.env.ADMIN_SECRET;
    expect(readNodeEnv().ADMIN_SECRET).toBeUndefined();
  });

  it('returns undefined for SENTRY_DSN when unset', () => {
    delete process.env.SENTRY_DSN;
    expect(readNodeEnv().SENTRY_DSN).toBeUndefined();
  });
});
