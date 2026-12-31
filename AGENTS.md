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
- `src/components/ArchiveManagerDrawer.tsx` — Chat-first modal drawer for managing active uploaded ZIP archives (browse/edit/create/rename/delete/search files, view diff vs original, undo, single-file download, repack ZIP).
- `src/components/Sidebar.tsx` — Drawer navigation (`New chat`, `Search`, `Artifacts`, recent chats).
- `src/components/ProfileMenu.tsx` — Portalized (`z-[9999]`) profile/theme menu with backdrop shield.
- `src/lib/workspaceContext.tsx` — Theme, local projects/conversations (`localStorage`, including persisted `archiveMeta`), SSE streaming client (`sendAgentMessage` with optional `archiveId`). No Firebase dependency.
- `server.ts` — Express server (port 3000), health, crawl/diagnose, agent chat/SSE endpoints (use `res.on('close')` guarded by `!res.writableEnded`, never `req.on('close')`), backend ZIP management/download/repack endpoints, ZIP export, Vite dev middleware.
- `server/zipService.ts` — Safe backend ZIP extraction, owner-scoped store (2h TTL, bounded), binary asset preservation (12 MB cap), read/search/write/patch/rename/delete/diff/undo/repack/download engine, static codebase/source analyzer, secret redaction, AI context builder (`buildArchiveContextForAI`), and `zod`-validated `json:archive-ops` executor (`parseAndExecuteArchiveOps`).
- `server/autonomousOrchestrator.ts` — Multi-stage SSE orchestrator (domain diagnostics, crawl/SEO audit, GitHub inspect, uploaded ZIP reading/analysis/debugging/modification, sandbox checks, research, safety approval gate, final report).
- `server/achievementEngine.ts` — Intent classification (`analyzeTaskIntent`) and evidence-verified deduplicated achievement detection.
- `server/supabaseChat.ts` — Client bridge to deployed Supabase Edge Function (`supabase/functions/chat/index.ts`).
- `supabase/functions/file-processor/index.ts` — Deployed Supabase Edge Function for structured/text file processing.
- `supabase/config/index.ts` — Centralized public non-secret configuration (`PUBLIC_CONFIG`).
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
- **Never** hardcode, print, or store private API keys, tokens (`sbp_...`, `AIza...`, `sk-...`, `ghp_...`), or credentials in source files.
- Keep `GEMINI_API_KEY` in Supabase Secrets (used server-side inside `supabase/functions/chat/index.ts`) and keep only public non-secret defaults in `supabase/config/index.ts`.
- Keep `.local/` in `.gitignore` and never commit or store live secrets in `.local/.env.local` from chat messages.
- Never inject untrusted HTML/Markdown via raw DOM sinks (`dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `document.write`).

## 6. Verification Checklist
Before finishing any task:
1. Run `npm test` (must pass all unit tests including `server/zipService.test.ts`).
2. Run `compile_applet` and `lint_applet` (`tsc --noEmit`) together.
3. Restart the dev server (`restart_dev_server`) whenever backend routes change and smoke-test modified endpoints.
4. **MANDATORY**: After **any** edit is applied, always update `ROADMAP.md` (and `AGENTS.md` if architecture, routes, or rules changed) before ending the turn so persistent AI memory stays accurate.
