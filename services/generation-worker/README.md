# StudyForge Generation Worker

This hosted Cloudflare Worker handles StudyForge AI generation and source
processing. StudyForge-owned provider credentials stay in the Worker
environment; callers may also provide a per-request BYOK key. The Worker routes
requests to model providers, validates source material, and applies request
accounting and recovery controls.

The Worker is the app's AI gateway. Existing `proxy` identifiers describe that
HTTP gateway role; production runs as a Cloudflare Worker, not as a separate
proxy server.

`src/index.ts` is the production entry point. It uses Cloudflare Durable
Objects and Queues. `src/server.ts` is a lightweight Express substitute for
local development and is not deployed.

## Local development

From the repository root:

```bash
npm install
npm run dev --workspace @studyforge/generation-worker
npm run dev:cf --workspace @studyforge/generation-worker
npm test --workspace @studyforge/generation-worker
npm run dry-run --workspace @studyforge/generation-worker
```

The Node development shim reads credentials from the shell environment. For
example:

```bash
SYNTHETIC_API_KEY=your-local-key \
  npm run dev --workspace @studyforge/generation-worker
```

The Cloudflare development command reads `.dev.vars` instead. Copy
`.dev.vars.example` to `.dev.vars`, replace the placeholders, then run
`npm run dev:cf --workspace @studyforge/generation-worker`. `.dev.vars` is
ignored and must not be committed. `wrangler.example.toml` defines the Worker
bindings used by Cloudflare development and dry-run commands.
