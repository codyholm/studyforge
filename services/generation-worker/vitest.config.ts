import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// `cloudflare:workers` exists only inside workerd. Tests run in plain node,
// so the specifier is aliased to a structural stub of the one export we use.
export default defineConfig({
  resolve: {
    alias: {
      'cloudflare:workers': fileURLToPath(
        new URL('./src/__tests__/stubs/cloudflare-workers.ts', import.meta.url),
      ),
    },
  },
});
