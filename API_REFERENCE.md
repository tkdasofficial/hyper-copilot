# API Reference

All routes are served by `server.ts` on port `3000`. Payloads are validated with `zod`. Rate limits apply per IP on public and compute-heavy routes.

## Health, Registry & Metrics
- `GET /api/health` — Returns backend readiness, active AI backend mode, vault encryption status, model aliases, and Node version (never exposes secrets).
- `GET /api/tools?category=...` — Lists registered platform tools from `server/toolRegistry.ts`.
- `GET /api/metrics` — Returns real in-memory task execution counts, average duration, tool failure counts, and process memory/uptime since last restart.

## Chat & Autonomous Orchestration
- `POST /api/agent/chat` — Single-turn AI chat request (supports optional `archiveId`).
- `POST /api/agent/stream` — Server-Sent Events (SSE) autonomous orchestrator streaming `task_state`, `internal_event`, `message`, `artifact`, `error`, and `done`.
- `GET /api/agent/tasks/:taskId` — Owner-scoped durable task status lookup.
- `POST /api/agent/cancel` — Owner-scoped cancellation for an active task.

## Research, SEO & Domain Diagnostics
- `POST /api/domain/diagnose` — DNS, TLS, HTTP headers, robots.txt, and sitemap diagnostics.
- `POST /api/crawl` — SSRF-safe website crawl (`maxPages` 1–20, `maxDepth` 0–3, respects `robots.txt`) and deterministic SEO audit.
- `POST /api/research/query` — Grounded research (`keywords`, `serp`, `competitors`, `content_outline`, `alt_text`, `local_seo`).

## Deployment Readiness
- `POST /api/deploy/inspect` — Read-only inspection of `workspace`, `zip-archive`, or `current-repo` for build scripts, `.env.example` keys (never values), Supabase Edge Functions, Node runtime, and optional hosting targets (`firebase.json`, `vercel.json`, `netlify.toml`). Never executes a deployment.

## Public GitHub Inspection
- `POST /api/github/inspect` — Public repository metadata and structure inspection.
- `POST /api/github/file` — Reads a public file via raw GitHub content URL.
*(Authenticated 40+ action GitHub operations run through chat via `server/platformOps.ts` -> deployed Supabase Edge Function `github`.)*

## ZIP Archive Management (Owner-Scoped, 2h TTL)
- `POST /api/zip/extract` — Extract uploaded `.zip` (`22mb` JSON limit, `15 MB` raw max).
- `POST /api/files/process` — Unified file upload processor routing to Supabase `file-processor` with local fallback.
- `GET /api/zip/:archiveId/files` — Archive metadata, language stats, file list, and static findings.
- `GET /api/zip/:archiveId/file?path=...` — Read single extracted text file.
- `GET /api/zip/:archiveId/file/download?path=...` — Download single extracted file.
- `GET /api/zip/:archiveId/search?q=...` — Search extracted files.
- `POST /api/zip/:archiveId/file` / `PATCH` / `DELETE` / `POST /rename` — Modify archive files with snapshots.
- `GET /api/zip/:archiveId/diff` — View archive diff summary.
- `POST /api/zip/:archiveId/undo` — Undo last change (up to 10 snapshots).
- `GET /api/zip/:archiveId/export` — Lossless repack to downloadable `.zip`.
- `DELETE /api/zip/:archiveId` — Remove archive from server store.

## Workspace, Lint & Static Build (Owner-Scoped)
- `GET /api/workspace/files` — List workspace files.
- `GET/POST/PATCH/DELETE /api/workspace/file` — Read, write, line-range patch, or delete files.
- `POST /api/workspace/rename` — Rename a workspace file.
- `POST /api/workspace/lint` — `esbuild` syntax + static rule linting (whole file or line range).
- `POST /api/workspace/sync-from-zip` — Sync extracted ZIP archive into workspace.
- `GET /api/workspace/file/download` / `GET /api/workspace/export` — Download file or workspace ZIP.
- `POST /api/build/static` — Bundle workspace with `esbuild`.
- `GET /api/build/:buildId/status` / `GET /api/build/:buildId/download` — Build status and dist ZIP download.
- `GET /api/preview/:buildId/*` — CSP-sandboxed live preview asset serving.

## Terminal, Secrets & Backend Management
- `POST /api/terminal/run` / `POST /api/terminal/cancel` — Allowlisted sandbox command runner (`node`, `npm`, `npx`, `pnpm`, `yarn`, `bun`, `supabase`, `python3`, `pip`, `pip3`, `tsc`, `esbuild`, `tsx`, `git`, etc., up to 90s timeout).
- `GET /api/terminal/env` — Live runtime environment probe reporting real installed versions, paths, and root/non-root status.
- `POST /api/terminal/install` — Validated user-space `npm` / `pip` package installer inside the isolated owner-scoped sandbox workspace.
- `GET /api/terminal/python-bridge` — Download optional local bridge helper script.
- `GET/POST/PATCH/DELETE /api/secrets` — Metadata-only owner secrets vault (`aes-256-gcm` or honest `session-memory`).
- `GET /api/backend/status` — Live HTTP probes for all 3 deployed Supabase Edge Functions.
- `POST /api/backend/probe` — SSRF-safe HTTP/API probe (`GET`, `HEAD`, `POST`).
- `POST /api/backend/supabase/*` & `DELETE /api/backend/supabase/secrets` — Session-PAT (`x-supabase-pat`) Supabase Management API bridges.
- `POST /api/vault/encrypt` — Authenticated AES-256-GCM encryption endpoint (requires `SECRET_VAULT_KEY`).
