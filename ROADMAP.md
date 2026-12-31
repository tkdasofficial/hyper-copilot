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
  - Deployed Supabase Edge Functions on project `hrdxnbijbsohtsgkxsww`: `supabase/functions/chat/index.ts` (raised limits: 16K prompt / 60K `toolContext`) and `supabase/functions/file-processor/index.ts`, with `GEMINI_API_KEY` stored in Supabase Secrets.
  - Public non-secret configuration centralized in `supabase/config/index.ts`.
  - Tiered free-tier model routing: `gemini-helium` (general/deep reasoning) and `gemini-3.5-flash-lite` (fast summaries/fallback).
- **Backend ZIP Intelligence & Management (`server/zipService.ts`)**:
  - Safe server-side extraction via `POST /api/zip/extract` (max 15 MB upload, 8 MB extracted text cap, 300 files max, zip-slip/traversal/absolute-path blocking, vendor skipping, 12 MB binary asset preservation for lossless repack, automatic exclusion of `.env`, keys, and credential files).
  - Full owner-scoped management API (2-hour TTL): `files`, `file` (GET/POST/PATCH/DELETE), `file/download`, `search`, `rename`, `diff`, `undo` (10 snapshots), `export` (repack to `.zip` with optional change manifest), and archive delete.
  - Deterministic static analysis for codebases & archives (stack/framework detection, language stats, JSON syntax checks, secret pattern detection, unsafe sinks, empty `catch`, `var`, stray `console.log`, accessibility & SEO HTML checks, heuristic health score).
  - Secret-redacted context builder (`buildArchiveContextForAI`, 44K char default budget, prompt-aware ranking) feeds the file tree, binary asset list, recent revisions, static findings, and prioritized file contents into AI turns — plus `zod`-validated `json:archive-ops` execution (`parseAndExecuteArchiveOps`) to apply real backend edits and attach verified download cards.
  - Chat-first management UI (`src/components/ArchiveManagerDrawer.tsx`) opened from the compact active archive bar above the composer (no standalone ZIP Studio page).
- **Autonomous Streaming Orchestrator (`server/autonomousOrchestrator.ts`)**:
  - SSE streaming via `POST /api/agent/stream` (tracks disconnects via `res.on('close')` guarded by `!res.writableEnded`, fixing Node 22 premature stream abort) with owner-scoped task lookup (`GET /api/agent/tasks/:taskId`) and cancellation (`POST /api/agent/cancel`).
  - Achievement engine (`server/achievementEngine.ts`) separates internal execution events from concise, deduplicated, verified progress messages.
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

## Next Roadmap Priorities
- [ ] Persist extracted ZIP archive metadata/indexes to Supabase Storage/DB when signed in so archives survive server restarts.
- [ ] Add chunked multi-pass codebase indexing for very large repositories (>300 files or >44K chars) so follow-up questions can automatically search and pull uncached files on demand.
- [ ] Stream live tool-level file-reading progress cleanly as conversational achievement updates for large multi-module archives.
- [ ] Audit and prune unused legacy views in `src/views/` once confirmed unneeded.
- [ ] Add optional patch/diff review approval toggle before applying large multi-file AI `json:archive-ops` edits.
