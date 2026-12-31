# AGENTS.md — Agent Operating Memory

> Persistent engineering and behavioral memory for all AI agents working in **Hyper Copilot**. Read this before making architecture, UI, or backend changes.

## 1. Identity & Product Rules
- **App Name**: **Hyper Copilot** (never revert to "Crawl Agent").
- **Architecture**: **Chat-First platform**. Keep users inside the conversation (`src/views/AgentChatView.tsx`). Do **not** add manual tool dashboards, editor pages, or standalone pages like ZIP Studio.
- **Secondary View**: Only `src/views/ArtifactsView.tsx` is mounted alongside chat, using the transformed global header (circular back button left, centered page title, quiet count right, no profile button).
- **Truthfulness**: Never invent metrics, test results, search volumes, files, or fixes. Label heuristic scores explicitly and state clearly if any files were omitted or truncated from context.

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
- `src/components/Sidebar.tsx` — Drawer navigation (`New chat`, `Search`, `Artifacts`, recent chats).
- `src/components/ProfileMenu.tsx` — Portalized (`z-[9999]`) profile/theme menu with backdrop shield.
- `src/lib/workspaceContext.tsx` — Theme, local projects/conversations (`localStorage`), SSE streaming client (`sendAgentMessage` with optional `archiveId`). No Firebase dependency.
- `server.ts` — Express server (port 3000), health, crawl/diagnose, agent chat/SSE endpoints, backend ZIP endpoints, ZIP export, Vite dev middleware.
- `server/zipService.ts` — Safe backend ZIP extraction, owner-scoped store (2h TTL, bounded), safe file reader, static codebase/source analyzer, secret redaction, and AI context builder (`buildArchiveContextForAI`).
- `server/autonomousOrchestrator.ts` — Multi-stage SSE orchestrator (domain diagnostics, crawl/SEO audit, GitHub inspect, uploaded ZIP reading/analysis/debugging, sandbox checks, research, safety approval gate, final report).
- `server/achievementEngine.ts` — Intent classification (`analyzeTaskIntent`) and evidence-verified deduplicated achievement detection.
- `server/supabaseChat.ts` — Client bridge to deployed Supabase Edge Function (`supabase/functions/chat/index.ts`).
- `supabase/config/index.ts` — Centralized public non-secret configuration (`PUBLIC_CONFIG`).
- `ROADMAP.md` — Product memory, completed milestones, and upcoming roadmap.

## 4. Backend ZIP & Codebase Intelligence Rules
- **All ZIP extraction happens on the backend** (`server/zipService.ts`), never via a manual ZIP Studio UI.
- **Endpoints**:
  - `POST /api/zip/extract` — Accepts `{ filename, dataBase64 }` (route JSON limit `22mb`, raw archive max `15 MB`). Returns archive summary + `archiveId`.
  - `GET /api/zip/:archiveId/files` — Owner-scoped metadata, language stats, file list, and static findings.
  - `GET /api/zip/:archiveId/file?path=...` — Owner-scoped safe single-file read.
  - `DELETE /api/zip/:archiveId` — Owner-scoped cleanup.
- **Chat Integration**: Passing `archiveId` to `POST /api/agent/stream` or `POST /api/agent/chat` automatically reads the extracted files, runs deterministic static analysis, redacts any secret-like tokens, and feeds the full context into the AI so it can summarize, analyze architecture, answer file-specific questions, and debug/propose exact fixes on demand.
- **Safety Limits**:
  - Block traversal (`..`, `.`), absolute paths (`/`, `\`), drive prefixes (`C:`), and null bytes.
  - Skip vendor folders (`node_modules`, `.git`, `dist`, `build`, `.next`, etc.) and binary files.
  - Automatically exclude `.env` (except `.example`/`.sample`), `*.pem`, `*.key`, `credentials.json`, and secret files.
  - Enforce 300 max extracted files, 350 KB max single file, and 8 MB max total extracted text.
  - Always scope archive access strictly to `ownerId`.

## 5. Secrets & Configuration
- **Never** hardcode, print, or store private API keys, tokens (`sbp_...`, `AIza...`, `sk-...`, `ghp_...`), or credentials in source files.
- Keep `GEMINI_API_KEY` in Supabase Secrets (used server-side inside `supabase/functions/chat/index.ts`) and keep only public non-secret defaults in `supabase/config/index.ts`.
- Never inject untrusted HTML/Markdown via raw DOM sinks (`dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `document.write`).

## 6. Verification Checklist
Before finishing any task:
1. Run `npm test` (must pass all unit tests including `server/zipService.test.ts`).
2. Run `compile_applet` and `lint_applet` (`tsc --noEmit`) together.
3. Restart the dev server (`restart_dev_server`) whenever backend routes change and smoke-test modified endpoints.
4. Keep `ROADMAP.md` and `AGENTS.md` updated when architecture or features change.
