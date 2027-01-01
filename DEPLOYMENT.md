# Deployment Guide

Hyper Copilot keeps deployment preparation safe and explicit. The platform **never** executes production deployments without authorization.

## 1. Platform Backend (Supabase — `hrdxnbijbsohtsgkxsww`)
The live backend runs three Supabase Edge Functions:
- `chat` (`supabase/functions/chat/index.ts`) — Gemini chat & research (requires `GEMINI_API_KEY` in Supabase Secrets).
- `file-processor` (`supabase/functions/file-processor/index.ts`) — File/archive inspection.
- `github` (`supabase/functions/github/index.ts`) — 40+ action GitHub integration (requires `GITHUB_PAT` in Supabase Secrets).

Deploy updates with the Supabase CLI (v3.8+ syntax):
```bash
npx supabase functions deploy <name> --remote=hrdxnbijbsohtsgkxsww --no-verify-jwt --yes
```

Database migrations live in `supabase/migrations/`:
- `20261231000001_autonomous_copilot.sql` — Tables, owner RLS policies, triggers, and Realtime.
- `20261231000002_performance_indexes.sql` — Non-destructive additive composite indexes.

## 2. Web App Runtime (Node.js + Express)
```bash
npm ci
npm run lint
npm test
npm run build
npm start   # Runs node server.js on port 3000 (or process.env.PORT)
```

## 3. Environment Variables (`.env.example` — placeholders only)
- `GEMINI_API_KEY` — Server-side only (preferred inside Supabase Secrets).
- `GITHUB_PAT` — Server-side only (live inside Supabase Secrets; container env optional fallback).
- `SECRET_VAULT_KEY` — Optional 32-byte key enabling persistent AES-256-GCM vault encryption (otherwise the vault honestly reports `session-memory`).
- `SUPABASE_ACCESS_TOKEN` — Optional for session Supabase Management API calls (never commit or persist).
- `SUPABASE_CHAT_FUNCTION_URL`, `SUPABASE_FILE_FUNCTION_URL`, `SUPABASE_GITHUB_FUNCTION_URL`, `SUPABASE_PROJECT_REF` — Public defaults live in `supabase/config/index.ts`.

## 4. Optional Firebase Hosting Target (Separate from Platform Backend)
Hyper Copilot uses **Supabase** as its backend, not Firebase. If a user's uploaded ZIP or workspace includes `firebase.json` (and `.firebaserc`), `POST /api/deploy/inspect` detects and validates it as an optional static hosting target (public directory, SPA rewrites, and project alias) without confusing it with the platform backend. Actual deployment requires explicit user authorization and Firebase CLI credentials.

## 5. GitHub Actions CI
`.github/workflows/ci.yml` runs automatically on pull requests and pushes to `main` with least-privilege `permissions: contents: read`:
- `npm ci`
- `npm run lint` (`tsc --noEmit`)
- `npm test`
- `npm run build`
- Lightweight secret-pattern scan

No automatic production deployment is configured in CI.
