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
- `PROXY_DISABLE_STREAMING=true` disables stream requests
- `PROXY_DISABLE_RESEARCH=true` blocks research stage requests

## Endpoints

- `POST /v1/complete`
- `POST /chat/completions` (OpenAI-compatible alias)

Both endpoints accept the StudyForge proxy payload and return normalized content/usage output.
