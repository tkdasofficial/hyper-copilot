# Hyper Copilot

Hyper Copilot is a **Chat-First** autonomous AI platform for software engineering, codebase intelligence, technical SEO auditing, domain diagnostics, grounded web research, and GitHub operations. Everything runs through the conversation (`src/views/AgentChatView.tsx`) with saved outputs accessible in `src/views/ArtifactsView.tsx` — no cluttered manual dashboards or standalone tool studios.

## Core Capabilities
- **Autonomous Chat-First Orchestration**: Multi-stage SSE streaming (`POST /api/agent/stream`) backed by an achievement engine (`server/achievementEngine.ts`) that emits concise, verified updates separate from internal execution events.
- **Backend ZIP & Codebase Intelligence**: Safe server-side ZIP extraction (`POST /api/zip/extract`, max 15 MB, zip-slip blocked, secrets excluded), static analysis, targeted edits, undo snapshots, single-file downloads, and lossless repack-to-ZIP.
- **Workspace Files, Line-Range Patching, Code-Lint & Static Build**: Owner-scoped workspace CRUD, line-range replacement, `esbuild` syntax checking + static rules, and CSP-sandboxed live iframe preview (`/api/preview/:buildId/*`).
- **Sandboxed Terminal & GitHub Actions Cloud Runner**: Allowlisted local sandbox runner (`POST /api/terminal/run`) with stripped env and secret redaction, plus GitHub Actions `workflow_dispatch` runner with `env:`-bound inputs and token-stripped log extraction.
- **GitHub Suite (40+ Actions)**: Routed securely through the deployed Supabase Edge Function `supabase/functions/github/index.ts`, reading `GITHUB_PAT` strictly from Supabase Secrets.
- **Technical SEO & Domain Diagnostics**: SSRF-safe crawling (`server/crawler.ts`), DNS/TLS/header inspection, robots.txt/sitemap checks, canonical mismatch, redirect hop, `nofollow`, skipped heading hierarchy, JSON-LD validation, and labeled heuristic scores.
- **Modular Tool Registry & Deployment Readiness**: Zod-validated tool metadata (`GET /api/tools`), read-only deployment readiness inspector (`POST /api/deploy/inspect`), and real runtime metrics (`GET /api/metrics`).
- **Honest Secrets Manager & Backend Probes**: Metadata-only secrets storage (`aes-256-gcm` when `SECRET_VAULT_KEY` is configured, `session-memory` otherwise), live Edge Function probes, and SSRF-safe API testing.

## Quick Start
```bash
npm install
npm run dev      # Express + Vite middleware on http://localhost:3000
npm run lint     # TypeScript check (tsc --noEmit)
npm test         # Unit test suite (tsx --test)
npm run build    # Production build (dist/ + server.js)
npm start        # Run production server
```

## Documentation
- [ARCHITECTURE.md](./ARCHITECTURE.md) — Frontend, backend, Edge Functions, and data flow.
- [API_REFERENCE.md](./API_REFERENCE.md) — Verified Express API endpoints.
- [DEPLOYMENT.md](./DEPLOYMENT.md) — Production, Supabase Edge Functions, and optional Firebase Hosting notes.
- [SECURITY.md](./SECURITY.md) — Implemented security safeguards and reporting policy.
- [CHANGELOG.md](./CHANGELOG.md) — Verified release history.
- [ROADMAP.md](./ROADMAP.md) — Living project memory and upcoming priorities.
