# StudyForge Generation Worker

This Cloudflare Worker handles StudyForge AI generation and source processing.
StudyForge-owned provider credentials stay in the Worker environment; callers
may also provide a per-request BYOK key. The Worker validates source material,
routes requests to model providers, and applies accounting and recovery
controls.

`src/index.ts` is the production entry point. `src/server.ts` is a lightweight
Express substitute for local development and is not deployed.
