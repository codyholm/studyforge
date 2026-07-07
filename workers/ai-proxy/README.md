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

Provider keys/base URLs — one pair per known `providerId` (`synthetic` | `anthropic` |
`google` | `openai`, enum-validated at the wire, see `src/providers.ts`). Which of these
are actually *approved* to be configured on a given deployment (dev / internal TestFlight
/ production) is a separate operational decision
("Provider set per environment"). BYOK requests never use these server-side
keys; they use the client-supplied `X-BYOK-Key` verbatim instead.

- `SYNTHETIC_API_KEY` — required. Every non-BYOK stage routes to Synthetic by default (`constants/routing.ts`), so this is the one key every environment needs configured server-side.
- `SYNTHETIC_BASE_URL` default `https://api.synthetic.new/openai/v1`
- `ANTHROPIC_KEY` — only needed if `anthropic` is approved for *server-side* (non-BYOK) routing in that environment. Currently no routing table stage sends `providerId: 'anthropic'` outside BYOK.
- `ANTHROPIC_BASE_URL` default `https://api.anthropic.com`
- `GOOGLE_KEY` — only needed if `google` is approved for server-side routing in that environment. Same BYOK-only caveat as above.
- `GOOGLE_BASE_URL` default `https://generativelanguage.googleapis.com/v1beta/openai`
- `OPENAI_KEY` — only needed if `openai` is approved for server-side routing in that environment. Same BYOK-only caveat as above.
- `OPENAI_BASE_URL` default `https://api.openai.com/v1`
- `APP_SECRET` (optional) is compared, timing-safe, against the client's `Authorization: Bearer <value>`. That client value is the **public app identifier** (`EXPO_PUBLIC_PROXY_APP_KEY`, with `EXPO_PUBLIC_PROXY_SECRET` still honored for build back-compat) — it is bundled into the app binary and is therefore client-extractable, **not a real secret boundary**. The check is retained only as a coarse filter against drive-by traffic. If `APP_SECRET` is unset the check is skipped entirely. If you do set `EXPO_PUBLIC_PROXY_APP_KEY` on the client, it must match this Worker's `APP_SECRET` exactly or every request 401s; the safe default is leaving it unset so the client falls back to the existing `EXPO_PUBLIC_PROXY_SECRET`. A real auth mechanism (server-issued token / signed nonce / attestation) would be a separate wire protocol and a separate roadmap item
- `ADMIN_SECRET` enables the internal `X-Admin-Bypass` debugging path. Matching requests skip proxy rate limiting and receive the upstream provider error message instead of the masked `Proxy request failed` response. The app-side bypass controls are exposed only when `EXPO_PUBLIC_ENABLE_ADMIN_BYPASS=true`; the matching secret is entered at runtime and stored in SecureStore, not bundled into the client build.
- `TRANSPORT_OVERRIDE=fetch` (optional emergency fallback) bypasses the AI SDK transport and calls provider APIs directly.
- `PROXY_DISABLE_STREAMING=true` disables stream requests
- `PROXY_DISABLE_RESEARCH=true` blocks research stage requests

Cloudflare Workers secrets (`wrangler secret put/list/delete`) are configured directly on
the deployed Worker and are never stored in `wrangler.toml` or this repo — inventorying and
reconciling them against the approved-provider matrix is a live operator action, not a code
change.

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

## Request auth model and BYOK header scope

The client sends `X-Device-ID` and `X-Auth-Type` (`free` | `credits` | `byok`) on
every proxied request; `X-Auth-Type` is a coarse rate-limit tier, self-reported by
the client and not entitlement-verified server-side.

BYOK provider keys follow least privilege: `X-BYOK-Key` travels **only** on the
provider completion path (`/v1/complete`, `/chat/completions`), which is the sole
place the key is consumed (`resolveProviderRoute`). Utility routes — `/v1/scrape`,
`/v1/source/verify`, `/v1/parse`, and `/v1/diag/*` — receive `X-Auth-Type` (so a
`byok` user still gets the byok quota tier) but never the key value: the client no
longer attaches `X-BYOK-Key` to any of them. The Worker also defensively strips any
BYOK key from the request context on the `/v1/scrape`, `/v1/source/verify`, and
`/v1/diag/*` auth paths, so a stale client resending the header there gets
byte-identical handling. `/v1/parse` shares the completion auth path
(`enforceRequestAccess`, which must keep the key for `/v1/complete`) instead — a
stale client's key would land unused in the request context, since the parse
handler never reads it.

## Debugging completion failures (safe tail workflow)

Every `/v1/complete` failure emits a structured `completion_error` log line and a
normalized client response. Tail production with:

```bash
npm exec -- wrangler tail            # or: wrangler tail --format=pretty
```

A `completion_error` log line carries `requestId`, `stage`, `providerId`,
`modelId`, `authType`, `structured`/`stream`, `bodyChars` (approximate request
size), `durationMs`, a **bounded** `errorMessage`, a **redacted** `responseBodySnippet`,
and a typed `failureKind`. `RetryError`s additionally carry `retryAttempts` and a
one-level, fully-redacted `lastError` summary; `NoObjectGeneratedError`s carry
`textChars` (the length of the failed model output — never its content).

`failureKind` is one of:

| `failureKind` | Meaning |
|---|---|
| `sdk-no-object-generated` | The model returned output that failed structured-object validation. |
| `sdk-retry-error` | The SDK exhausted its retries; see `retryAttempts` + `lastError`. |
| `sdk-api-call-error` | The provider API call failed (see `statusCode`/`code`). |
| `schema-validation` | The Worker's own `schema.parse` rejected the generated JSON. |
| `provider-http-status` | Non-2xx upstream response (fallback transport `UpstreamHttpError`, or any status-bearing error). |
| `worker-timeout` | The SDK's `timeout: { totalMs }` fired (`AbortSignal.timeout` → `TimeoutError`). |
| `unknown` | Anything else. |

**Why messages are bounded/redacted.** `errorMessage` is always trimmed and capped
(`ERROR_MESSAGE_MAX_CHARS`), and any upstream body snippet is parsed, key-allowlisted,
and redacted (`sanitizeJsonSnippet`) so secrets, full prompts, source material, and raw
provider bodies never reach logs or client payloads. The fallback `FetchTransport` throws
a structured `UpstreamHttpError` with a fixed message rather than embedding raw response
text. Normal clients receive `{ error: 'Proxy request failed', requestId, failureKind }`;
admin-bypass clients (`X-Admin-Bypass`, debug only) additionally receive `details` with the
bounded/redacted diagnostic string. Correlate a client report to a log line via `requestId`
(the client's `X-Request-ID`).

## Endpoints

- `POST /v1/complete`
- `POST /chat/completions` (OpenAI-compatible alias)

Both endpoints accept the StudyForge proxy payload and return normalized content/usage output.
