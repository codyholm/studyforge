# StudyForge AI Proxy

Thin proxy for routing StudyForge generation requests to model providers.

## Local dev

Two local dev paths, not runtime-equivalent — pick based on what you're testing.

```bash
cd workers/ai-proxy
npm install
npm run dev
```

`npm run dev` runs an Express server on `http://localhost:8787` (the `tsx
src/server.ts` Node shim). It is a convenience shim only: no workerd, no
Durable Objects, no CPU-time limits, no `cloudflare:workers` module — the
Express dev server (`src/env.ts`'s `readNodeEnv()`) has no `DEVICE_GUARD`
binding, so local dev and any test that does not wire a fake namespace fall
back to an in-memory, per-isolate implementation of the same accounting logic
(`rate-limit.ts`'s `MemoryGuardStorage` fallback) — correct for a
single local process, not strongly consistent across isolates.

```bash
cp .dev.vars.example .dev.vars   # fill in real values; wrangler dev does not read shell env
npm run dev:cf
```

For an existing uncommitted environment file, Wrangler 4 also supports
`npm exec -- wrangler dev --env-file /absolute/path/to/.env`; never copy or
commit that file into the repository.

`npm run dev:cf` runs the real workerd runtime via `wrangler dev`, including
the SQLite-backed `DeviceGuardDO` and a local Queue. Queue producers and
consumers do not support Wrangler's remote-development mode, so this repository
does not expose a `wrangler dev --remote` script. these failures were workerd-only
contracts invisible to vitest and the Node shim — a working local `wrangler
dev` boot is the way to catch that class of bug before it reaches production.
Honesty line: the Free-plan ~10ms CPU limit is **not** enforced by local
`wrangler dev`, so the structured-streaming CPU failure mode still needs a deployed smoke; local
dev proves routing/DO/binding wiring, not CPU budget.

Other worker scripts: `npm run dry-run` (`wrangler deploy --dry-run`, never a
real deploy), `npm run tail` (`wrangler tail`), `npm run types` (`wrangler
types`, regenerates the gitignored `worker-configuration.d.ts` — not
committed,.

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
- `SENTRY_DSN` (optional) sends a Sentry event for every failed `/v1/complete`. It should hold the SAME DSN as the mobile app's `EXPO_PUBLIC_SENTRY_DSN` so worker and mobile events land in one project and can be joined by the shared `X-Request-ID` (tagged `request_id`, alongside `failure_kind`, `stage`, `provider_id`, `model_id`, `upstream_host`, `upstream_status`, and `source: worker`; tag values are capped at 64 chars). The event body is an EXPLICIT allowlist of the completion error summary's classification fields (`failureKind`, `errorName`, `statusCode`, `code`, `type`, `isRetryable`, `upstreamUrlHost`) plus the content-redacted `responseBodySnippet` — never prompts, source content, BYOK keys, or device ids. The summary's bounded-but-NOT-content-redacted `errorMessage` is deliberately dropped from the Sentry payload (it can echo upstream body text within its 300-char bound); it still reaches the `completion_error` Workers Log line for operator-only debugging. Delivery is via a hand-rolled envelope POST (no `@sentry/cloudflare`, no `nodejs_compat` flag;. Set it out-of-band with `wrangler secret put SENTRY_DSN`. **When unset, Sentry emission is a silent no-op** — the request path and error response are unchanged, so it is safe to leave off in local dev and any environment without a DSN.
- `AI_DEBUG_LOG_QUEUE` is configured in `wrangler.toml`, not as a secret. Every
  non-streaming completion carrying `X-Request-ID` queues the complete semantic
  request plus its success response or failure object after exact configured
  credentials and authentication headers are removed. Research-v2 success
  outcomes are the exception: their capture contains only counts, verification
  status/content type/preview length, snapshot digest/lengths/truncation state,
  and transport usage metadata. Prepared source text, source/report prose, URLs,
  titles, and raw tool evidence are excluded. Documents are split into 48 KiB
  UTF-8 chunks. The same Worker consumes one queue message per invocation
  and writes an `ai_debug_capture` object to Workers Logs; the separate consumer
  invocation keeps large captures from sharing the original request's 256 KiB
  aggregate log cap. Reconstruct a document by filtering on `requestId` and
  `phase`, de-duplicating the queue's possible at-least-once deliveries by
  `(captureId, chunkIndex)`, grouping by the unique `captureAttemptId`, sorting
  each phase by `chunkIndex`, and concatenating
  `payloadJsonChunk`. On the Workers Free plan, Workers Logs retain these events
  for three days and Queues include 10,000 operations per day. Queue delivery is
  best-effort and fail-open: a logging outage never changes the client response,
  request accounting, or generated course.
- `TRANSPORT_OVERRIDE=fetch` (optional emergency fallback) bypasses the AI SDK transport and calls provider APIs directly.
- `PROXY_DISABLE_STREAMING=true` disables stream requests
- `PROXY_DISABLE_RESEARCH=true` blocks research stage requests

Cloudflare Workers secrets (`wrangler secret put/list/delete`) are configured directly on
the deployed Worker and are never stored in `wrangler.toml` or this repo — inventorying and
reconciling them against the approved-provider matrix is a live operator action, not a code
change.

Synthetic uses the AI SDK OpenAI-compatible transport. The request body adapts
`max_tokens` to `max_completion_tokens`. New product calls send a closed
`structuredOutput` descriptor; `src/structured-output-catalog.ts` selects the
server-owned Zod schema and the transport uses `generateText()` with
`Output.object()`. The client cannot submit arbitrary JSON Schema. Legacy
`structured: true` remains mapped to `course@1` for old clients.

Research uses `research-report-draft@1` and a Worker-owned bounded tool loop.
Nemotron can issue at most three Synthetic `/v2/search` queries and inspect at
most eight returned candidate IDs. Each inspection uses the same hardened URL,
redirect, DNS, MIME, size, readability, timeout, and subrequest protections as
source verification. Only successful inspected excerpts enter the evidence
bundle; search-only or failed candidates cannot appear in the final report.

AI completion, reasoning, batching, and milestone execution policy is shared
from `../../constants/ai-stage-policy.ts`. Revision 1 preserves the historical
initial compatibility policy: research 32k, analysis 12k, section 8k,
flashcards 4k, core quiz 6k, and extra quiz 8k output tokens. Revision 2 is the
active product policy: those six stages each have a 32k output-token ceiling;
for compatible built-in Synthetic requests, analysis, section, flashcards,
core quiz, and extra quiz use medium reasoning, while research retains
provider-default reasoning. BYOK/native provider requests omit that
Synthetic-specific option. The 32,768 whole-course limit remains explicitly
legacy-only; live sliced generation does not consume it.
Infrastructure limits are separate in `../../constants/ai-infrastructure-limits.ts`,
including the 350k completion request-body guard and provider-call deadline.
The app additionally caps v2 milestone prompts at 65,536 UTF-8 bytes with at
most 40 KiB of evidence and extra-quiz section projections at 32 KiB.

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

## Source URL safety (SSRF hardening)

The utility routes that fetch user-supplied URLs (`/v1/scrape`, `/v1/source/verify`)
enforce SSRF (Server-Side Request Forgery) protection before every fetch and on every
redirect hop. Two layers run:

1. **String/literal checks** (`lib/ai/source-url-safety.ts`, `classifyUnsafeSourceUrl`,
   shared with the mobile app) reject non-`http(s)` protocols, embedded credentials,
   local/`.internal`/`.lan`/`.local` hostnames, and literal private/loopback/link-local
   IPv4 and IPv6 addresses (including obfuscated numeric and IPv4-mapped IPv6 forms).
2. **DNS resolution check**: a public-looking hostname or CNAME can still resolve
   to private/link-local infrastructure (e.g. `metadata.example.com` → `169.254.169.254`),
   which the string checks cannot see. Before fetching a real hostname, the Worker resolves
   it via Cloudflare DNS-over-HTTPS (`src/dns-resolve.ts`, `resolveHostIps`) and rejects the
   URL if **any** resolved A/AAAA address is private/link-local (reusing the same
   `isPrivateIpv4`/`isPrivateIpv6` predicates). Resolution is memoized per fetch chain so
   redirects across the same host resolve once. DNS rejections surface as the existing
   `unsafe-url` failure reason — no new error category was added.

**Fail-open policy.** A URL is rejected **only on positive detection** of a private resolved
address. If DoH resolution throws (transport failure) or returns no addresses (NXDOMAIN), the
fetch is allowed to proceed: the synchronous checks already passed, DNS enforcement is
best-effort, and an unresolvable host cannot be reached anyway. This keeps a transient DoH
outage from breaking all source fetching.

**Residual risk — DNS rebinding (TOCTOU).** Cloudflare Workers' `fetch` does not expose the
IP it resolved and offers no way to pin a request to a pre-validated IP. The DoH precheck and
the real fetch therefore resolve the hostname independently, leaving a time-of-check-to-time-
of-use gap: an active attacker who controls an authoritative nameserver with a very low TTL
can return a public IP to the DoH query and a private IP to the fetch (or alternate between
them). This precheck **blocks the common static case** (a hostname/CNAME that simply points at
private space, plus internal-DNS leakage and naive attacker setups); it does **not** eliminate
active DNS-rebinding SSRF. Closing the rebinding gap would require IP-pinned fetching, which
the Workers platform does not currently support.


The DoH resolution `fetch` itself is bounded by a 3s timeout so a slow or hostile
authoritative nameserver cannot hold the per-hop source-fetch budget open. A DoH timeout is a
sub-query failure that feeds the fail-open policy above — it never adds a new block or allow.
Security note: because a DoH timeout fails open, the 3s bound also makes that bypass **cheap and
deterministic** — an attacker who controls the authoritative nameserver can reliably force >3s to
skip the private-IP precheck. This falls inside the already-accepted DNS-rebinding residual below
(the precheck can't pin the resolved IP either way); it lowers the cost of reaching fail-open but
opens no path the rebinding residual doesn't already cover.

## Source utility request budgets and timeouts

The utility routes bound both request size and upstream fetch time so a slow or oversized
source can never hold a Worker invocation open to the platform timeout.

**Pre-parse body caps** (rejected with `413` before the body is buffered as JSON):

| Route | Cap | Constant |
|---|---|---|
| `/v1/source/verify` | 64 KiB | `MAX_SOURCE_VERIFY_BODY_BYTES` |
| `/v1/scrape` | 16 KiB | `MAX_SCRAPE_BODY_BYTES` |
| `/v1/parse` | 15 MiB | `MAX_PARSE_BODY_BYTES` (headroom over the 14M base64 char cap) |

**Fetch/read budgets:**

- Each upstream source fetch is bounded by a **10s** per-fetch timeout
  (`SOURCE_FETCH_TIMEOUT_MS`, `AbortSignal.timeout`). The WHATWG `fetch` signal aborts the
  whole operation — connection, headers, **and** the response-body stream read — so one signal
  also bounds a stalled body stream; no separate body-read timer is needed.
- A whole `/v1/source/verify` batch (≤25 sources) is bounded by a **25s** cumulative deadline
  (`SOURCE_VERIFY_TOTAL_BUDGET_MS`). Once exceeded, remaining sources return a `timeout`
  failure **without** being fetched — the batch yields a partial (in-order) result set instead
  of stacking up sequential per-source timeouts.
- A whole `/v1/source/verify` batch is **also** bounded by a self-enforced Cloudflare
  **subrequest** budget (`SOURCE_VERIFY_SUBREQUEST_BUDGET = 45`), because every `fetch()` is a
  subrequest: each fresh host costs an A + AAAA DoH pair (2, DNS SSRF precheck) plus a source
  fetch, so a 25-source batch could otherwise issue 75+ subrequests and be killed by the
  platform "too many subrequests" cap (~50 on the Free tier) *before* returning any per-source
  results. Two mechanisms keep a full batch under the cap: (1) a **batch-scoped DoH resolver**
  so a host repeated across sources resolves once, and (2) a shared subrequest counter that
  reserves 2 per real DoH resolution and 1 per fetch, and never issues a fetch that would exceed
  the budget. Once a fresh source can no longer afford a DoH pair + fetch, it and every remaining
  source fail with the existing `timeout` reason (partial results, HTTP 200, never a platform
  error); a resolver that cannot afford a DoH pair **refuses** it and the source aborts *before*
  fetching, so the SSRF precheck is never silently skipped to save budget. A DoH resolution that
  fails at the transport layer is **not** cached, so a later same-host source retries rather than
  reusing a stale fail-open. KV throttle ops are excluded from the counter (covered by the
  45-vs-50 headroom).

  **Cache lifetime / residual risk:** the batch-scoped resolver's cache lives for one batch (up
  to the ~25s `SOURCE_VERIFY_TOTAL_BUDGET_MS` window) — longer than the old per-source-chain
  reuse (bounded by the 10s `SOURCE_FETCH_TIMEOUT_MS`), but still short-lived and **never**
  persisted across isolate requests. A *successful* DoH answer is now trusted for the rest of the
  batch, so a source verified early and a later same-host source share one resolution — the same
  time-of-check-to-time-of-use family as the DNS-rebinding note above, bounded to the batch
  window (not a new isolate-lifetime cache).

  **Tier note:** `SOURCE_VERIFY_SUBREQUEST_BUDGET` is a static, tier-unaware constant. Any batch
  with more than ~15 unique-host sources degrades to a `timeout` tail on **any** plan until the
  constant is raised — it is not a Free-tier-only limit. On a paid plan (subrequest cap ≈1000)
  the budget still never lets a batch die with a platform error; it just caps how many sources
  one invocation verifies. Raise the constant to widen that ceiling.

**Stable error categories** (roadmap: "body too large, fetch timeout, upstream unreadable"):

| Condition | Surface |
|---|---|
| Request body too large | `413` (`{ error: '... body too large' }`) — pre-parse, before JSON is buffered |
| Upstream fetch or body-read timed out | `timeout` failure reason; `/v1/scrape` maps it to `504`, `/v1/source/verify` reports it per-source |
| Fetched content too large | `too-large` reason (`/v1/scrape` → `413`) |
| Host unreachable / connection failed | `unreachable` reason (`/v1/scrape` → `502`) |
| Unsafe / private-resolving URL | `unsafe-url` reason (`/v1/scrape` → `400`) |
| Unsupported / unreadable content | `unsupported-content-type` / `too-little-readable-text` / `needs-browser-rendering` |

`timeout` is the only error category this boundary adds; it is additive to the existing
`SourceVerifyFailureReason` union (`src/types.ts`).

## Request attempts vs successful generation credits

These are two different counters — do not conflate them:

- **Request attempts** are what the Worker's rate limiter enforces. Every
  expensive `/v1/complete` call that reaches upstream provider work is counted
  **once, up front, regardless of outcome** — a provider 5xx, a timeout, a
  search failure, or a schema-invalid generation each consume an attempt just
  like a success does. This is deliberate: it stops a failing-but-expensive
  generation from being retried for free. `X-Auth-Type` (`free` | `credits` |
  `byok`) only selects the hourly attempt ceiling (1 / 10 / 30). The Worker
  never debits a balance. Attempts that never reach upstream work are **not**
  charged: idempotency replays (409/202/200), malformed/oversized/bad-auth 4xx
  rejections, `/v1/parse` (CPU-only), and admin-bypass requests.
- **Generation credits** are a separate, user-facing, client-side balance
  (`sf:generation-credits` in the app's AsyncStorage). Credits are only spent
  on a **successful** generation, entirely on the device — the Worker has no
  server-side ledger and never debits credits. A failed generation consumes a
  request attempt but does **not** cost the user a credit.

To read attempts vs successes from logs, count the structured
`completion_attempt` events and split by `outcome` (`success` | `failure`);
`completion_usage` (status 200) and `completion_error` remain the per-outcome
detail lines.

The attempt limiter, idempotency replay, and per-device concurrency guard are
now backed by `DeviceGuardDO` — one SQLite-backed Durable Object per
device, atomic and strongly consistent across isolates by construction (the
prior KV get-then-put counters' race is retired, not just documented). See


## Debugging completion failures (safe tail workflow)

Every `/v1/complete` failure emits a structured `completion_error` log line and a
normalized client response. Tail production with:

```bash
npm exec -- wrangler tail            # or: wrangler tail --format=pretty
```

A `completion_error` log line carries `requestId`, `stage`, `providerId`,
`modelId`, `authType`, `structured`/`stream`, `bodyChars` (approximate request
size), `durationMs`, a **bounded** `errorMessage`, a **redacted** `responseBodySnippet`,
the closed contract kind/version when present, `schemaFailureCategory` for
schema/object failures, and a typed `failureKind`. `RetryError`s additionally carry `retryAttempts` and a
one-level, exact-credential-scrubbed `lastError` summary; `NoObjectGeneratedError`s carry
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

**Why the bounded error line is redacted.** On the `completion_error` event,
`errorMessage` is always trimmed and capped
(`ERROR_MESSAGE_MAX_CHARS`) and exact configured credentials are scrubbed, but
the remaining bounded provider message can still contain prompt or source text.
Sentry deliberately drops `errorMessage`, and normal clients receive only the
masked failure payload. Any `responseBodySnippet` is separately parsed,
key-allowlisted, and content-redacted (`sanitizeJsonSnippet`). The separate
credential-scrubbed `ai_debug_capture` events deliberately retain the complete
development material as documented under `AI_DEBUG_LOG_QUEUE` above. The fallback `FetchTransport` throws
a structured `UpstreamHttpError` with a fixed message rather than embedding raw response
text. Normal clients receive `{ error: 'Proxy request failed', requestId, failureKind }`;
admin-bypass clients (`X-Admin-Bypass`, debug only) additionally receive `details` with the
bounded/redacted diagnostic string. Correlate a client report to a log line via `requestId`
(the client's `X-Request-ID`).

## Endpoints

- `POST /v1/complete`
- `POST /chat/completions` (OpenAI-compatible alias)

Both endpoints accept the StudyForge proxy payload and return normalized content/usage output.

`POST /v1/complete` accepts legacy unstructured calls, legacy
`structured: true` course-v1 calls, and the closed descriptor catalog:
`research-report-draft@1`, `analysis-plan-draft@1`, `analysis-plan-draft@2`,
`generation-section-draft@2`, `generation-flashcards-draft@2`,
`generation-quiz-draft@2`, and `extra-quiz-draft@1`. Descriptor bounds include
the section type and exact requested batch count; invalid or stage-incompatible
descriptors return 400 before provider dispatch.
