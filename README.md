# psrouter — OpenRouter-alike LLM Reverse Proxy

A lightweight OpenAI-compatible proxy that routes LLM requests to multiple providers (OpenAI, OpenRouter), modeled after OpenRouter. Requests and responses are passed through unchanged, including streaming (`"stream": true`).

## Quick Start

```bash
cd E:\psrouter
npm install
copy .env.example .env   # then edit .env: set PSROUTER_API_KEY and provider keys
npm start
```

The server listens on the `PORT` set in `.env` (default `3000`).

## Setup checklist

1. Set `PSROUTER_API_KEY` to a long random value. Clients must send it; without it every `/v1/*` request is refused (HTTP 503).
2. Set `HUGGINGFACE_API_KEY` (a Hugging Face token; `HF_TOKEN` also works), which is the default provider. Optionally set `OPENAI_API_KEY` and/or `OPENROUTER_API_KEY`. A request to a provider without a key returns HTTP 503.
3. Optionally change `DEFAULT_PROVIDER` (`huggingface`, `openai` or `openrouter`).

Set `ALLOW_UNAUTHENTICATED=true` only for local development.

## Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/health` | no | Health check and config summary |
| GET | `/v1/providers` | yes | Configured providers and whether each has a key (keys are never shown) |
| POST | `/v1/chat/completions` | yes | Chat completions, proxied to the selected provider |
| ANY | `/v1/*` | yes | Any other OpenAI-compatible path (`/v1/models`, `/v1/embeddings`, ...) |

Upstream base URLs:

| Provider | Base URL (upstream) |
|----------|---------------------|
| Hugging Face (default) | `https://router.huggingface.co/v1` |
| OpenAI | `https://api.openai.com/v1` |
| OpenRouter | `https://openrouter.ai/api/v1` |

## Selecting a Provider

Priority: header > model prefix > `DEFAULT_PROVIDER` (default: `huggingface`).

Hugging Face model ids look like `meta-llama/Llama-3.1-8B-Instruct`. Use the `huggingface:` prefix to be explicit:
```json
{ "model": "huggingface:meta-llama/Llama-3.1-8B-Instruct", "messages": [...] }
```

### 1. Header (recommended)
```bash
curl http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer $PSROUTER_API_KEY" \
  -H "x-provider: openai" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o","messages":[{"role":"user","content":"hi"}]}'
```

### 2. Model prefix
```json
{
  "model": "openai:gpt-4o",
  "messages": [...]
}
```
The `openai:` prefix is removed before the request is sent upstream, so OpenAI receives `gpt-4o`. Prefixes are only recognised when they match a configured provider name, so OpenRouter model ids such as `meta-llama/llama-3:free` are left alone.

### 3. Default provider
Set `DEFAULT_PROVIDER` in `.env` (default: `huggingface`).

An unknown `x-provider` value returns HTTP 400.

## Streaming

Send `"stream": true` as usual. Server-sent events are forwarded as they arrive.

```bash
curl -N http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer $PSROUTER_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"openai:gpt-4o-mini","stream":true,"messages":[{"role":"user","content":"Hello"}]}'
```

## Fixing the 404 Error

Your error `POST /v1/responses/chat/completions` was caused by a malformed path. The correct OpenAI path is:

```
POST /v1/chat/completions
```

psrouter automatically normalizes `/v1/responses/chat/completions` → `/v1/chat/completions` so misconfigured clients still work.

## Responses

- Errors use an OpenAI-style body: `{"error": {"message", "type", "requestId"}}`.
- Upstream errors (for example 429 rate limits) are returned with the upstream status and body.
- Each response carries `X-Request-Id` and `X-Proxy-Provider` headers.

## Website, customers and billing

PSRouter serves its landing page at `/` (source in `landing/`). Customers get their own `psr_...` keys:

- **Free (Starter):** the visitor enters an email on the page and gets a key at once. Monthly usage credit: `STARTER_MONTHLY_CREDIT_USD` (default $0.50).
- **Paid (Pro, Team):** the page calls `POST /api/checkout`, which opens a Stripe Checkout subscription. Stripe then calls `POST /webhooks/stripe`, which creates the customer and stores the key. The success page (`/success.html`) fetches the key once from `GET /api/claim`.
- Keys are stored as SHA-256 hashes. A key that has been claimed is never shown again. A key that is never claimed expires after 24 hours.
- A cancelled or past-due subscription (`customer.subscription.deleted` or `updated` with a non-active status) disables that customer's key.
- Customers can check their usage with `GET /api/usage` and their key as `Authorization: Bearer psr_...`.
- `npm run customers` lists customers and leads from the database (keys are not printed).

Stripe setup (test mode first):
1. Create two recurring prices in the Stripe dashboard (Pro and Team). Put their IDs in `STRIPE_PRICE_PRO` and `STRIPE_PRICE_TEAM`.
2. Set `STRIPE_SECRET_KEY` to your secret key.
3. Add a webhook endpoint pointing to `PUBLIC_URL/webhooks/stripe`, subscribed to `checkout.session.completed`, `customer.subscription.updated` and `customer.subscription.deleted`. Put its signing secret in `STRIPE_WEBHOOK_SECRET`.
4. Set `PUBLIC_URL` to your public HTTPS domain. Stripe needs it to redirect buyers back.

Notes:
- Data is stored in SQLite at `DATABASE_PATH` (default `data/psrouter.db`). Back it up, and keep it out of version control.
- Plaintext keys waiting to be claimed are kept in that database until claimed or expired.
- Usage billing: each customer's monthly credit is spent on real model usage. Before a request runs, PSRouter reserves its worst-case cost (from body size and `max_tokens`). Requests that would exceed the credit get HTTP 402 `credit_exhausted`. After the response, the reservation is replaced by the actual cost from the provider's `usage` field, with `PRICE_MARKUP` applied. Streams are billed the same way: PSRouter asks for `stream_options.include_usage` on customer streams.
- Prices in `config/model-prices.json` are placeholders. Check them against each provider's current price list before launch. Models that match no entry use `DEFAULT_*` prices, so they are never free.
- Limits of this version: a request can exceed the remaining credit by up to its reserved amount, and provider-reported usage is trusted. There are no top-up purchases yet; a customer whose credit runs out waits for the next month or upgrades.
- Requires Node.js 22.13 or later (for the built-in `node:sqlite` module).
- Pricing, plan limits, refund and tax terms, and the privacy policy are placeholders. Review them with a lawyer or accountant before taking real payments.

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| PORT | 3000 | Server port |
| HOST | 0.0.0.0 | Bind address |
| LOG_LEVEL | info | Log level (pino) |
| PSROUTER_API_KEY | — | Key clients must send as `Authorization: Bearer ...` |
| ALLOW_UNAUTHENTICATED | false | Disable client auth (local development only) |
| HUGGINGFACE_BASE_URL | https://router.huggingface.co/v1 | Hugging Face upstream |
| HUGGINGFACE_API_KEY | — | Hugging Face token (`HF_TOKEN` also accepted) |
| OPENROUTER_BASE_URL | https://openrouter.ai/api/v1 | OpenRouter upstream |
| OPENAI_BASE_URL | https://api.openai.com/v1 | OpenAI upstream |
| OPENROUTER_API_KEY | — | OpenRouter API key |
| OPENAI_API_KEY | — | OpenAI API key |
| DEFAULT_PROVIDER | huggingface | Fallback provider |
| PUBLIC_URL | http://localhost:PORT | Public website URL (Stripe redirects) |
| DATABASE_PATH | data/psrouter.db | SQLite database for customers and usage |
| STARTER_MONTHLY_CREDIT_USD | 0.5 | Free plan model-usage credit per month (USD) |
| PRO_MONTHLY_CREDIT_USD | 10 | Pro plan model-usage credit per month (USD) |
| TEAM_MONTHLY_CREDIT_USD | 50 | Team plan model-usage credit per month (USD) |
| PRICE_MARKUP | 1.3 | Customer cost = provider price x markup |
| PRICE_FILE | config/model-prices.json | Per-model prices (USD per million tokens) |
| DEFAULT_INPUT_USD_PER_MTOK | 10 | Price for models that match no entry (input) |
| DEFAULT_OUTPUT_USD_PER_MTOK | 30 | Price for models that match no entry (output) |
| STRIPE_SECRET_KEY | — | Stripe secret key (enables paid checkout) |
| STRIPE_WEBHOOK_SECRET | — | Signing secret for `/webhooks/stripe` |
| STRIPE_PRICE_PRO | — | Stripe price ID for the Pro plan |
| STRIPE_PRICE_TEAM | — | Stripe price ID for the Team plan |

## Example Request (OpenRouter)

```bash
curl http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer $PSROUTER_API_KEY" \
  -H "x-provider: openrouter" \
  -H "Content-Type: application/json" \
  -H "HTTP-Referer: https://your-site.com" \
  -H "X-Title: Your App" \
  -d '{
    "model": "anthropic/claude-3-haiku",
    "messages": [{"role": "user", "content": "Hello"}]
  }'
```

## Testing

```bash
npm test
```

The tests start the router against fake upstream servers, so no real API keys or network access are needed.
