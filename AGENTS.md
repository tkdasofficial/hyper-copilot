# AGENTS.md — Agent Operating Memory

> Persistent engineering and behavioral memory for all AI agents working in **Hyper Copilot**. Read this before making architecture, UI, or backend changes.

## 1. Identity & Product Rules
- **App Name**: **Hyper Copilot** (never revert to "Crawl Agent").
- **Architecture**: **Chat-First platform**. Keep users inside the conversation (`src/views/AgentChatView.tsx`). Do **not** add manual tool dashboards, editor pages, or standalone pages like ZIP Studio.
- **Secondary View**: Only `src/views/ArtifactsView.tsx` is mounted alongside chat, using the transformed global header (circular back button left, centered page title, quiet count right, no profile button).
- **Truthfulness**: Never invent metrics, test results, search volumes, files, or fixes. Label heuristic scores explicitly and state clearly if any files were omitted or truncated from context.
- **Mandatory Memory Sync (Always)**: After **any** code, config, UI, or backend edit is applied, **always update `ROADMAP.md`** (and update `AGENTS.md` if architecture, routes, or rules change) before finishing the turn. `ROADMAP.md` is the canonical memory file — leaving it stale will confuse future AI sessions.

## 2. Design & UX Identity (Circle Design)
- **Shapes**: Every button, control, chip, nav item, and toggle must be circular, pill, or capsule (`rounded-full`). Cards, inputs, modals, and code blocks use smooth rounded corners (`rounded-[20px]`–`rounded-[28px]`). No sharp corners.
- **Animations**: Keep transitions responsive (`animate-page-enter`, `animate-card-enter`, `animate-collapse-in`, `animate-header-swap`, `GlobalTapRipple`).
- **Response Delivery**: Assistant messages reveal smoothly at **200 characters per second** (`TYPEWRITER_CPS = 200` in `src/views/AgentChatView.tsx`).
- **Action Bar**: Show **Speak**, **Copy**, and **Report** only once at the bottom of each completed full assistant turn. Never re-add Like/Dislike buttons or show actions on mid-task updates.
- **Theme Tokens**: Use existing semantic Tailwind tokens (`bg-background`, `bg-card`, `bg-muted`, `bg-accent`, `border-border`, `text-foreground`, `text-muted-foreground`).

## 3. Repository Map
- `src/App.tsx` — Root shell, `GlobalTapRipple`, transformed global header, mounts `AgentChatView` and `ArtifactsView`.
- `src/views/AgentChatView.tsx` — Primary Chat-First interface, composer, `.zip` upload to `/api/zip/extract`, per-conversation `archiveId` binding, 200 cps typewriter reveal, bottom action bar.
- `src/views/ArtifactsView.tsx` — Saved outputs, previews, reports, and data tables extracted from conversations/audits.
- `src/components/DynamicActionBar.tsx` — Purely read-only dynamic response buttons inside assistant messages (`download`, read-only `view_code` modal, sandboxed `open_preview` live iframe modal with desktop/mobile width toggle). Zero manual workbench tabs or edit drawers.
- `src/components/Sidebar.tsx` — Drawer navigation (`New chat`, `Search`, `Artifacts`, recent chats).
- `src/components/ProfileMenu.tsx` — Portalized (`z-[9999]`) profile/theme menu with backdrop shield.
- `src/lib/workspaceContext.tsx` — Theme, local projects/conversations (`localStorage`, including persisted `archiveMeta`), SSE streaming client (`sendAgentMessage` with optional `archiveId`). No Firebase dependency.
- `src/views/AuthView.tsx` — Minimal `/auth` sign-in view with Email (8-digit OTP), Google, and GitHub options.
- `src/views/GitHubCallbackView.tsx` — Minimal Circle Design `/auth/github/callback` view for separate GitHub App integration linking without overwriting the Hyper Copilot login session.
- `server.ts` — Express server (port 3000), health, OAuth callback routes, GitHub gateway status & integration completion routes (`GET /api/github/gateway/status`, `POST /api/github/integration/complete`), crawl/diagnose, agent chat/SSE endpoints (use `res.on('close')` guarded by `!res.writableEnded`, never `req.on('close')`), sandbox terminal, workspace CRUD/lint, static build/preview, secrets manager, backend diagnostics/API probe/Supabase PAT routes, backend ZIP management/download/repack endpoints, Vite dev middleware.
- `server/oauthCallbacks.ts` — GitHub (`/auth/github/callback`) and Google (`/auth/google/callback`) OAuth callback redirect handlers (delegating cookie-less 64-hex GitHub App callbacks to `GitHubCallbackView`), Supabase Email 8-digit OTP routes (`POST /api/auth/email/send-otp`, `POST /api/auth/email/verify-otp`), PKCE + browser-bound CSRF state verification, strict exact-origin CSRF check on logout, and server-side session storage (`GET /api/auth/callbacks`, `GET /api/auth/github/url`, `GET /api/auth/google/url`, `GET /api/auth/status`, `POST /api/auth/logout`).
- `server/workspaceService.ts` — Owner-scoped sandbox filesystem CRUD, targeted line-range patching with unified diff, ZIP sync, download/export, and real `esbuild` + static-rule code-linting.
- `server/staticBuildService.ts` — Real `esbuild` static build engine, dist ZIP export, and sandboxed preview asset server (`/api/preview/:buildId/*`).
- `server/secretsAndBackendService.ts` — Honest Secrets Manager (`aes-256-gcm` vs `session-memory`), live Edge Function status probes, SSRF-safe public API probe, and Supabase Management API PAT bridge.
- `server/zipService.ts` — Safe backend ZIP extraction, owner-scoped store (2h TTL, bounded), binary asset preservation (12 MB cap), read/search/write/patch/rename/delete/diff/undo/repack/download engine, static codebase/source analyzer, secret redaction, AI context builder (`buildArchiveContextForAI`), and `zod`-validated `json:archive-ops` executor (`parseAndExecuteArchiveOps`).
- `server/platformOps.ts` — Chat-only platform operations engine (`detectsPlatformOpIntent`, `buildPlatformContextForAI`, `runDirectPromptCapabilities`, and `zod`-validated `parseAndExecutePlatformOps` for `json:platform-ops` blocks across workspace CRUD/patch/lint, static build/preview, sandbox terminal, secrets vault, API probe, and Supabase PAT management; strictly emits read-only `download` / `view_code` / `open_preview` dynamic actions).
- `server/autonomousOrchestrator.ts` — Multi-stage SSE orchestrator (domain diagnostics, crawl/SEO audit, GitHub inspect, uploaded ZIP reading/analysis/debugging/modification, chat-only platform execution via `server/platformOps.ts`, sandbox checks, research, safety approval gate, read-only `dynamicActions`, final report).
- `server/achievementEngine.ts` — Intent classification (`analyzeTaskIntent`) and evidence-verified deduplicated achievement detection.
- `server/github.ts` — Smart GitHub bridge (`getGitHubGatewayStatus`, `callGitHubCoordinator`, `callGitHubEdgeFunction`, `inspectGitHubRepoSmart`, `fetchGitHubFileSmart`) supporting the Supabase Coordinator + Cloudflare Worker GitHub Gateway while preserving existing PAT fallback and read-only public GitHub API inspection.
- `server/supabaseChat.ts` — Client bridge to deployed Supabase Edge Function (`supabase/functions/chat/index.ts`).
- `server/sandboxRunner.ts` & `server/terminalPolicy.ts` — Allowlisted local sandbox command runner (`supabase`, `python3`, `pip`, `npm`, `pnpm`, `yarn`, `bun`, `tsc`, `tsx`, 90s max timeout, local `node_modules/.bin` resolution, secret redaction) plus validated `runPackageInstall`.
- `server/terminalRunner.ts` — Live runtime environment prober (`GET /api/terminal/env`) and smart natural-language terminal/install prompt runner (`install supabase cli`, `install python`, `npm install <pkg>`, `pip install <pkg>`, honest non-root Cloud Runner handoff).
- `server/toolRegistry.ts` — Modular Zod-validated tool registry (`GET /api/tools`) documenting permissions, environments, timeouts, retry policies, and security classes.
- `server/deploymentService.ts` — Read-only deployment readiness & provider adapter inspector (`POST /api/deploy/inspect`), separating Supabase backend from optional `firebase.json` hosting.
- `server/platformStats.ts` — Honest runtime task/tool execution metrics snapshot (`GET /api/metrics`).
- `server/gitCloneService.ts` — Mode A real public GitHub clone (`shell: false`), architecture/rendering strategy detection, safe edit, rollback, `git diff`, and secret-free ZIP export (`/api/git/*`).
- `server/seoIntelligence.ts` — Deep Schema.org validator (JSON-LD/Microdata/RDFa), zero-fabrication keyword intelligence & cannibalization, competitor gap analyzer, and prioritized SEO strategy engine.
- `server/seoImplementer.ts` — Autonomous SEO HTML/robots.txt/sitemap.xml patcher with before/after verification and Markdown/JSON/CSV report exporters.
- `server/managementAgents.ts` — Firebase Hosting SEO auditor, Supabase migration/RLS/SEO auditor (including PL/pgSQL `FOREACH` RLS loops), secret/env reference scanner (never prints values), internal task tracker, and honest GSC/GA4/crawl-delta monitoring.
- `server/skillRegistry.ts` — Complete 28-skill registry (`GET /api/skills`) with schemas, permissions, tools, error handling, verification rules, and honest `live`/`partial`/`requires_external_credentials` status.
- `.github/workflows/ci.yml` — Least-privilege GitHub Actions CI (`tsc --noEmit`, `npm test`, `npm run build`, secret pattern scan).
- `servers/supabase/functions/file-processor/index.ts` — Deployed Supabase Edge Function for structured/text file processing.
- `servers/supabase/functions/github/index.ts` — Full-capability Supabase Edge Function reading `GITHUB_PAT` strictly from Supabase Secrets: (1) **Cloud Terminal Runner** via GitHub Actions (`bootstrap_runner`, `list_workflows`, `trigger_workflow`, `list_workflow_runs`, `get_workflow_run`, `get_workflow_logs` with cross-origin-safe redirect stripping, `cancel_workflow_run`, `rerun_workflow_run`), (2) **Project Management** (create/update repos, issues, comments, labels, milestones, PRs, reviews, merges, releases, collaborators), and (3) **Code & Git Management** (read/write/delete, atomic multi-file `batch_commit`, branches, commits, compare diffs, code search, gists). Blocks secret files, destructive repo/branch deletion, and force-push; redacts secret tokens in all outputs.
- `servers/supabase/functions/auth-bridge/index.ts` — Supabase Edge Function auth bridge enabling Email 8-digit OTP, GitHub OAuth, and Google OAuth directly from Supabase Cloud Secrets (strict redirect_uri allowlist; never exposes client secrets).
- `servers/supabase/functions/github-coordinator/index.ts` — Authenticated Supabase Edge Function coordinating GitHub App OAuth state (`sha256(state)`), installation ownership checks, HMAC-signed forwarding to the Cloudflare Worker GitHub Gateway, audit logs, webhook ingestion, and `development_jobs` tracking.
- `servers/supabase/migrations/20261231000002_performance_indexes.sql` — Non-destructive additive composite indexes for user-scoped queries.
- `servers/supabase/migrations/20261231000003_seo_engineering_engine.sql` — Non-destructive additive SEO engineering schema (11 tables with foreign keys, indexes, and owner RLS; zero raw secrets).
- `servers/supabase/migrations/20270101000004_cross_platform_github_gateway.sql` — Non-destructive additive cross-platform GitHub Gateway schema (`user_profiles`, `github_integrations`, `github_installations`, `github_repositories`, `github_authorization_sessions`, `github_operation_logs`, `github_webhook_events`, `development_jobs`, owner RLS, and private Storage buckets `project-snapshots` / `workspace-artifacts`).
- `servers/supabase/config/index.ts` — Centralized public non-secret Supabase configuration (`PUBLIC_CONFIG`, including `SUPABASE_GITHUB_COORDINATOR_URL` and `SUPABASE_AUTH_BRIDGE_URL`).
- `servers/cloudflare/config/index.ts` — Centralized public non-secret Cloudflare configuration (`CLOUDFLARE_CONFIG`, `CLOUDFLARE_ACCOUNT_ID`, `GITHUB_CALLBACK_URL`, `GATEWAY_ROUTES`). Private Cloudflare API keys/tokens stay strictly in runtime server Secrets.
- `servers/cloudflare/workers/github-gateway/src/` — Exclusive Cloudflare Worker GitHub integration gateway (`auth.ts`, `policy.ts`, `index.ts`) handling GitHub App RS256 JWT auth, installation tokens, OAuth exchange, explicit allowlisted GitHub API/Actions/Pages/Variables/Secrets-write ops, approval gates, secret redaction, and HMAC-verified webhooks (unit-tested in `index.test.ts`).
- `servers/cloudflare/wrangler.jsonc` & `servers/cloudflare/README.md` — Worker setup and deployment documentation (zero secrets).
- `ROADMAP.md` — Canonical living product memory (must be updated after **every** edit).

## 4. Backend ZIP & Codebase Intelligence Rules
- **All ZIP extraction happens on the backend** (`server/zipService.ts`), never via a manual ZIP Studio UI.
- **Endpoints**:
  - `POST /api/zip/extract` — Accepts `{ filename, dataBase64 }` (route JSON limit `22mb`, raw archive max `15 MB`). Returns archive summary + `archiveId`.
  - `GET /api/zip/:archiveId/files` — Owner-scoped metadata, language stats, file list, revision info, and static findings.
  - `GET /api/zip/:archiveId/file?path=...` — Owner-scoped safe single-file read.
  - `GET /api/zip/:archiveId/file/download?path=...` — Owner-scoped safe single-file download (`nosniff`, sanitized filename).
  - `GET /api/zip/:archiveId/search?q=...&path=...&limit=...` — Owner-scoped full-text search across extracted files.
  - `POST /api/zip/:archiveId/file` — Owner-scoped create or overwrite a file (validates path & blocks secrets).
  - `PATCH /api/zip/:archiveId/file` — Owner-scoped targeted search/replace patch.
  - `POST /api/zip/:archiveId/rename` — Owner-scoped file rename.
  - `DELETE /api/zip/:archiveId/file?path=...` — Owner-scoped file delete.
  - `GET /api/zip/:archiveId/diff` — Owner-scoped diff report vs original upload.
  - `POST /api/zip/:archiveId/undo` — Owner-scoped rollback to prior snapshot (max 10 snapshots).
  - `GET /api/zip/:archiveId/export?filename=...&manifest=1` — Owner-scoped repack into downloadable `.zip` (preserves safe binary assets up to 12 MB, excludes secrets).
  - `DELETE /api/zip/:archiveId` — Owner-scoped cleanup.
- **Chat Integration**: Passing `archiveId` to `POST /api/agent/stream` or `POST /api/agent/chat` automatically reads the extracted files, runs deterministic static analysis, redacts secret-like tokens, feeds prioritized context (up to 44K chars backend / 60K Edge Function limit) into the AI, and executes `zod`-validated `json:archive-ops` blocks to apply edits and attach verified download cards.
- **SSE Stream Rule**: On Node.js 18+/22+, always track disconnects with `res.on('close', () => { if (!res.writableEnded) closed = true; })` — **never** `req.on('close')`, which fires immediately after the POST body is read and aborts streaming responses.
- **Safety Limits**:
  - Block traversal (`..`, `.`), absolute paths (`/`, `\`), drive prefixes (`C:`), and null bytes.
  - Skip vendor folders (`node_modules`, `.git`, `dist`, `build`, `.next`, etc.) and binary-from-text extraction (while safely preserving non-secret binary assets up to 12 MB for lossless repack).
  - Automatically exclude `.env` (except `.example`/`.sample`), `*.pem`, `*.key`, `credentials.json`, and secret files on extract, write, rename, download, and export.
  - Enforce 300 max extracted text files, 350 KB max single file, and 8 MB max total extracted text.
  - Always scope archive access strictly to `ownerId`.

## 5. Secrets & Configuration
- **No `.env` or `.env.example` files**: Do **not** create `.env` or `.env.example` files in the repository.
- **Public Provider Config Layout**: Always store public, non-secret provider configuration (project refs, account IDs, public API base URLs, Edge Function URLs, callback paths) in `servers/[PROVIDER]/config/index.ts` (e.g., `servers/supabase/config/index.ts`, `servers/cloudflare/config/index.ts`).
- **Never** hardcode, print, or store private API keys, Global API keys, tokens (`sbp_...`, `cfk_...`, `AIza...`, `sk-...`, `ghp_...`), or credentials in `servers/[PROVIDER]/config/index.ts` or any source file.
- Keep private secrets (`GEMINI_API_KEY`, `GITHUB_PAT`, `CLOUDFLARE_GLOBAL_API_KEY`, `SUPABASE_ANON_KEY`, OAuth client secrets) strictly in server-side runtime/Supabase Secrets (`servers/supabase/functions/chat/index.ts`, etc.).
- Keep `.local/` in `.gitignore` and never commit or store live secrets in `.local/.env.local` from chat messages.
- Never inject untrusted HTML/Markdown via raw DOM sinks (`dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `document.write`).

## 6. Verification Checklist
Before finishing any task:
1. Run `npm test` (must pass all unit tests including `server/zipService.test.ts` and `server/workbench.test.ts`).
2. Run `compile_applet` and `lint_applet` (`tsc --noEmit`) together.
3. Restart the dev server (`restart_dev_server`) whenever backend routes change and smoke-test modified endpoints.
4. **MANDATORY**: After **any** edit is applied, always update `ROADMAP.md` (and `AGENTS.md` if architecture, routes, or rules changed) before ending the turn so persistent AI memory stays accurate.
