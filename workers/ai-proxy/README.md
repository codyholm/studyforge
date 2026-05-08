# StudyForge AI Proxy

Thin proxy for routing StudyForge generation requests to model providers.

## Local dev

```bash
cd workers/ai-proxy
npm install
npm run dev
```

Runs an Express server on `http://localhost:8787`.

## Cloudflare deploy

```bash
cd workers/ai-proxy
npm run deploy
```

## Environment variables

- `PORT` default `8787`
- `SYNTHETIC_API_KEY` for Synthetic API routing
- `SYNTHETIC_BASE_URL` default `https://api.synthetic.new/openai/v1`
- `OPENAI_KEY` (optional)
- `OPENAI_BASE_URL` default `https://api.openai.com/v1`
- `ADMIN_SECRET` enables the internal `X-Admin-Bypass` debugging path. Matching requests skip proxy rate limiting and receive the upstream provider error message instead of the masked `Proxy request failed` response. The app-side bypass controls are exposed only when `EXPO_PUBLIC_ENABLE_ADMIN_BYPASS=true`; the matching secret is entered at runtime and stored in SecureStore, not bundled into the client build.
- `TRANSPORT_OVERRIDE=fetch` (optional emergency fallback) bypasses the AI SDK transport and calls provider APIs directly.
- `PROXY_DISABLE_STREAMING=true` disables stream requests
- `PROXY_DISABLE_RESEARCH=true` blocks research stage requests

Synthetic uses the AI SDK OpenAI-compatible transport. The request body is
adapted for Synthetic's chat completions shape by sending `max_tokens` as
`max_completion_tokens`. The SDK's strict `json_schema` mode is not enabled for
the current CourseSchema because Synthetic's grammar backend rejects some JSON
Schema keywords emitted from our Zod schema.

For non-streaming research requests that include `tools: ['web_search']`,
Synthetic runs Worker-side search first: the proxy calls Synthetic
`POST /v2/search`, injects candidate sources into the prompt context, then
continues through the same AI SDK OpenAI-compatible chat completion path.

AI generation budgets are shared from `../../constants/ai-budgets.ts`: 600s
request/SDK timeout, 200k proxy request body guard, 150k structured-generation
input cap, 32k research tokens, 32k analysis tokens, 32,768 structured course
generation tokens, and 8k quiz-generation tokens.

## Endpoints

- `POST /v1/complete`
- `POST /chat/completions` (OpenAI-compatible alias)

Both endpoints accept the StudyForge proxy payload and return normalized content/usage output.
