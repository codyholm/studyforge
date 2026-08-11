import { describe, expect, it } from 'vitest';
import {
  classifyUnsafeSourceUrl,
  classifyUnsafeSourceUrlResolved,
  isSafeSourceUrl,
} from '../source.js';

describe('source URL safety', () => {
  it('allows public HTTP URLs and rejects malformed, credentialed, and private targets', () => {
    expect(isSafeSourceUrl('https://developer.mozilla.org/en-US/docs/Web/HTTP/Caching')).toBe(true);
    expect(classifyUnsafeSourceUrl('not a URL')?.reason).toBe('invalid-url');
    expect(classifyUnsafeSourceUrl('https://user:pass@example.com')?.reason).toBe('embedded-credentials');
    expect(classifyUnsafeSourceUrl('http://127.0.0.1:8787')?.reason).toBe('private-host');
    expect(classifyUnsafeSourceUrl('http://[::1]')?.reason).toBe('private-host');
  });

  it('rejects a hostname that resolves to a private address', async () => {
    await expect(classifyUnsafeSourceUrlResolved('https://public.example', {
      resolve: async () => ['169.254.169.254'],
    })).resolves.toMatchObject({ reason: 'private-host' });
  });

  it('keeps DNS failure fail-open after synchronous validation', async () => {
    await expect(classifyUnsafeSourceUrlResolved('https://public.example', {
      resolve: async () => {
        throw new Error('resolver unavailable');
      },
    })).resolves.toBeNull();
  });
});
