# Changelog

All notable changes are recorded from verified implementation work.

## 2026-12-31
- Added modular Zod-validated tool registry (`server/toolRegistry.ts`) and read-only `GET /api/tools` endpoint.
- Added read-only deployment readiness inspector (`server/deploymentService.ts`) and `POST /api/deploy/inspect`, explicitly separating Hyper Copilot's Supabase backend from optional hosting targets such as `firebase.json`.
- Added honest runtime metrics aggregation (`server/platformStats.ts`) and `GET /api/metrics` (zero fabricated analytics).
- Enhanced deterministic SEO audit (`server/seoAudit.ts`) with canonical mismatch, invalid canonical syntax, redirected URL notice, `meta robots nofollow`, and skipped heading hierarchy checks.
- Added non-destructive additive composite index migration (`supabase/migrations/20261231000002_performance_indexes.sql`).
- Added least-privilege GitHub Actions CI workflow (`.github/workflows/ci.yml`) with typecheck, unit tests, production build, and lightweight secret-pattern scan.
- Added `SECURITY.md`, `README.md`, `ARCHITECTURE.md`, `API_REFERENCE.md`, `DEPLOYMENT.md`, and `server/platformModules.test.ts`.
- Added `GITHUB_PAT=` placeholder (empty value) to `.env.example`.
- Cleaned duplicate milestone line in `ROADMAP.md` and synced `AGENTS.md`.
- Earlier same day: shipped pure Chat-First UI enforcement, `server/platformOps.ts`, and deployed hardened 40+ action `supabase/functions/github/index.ts` to project `hrdxnbijbsohtsgkxsww`.
