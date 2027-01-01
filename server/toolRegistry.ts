import { z } from 'zod';

export type ToolCategory =
  | 'research'
  | 'seo'
  | 'github'
  | 'files'
  | 'code'
  | 'terminal'
  | 'testing'
  | 'deployment'
  | 'backend'
  | 'reporting';

export type ToolExecutionEnv =
  | 'node-server'
  | 'isolated-sandbox'
  | 'supabase-edge-function'
  | 'github-actions-runner';

export type ToolSecurityClass = 'public-read' | 'workspace-scoped' | 'secret-protected' | 'approval-gated';

export interface ToolDefinition {
  id: string;
  name: string;
  category: ToolCategory;
  description: string;
  inputSchemaSummary: string;
  outputSummary: string;
  requiredPermissions: string[];
  executionEnv: ToolExecutionEnv;
  timeoutMs: number;
  retryPolicy: {
    maxAttempts: number;
    retryOn: string[];
  };
  securityClass: ToolSecurityClass;
  evidenceRequired: boolean;
  inputValidator: z.ZodTypeAny;
}

export interface PublicToolMetadata {
  id: string;
  name: string;
  category: ToolCategory;
  description: string;
  inputSchemaSummary: string;
  outputSummary: string;
  requiredPermissions: string[];
  executionEnv: ToolExecutionEnv;
  timeoutMs: number;
  retryPolicy: {
    maxAttempts: number;
    retryOn: string[];
  };
  securityClass: ToolSecurityClass;
  evidenceRequired: boolean;
}

const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    id: 'diagnose_domain',
    name: 'Domain Diagnostics',
    category: 'seo',
    description: 'Checks live DNS records (A/AAAA/MX/NS/TXT/CNAME), TLS certificate status, HTTP status, response headers, robots.txt, and sitemap availability.',
    inputSchemaSummary: '{ url: string }',
    outputSummary: 'DNS records, TLS certificate info, HTTP status, latency, security headers, robots.txt & sitemap summary.',
    requiredPermissions: ['outbound:public-http', 'outbound:dns'],
    executionEnv: 'node-server',
    timeoutMs: 15_000,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: 'public-read',
    evidenceRequired: true,
    inputValidator: z.object({ url: z.string().min(3).max(500) }),
  },
  {
    id: 'crawl_website',
    name: 'Website Crawler & Technical SEO Audit',
    category: 'seo',
    description: 'SSRF-safe crawler respecting robots.txt that extracts metadata, headings, links, images, JSON-LD, and generates deterministic heuristic SEO scores.',
    inputSchemaSummary: '{ url: string, maxPages?: 1..20, maxDepth?: 0..3, delayMs?: 100..2000, respectRobots?: boolean }',
    outputSummary: 'Crawled page records, prioritized SEO issues, duplicate checks, orphan candidates, and labeled heuristic scores.',
    requiredPermissions: ['outbound:public-http'],
    executionEnv: 'node-server',
    timeoutMs: 45_000,
    retryPolicy: { maxAttempts: 2, retryOn: ['timeout', '502', '503', 'ECONNRESET'] },
    securityClass: 'public-read',
    evidenceRequired: true,
    inputValidator: z.object({
      url: z.string().min(3).max(500),
      maxPages: z.number().int().min(1).max(20).optional(),
      maxDepth: z.number().int().min(0).max(3).optional(),
      delayMs: z.number().int().min(100).max(2000).optional(),
      respectRobots: z.boolean().optional(),
    }),
  },
  {
    id: 'web_research',
    name: 'Grounded Web & Maps Research',
    category: 'research',
    description: 'Uses Gemini via Supabase Edge Function with Google Search or Maps grounding to retrieve cited public sources without fabricating URLs.',
    inputSchemaSummary: '{ query: string, mode?: "search" | "maps" }',
    outputSummary: 'Grounded synthesis with source URLs and explicit fallback note when grounding quota is unavailable.',
    requiredPermissions: ['ai:supabase-edge-function'],
    executionEnv: 'supabase-edge-function',
    timeoutMs: 30_000,
    retryPolicy: { maxAttempts: 2, retryOn: ['timeout', '429', '502', '504'] },
    securityClass: 'public-read',
    evidenceRequired: true,
    inputValidator: z.object({
      query: z.string().min(2).max(2000),
      mode: z.enum(['search', 'maps']).optional(),
    }),
  },
  {
    id: 'zip_archive_ops',
    name: 'Backend ZIP Extraction, Analysis & Repack',
    category: 'files',
    description: 'Owner-scoped ZIP extraction (max 15 MB, zip-slip blocked, secrets excluded), static analysis, targeted edits, undo history, and lossless repack.',
    inputSchemaSummary: '{ archiveId: string, op: "read" | "search" | "write" | "patch" | "rename" | "delete" | "undo" | "export" }',
    outputSummary: 'Extracted file index, static findings, diffs, revision count, and verified download URLs.',
    requiredPermissions: ['storage:owner-archive'],
    executionEnv: 'node-server',
    timeoutMs: 20_000,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: 'workspace-scoped',
    evidenceRequired: true,
    inputValidator: z.object({ archiveId: z.string().min(1).max(128) }),
  },
  {
    id: 'workspace_files',
    name: 'Workspace Filesystem CRUD & Line-Range Patch',
    category: 'code',
    description: 'Owner-scoped sandbox file creation, reading, exact line-range replacement, search/replace patching, renaming, deletion, and ZIP export.',
    inputSchemaSummary: '{ path: string, content?: string, startLine?: number, endLine?: number, replacement?: string }',
    outputSummary: 'Updated file metadata, unified diff summary, and download/view-code links.',
    requiredPermissions: ['fs:owner-workspace'],
    executionEnv: 'isolated-sandbox',
    timeoutMs: 10_000,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: 'workspace-scoped',
    evidenceRequired: true,
    inputValidator: z.object({ path: z.string().min(1).max(300) }),
  },
  {
    id: 'code_lint',
    name: 'Code-Lint & Syntax Verification',
    category: 'testing',
    description: 'Per-file or line-range syntax checking via esbuild.transform combined with deterministic security, bug, and HTML quality rules.',
    inputSchemaSummary: '{ path: string, content?: string, startLine?: number, endLine?: number }',
    outputSummary: 'Structured errors, warnings, and info findings with line and column numbers.',
    requiredPermissions: ['fs:owner-workspace'],
    executionEnv: 'node-server',
    timeoutMs: 10_000,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: 'workspace-scoped',
    evidenceRequired: true,
    inputValidator: z.object({
      path: z.string().min(1).max(300),
      startLine: z.number().int().min(1).optional(),
      endLine: z.number().int().min(1).optional(),
    }),
  },
  {
    id: 'static_build',
    name: 'Static Build & Sandboxed Live Preview',
    category: 'deployment',
    description: 'Bundles workspace or synced ZIP web projects using esbuild, serving a CSP-sandboxed preview iframe and downloadable dist ZIP.',
    inputSchemaSummary: '{ projectId?: string, entryPoint?: string, archiveId?: string }',
    outputSummary: 'Build status, duration, output file list, compiler errors, previewUrl, and downloadUrl.',
    requiredPermissions: ['fs:owner-workspace', 'exec:esbuild'],
    executionEnv: 'isolated-sandbox',
    timeoutMs: 30_000,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: 'workspace-scoped',
    evidenceRequired: true,
    inputValidator: z.object({
      projectId: z.string().min(1).max(128).optional(),
      entryPoint: z.string().max(300).optional(),
      archiveId: z.string().max(128).optional(),
    }),
  },
  {
    id: 'terminal_run',
    name: 'Sandboxed Terminal & Package Runner',
    category: 'terminal',
    description: 'Executes allowlisted CLI commands (node, npm, supabase, python3, pip, git, tsc, tsx, yarn, bun), probes live runtime versions, and runs validated user-space npm/pip installs inside the owner-scoped sandbox (honestly handing off root OS installs to GitHub Actions Cloud Runner).',
    inputSchemaSummary: '{ command?: string, ecosystem?: "npm" | "pip", package?: string, projectId?: string }',
    outputSummary: 'Actual exit code, durationMs, stdout, stderr, installed version/path, and Cloud Runner handoff note when root is required.',
    requiredPermissions: ['exec:allowlisted-sandbox'],
    executionEnv: 'isolated-sandbox',
    timeoutMs: 90_000,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: 'workspace-scoped',
    evidenceRequired: true,
    inputValidator: z.object({
      command: z.string().min(1).max(500),
      projectId: z.string().min(1).max(128).optional(),
    }),
  },
  {
    id: 'github_integration',
    name: 'GitHub Repository, Issues, PRs & Cloud Runner',
    category: 'github',
    description: 'Authenticated 40+ action suite routed via the deployed Supabase Edge Function using GITHUB_PAT from Supabase Secrets (secret files and destructive ops blocked).',
    inputSchemaSummary: '{ action: GitHubEdgeAction, owner?: string, repo?: string, ... }',
    outputSummary: 'Live GitHub API results with token redaction and token-stripped Actions log extraction.',
    requiredPermissions: ['github:edge-function-pat'],
    executionEnv: 'supabase-edge-function',
    timeoutMs: 25_000,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: 'secret-protected',
    evidenceRequired: true,
    inputValidator: z.object({
      action: z.string().min(2).max(60),
      owner: z.string().max(100).optional(),
      repo: z.string().max(100).optional(),
    }),
  },
  {
    id: 'github_actions_runner',
    name: 'GitHub Actions Cloud Runner',
    category: 'terminal',
    description: 'Bootstraps and triggers workflow_dispatch jobs on GitHub Actions using env-bound inputs (no shell interpolation) and reads sanitized ZIP logs.',
    inputSchemaSummary: '{ owner: string, repo: string, workflowId?: string, branch?: string, inputs?: Record<string,string> }',
    outputSummary: 'Workflow dispatch status, run state, and extracted redacted log files.',
    requiredPermissions: ['github:actions-workflow'],
    executionEnv: 'github-actions-runner',
    timeoutMs: 30_000,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: 'approval-gated',
    evidenceRequired: true,
    inputValidator: z.object({
      owner: z.string().min(1).max(100),
      repo: z.string().min(1).max(100),
      workflowId: z.string().max(120).optional(),
      branch: z.string().max(160).optional(),
    }),
  },
  {
    id: 'deploy_inspect',
    name: 'Deployment Readiness & Adapter Inspector',
    category: 'deployment',
    description: 'Inspects workspace or active ZIP for build scripts, Vite/Next configs, Supabase configs, optional Firebase Hosting (firebase.json), Vercel, Netlify, and required env keys (never values).',
    inputSchemaSummary: '{ projectId?: string, archiveId?: string, target?: "workspace" | "current-repo" }',
    outputSummary: 'Detected deployment targets, configuration checks, missing env placeholders, and rollback checklist.',
    requiredPermissions: ['fs:read-only'],
    executionEnv: 'node-server',
    timeoutMs: 10_000,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: 'public-read',
    evidenceRequired: true,
    inputValidator: z.object({
      projectId: z.string().min(1).max(128).optional(),
      archiveId: z.string().max(128).optional(),
      target: z.enum(['workspace', 'current-repo']).optional(),
    }),
  },
  {
    id: 'secrets_and_backend',
    name: 'Secrets Vault, API Probe & Supabase Backend Diagnostics',
    category: 'backend',
    description: 'Metadata-only secrets storage (AES-256-GCM when SECRET_VAULT_KEY is set, session-memory otherwise), live Edge Function probes, SSRF-safe API testing, and session-PAT Supabase Management ops.',
    inputSchemaSummary: '{ op: "backend_status" | "secrets_list" | "api_probe" | "supabase_*" }',
    outputSummary: 'Storage mode notice, masked secret previews, live HTTP statuses, and latencies.',
    requiredPermissions: ['backend:diagnostics', 'secret:owner-vault'],
    executionEnv: 'node-server',
    timeoutMs: 15_000,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: 'secret-protected',
    evidenceRequired: true,
    inputValidator: z.object({
      op: z.string().min(2).max(60),
    }),
  },
  {
    id: 'platform_metrics',
    name: 'Runtime Execution Metrics & Reporting',
    category: 'reporting',
    description: 'Reports real runtime task counters, tool durations, failure/recovery counts, and process uptime without fabricated analytics.',
    inputSchemaSummary: '{}',
    outputSummary: 'Live runtime counters distinguished from estimates, uptime, and memory usage.',
    requiredPermissions: ['metrics:read-only'],
    executionEnv: 'node-server',
    timeoutMs: 5_000,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: 'public-read',
    evidenceRequired: true,
    inputValidator: z.object({}),
  },
  {
    id: 'git_clone',
    name: 'Public GitHub Clone, Diff & Secret-Free ZIP Export',
    category: 'github',
    description: 'Clones public GitHub HTTPS repositories (depth 1) into isolated workspaces with architecture/rendering detection, safe editing, real git diff, rollback, and secret-excluding ZIP export.',
    inputSchemaSummary: '{ repoUrl: string, branch?: string }',
    outputSummary: 'cloneId, commitSha, renderingStrategy, discoveredRoutes, diffUrl, downloadZipUrl.',
    requiredPermissions: ['outbound:github-https', 'fs:temp-clone'],
    executionEnv: 'isolated-sandbox',
    timeoutMs: 45_000,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: 'workspace-scoped',
    evidenceRequired: true,
    inputValidator: z.object({ repoUrl: z.string().min(5).max(300), branch: z.string().max(160).optional() }),
  },
  {
    id: 'seo_intelligence',
    name: 'Deep Schema, Keyword, Competitor & Strategy Engine',
    category: 'seo',
    description: 'Validates JSON-LD/Microdata/RDFa required properties, extracts zero-fabrication keywords and cannibalization risks, compares real competitor crawls, and builds prioritized SEO roadmaps.',
    inputSchemaSummary: '{ url: string, competitorUrls?: string[] }',
    outputSummary: 'Keywords (null volume until external provider), competitor gaps, and phased strategy backlog.',
    requiredPermissions: ['outbound:public-http'],
    executionEnv: 'node-server',
    timeoutMs: 60_000,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: 'public-read',
    evidenceRequired: true,
    inputValidator: z.object({ url: z.string().min(4).max(500), competitorUrls: z.array(z.string()).max(3).optional() }),
  },
  {
    id: 'seo_implement',
    name: 'Autonomous SEO Code Implementer & Verifier',
    category: 'code',
    description: 'Directly patches HTML head metadata, canonical tags, Open Graph/Twitter Cards, Schema.org WebSite JSON-LD, robots.txt, and sitemap.xml with before/after re-parse verification.',
    inputSchemaSummary: '{ target: "clone" | "workspace", targetId: string, canonicalUrl: string, siteName: string, description: string }',
    outputSummary: 'Modified file list and verification statuses (verified, partially_verified, failed, not_tested, external_verification_required).',
    requiredPermissions: ['fs:owner-workspace'],
    executionEnv: 'isolated-sandbox',
    timeoutMs: 20_000,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: 'workspace-scoped',
    evidenceRequired: true,
    inputValidator: z.object({ target: z.enum(['clone', 'workspace']), targetId: z.string().min(1), canonicalUrl: z.string().min(6), siteName: z.string().min(1), description: z.string().min(5) }),
  },
];

export function listRegisteredTools(category?: ToolCategory): PublicToolMetadata[] {
  const filtered = category
    ? TOOL_DEFINITIONS.filter((t) => t.category === category)
    : TOOL_DEFINITIONS;
  return filtered.map(({ inputValidator: _validator, ...pub }) => pub);
}

export function getRegisteredTool(toolId: string): ToolDefinition | undefined {
  return TOOL_DEFINITIONS.find((t) => t.id === toolId);
}

export function validateToolInput(
  toolId: string,
  input: unknown,
): { ok: true; data: unknown } | { ok: false; error: string } {
  const tool = getRegisteredTool(toolId);
  if (!tool) {
    return { ok: false, error: `Unknown tool "${toolId}".` };
  }
  const parsed = tool.inputValidator.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ') };
  }
  return { ok: true, data: parsed.data };
}

export function summarizeToolRegistryForAI(): string {
  return TOOL_DEFINITIONS.map(
    (t) => `- \`${t.id}\` [${t.category}, ${t.executionEnv}, ${t.securityClass}]: ${t.description}`,
  ).join('\n');
}
