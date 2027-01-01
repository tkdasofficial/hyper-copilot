# Architecture

Hyper Copilot preserves a pure **Chat-First** architecture on React 19, Vite, Express, TypeScript, and Supabase Edge Functions.

## High-Level Layers
1. **Frontend (`src/`)**
   - `src/views/AgentChatView.tsx`: Primary conversation UI, `.zip` upload, active archive capsule, 200 cps response reveal, and read-only bottom action bar (**Speak**, **Copy**, **Report**).
   - `src/views/ArtifactsView.tsx`: Secondary saved outputs view with transformed global header.
   - `src/components/DynamicActionBar.tsx`: Strictly read-only inline buttons (`download`, `view_code` modal, CSP-sandboxed `open_preview` iframe modal).
   - `src/lib/workspaceContext.tsx`: Theme, local conversations/projects (`localStorage`), and SSE streaming client.

2. **Express Server (`server.ts`, port 3000)**
   - Serves Vite dev middleware in development and `dist/` in production.
   - Coordinates rate limiting, `zod` input validation, `optionalAuth`/`requireAuth`, SSE streaming (`res.on('close')` guarded by `!res.writableEnded`), and backend API routes.

3. **Core Backend Modules (`server/`)**
   - `autonomousOrchestrator.ts`: Multi-stage SSE task runner with durable in-memory task registry (capped at 100 tasks), cancellation, and metrics export.
   - `achievementEngine.ts`: Intent analysis and evidence-verified deduplicated achievement detection.
   - `platformOps.ts`: Chat-only execution bridge for workspace CRUD/patching/lint, static build/preview, sandbox terminal, secrets vault, API probe, deployment readiness, tool registry discovery, Supabase Management API ops, and GitHub ops.
   - `toolRegistry.ts`: Modular `zod`-validated registry describing real tools, permissions, execution environments, retry policies, and security classes.
   - `deploymentService.ts`: Read-only deployment readiness inspector distinguishing platform Supabase Edge Functions from optional hosting targets (`firebase.json`, `vercel.json`, `netlify.toml`).
   - `platformStats.ts`: Aggregates real runtime task/tool counts and Node memory/uptime without fabricated analytics.
   - `zipService.ts`: Owner-scoped ZIP extraction (15 MB raw, 8 MB text, 300 files, 2h TTL), static analyzer, diff/undo snapshots, and lossless repack.
   - `workspaceService.ts` & `staticBuildService.ts`: Owner-scoped sandbox filesystem, line-range patching, `esbuild` linting, and static bundling with CSP preview headers.
   - `sandboxRunner.ts` & `terminalPolicy.ts`: Allowlisted local command runner with stripped env and secret redaction.
   - `crawler.ts`, `seoAudit.ts`, `ssrf.ts`: SSRF-safe domain diagnostics, robots.txt-respecting crawler, and deterministic SEO audit scoring.
   - `github.ts`: Smart GitHub client routing through the deployed Supabase Edge Function `github` (`GITHUB_PAT` in Supabase Secrets).
   - `secretsAndBackendService.ts` & `vault.ts`: Honest AES-256-GCM / session-memory vault, live Edge Function probes, SSRF-safe API probe, and session-PAT Supabase Management API client.

4. **Supabase Infrastructure (`supabase/`)**
   - `supabase/config/index.ts`: Public non-secret configuration (`PUBLIC_CONFIG`).
   - `supabase/functions/chat/index.ts`: Deployed Gemini chat/research Edge Function (`gemini-helium` / `gemini-3.5-flash-lite`).
   - `supabase/functions/file-processor/index.ts`: Deployed file/archive processing Edge Function.
   - `supabase/functions/github/index.ts`: Deployed 40+ action GitHub Edge Function reading `GITHUB_PAT` from Supabase Secrets.
   - `supabase/migrations/20261231000001_autonomous_copilot.sql`: 7 user-owned tables with strict `auth.uid() = user_id` RLS and Realtime.
   - `supabase/migrations/20261231000002_performance_indexes.sql`: Non-destructive additive composite indexes.
