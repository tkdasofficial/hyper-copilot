# Hyper Copilot — ROADMAP & AI Memory

> Canonical living memory for project direction, architecture, verified milestones, and next steps. **Mandatory Rule:** Update this file after **every** edit applied to **Hyper Copilot** so future AI sessions never lose context or become confused.

## Vision
**Hyper Copilot** is a **Chat-First** autonomous AI platform for software engineering, codebase intelligence, technical SEO auditing, domain diagnostics, and grounded web research. Everything happens naturally inside the conversation—no cluttered manual dashboards or redundant tool pages.

## Core Design & Product Principles
- **Chat-First Always**: The main workspace is `AgentChatView`. Only `Artifacts` (saved outputs, reports, previews, code blocks) sits as a lightweight secondary drawer view with a transformed global header (circular back button left, centered title, item count right, no profile button).
- **Circle Design Identity**: Buttons, controls, nav items, and chips use circular, pill, or capsule shapes (`rounded-full`). Cards and panels use soft rounded corners (`rounded-[20px]`–`rounded-[28px]`). No sharp corners.
- **Tactile Motion Everywhere**: Subtle page/card/header transitions, global tap ripple feedback (`GlobalTapRipple`), and smooth **200 characters/sec** character-by-character response reveal (`TYPEWRITER_CPS = 200`).
- **Clean Response Action Bar**: Bottom action menu (**Speak**, **Copy**, **Report**) appears only once at the bottom of each completed full assistant turn (never mid-task, no Like/Dislike buttons).
- **Truthful, Evidence-Backed AI**: Never fabricate search metrics, file contents, test results, or security findings. Label heuristic scores clearly and disclose any omitted/truncated files honestly.

## Architecture Snapshot
- **Frontend**: React 19 + Vite + TypeScript + Tailwind CSS v4 (`src/App.tsx`, `src/views/AgentChatView.tsx`, `src/views/ArtifactsView.tsx`, `src/components/*`).
- **Backend**: Express + TypeScript (`server.ts`, port 3000) serving Vite middlewares in dev and `dist/` in production.
- **AI Backend**:
  - Deployed Supabase Edge Functions on project `hrdxnbijbsohtsgkxsww`: `supabase/functions/chat/index.ts` (raised limits: 16K prompt / 60K `toolContext`), `supabase/functions/file-processor/index.ts`, and `supabase/functions/github/index.ts` (reads `GITHUB_PAT` strictly from Supabase Secrets; safe repo inspection, private repos, file read/write, branch/issue/PR creation, code search, secret-file blocking, destructive ops excluded), wired via `server/github.ts` and `server/platformOps.ts`.
  - Public non-secret configuration centralized in `supabase/config/index.ts` (including `SUPABASE_GITHUB_FUNCTION_URL`).
  - Tiered free-tier model routing: `gemini-helium` (general/deep reasoning) and `gemini-3.5-flash-lite` (fast summaries/fallback).
- **Backend ZIP Intelligence & Management (`server/zipService.ts`)**:
  - Safe server-side extraction via `POST /api/zip/extract` (max 15 MB upload, 8 MB extracted text cap, 300 files max, zip-slip/traversal/absolute-path blocking, vendor skipping, 12 MB binary asset preservation for lossless repack, automatic exclusion of `.env`, keys, and credential files).
  - Full owner-scoped management API (2-hour TTL): `files`, `file` (GET/POST/PATCH/DELETE), `file/download`, `search`, `rename`, `diff`, `undo` (10 snapshots), `export` (repack to `.zip` with optional change manifest), and archive delete.
  - Deterministic static analysis for codebases & archives (stack/framework detection, language stats, JSON syntax checks, secret pattern detection, unsafe sinks, empty `catch`, `var`, stray `console.log`, accessibility & SEO HTML checks, heuristic health score).
  - Secret-redacted context builder (`buildArchiveContextForAI`, 44K char default budget, prompt-aware ranking) feeds the file tree, binary asset list, recent revisions, static findings, and prioritized file contents into AI turns — plus `zod`-validated `json:archive-ops` execution (`parseAndExecuteArchiveOps`) to apply real backend edits and attach verified download cards.
  - Pure chat control via the quiet active archive capsule above the composer (filename, revision, file count, optional Undo, and `ZIP` download — no manual Manage drawer).
- **Autonomous Streaming Orchestrator (`server/autonomousOrchestrator.ts`)**:
  - SSE streaming via `POST /api/agent/stream` (tracks disconnects via `res.on('close')` guarded by `!res.writableEnded`, fixing Node 22 premature stream abort) with owner-scoped task lookup (`GET /api/agent/tasks/:taskId`) and cancellation (`POST /api/agent/cancel`).
  - Achievement engine (`server/achievementEngine.ts`) separates internal execution events from concise, deduplicated, verified progress messages.
- **Workspace, Code-Lint & Static Build (`server/workspaceService.ts`, `server/staticBuildService.ts`)**:
  - Real owner-scoped sandbox filesystem CRUD (`GET/POST/PATCH/DELETE /api/workspace/file`, `GET /api/workspace/files`, `POST /api/workspace/rename`, `POST /api/workspace/sync-from-zip`, single-file download, ZIP export).
  - Targeted **line-range patching** (`startLine`–`endLine` replacement or search/replace with unified diff preview).
  - Genuine per-file or line-range **Code-Lint** (`POST /api/workspace/lint`) backed by `esbuild.transform` syntax checking + deterministic security/bug/HTML rules.
  - Real **Static Build & Sandboxed Live Preview** (`POST /api/build/static`, `GET /api/build/:buildId/status`, `GET /api/build/:buildId/download`, `GET /api/preview/:buildId/*`) powered by `esbuild` with strict CSP, `nosniff`, and `sandbox="allow-scripts allow-forms"` iframe preview.
- **Built-in Sandboxed Terminal (`server/sandboxRunner.ts`, `server/terminalPolicy.ts`)**:
  - Real command execution (`POST /api/terminal/run`, `POST /api/terminal/cancel`) unlocked in preview mode via `optionalAuth` + rate limiting, allowlisted binaries, stripped environment, directory confinement, and secret output redaction.
- **Honest Secrets Manager, API Probe & Backend/PAT Management (`server/secretsAndBackendService.ts`)**:
  - Owner-scoped Secrets Manager (`GET/POST/PATCH/DELETE /api/secrets`) that never returns plaintext; honestly reports `aes-256-gcm` when `SECRET_VAULT_KEY` is configured or `session-memory` (cleared on restart) when unset.
  - Live backend diagnostics (`GET /api/backend/status`) probing real HTTP status/latency of deployed Supabase Edge Functions.
  - SSRF-protected custom API probe (`POST /api/backend/probe`) and official Supabase Management API bridge (`projects`, `functions`, `secrets`, `secrets/set`, `DELETE secrets`) using session/header PAT (`x-supabase-pat`, never persisted to disk).
- **Chat-Only Platform Execution & Read-Only Dynamic Actions (`server/platformOps.ts`, `src/components/DynamicActionBar.tsx`)**:
  - Zero manual management UI: `WorkspaceWorkbenchDrawer`, `ArchiveManagerDrawer`, composer tool pills (`Files`, `Shell`, `Build`, `Secrets`, `API`), and the `Manage` button have all been removed so users do everything exclusively through chat.
  - `server/platformOps.ts` runs real pre-AI backend checks directly for terminal commands, live backend status, secrets metadata, SSRF-safe API probes, code lint, and static build/preview, and executes `zod`-validated `json:platform-ops` blocks emitted by the AI with secret redaction.
  - Dynamic response buttons inside assistant messages are strictly read-only (`download`, read-only `view_code` modal, and sandboxed `open_preview` iframe modal with Desktop/Mobile width toggle, Reload, and Open in new tab) backed by real server endpoints.
- **Database & Persistence**:
  - Supabase PostgreSQL schema defined in `supabase/migrations/20261231000001_autonomous_copilot.sql` (7 tables with owner RLS and Realtime).
  - Local-first workspace persistence via `localStorage` in `src/lib/workspaceContext.tsx` (including persisted `archiveMeta` per conversation; Firebase removed).
  - Local secrets folder `.local/` is gitignored with a blank-secret template `.local/.env.local` (never storing live tokens in repo files).

## Completed Milestones
- [x] Renamed **Crawl Agent** → **Hyper Copilot** and centralized public config in `supabase/config/index.ts`.
- [x] Removed obsolete `reference/` directory and `.env` file.
- [x] Deployed real AI chat via Supabase Edge Function using free-tier Gemini models.
- [x] Implemented Circle Design Identity, global animations, tap ripple, portalized `ProfileMenu`, and transformed `Artifacts` header.
- [x] Upgraded response reveal animation to 200 characters/sec with smart auto-scroll.
- [x] Simplified response action bar (Speak, Copy, Report only at end of full response; removed Like/Dislike).
- [x] Removed standalone ZIP Studio page to keep the platform strictly Chat-First.
- [x] Implemented backend ZIP extraction, owner-scoped file reading, static analysis, and deep AI codebase reading/summarizing/debugging directly inside chat.
- [x] Added `ROADMAP.md` and `AGENTS.md` persistent memory documents.
- [x] Removed Firebase config files, rules, SDK wrapper, and npm dependencies (`firebase`, `@firebase/eslint-plugin-security-rules`).
- [x] Deployed both `chat` (raised prompt/context limits + archive-ops guidance) and `file-processor` Edge Functions to Supabase production (`hrdxnbijbsohtsgkxsww`).
- [x] Fixed SSE premature abort on Node 22 (`req.on('close')` → `res.on('close')` guarded by `!res.writableEnded`), fixed dropped `archiveId` on simple chat prompts, and persisted `archiveMeta` per conversation in `localStorage`.
- [x] Shipped full real backend ZIP read, search, write, patch, rename, delete, diff, undo, binary-preserving repack-to-ZIP, and individual file download powers with `zod`-validated `json:archive-ops` execution and inline chat download cards.
- [x] Added chat-first `ArchiveManagerDrawer.tsx` (`Files`, `Search`, `Changes`, `Undo`, `Repack ZIP`) without leaving the conversation view.
- [x] Expanded `server/zipService.test.ts` (30/30 tests passing across suite) and verified end-to-end live AI read + edit + repack via `/api/agent/stream`.
- [x] Enforced mandatory rule in `AGENTS.md` to update `ROADMAP.md` after every applied edit.
- [x] Added `.local/` to `.gitignore` and created blank-secret template `.local/.env.local` (no live secrets stored).
- [x] Integrated real built-in sandboxed terminal (`node -v`, allowlist, cancel, honest exit codes & stderr) inside chat workbench.
- [x] Integrated honest Secrets Manager (`aes-256-gcm` vs `session-memory` disclosure, never returning plaintext) and Supabase PAT + Backend/API management (live Edge Function probes, SSRF-safe API tester, Supabase projects/functions/secrets CRUD).
- [x] Integrated real workspace filesystem CRUD, targeted line-range patching with unified diff, and real `esbuild` + static-rule code-linting (whole file or line range).
- [x] Integrated real `esbuild` Static Build, Dist ZIP download, and sandboxed live iframe Preview (`/api/preview/:buildId/`).
- [x] Added dynamic response action cards (`DynamicActionBar.tsx`) for Download, View Code, Open Preview, Terminal, Workspace, Secrets, and Backend shortcuts.
- [x] Added `server/workbench.test.ts` and live smoke-tested every backend endpoint against port 3000 with zero fake success responses.
- [x] Removed all manual management UI (`WorkspaceWorkbenchDrawer.tsx`, `ArchiveManagerDrawer.tsx`, composer tool pills, and archive `Manage` button) to enforce a strict **Chat-Only** experience.
- [x] Added `server/platformOps.ts` and wired it into `server/autonomousOrchestrator.ts` so terminal execution, workspace CRUD/line-range patching, `esbuild` code-lint, static build/preview, honest secrets vault, SSRF-safe API probes, and Supabase PAT ops execute solely through chat with secret redaction.
- [x] Simplified `DynamicActionBar.tsx` and narrowed `DynamicActionKind` strictly to `download`, read-only `view_code` modal, and sandboxed `open_preview` live iframe modal (Desktop/Mobile toggle, Reload, Open in new tab).
- [x] Verified **35/35** unit tests (including `detectsPlatformOpIntent` plural fix and full `platformOps` suite), `compile_applet`, `lint_applet`, and live `/api/agent/stream` smoke tests (`run node -v` → `v22.24.0`, `check backend status` → live HTTP 204 Edge Function probes).
- [x] Built and deployed hardened `supabase/functions/github/index.ts` to project `hrdxnbijbsohtsgkxsww` (confirmed `GITHUB_PAT` in Supabase Secrets alongside `GEMINI_API_KEY`), added `SUPABASE_GITHUB_FUNCTION_URL` to `supabase/config/index.ts` and `.env.example`, upgraded `server/github.ts`, added GitHub probe to `getRealBackendStatus`, and wired `github_*` chat actions into `server/platformOps.ts` (**36/36** tests passing). Verified live end-to-end: `@hypercopilotagent` authenticated (`4,999/5,000` rate limit), repo listing succeeded, and all 3 Edge Functions (`chat`, `file-processor`, `github`) return `HTTP 204`. No `sbp_...` token was stored on disk.
- [x] Upgraded & redeployed `supabase/functions/github/index.ts` and `server/platformOps.ts` to the full safe GitHub suite (**40+ actions** via chat): Cloud Terminal Runner (GitHub Actions `bootstrap_runner`, dispatch, runs, live ZIP log extraction with token-stripped redirect checking, cancel/rerun), Project Management (`create_repo`/`update_repo`, issues, comments, labels, milestones, PRs, reviews, merges, releases, collaborators), and Code & Git Management (`read_file`/`write_file`/`delete_file`, atomic `batch_commit`, branches, commits, `compare_refs`, code search, gists). Verified live against `hypercopilotagent/agent` (`status`, `list_repos`, `list_gists`, `.env` block check, clean chat summary without duplicate ops) and **36/36** tests passing.
- [x] Added modular Zod-validated Tool Registry (`server/toolRegistry.ts`, `GET /api/tools`), read-only Deployment Readiness & Adapter Inspector (`server/deploymentService.ts`, `POST /api/deploy/inspect` — clearly separating platform Supabase backend from optional `firebase.json` hosting), and honest Runtime Metrics (`server/platformStats.ts`, `GET /api/metrics`). Wired `deploy_inspect` and `tool_registry` discovery into `server/platformOps.ts`.
- [x] Enhanced deterministic SEO audit (`server/seoAudit.ts`) with canonical mismatch, invalid canonical syntax, redirect hop notice, `nofollow` directive awareness, and skipped heading hierarchy checks.
- [x] Added non-destructive composite index migration (`supabase/migrations/20261231000002_performance_indexes.sql`), least-privilege GitHub Actions CI pipeline (`.github/workflows/ci.yml`), `GITHUB_PAT=` placeholder in `.env.example`, factual docs (`README.md`, `ARCHITECTURE.md`, `API_REFERENCE.md`, `DEPLOYMENT.md`, `SECURITY.md`, `CHANGELOG.md`), and `server/platformModules.test.ts` (**41/41** tests passing, clean secret scan, live endpoints verified on port 3000).
- [x] Upgraded the real Terminal Runner (`server/terminalPolicy.ts`, `server/sandboxRunner.ts`, new `server/terminalRunner.ts`, `server/platformOps.ts`, `GET /api/terminal/env`, `POST /api/terminal/install`): added `supabase`, `pip`/`pip3`, `pnpm`, `yarn`, `bun`, `tsc`, `esbuild`, `tsx` to the allowlist with local `node_modules/.bin` resolution, 90s max timeout, `validatePackageSpec`, `sbp_`/`github_pat_` redaction, live runtime probing (`node v22.24.0`, `supabase 3.8.0`, `python3 3.11.2`), natural-language install handling (`install supabase cli`, `install python`, `npm install <pkg>`, `pip install <pkg>`), and honest non-root Cloud Runner handoff for OS/root installs (**44/44** tests passing).
- [x] Shipped the Autonomous SEO Intelligence & Website Engineering Engine (Chat-First, reusing Supabase + Gemini): Mode A real public GitHub `git clone` (`server/gitCloneService.ts`, architecture/rendering strategy detection CSR/SSR/SSG/Server Components, safe editing, real `git diff`, rollback, secret-free ZIP export with `HYPER_COPILOT_CHANGES.md`), deep Schema.org validator + zero-fabrication Keyword Intelligence + Competitor Gap Analyzer + Strategy Engine (`server/seoIntelligence.ts`), Autonomous SEO HTML/robots.txt/sitemap.xml Implementer & Markdown/JSON/CSV Report Exporter (`server/seoImplementer.ts`), Firebase Hosting SEO / Supabase RLS / Env & Secret Reference Auditors + Crawl Delta Monitoring (`server/managementAgents.ts`), complete 28-skill registry (`server/skillRegistry.ts`), additive Supabase schema migration (`supabase/migrations/20261231000003_seo_engineering_engine.sql`), wired REST routes in `server.ts`, `toolRegistry.ts`, and `platformOps.ts`, plus `server/seoEngine.test.ts`.
- [x] Shipped Full Pure Static Website Build Abilities (Chat-First, zero manual editor dashboards): added `server/staticWebsiteBuilder.ts` (strict static-only `.html/.htm/.css/.js/.mjs/.json/.sh/.md/.txt/.xml/.svg/.csv/.webmanifest` multi-file/folder engine, secret/traversal/framework rejection, `json:website-files` Zod parser, real Cheerio structure & broken-link validator, real `esbuild.transform` JS / `JSON.parse` / CSS brace / HTML / shell script error & quality debugger, bounded single-pass AI auto-repair), added `pureStatic` mode and static MIME types to `server/staticBuildService.ts` so nested folders (`css/`, `js/`, `data/`, `scripts/`, `README.md`) are preserved intact in both `/api/preview/:buildId/` and downloadable `/api/build/:buildId/download` ZIP packages, added `POST /api/website/validate` and `POST /api/website/build` in `server.ts`, wired live SSE `status_phase` events through `server/autonomousOrchestrator.ts` and `src/lib/workspaceContext.tsx`, and upgraded `TypingIndicator` in `src/views/AgentChatView.tsx` to animate `.`/`..`/`...` across the 9-stage flow always rooted at `Thinking...` (`Thinking` → `Working` → `Crafting` → `Coding` → `Validating` → `Checking Code Quality` → `Check For Errors` → `Check Preview` → `Deliver Results`) with `Open Live Preview`, `Download Website ZIP`, and `View` file buttons via existing `DynamicActionBar.tsx`, plus `server/staticWebsiteBuilder.test.ts`.


## Next Roadmap Priorities
- [ ] Persist extracted ZIP archive metadata/indexes to Supabase Storage/DB when signed in so archives survive server restarts.
- [ ] Add chunked multi-pass codebase indexing for very large repositories (>300 files or >44K chars) so follow-up questions can automatically search and pull uncached files on demand.
- [ ] Stream live tool-level file-reading progress cleanly as conversational achievement updates for large multi-module archives.
- [ ] Audit and prune unused legacy views in `src/views/` once confirmed unneeded.
- [ ] Add optional patch/diff review approval toggle before applying large multi-file AI `json:archive-ops` edits.
