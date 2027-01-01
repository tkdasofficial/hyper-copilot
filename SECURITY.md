# Security Policy

## Implemented Safeguards

Hyper Copilot enforces defense-in-depth across the Express server, Supabase Edge Functions, and sandboxed execution layers:

### Secrets & Credential Boundaries
- Private keys and tokens (`GEMINI_API_KEY`, `GITHUB_PAT`, `SUPABASE_ACCESS_TOKEN`, `SECRET_VAULT_KEY`) are never hardcoded in source files, `.env.example`, or browser `localStorage`.
- `GITHUB_PAT` is read strictly from Supabase Secrets inside `supabase/functions/github/index.ts`; Node never forwards or prints raw GitHub tokens.
- Logs, API responses, workflow logs, and extracted ZIP context pass through regex-based secret redaction (`redactSecretsInText`).
- The owner-scoped Secrets Vault (`/api/secrets`) never returns plaintext values. It transparently reports `aes-256-gcm` when `SECRET_VAULT_KEY` is configured or `session-memory` (cleared on server restart) when unset.
- Secret files (`.env` except `.env.example`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `credentials.json`, `secrets.json`, `service-account*`) are blocked across ZIP extraction, workspace CRUD, exports, and GitHub read/write/delete/batch-commit actions.

### Web, API & Network Protections
- Public crawl, domain diagnostics, and custom API probe routes validate target URLs and resolved DNS records via `server/ssrf.ts` to block loopback, private RFC1918, link-local, and cloud metadata addresses.
- GitHub Actions log downloads use `redirect: 'manual'`, allowlist Azure Blob / GitHub log hostnames, and strip `Authorization` headers across redirects.
- Rate limiting protects public research, crawl, upload, build, terminal, and GitHub endpoints.
- Input payloads are validated with `zod` before execution.

### File, Sandbox & Execution Safety
- ZIP extraction enforces upload size caps (`15 MB` raw, `8 MB` extracted text, `300` files max), blocks zip-slip traversal (`..`, `.`, absolute paths, drive prefixes, null bytes), and skips vendor directories.
- The built-in sandbox terminal uses an explicit command allowlist, stripped environment variables, directory confinement, timeouts, and output redaction.
- The GitHub Actions cloud runner binds workflow inputs via `env:` rather than interpolating untrusted input directly into shell scripts.
- Static build previews run inside a CSP-restricted, `sandbox="allow-scripts allow-forms"` iframe with `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.

### Git & Deployment Safety
- Destructive GitHub operations (repository deletion, branch deletion, force-push, org/SSH/token admin) are intentionally excluded from the Edge Function.
- Deployment inspection (`/api/deploy/inspect` and `deploy_inspect`) is read-only and never executes production deployments without explicit authorization.

### Database Isolation
- Supabase PostgreSQL tables defined in `supabase/migrations/20261231000001_autonomous_copilot.sql` enable Row Level Security (RLS) with strict `auth.uid() = user_id` policies on every user-owned table.

### Frontend Injection Safety
- Untrusted HTML/Markdown is rendered through safe React bindings (`react-markdown` without raw HTML injection sinks such as `dangerouslySetInnerHTML`, `innerHTML`, or `document.write`).

## Reporting a Security Issue
Do not open a public issue containing live credentials, tokens, or exploit payloads. Rotate any accidentally exposed token immediately (Supabase PAT, GitHub PAT, or Gemini API key) and report the issue privately to the repository maintainer.
