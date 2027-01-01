# Cloudflare — Exclusive GitHub Integration Gateway

This directory holds Cloudflare Worker setup and public non-secret configuration only — matching `servers/supabase/`. Cloudflare is used **exclusively** for GitHub App authentication, OAuth code exchange, GitHub API operations, Actions/Pages orchestration, and webhook verification. Supabase remains the primary application backend and source of truth.

## Layout
- `config/index.ts` — Public non-secret Cloudflare config (`CLOUDFLARE_ACCOUNT_ID`, `GITHUB_CALLBACK_URL`, gateway route paths).
- `wrangler.jsonc` — Wrangler Worker configuration (no secrets).
- `workers/github-gateway/src/auth.ts` — Web Crypto HMAC service auth, webhook signature verification, RS256 GitHub App JWT generation, and installation token caching.
- `workers/github-gateway/src/policy.ts` — Explicit operation allowlist, approval gates, secret redaction, SSRF guards, patch validator, unified diff builder, and rate limiter.
- `workers/github-gateway/src/index.ts` — Worker entrypoint (`/health`, `/internal/oauth/exchange`, `/internal/github/execute`, `/webhooks/github`).
- `workers/github-gateway/index.test.ts` — Unit tests covering auth, policy, redaction, SSRF, patch validation, and Worker HTTP status paths.

## Deploy & Secrets
Do **not** store API keys, private keys, or tokens in this directory or any committed file.

```bash
# 1. Authenticate Wrangler (never commit API tokens)
npx wrangler login

# 2. If your GitHub App private key is PKCS#1 (BEGIN RSA PRIVATE KEY), convert to PKCS#8:
openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt -in github-app.pem -out github-app.pkcs8.pem

# 3. Upload Worker secrets
npx wrangler secret put GITHUB_APP_ID --config servers/cloudflare/wrangler.jsonc
npx wrangler secret put GITHUB_CLIENT_ID --config servers/cloudflare/wrangler.jsonc
npx wrangler secret put GITHUB_CLIENT_SECRET --config servers/cloudflare/wrangler.jsonc
npx wrangler secret put GITHUB_PRIVATE_KEY --config servers/cloudflare/wrangler.jsonc < github-app.pkcs8.pem
npx wrangler secret put GITHUB_GATEWAY_SHARED_SECRET --config servers/cloudflare/wrangler.jsonc
npx wrangler secret put GITHUB_WEBHOOK_SECRET --config servers/cloudflare/wrangler.jsonc
npx wrangler secret put SUPABASE_GATEWAY_SYNC_URL --config servers/cloudflare/wrangler.jsonc

# 4. Deploy Worker
npx wrangler deploy --config servers/cloudflare/wrangler.jsonc
```
