// Hyper Copilot — Full-Capability Supabase Edge Function for GitHub
// Reads GITHUB_PAT strictly from Supabase Secrets (Deno.env.get('GITHUB_PAT')).
// Supports:
//   1. Real Cloud Terminal Runner (GitHub Actions workflows, dispatch, runs, live ZIP logs, cancel, rerun, safe runner bootstrap)
//   2. Project Management (create/update repos, issues, comments, labels, milestones, PRs, reviews, merges, releases, collaborators)
//   3. Code & Git Management (read/write/delete files, atomic multi-file batch_commit, branches, commits, compare diffs, code search, gists)
// Security:
//   - Never logs, returns, or forwards GITHUB_PAT to cross-origin redirects.
//   - Blocks secret files (.env, keys, credentials) on read, write, batch_commit, and delete.
//   - Excludes destructive ops (delete_repo, delete_branch, force push, org/SSH/token admin).
//   - Redacts secret-like tokens in every text/log/diff/comment response.

import JSZip from 'npm:jszip@3.10.2';

const GITHUB_API_BASE = 'https://api.github.com';
const MAX_READ_CHARS = 250_000;
const MAX_WRITE_BYTES = 250_000;
const MAX_BATCH_FILES = 40;
const MAX_BATCH_BYTES = 500_000;
const MAX_LOG_ZIP_BYTES = 5 * 1024 * 1024;
const MAX_LOG_FILES = 15;
const MAX_LOG_CHARS_PER_FILE = 6_000;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const OWNER_REPO_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,160}$/;
const WORKFLOW_ID_RE = /^[A-Za-z0-9._-]{1,120}$/;

type GitHubAction =
  // Account & Repo
  | 'status'
  | 'list_repos'
  | 'create_repo'
  | 'update_repo'
  | 'inspect_repo'
  | 'list_collaborators'
  // Code & Git
  | 'read_file'
  | 'write_file'
  | 'delete_file'
  | 'batch_commit'
  | 'list_branches'
  | 'create_branch'
  | 'list_commits'
  | 'get_commit'
  | 'compare_refs'
  | 'search_code'
  // Gists
  | 'list_gists'
  | 'get_gist'
  | 'create_gist'
  // Project Management (Issues, Labels, Milestones, PRs, Releases)
  | 'list_issues'
  | 'get_issue'
  | 'create_issue'
  | 'update_issue'
  | 'list_issue_comments'
  | 'comment_issue'
  | 'list_labels'
  | 'create_label'
  | 'list_milestones'
  | 'create_milestone'
  | 'list_pulls'
  | 'get_pull'
  | 'list_pull_files'
  | 'create_pull_request'
  | 'update_pull'
  | 'review_pull'
  | 'merge_pull'
  | 'list_releases'
  | 'create_release'
  // Real Cloud Terminal Runner (GitHub Actions)
  | 'bootstrap_runner'
  | 'list_workflows'
  | 'trigger_workflow'
  | 'list_workflow_runs'
  | 'get_workflow_run'
  | 'get_workflow_logs'
  | 'cancel_workflow_run'
  | 'rerun_workflow_run';

interface GitHubRequestBody {
  action: GitHubAction;
  owner?: string;
  repo?: string;
  name?: string;
  description?: string;
  homepage?: string;
  private?: boolean;
  autoInit?: boolean;
  topics?: string[];
  branch?: string;
  baseBranch?: string;
  newBranch?: string;
  baseRef?: string;
  headRef?: string;
  sha?: string;
  path?: string;
  content?: string;
  message?: string;
  files?: Array<{ path: string; content: string }>;
  title?: string;
  body?: string;
  labels?: string[];
  assignees?: string[];
  milestone?: number;
  color?: string;
  dueOn?: string;
  issueNumber?: number;
  pullNumber?: number;
  reviewEvent?: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';
  mergeMethod?: 'merge' | 'squash' | 'rebase';
  tagName?: string;
  draft?: boolean;
  prerelease?: boolean;
  gistId?: string;
  gistFiles?: Record<string, string>;
  public?: boolean;
  workflowId?: string;
  runId?: number;
  inputs?: Record<string, string>;
  query?: string;
  state?: 'open' | 'closed' | 'all';
  limit?: number;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...CORS_HEADERS,
    },
  });
}

function redactSecrets(text: string): string {
  const rules: RegExp[] = [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    /\bAIza[0-9A-Za-z\-_]{35}\b/g,
    /\bsk-[A-Za-z0-9\-_]{20,}\b/g,
    /\bsbp_[A-Za-z0-9]{20,}\b/g,
    /\bAKIA[0-9A-Z]{16}\b/g,
  ];
  let out = text;
  for (const rx of rules) {
    out = out.replace(rx, '[REDACTED_SECRET]');
  }
  return out;
}

function isSecretFilePath(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, '/').toLowerCase();
  const base = norm.split('/').pop() || norm;
  if (base === '.env.example' || base === '.env.sample' || base === '.env.template') return false;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (/\.(pem|key|p12|pfx|jks|keystore|crt)$/.test(base)) return true;
  return (
    base === 'id_rsa' ||
    base === 'id_ed25519' ||
    base === 'credentials.json' ||
    base === 'service-account.json' ||
    base === 'serviceaccount.json' ||
    base === '.npmrc' ||
    base === '.pypirc'
  );
}

function validateOwnerRepo(owner?: string, repo?: string): { owner: string; repo: string } | null {
  const o = String(owner || '').trim();
  const r = String(repo || '').trim().replace(/\.git$/, '');
  if (!OWNER_REPO_RE.test(o) || !OWNER_REPO_RE.test(r)) return null;
  if (o === '.' || o === '..' || r === '.' || r === '..') return null;
  return { owner: o, repo: r };
}

function sanitizeRepoPath(raw?: string): string | null {
  const p = String(raw || '').trim().replace(/\\/g, '/');
  if (!p || p.includes('\0') || p.startsWith('/') || /^[a-zA-Z]:/.test(p)) return null;
  const parts = p.split('/').filter((s) => s.length > 0);
  if (parts.length === 0) return null;
  for (const seg of parts) {
    if (seg === '.' || seg === '..') return null;
  }
  return parts.join('/');
}

function validateBranch(raw?: string): string | null {
  const b = String(raw || '').trim();
  if (!b || !BRANCH_RE.test(b) || b.includes('..') || b.startsWith('/') || b.endsWith('/')) return null;
  return b;
}

function encodeUtf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function decodeBase64ToUtf8(b64: string): string {
  const cleaned = b64.replace(/\s+/g, '');
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function encodePathSegments(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

async function ghFetch(
  pat: string,
  path: string,
  init?: RequestInit,
): Promise<{ ok: boolean; status: number; headers: Headers; data: unknown; error?: string }> {
  const res = await fetch(`${GITHUB_API_BASE}${path}`, {
    ...init,
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'HyperCopilot/2.0',
      Authorization: `Bearer ${pat}`,
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers || {}),
    },
  });

  if (res.status === 204) {
    return { ok: true, status: 204, headers: res.headers, data: null };
  }

  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { message: redactSecrets(text.slice(0, 400)) };
  }

  if (!res.ok) {
    const msg =
      parsed && typeof parsed === 'object' && 'message' in parsed
        ? String((parsed as { message: unknown }).message)
        : `GitHub API returned HTTP ${res.status}`;
    return { ok: false, status: res.status, headers: res.headers, data: null, error: redactSecrets(msg) };
  }

  return { ok: true, status: res.status, headers: res.headers, data: parsed };
}

function isAllowedLogRedirectHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h.endsWith('.blob.core.windows.net') ||
    h.endsWith('.github.com') ||
    h.endsWith('.githubusercontent.com')
  );
}

// Safe GitHub Actions runner workflow: passes inputs strictly via env: (never inline in run:)
const RUNNER_WORKFLOW_YAML = `name: Hyper Copilot Cloud Runner

on:
  workflow_dispatch:
    inputs:
      command:
        description: "Shell command to run inside the isolated Ubuntu VM"
        required: true
        type: string
      workdir:
        description: "Relative working directory inside the repository"
        required: false
        default: "."
        type: string

permissions:
  contents: read

jobs:
  run:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Setup Node.js 22
        uses: actions/setup-node@v4
        with:
          node-version: "22"

      - name: Execute command safely
        shell: bash
        env:
          RUNNER_COMMAND: \${{ inputs.command }}
          RUNNER_WORKDIR: \${{ inputs.workdir }}
        run: |
          set -euo pipefail
          SAFE_DIR="\${RUNNER_WORKDIR:-.}"
          if [[ "\$SAFE_DIR" == /* || "\$SAFE_DIR" == *".."* ]]; then
            echo "Invalid working directory." >&2
            exit 1
          fi
          cd "\$SAFE_DIR"
          echo "=== Hyper Copilot Cloud Runner ==="
          echo "PWD: \$(pwd)"
          echo "Node: \$(node -v)"
          echo "Running task..."
          bash -c "\$RUNNER_COMMAND"
`;

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ ok: false, error: 'Method not allowed. Use POST.' }, 405);
  }

  const pat = Deno.env.get('GITHUB_PAT')?.trim();
  if (!pat) {
    return jsonResponse({ ok: false, configured: false, error: 'GITHUB_PAT is not set in Supabase Secrets.' }, 503);
  }

  let body: GitHubRequestBody;
  try {
    body = (await req.json()) as GitHubRequestBody;
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON request body.' }, 400);
  }

  const action = body?.action;
  if (!action || typeof action !== 'string') {
    return jsonResponse({ ok: false, error: 'Missing required "action" field.' }, 400);
  }

  const limit = Math.min(100, Math.max(1, Number(body.limit || 25)));

  try {
    // ── Account & Global Actions ─────────────────────────────────────────────
    if (action === 'status') {
      const me = await ghFetch(pat, '/user');
      if (!me.ok) return jsonResponse({ ok: false, configured: true, error: me.error || 'GitHub authentication failed.' }, me.status);
      const user = me.data as Record<string, unknown>;
      const rawScopes = me.headers.get('x-oauth-scopes') || '';
      const scopes = rawScopes.split(',').map((s) => s.trim()).filter(Boolean);
      const rem = me.headers.get('x-ratelimit-remaining');
      const lim = me.headers.get('x-ratelimit-limit');
      return jsonResponse({
        ok: true,
        configured: true,
        login: String(user.login || ''),
        name: user.name ? String(user.name) : null,
        htmlUrl: String(user.html_url || ''),
        publicRepos: Number(user.public_repos || 0),
        privateRepos: Number(user.total_private_repos ?? user.owned_private_repos ?? 0),
        scopes,
        tokenType: scopes.length > 0 ? 'classic' : 'fine-grained-or-app',
        rateLimit: rem && lim ? `${rem}/${lim}` : null,
        capabilities: [
          'cloud_runner (GitHub Actions dispatch, logs, bootstrap)',
          'project_management (repos, issues, comments, labels, milestones, PRs, reviews, merges, releases)',
          'code_management (read/write/delete, atomic batch_commit, branches, commits, compare diffs, code search, gists)',
        ],
        safetyNote: 'Secret files and destructive repo/branch deletion and force-push remain blocked by policy.',
      });
    }

    if (action === 'list_repos') {
      const res = await ghFetch(pat, `/user/repos?sort=updated&per_page=${limit}&affiliation=owner,collaborator,organization_member`);
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const repos = (Array.isArray(res.data) ? res.data : []).map((r: Record<string, unknown>) => ({
        fullName: String(r.full_name || ''),
        owner: (r.owner as Record<string, unknown> | undefined)?.login || '',
        name: String(r.name || ''),
        private: Boolean(r.private),
        defaultBranch: String(r.default_branch || 'main'),
        description: r.description ? String(r.description) : null,
        language: r.language ? String(r.language) : null,
        stars: Number(r.stargazers_count || 0),
        openIssues: Number(r.open_issues_count || 0),
        updatedAt: String(r.updated_at || ''),
        htmlUrl: String(r.html_url || ''),
      }));
      return jsonResponse({ ok: true, count: repos.length, repos });
    }

    if (action === 'create_repo') {
      const repoName = String(body.name || body.repo || '').trim();
      if (!OWNER_REPO_RE.test(repoName)) {
        return jsonResponse({ ok: false, error: 'Valid repository "name" is required.' }, 400);
      }
      const res = await ghFetch(pat, '/user/repos', {
        method: 'POST',
        body: JSON.stringify({
          name: repoName,
          description: body.description ? String(body.description).slice(0, 300) : '',
          homepage: body.homepage ? String(body.homepage).slice(0, 300) : undefined,
          private: body.private !== false, // default private for safety
          auto_init: body.autoInit !== false,
        }),
      });
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const d = res.data as Record<string, unknown>;
      return jsonResponse({
        ok: true,
        fullName: String(d.full_name || ''),
        private: Boolean(d.private),
        defaultBranch: String(d.default_branch || 'main'),
        htmlUrl: String(d.html_url || ''),
      });
    }

    if (action === 'search_code') {
      const q = String(body.query || '').trim();
      if (!q || q.length > 200) return jsonResponse({ ok: false, error: 'Provide a search query (1-200 chars).' }, 400);
      let fullQuery = q;
      if (body.owner && body.repo) {
        const pair = validateOwnerRepo(body.owner, body.repo);
        if (!pair) return jsonResponse({ ok: false, error: 'Invalid owner/repo.' }, 400);
        fullQuery = `${q} repo:${pair.owner}/${pair.repo}`;
      }
      const res = await ghFetch(pat, `/search/code?q=${encodeURIComponent(fullQuery)}&per_page=${Math.min(30, limit)}`);
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const data = res.data as { total_count?: number; items?: Array<Record<string, unknown>> };
      const items = (data.items || []).map((i) => ({
        repo: String((i.repository as Record<string, unknown> | undefined)?.full_name || ''),
        path: String(i.path || ''),
        htmlUrl: String(i.html_url || ''),
      }));
      return jsonResponse({ ok: true, totalCount: Number(data.total_count || 0), items });
    }

    // ── Gists ────────────────────────────────────────────────────────────────
    if (action === 'list_gists') {
      const res = await ghFetch(pat, `/gists?per_page=${Math.min(50, limit)}`);
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const gists = (Array.isArray(res.data) ? res.data : []).map((g: Record<string, unknown>) => ({
        id: String(g.id || ''),
        description: redactSecrets(String(g.description || '')),
        public: Boolean(g.public),
        files: Object.keys((g.files as Record<string, unknown>) || {}),
        htmlUrl: String(g.html_url || ''),
        updatedAt: String(g.updated_at || ''),
      }));
      return jsonResponse({ ok: true, count: gists.length, gists });
    }

    if (action === 'get_gist') {
      const gistId = String(body.gistId || '').trim();
      if (!/^[A-Za-z0-9]{6,64}$/.test(gistId)) return jsonResponse({ ok: false, error: 'Valid gistId is required.' }, 400);
      const res = await ghFetch(pat, `/gists/${gistId}`);
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const g = res.data as Record<string, unknown>;
      const filesOut: Record<string, string> = {};
      const filesRaw = (g.files as Record<string, Record<string, unknown>>) || {};
      for (const [k, v] of Object.entries(filesRaw)) {
        if (isSecretFilePath(k)) continue;
        filesOut[k] = redactSecrets(String(v.content || '').slice(0, 60_000));
      }
      return jsonResponse({
        ok: true,
        id: String(g.id || ''),
        description: redactSecrets(String(g.description || '')),
        public: Boolean(g.public),
        htmlUrl: String(g.html_url || ''),
        files: filesOut,
      });
    }

    if (action === 'create_gist') {
      if (!body.gistFiles || typeof body.gistFiles !== 'object') {
        return jsonResponse({ ok: false, error: 'Object "gistFiles" (filename -> content) is required.' }, 400);
      }
      const entries = Object.entries(body.gistFiles).slice(0, 15);
      if (entries.length === 0) return jsonResponse({ ok: false, error: 'Provide at least one gist file.' }, 400);
      const payloadFiles: Record<string, { content: string }> = {};
      for (const [fname, content] of entries) {
        const cleanName = sanitizeRepoPath(fname);
        if (!cleanName || isSecretFilePath(cleanName)) {
          return jsonResponse({ ok: false, error: `Gist filename "${fname}" is invalid or blocked.` }, 403);
        }
        payloadFiles[cleanName.replace(/\//g, '_')] = { content: String(content || '').slice(0, 100_000) };
      }
      const res = await ghFetch(pat, '/gists', {
        method: 'POST',
        body: JSON.stringify({
          description: String(body.description || 'Created via Hyper Copilot').slice(0, 200),
          public: Boolean(body.public),
          files: payloadFiles,
        }),
      });
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const g = res.data as Record<string, unknown>;
      return jsonResponse({ ok: true, id: String(g.id || ''), htmlUrl: String(g.html_url || ''), public: Boolean(g.public) });
    }

    // ── Repo-scoped Actions ──────────────────────────────────────────────────
    const pair = validateOwnerRepo(body.owner, body.repo);
    if (!pair) return jsonResponse({ ok: false, error: 'Valid "owner" and "repo" are required.' }, 400);
    const baseRepo = `/repos/${encodeURIComponent(pair.owner)}/${encodeURIComponent(pair.repo)}`;

    if (action === 'update_repo') {
      const patch: Record<string, unknown> = {};
      if (typeof body.description === 'string') patch.description = body.description.slice(0, 300);
      if (typeof body.homepage === 'string') patch.homepage = body.homepage.slice(0, 300);
      if (typeof body.private === 'boolean') patch.private = body.private;
      const res = await ghFetch(pat, baseRepo, { method: 'PATCH', body: JSON.stringify(patch) });
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      if (Array.isArray(body.topics)) {
        await ghFetch(pat, `${baseRepo}/topics`, {
          method: 'PUT',
          body: JSON.stringify({ names: body.topics.slice(0, 20).map((t) => String(t).toLowerCase().replace(/[^a-z0-9-]/g, '-')) }),
        });
      }
      const d = res.data as Record<string, unknown>;
      return jsonResponse({ ok: true, fullName: String(d.full_name || ''), description: d.description, private: Boolean(d.private), htmlUrl: String(d.html_url || '') });
    }

    if (action === 'list_collaborators') {
      const res = await ghFetch(pat, `${baseRepo}/collaborators?per_page=${limit}`);
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const collaborators = (Array.isArray(res.data) ? res.data : []).map((u: Record<string, unknown>) => ({
        login: String(u.login || ''),
        role: String(u.role_name || ''),
        htmlUrl: String(u.html_url || ''),
      }));
      return jsonResponse({ ok: true, collaborators });
    }

    if (action === 'inspect_repo') {
      const metaRes = await ghFetch(pat, baseRepo);
      if (!metaRes.ok) return jsonResponse({ ok: false, error: metaRes.error }, metaRes.status);
      const meta = metaRes.data as Record<string, unknown>;
      const branch = body.branch ? validateBranch(body.branch) : String(meta.default_branch || 'main');
      if (!branch) return jsonResponse({ ok: false, error: 'Invalid branch name.' }, 400);

      const treeRes = await ghFetch(pat, `${baseRepo}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
      let files: Array<{ path: string; size: number; sha?: string; type: 'file' | 'dir' }> = [];
      let truncated = false;
      if (treeRes.ok && treeRes.data && typeof treeRes.data === 'object') {
        const treeObj = treeRes.data as { truncated?: boolean; tree?: Array<Record<string, unknown>> };
        truncated = Boolean(treeObj.truncated);
        files = (treeObj.tree || []).slice(0, 600).map((item) => ({
          path: String(item.path || ''),
          size: Number(item.size || 0),
          sha: item.sha ? String(item.sha) : undefined,
          type: item.type === 'tree' ? 'dir' : 'file',
        }));
      }

      const hasFile = (p: string) => files.some((f) => f.path.toLowerCase() === p.toLowerCase());
      let dependencies: Record<string, string> = {};
      let devDependencies: Record<string, string> = {};
      if (hasFile('package.json')) {
        const pkgRes = await ghFetch(pat, `${baseRepo}/contents/package.json?ref=${encodeURIComponent(branch)}`);
        if (pkgRes.ok && pkgRes.data && typeof pkgRes.data === 'object') {
          try {
            const parsedPkg = JSON.parse(decodeBase64ToUtf8(String((pkgRes.data as Record<string, unknown>).content || ''))) as {
              dependencies?: Record<string, string>;
              devDependencies?: Record<string, string>;
            };
            dependencies = parsedPkg.dependencies || {};
            devDependencies = parsedPkg.devDependencies || {};
          } catch {
            // ignore invalid package.json
          }
        }
      }

      const allDeps = { ...dependencies, ...devDependencies };
      let detectedFramework = 'Static / Custom';
      if (allDeps.next) detectedFramework = 'Next.js';
      else if (allDeps.nuxt) detectedFramework = 'Nuxt';
      else if (allDeps.astro) detectedFramework = 'Astro';
      else if (allDeps.vite && allDeps.react) detectedFramework = 'React + Vite';
      else if (allDeps.react) detectedFramework = 'React';
      else if (allDeps.vue) detectedFramework = 'Vue';
      else if (allDeps.svelte) detectedFramework = 'Svelte';
      else if (allDeps.express) detectedFramework = 'Express / Node.js';
      else if (hasFile('requirements.txt') || hasFile('pyproject.toml')) detectedFramework = 'Python';

      const seoFindings: string[] = [];
      const securityFindings: string[] = [];
      if (hasFile('public/robots.txt') || hasFile('robots.txt') || hasFile('app/robots.ts')) seoFindings.push('robots.txt detected.');
      if (hasFile('public/sitemap.xml') || hasFile('sitemap.xml') || hasFile('app/sitemap.ts')) seoFindings.push('XML sitemap detected.');
      if (hasFile('.env')) securityFindings.push('Warning: committed .env file appears in repository tree.');
      if (!hasFile('.gitignore')) securityFindings.push('No .gitignore file detected at repository root.');

      return jsonResponse({
        ok: true,
        authenticated: true,
        owner: pair.owner,
        repo: pair.repo,
        private: Boolean(meta.private),
        defaultBranch: String(meta.default_branch || branch),
        description: meta.description ? String(meta.description) : null,
        stars: Number(meta.stargazers_count || 0),
        openIssues: Number(meta.open_issues_count || 0),
        language: meta.language ? String(meta.language) : null,
        updatedAt: String(meta.updated_at || new Date().toISOString()),
        htmlUrl: String(meta.html_url || `https://github.com/${pair.owner}/${pair.repo}`),
        files,
        truncated,
        dependencies,
        devDependencies,
        detectedFramework,
        seoFindings,
        securityFindings,
      });
    }

    // ── Code & Git Management ────────────────────────────────────────────────
    if (action === 'read_file') {
      const safePath = sanitizeRepoPath(body.path);
      if (!safePath) return jsonResponse({ ok: false, error: 'Invalid relative file path.' }, 400);
      if (isSecretFilePath(safePath)) return jsonResponse({ ok: false, error: `Reading sensitive file "${safePath}" is blocked.` }, 403);
      if (body.branch && !validateBranch(body.branch)) return jsonResponse({ ok: false, error: 'Invalid branch name.' }, 400);
      const refQuery = body.branch ? `?ref=${encodeURIComponent(validateBranch(body.branch)!)}` : '';
      const res = await ghFetch(pat, `${baseRepo}/contents/${encodePathSegments(safePath)}${refQuery}`);
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const fileObj = res.data as Record<string, unknown>;
      if (fileObj.type !== 'file' || typeof fileObj.content !== 'string') {
        return jsonResponse({ ok: false, error: `"${safePath}" is not a readable text file.` }, 400);
      }
      const decoded = redactSecrets(decodeBase64ToUtf8(fileObj.content)).slice(0, MAX_READ_CHARS);
      return jsonResponse({ ok: true, path: safePath, sha: String(fileObj.sha || ''), size: Number(fileObj.size || 0), content: decoded, truncated: decoded.length >= MAX_READ_CHARS });
    }

    if (action === 'write_file') {
      const safePath = sanitizeRepoPath(body.path);
      if (!safePath) return jsonResponse({ ok: false, error: 'Invalid relative file path.' }, 400);
      if (isSecretFilePath(safePath)) return jsonResponse({ ok: false, error: `Writing sensitive file "${safePath}" is blocked.` }, 403);
      if (typeof body.content !== 'string') return jsonResponse({ ok: false, error: 'String "content" is required.' }, 400);
      if (new TextEncoder().encode(body.content).byteLength > MAX_WRITE_BYTES) return jsonResponse({ ok: false, error: `File exceeds ${MAX_WRITE_BYTES} byte limit.` }, 400);
      const message = String(body.message || '').trim();
      if (!message) return jsonResponse({ ok: false, error: 'A commit message is required.' }, 400);
      if (body.branch && !validateBranch(body.branch)) return jsonResponse({ ok: false, error: 'Invalid branch name.' }, 400);
      const branch = body.branch ? validateBranch(body.branch)! : undefined;

      let existingSha: string | undefined;
      const existingRes = await ghFetch(pat, `${baseRepo}/contents/${encodePathSegments(safePath)}${branch ? `?ref=${encodeURIComponent(branch)}` : ''}`);
      if (existingRes.ok && existingRes.data && typeof existingRes.data === 'object') {
        const sha = (existingRes.data as Record<string, unknown>).sha;
        if (typeof sha === 'string') existingSha = sha;
      }

      const writeRes = await ghFetch(pat, `${baseRepo}/contents/${encodePathSegments(safePath)}`, {
        method: 'PUT',
        body: JSON.stringify({
          message,
          content: encodeUtf8ToBase64(body.content),
          ...(branch ? { branch } : {}),
          ...(existingSha ? { sha: existingSha } : {}),
        }),
      });
      if (!writeRes.ok) return jsonResponse({ ok: false, error: writeRes.error }, writeRes.status);
      const d = writeRes.data as Record<string, unknown>;
      const commit = (d.commit as Record<string, unknown> | undefined) || {};
      const contentMeta = (d.content as Record<string, unknown> | undefined) || {};
      return jsonResponse({ ok: true, path: safePath, branch: branch || 'default', updated: Boolean(existingSha), commitSha: String(commit.sha || '').slice(0, 10), htmlUrl: String(contentMeta.html_url || commit.html_url || '') });
    }

    if (action === 'delete_file') {
      const safePath = sanitizeRepoPath(body.path);
      if (!safePath) return jsonResponse({ ok: false, error: 'Invalid relative file path.' }, 400);
      if (isSecretFilePath(safePath)) return jsonResponse({ ok: false, error: `Modifying sensitive file "${safePath}" is blocked.` }, 403);
      const message = String(body.message || `Delete ${safePath}`).trim();
      const branch = body.branch ? validateBranch(body.branch) : undefined;
      if (body.branch && !branch) return jsonResponse({ ok: false, error: 'Invalid branch name.' }, 400);

      const existingRes = await ghFetch(pat, `${baseRepo}/contents/${encodePathSegments(safePath)}${branch ? `?ref=${encodeURIComponent(branch)}` : ''}`);
      if (!existingRes.ok || !existingRes.data || typeof existingRes.data !== 'object') {
        return jsonResponse({ ok: false, error: existingRes.error || 'File not found.' }, existingRes.status || 404);
      }
      const sha = String((existingRes.data as Record<string, unknown>).sha || '');
      const delRes = await ghFetch(pat, `${baseRepo}/contents/${encodePathSegments(safePath)}`, {
        method: 'DELETE',
        body: JSON.stringify({ message, sha, ...(branch ? { branch } : {}) }),
      });
      if (!delRes.ok) return jsonResponse({ ok: false, error: delRes.error }, delRes.status);
      const commit = ((delRes.data as Record<string, unknown> | null)?.commit as Record<string, unknown> | undefined) || {};
      return jsonResponse({ ok: true, deleted: safePath, commitSha: String(commit.sha || '').slice(0, 10) });
    }

    if (action === 'batch_commit') {
      if (!Array.isArray(body.files) || body.files.length === 0) {
        return jsonResponse({ ok: false, error: 'Provide a non-empty "files" array.' }, 400);
      }
      if (body.files.length > MAX_BATCH_FILES) {
        return jsonResponse({ ok: false, error: `Max ${MAX_BATCH_FILES} files per atomic commit.` }, 400);
      }
      const message = String(body.message || '').trim();
      if (!message) return jsonResponse({ ok: false, error: 'A commit message is required.' }, 400);

      let totalBytes = 0;
      const sanitizedFiles: Array<{ path: string; content: string }> = [];
      for (const f of body.files) {
        const p = sanitizeRepoPath(f.path);
        if (!p || isSecretFilePath(p)) return jsonResponse({ ok: false, error: `Blocked or invalid path: "${f.path}"` }, 403);
        const content = String(f.content ?? '');
        totalBytes += new TextEncoder().encode(content).byteLength;
        if (totalBytes > MAX_BATCH_BYTES) return jsonResponse({ ok: false, error: `Batch commit exceeds ${MAX_BATCH_BYTES} byte limit.` }, 400);
        sanitizedFiles.push({ path: p, content });
      }

      let branch = body.branch ? validateBranch(body.branch) : null;
      if (body.branch && !branch) return jsonResponse({ ok: false, error: 'Invalid branch name.' }, 400);
      if (!branch) {
        const meta = await ghFetch(pat, baseRepo);
        if (!meta.ok) return jsonResponse({ ok: false, error: meta.error }, meta.status);
        branch = String((meta.data as Record<string, unknown>).default_branch || 'main');
      }

      const refRes = await ghFetch(pat, `${baseRepo}/git/ref/heads/${encodePathSegments(branch)}`);
      if (!refRes.ok) return jsonResponse({ ok: false, error: refRes.error }, refRes.status);
      const latestCommitSha = String(((refRes.data as Record<string, unknown>).object as Record<string, unknown>)?.sha || '');

      const commitRes = await ghFetch(pat, `${baseRepo}/git/commits/${latestCommitSha}`);
      if (!commitRes.ok) return jsonResponse({ ok: false, error: commitRes.error }, commitRes.status);
      const baseTreeSha = String(((commitRes.data as Record<string, unknown>).tree as Record<string, unknown>)?.sha || '');

      const treeRes = await ghFetch(pat, `${baseRepo}/git/trees`, {
        method: 'POST',
        body: JSON.stringify({
          base_tree: baseTreeSha,
          tree: sanitizedFiles.map((f) => ({ path: f.path, mode: '100644', type: 'blob', content: f.content })),
        }),
      });
      if (!treeRes.ok) return jsonResponse({ ok: false, error: treeRes.error }, treeRes.status);
      const newTreeSha = String((treeRes.data as Record<string, unknown>).sha || '');

      const newCommitRes = await ghFetch(pat, `${baseRepo}/git/commits`, {
        method: 'POST',
        body: JSON.stringify({ message, tree: newTreeSha, parents: [latestCommitSha] }),
      });
      if (!newCommitRes.ok) return jsonResponse({ ok: false, error: newCommitRes.error }, newCommitRes.status);
      const newCommitSha = String((newCommitRes.data as Record<string, unknown>).sha || '');

      const updateRefRes = await ghFetch(pat, `${baseRepo}/git/refs/heads/${encodePathSegments(branch)}`, {
        method: 'PATCH',
        body: JSON.stringify({ sha: newCommitSha, force: false }),
      });
      if (!updateRefRes.ok) return jsonResponse({ ok: false, error: updateRefRes.error }, updateRefRes.status);

      return jsonResponse({
        ok: true,
        branch,
        commitSha: newCommitSha.slice(0, 10),
        filesCommitted: sanitizedFiles.map((f) => f.path),
        htmlUrl: `https://github.com/${pair.owner}/${pair.repo}/commit/${newCommitSha}`,
      });
    }

    if (action === 'list_branches') {
      const res = await ghFetch(pat, `${baseRepo}/branches?per_page=${limit}`);
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const branches = (Array.isArray(res.data) ? res.data : []).map((b: Record<string, unknown>) => ({
        name: String(b.name || ''),
        protected: Boolean(b.protected),
        sha: String((b.commit as Record<string, unknown> | undefined)?.sha || ''),
      }));
      return jsonResponse({ ok: true, branches });
    }

    if (action === 'create_branch') {
      const newBranch = validateBranch(body.newBranch);
      if (!newBranch) return jsonResponse({ ok: false, error: 'Valid "newBranch" name is required.' }, 400);
      let baseBranch = body.baseBranch ? validateBranch(body.baseBranch) : null;
      if (body.baseBranch && !baseBranch) return jsonResponse({ ok: false, error: 'Invalid baseBranch.' }, 400);
      if (!baseBranch) {
        const meta = await ghFetch(pat, baseRepo);
        if (!meta.ok) return jsonResponse({ ok: false, error: meta.error }, meta.status);
        baseBranch = String((meta.data as Record<string, unknown>).default_branch || 'main');
      }
      const refRes = await ghFetch(pat, `${baseRepo}/git/ref/heads/${encodePathSegments(baseBranch)}`);
      if (!refRes.ok) return jsonResponse({ ok: false, error: refRes.error }, refRes.status);
      const sha = String(((refRes.data as Record<string, unknown>).object as Record<string, unknown>)?.sha || '');
      const createRes = await ghFetch(pat, `${baseRepo}/git/refs`, {
        method: 'POST',
        body: JSON.stringify({ ref: `refs/heads/${newBranch}`, sha }),
      });
      if (!createRes.ok) return jsonResponse({ ok: false, error: createRes.error }, createRes.status);
      return jsonResponse({ ok: true, branch: newBranch, baseBranch, sha });
    }

    if (action === 'list_commits') {
      if (body.branch && !validateBranch(body.branch)) return jsonResponse({ ok: false, error: 'Invalid branch name.' }, 400);
      const shaParam = body.branch ? `&sha=${encodeURIComponent(validateBranch(body.branch)!)}` : '';
      const res = await ghFetch(pat, `${baseRepo}/commits?per_page=${Math.min(50, limit)}${shaParam}`);
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const commits = (Array.isArray(res.data) ? res.data : []).map((c: Record<string, unknown>) => {
        const commit = (c.commit as Record<string, unknown> | undefined) || {};
        const author = (commit.author as Record<string, unknown> | undefined) || {};
        return {
          sha: String(c.sha || '').slice(0, 10),
          message: redactSecrets(String(commit.message || '').split('\n')[0]),
          author: String(author.name || ''),
          date: String(author.date || ''),
          htmlUrl: String(c.html_url || ''),
        };
      });
      return jsonResponse({ ok: true, commits });
    }

    if (action === 'get_commit') {
      const ref = String(body.sha || body.branch || '').trim();
      if (!ref || !/^[A-Za-z0-9._/-]{1,120}$/.test(ref)) return jsonResponse({ ok: false, error: 'Valid commit sha/ref is required.' }, 400);
      const res = await ghFetch(pat, `${baseRepo}/commits/${encodeURIComponent(ref)}`);
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const c = res.data as Record<string, unknown>;
      const files = (Array.isArray(c.files) ? c.files : []).slice(0, 40).map((f: Record<string, unknown>) => ({
        filename: String(f.filename || ''),
        status: String(f.status || ''),
        additions: Number(f.additions || 0),
        deletions: Number(f.deletions || 0),
        patch: isSecretFilePath(String(f.filename || '')) ? '[REDACTED_SECRET_FILE]' : redactSecrets(String(f.patch || '').slice(0, 4000)),
      }));
      return jsonResponse({ ok: true, sha: String(c.sha || '').slice(0, 10), stats: c.stats, htmlUrl: String(c.html_url || ''), files });
    }

    if (action === 'compare_refs') {
      const baseRef = validateBranch(body.baseRef || body.baseBranch);
      const headRef = validateBranch(body.headRef || body.branch);
      if (!baseRef || !headRef) return jsonResponse({ ok: false, error: 'Valid "baseRef" and "headRef" are required.' }, 400);
      const res = await ghFetch(pat, `${baseRepo}/compare/${encodeURIComponent(baseRef)}...${encodeURIComponent(headRef)}`);
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const d = res.data as Record<string, unknown>;
      const files = (Array.isArray(d.files) ? d.files : []).slice(0, 40).map((f: Record<string, unknown>) => ({
        filename: String(f.filename || ''),
        status: String(f.status || ''),
        additions: Number(f.additions || 0),
        deletions: Number(f.deletions || 0),
      }));
      return jsonResponse({ ok: true, status: String(d.status || ''), aheadBy: Number(d.ahead_by || 0), behindBy: Number(d.behind_by || 0), totalCommits: Number(d.total_commits || 0), files, htmlUrl: String(d.html_url || '') });
    }

    // ── Project Management (Issues, Labels, Milestones, PRs, Releases) ───────
    if (action === 'list_issues') {
      const state = body.state === 'closed' || body.state === 'all' ? body.state : 'open';
      const res = await ghFetch(pat, `${baseRepo}/issues?state=${state}&per_page=${limit}`);
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const issues = (Array.isArray(res.data) ? res.data : [])
        .filter((i: Record<string, unknown>) => !('pull_request' in i))
        .map((i: Record<string, unknown>) => ({
          number: Number(i.number || 0),
          title: redactSecrets(String(i.title || '')),
          state: String(i.state || ''),
          labels: Array.isArray(i.labels) ? i.labels.map((l: Record<string, unknown>) => String(l.name || '')) : [],
          author: String((i.user as Record<string, unknown> | undefined)?.login || ''),
          updatedAt: String(i.updated_at || ''),
          htmlUrl: String(i.html_url || ''),
        }));
      return jsonResponse({ ok: true, issues });
    }

    if (action === 'get_issue') {
      const n = Number(body.issueNumber);
      if (!Number.isInteger(n) || n < 1) return jsonResponse({ ok: false, error: 'Valid issueNumber is required.' }, 400);
      const res = await ghFetch(pat, `${baseRepo}/issues/${n}`);
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const i = res.data as Record<string, unknown>;
      return jsonResponse({ ok: true, number: Number(i.number || 0), title: redactSecrets(String(i.title || '')), body: redactSecrets(String(i.body || '')), state: String(i.state || ''), htmlUrl: String(i.html_url || '') });
    }

    if (action === 'create_issue') {
      const title = String(body.title || '').trim();
      if (!title) return jsonResponse({ ok: false, error: 'Issue title is required.' }, 400);
      const res = await ghFetch(pat, `${baseRepo}/issues`, {
        method: 'POST',
        body: JSON.stringify({
          title,
          body: String(body.body || ''),
          ...(Array.isArray(body.labels) ? { labels: body.labels.slice(0, 10).map(String) } : {}),
          ...(Array.isArray(body.assignees) ? { assignees: body.assignees.slice(0, 10).map(String) } : {}),
          ...(Number.isInteger(body.milestone) ? { milestone: body.milestone } : {}),
        }),
      });
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const d = res.data as Record<string, unknown>;
      return jsonResponse({ ok: true, number: Number(d.number || 0), title: String(d.title || ''), htmlUrl: String(d.html_url || '') });
    }

    if (action === 'update_issue') {
      const n = Number(body.issueNumber);
      if (!Number.isInteger(n) || n < 1) return jsonResponse({ ok: false, error: 'Valid issueNumber is required.' }, 400);
      const patch: Record<string, unknown> = {};
      if (typeof body.title === 'string') patch.title = body.title.slice(0, 250);
      if (typeof body.body === 'string') patch.body = body.body.slice(0, 32_000);
      if (body.state === 'open' || body.state === 'closed') patch.state = body.state;
      if (Array.isArray(body.labels)) patch.labels = body.labels.slice(0, 10).map(String);
      if (Array.isArray(body.assignees)) patch.assignees = body.assignees.slice(0, 10).map(String);
      if (Number.isInteger(body.milestone)) patch.milestone = body.milestone;
      const res = await ghFetch(pat, `${baseRepo}/issues/${n}`, { method: 'PATCH', body: JSON.stringify(patch) });
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const d = res.data as Record<string, unknown>;
      return jsonResponse({ ok: true, number: Number(d.number || 0), state: String(d.state || ''), title: String(d.title || ''), htmlUrl: String(d.html_url || '') });
    }

    if (action === 'list_issue_comments') {
      const n = Number(body.issueNumber || body.pullNumber);
      if (!Number.isInteger(n) || n < 1) return jsonResponse({ ok: false, error: 'Valid issueNumber is required.' }, 400);
      const res = await ghFetch(pat, `${baseRepo}/issues/${n}/comments?per_page=${limit}`);
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const comments = (Array.isArray(res.data) ? res.data : []).map((c: Record<string, unknown>) => ({
        id: Number(c.id || 0),
        author: String((c.user as Record<string, unknown> | undefined)?.login || ''),
        body: redactSecrets(String(c.body || '').slice(0, 4000)),
        createdAt: String(c.created_at || ''),
      }));
      return jsonResponse({ ok: true, comments });
    }

    if (action === 'comment_issue') {
      const n = Number(body.issueNumber || body.pullNumber);
      const commentBody = String(body.body || '').trim();
      if (!Number.isInteger(n) || n < 1 || !commentBody) {
        return jsonResponse({ ok: false, error: 'Valid issueNumber/pullNumber and body are required.' }, 400);
      }
      const res = await ghFetch(pat, `${baseRepo}/issues/${n}/comments`, {
        method: 'POST',
        body: JSON.stringify({ body: commentBody.slice(0, 32_000) }),
      });
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const d = res.data as Record<string, unknown>;
      return jsonResponse({ ok: true, id: Number(d.id || 0), htmlUrl: String(d.html_url || '') });
    }

    if (action === 'list_labels') {
      const res = await ghFetch(pat, `${baseRepo}/labels?per_page=${limit}`);
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      return jsonResponse({
        ok: true,
        labels: (Array.isArray(res.data) ? res.data : []).map((l: Record<string, unknown>) => ({
          name: String(l.name || ''),
          color: String(l.color || ''),
          description: l.description ? String(l.description) : '',
        })),
      });
    }

    if (action === 'create_label') {
      const labelName = String(body.name || '').trim();
      const color = String(body.color || '0e8a16').replace(/^#/, '').slice(0, 6);
      if (!labelName || !/^[0-9a-fA-F]{6}$/.test(color)) return jsonResponse({ ok: false, error: 'Valid label name and 6-hex color required.' }, 400);
      const res = await ghFetch(pat, `${baseRepo}/labels`, {
        method: 'POST',
        body: JSON.stringify({ name: labelName.slice(0, 50), color, description: String(body.description || '').slice(0, 100) }),
      });
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      return jsonResponse({ ok: true, name: labelName, color });
    }

    if (action === 'list_milestones') {
      const state = body.state === 'closed' || body.state === 'all' ? body.state : 'open';
      const res = await ghFetch(pat, `${baseRepo}/milestones?state=${state}&per_page=${limit}`);
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      return jsonResponse({
        ok: true,
        milestones: (Array.isArray(res.data) ? res.data : []).map((m: Record<string, unknown>) => ({
          number: Number(m.number || 0),
          title: String(m.title || ''),
          state: String(m.state || ''),
          openIssues: Number(m.open_issues || 0),
          closedIssues: Number(m.closed_issues || 0),
          dueOn: m.due_on || null,
        })),
      });
    }

    if (action === 'create_milestone') {
      const title = String(body.title || '').trim();
      if (!title) return jsonResponse({ ok: false, error: 'Milestone title is required.' }, 400);
      const res = await ghFetch(pat, `${baseRepo}/milestones`, {
        method: 'POST',
        body: JSON.stringify({
          title: title.slice(0, 150),
          description: String(body.description || '').slice(0, 1000),
          ...(body.dueOn ? { due_on: body.dueOn } : {}),
        }),
      });
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const d = res.data as Record<string, unknown>;
      return jsonResponse({ ok: true, number: Number(d.number || 0), title: String(d.title || ''), htmlUrl: String(d.html_url || '') });
    }

    if (action === 'list_pulls') {
      const state = body.state === 'closed' || body.state === 'all' ? body.state : 'open';
      const res = await ghFetch(pat, `${baseRepo}/pulls?state=${state}&per_page=${limit}`);
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const pulls = (Array.isArray(res.data) ? res.data : []).map((pr: Record<string, unknown>) => ({
        number: Number(pr.number || 0),
        title: redactSecrets(String(pr.title || '')),
        state: String(pr.state || ''),
        head: String((pr.head as Record<string, unknown> | undefined)?.ref || ''),
        base: String((pr.base as Record<string, unknown> | undefined)?.ref || ''),
        author: String((pr.user as Record<string, unknown> | undefined)?.login || ''),
        updatedAt: String(pr.updated_at || ''),
        htmlUrl: String(pr.html_url || ''),
      }));
      return jsonResponse({ ok: true, pulls });
    }

    if (action === 'get_pull') {
      const n = Number(body.pullNumber);
      if (!Number.isInteger(n) || n < 1) return jsonResponse({ ok: false, error: 'Valid pullNumber is required.' }, 400);
      const res = await ghFetch(pat, `${baseRepo}/pulls/${n}`);
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const pr = res.data as Record<string, unknown>;
      return jsonResponse({
        ok: true,
        number: Number(pr.number || 0),
        title: redactSecrets(String(pr.title || '')),
        body: redactSecrets(String(pr.body || '')),
        state: String(pr.state || ''),
        mergeable: pr.mergeable,
        head: String((pr.head as Record<string, unknown> | undefined)?.ref || ''),
        base: String((pr.base as Record<string, unknown> | undefined)?.ref || ''),
        htmlUrl: String(pr.html_url || ''),
      });
    }

    if (action === 'list_pull_files') {
      const n = Number(body.pullNumber);
      if (!Number.isInteger(n) || n < 1) return jsonResponse({ ok: false, error: 'Valid pullNumber is required.' }, 400);
      const res = await ghFetch(pat, `${baseRepo}/pulls/${n}/files?per_page=50`);
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const files = (Array.isArray(res.data) ? res.data : []).map((f: Record<string, unknown>) => ({
        filename: String(f.filename || ''),
        status: String(f.status || ''),
        additions: Number(f.additions || 0),
        deletions: Number(f.deletions || 0),
        patch: isSecretFilePath(String(f.filename || '')) ? '[REDACTED_SECRET_FILE]' : redactSecrets(String(f.patch || '').slice(0, 3000)),
      }));
      return jsonResponse({ ok: true, files });
    }

    if (action === 'create_pull_request') {
      const title = String(body.title || '').trim();
      const head = validateBranch(body.newBranch || body.branch);
      const base = validateBranch(body.baseBranch) || 'main';
      if (!title || !head) return jsonResponse({ ok: false, error: 'PR "title" and head branch ("newBranch" or "branch") are required.' }, 400);
      const res = await ghFetch(pat, `${baseRepo}/pulls`, {
        method: 'POST',
        body: JSON.stringify({ title, head, base, body: String(body.body || '') }),
      });
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const d = res.data as Record<string, unknown>;
      return jsonResponse({ ok: true, number: Number(d.number || 0), title: String(d.title || ''), htmlUrl: String(d.html_url || '') });
    }

    if (action === 'update_pull') {
      const n = Number(body.pullNumber);
      if (!Number.isInteger(n) || n < 1) return jsonResponse({ ok: false, error: 'Valid pullNumber is required.' }, 400);
      const patch: Record<string, unknown> = {};
      if (typeof body.title === 'string') patch.title = body.title.slice(0, 250);
      if (typeof body.body === 'string') patch.body = body.body.slice(0, 32_000);
      if (body.state === 'open' || body.state === 'closed') patch.state = body.state;
      const res = await ghFetch(pat, `${baseRepo}/pulls/${n}`, { method: 'PATCH', body: JSON.stringify(patch) });
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const d = res.data as Record<string, unknown>;
      return jsonResponse({ ok: true, number: Number(d.number || 0), state: String(d.state || ''), htmlUrl: String(d.html_url || '') });
    }

    if (action === 'review_pull') {
      const n = Number(body.pullNumber);
      const event = body.reviewEvent === 'APPROVE' || body.reviewEvent === 'REQUEST_CHANGES' ? body.reviewEvent : 'COMMENT';
      if (!Number.isInteger(n) || n < 1) return jsonResponse({ ok: false, error: 'Valid pullNumber is required.' }, 400);
      const res = await ghFetch(pat, `${baseRepo}/pulls/${n}/reviews`, {
        method: 'POST',
        body: JSON.stringify({ event, body: String(body.body || '').slice(0, 16_000) }),
      });
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const d = res.data as Record<string, unknown>;
      return jsonResponse({ ok: true, id: Number(d.id || 0), state: String(d.state || ''), htmlUrl: String(d.html_url || '') });
    }

    if (action === 'merge_pull') {
      const n = Number(body.pullNumber);
      const mergeMethod = body.mergeMethod === 'squash' || body.mergeMethod === 'rebase' ? body.mergeMethod : 'merge';
      if (!Number.isInteger(n) || n < 1) return jsonResponse({ ok: false, error: 'Valid pullNumber is required.' }, 400);
      const res = await ghFetch(pat, `${baseRepo}/pulls/${n}/merge`, {
        method: 'PUT',
        body: JSON.stringify({ merge_method: mergeMethod, ...(body.title ? { commit_title: body.title.slice(0, 200) } : {}) }),
      });
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const d = res.data as Record<string, unknown>;
      return jsonResponse({ ok: true, merged: Boolean(d.merged), sha: String(d.sha || '').slice(0, 10), message: String(d.message || '') });
    }

    if (action === 'list_releases') {
      const res = await ghFetch(pat, `${baseRepo}/releases?per_page=${Math.min(30, limit)}`);
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      return jsonResponse({
        ok: true,
        releases: (Array.isArray(res.data) ? res.data : []).map((r: Record<string, unknown>) => ({
          tagName: String(r.tag_name || ''),
          name: String(r.name || ''),
          draft: Boolean(r.draft),
          prerelease: Boolean(r.prerelease),
          publishedAt: r.published_at || null,
          htmlUrl: String(r.html_url || ''),
        })),
      });
    }

    if (action === 'create_release') {
      const tagName = String(body.tagName || '').trim();
      if (!tagName || !/^[A-Za-z0-9._+-]{1,80}$/.test(tagName)) return jsonResponse({ ok: false, error: 'Valid "tagName" is required.' }, 400);
      const res = await ghFetch(pat, `${baseRepo}/releases`, {
        method: 'POST',
        body: JSON.stringify({
          tag_name: tagName,
          name: String(body.title || body.name || tagName).slice(0, 150),
          body: String(body.body || '').slice(0, 32_000),
          draft: Boolean(body.draft),
          prerelease: Boolean(body.prerelease),
          ...(body.branch && validateBranch(body.branch) ? { target_commitish: validateBranch(body.branch)! } : {}),
        }),
      });
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const d = res.data as Record<string, unknown>;
      return jsonResponse({ ok: true, tagName: String(d.tag_name || ''), htmlUrl: String(d.html_url || '') });
    }

    // ── Real Cloud Terminal Runner (GitHub Actions) ──────────────────────────
    if (action === 'bootstrap_runner') {
      const branch = body.branch ? validateBranch(body.branch) : undefined;
      if (body.branch && !branch) return jsonResponse({ ok: false, error: 'Invalid branch name.' }, 400);
      const wfPath = '.github/workflows/hyper-copilot-runner.yml';

      let existingSha: string | undefined;
      const existing = await ghFetch(pat, `${baseRepo}/contents/${encodePathSegments(wfPath)}${branch ? `?ref=${encodeURIComponent(branch)}` : ''}`);
      if (existing.ok && existing.data && typeof existing.data === 'object') {
        const sha = (existing.data as Record<string, unknown>).sha;
        if (typeof sha === 'string') existingSha = sha;
      }

      const writeRes = await ghFetch(pat, `${baseRepo}/contents/${encodePathSegments(wfPath)}`, {
        method: 'PUT',
        body: JSON.stringify({
          message: existingSha ? 'Update Hyper Copilot cloud runner workflow' : 'Add Hyper Copilot cloud runner workflow',
          content: encodeUtf8ToBase64(RUNNER_WORKFLOW_YAML),
          ...(branch ? { branch } : {}),
          ...(existingSha ? { sha: existingSha } : {}),
        }),
      });
      if (!writeRes.ok) return jsonResponse({ ok: false, error: writeRes.error }, writeRes.status);
      const d = writeRes.data as Record<string, unknown>;
      const commit = (d.commit as Record<string, unknown> | undefined) || {};
      return jsonResponse({
        ok: true,
        workflowPath: wfPath,
        workflowId: 'hyper-copilot-runner.yml',
        commitSha: String(commit.sha || '').slice(0, 10),
        note: 'Safe cloud runner installed. Trigger with github_trigger_workflow passing inputs: { command: "npm test", workdir: "." }.',
      });
    }

    if (action === 'list_workflows') {
      const res = await ghFetch(pat, `${baseRepo}/actions/workflows?per_page=50`);
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const data = res.data as { workflows?: Array<Record<string, unknown>> };
      return jsonResponse({
        ok: true,
        workflows: (data.workflows || []).map((w) => ({
          id: Number(w.id || 0),
          name: String(w.name || ''),
          path: String(w.path || ''),
          state: String(w.state || ''),
          htmlUrl: String(w.html_url || ''),
        })),
      });
    }

    if (action === 'trigger_workflow') {
      const wfId = String(body.workflowId || 'hyper-copilot-runner.yml').trim();
      if (!WORKFLOW_ID_RE.test(wfId)) return jsonResponse({ ok: false, error: 'Valid workflowId (filename or numeric ID) is required.' }, 400);
      let ref = body.branch ? validateBranch(body.branch) : null;
      if (body.branch && !ref) return jsonResponse({ ok: false, error: 'Invalid branch name.' }, 400);
      if (!ref) {
        const meta = await ghFetch(pat, baseRepo);
        if (!meta.ok) return jsonResponse({ ok: false, error: meta.error }, meta.status);
        ref = String((meta.data as Record<string, unknown>).default_branch || 'main');
      }
      const res = await ghFetch(pat, `${baseRepo}/actions/workflows/${encodeURIComponent(wfId)}/dispatches`, {
        method: 'POST',
        body: JSON.stringify({
          ref,
          ...(body.inputs && typeof body.inputs === 'object' ? { inputs: body.inputs } : {}),
        }),
      });
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      return jsonResponse({
        ok: true,
        dispatched: true,
        workflowId: wfId,
        ref,
        note: 'Workflow queued on GitHub Actions. Check progress with github_list_workflow_runs and stdout with github_get_workflow_logs.',
      });
    }

    if (action === 'list_workflow_runs') {
      const res = await ghFetch(pat, `${baseRepo}/actions/runs?per_page=${Math.min(30, limit)}`);
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      const data = res.data as { workflow_runs?: Array<Record<string, unknown>> };
      return jsonResponse({
        ok: true,
        runs: (data.workflow_runs || []).map((r) => ({
          id: Number(r.id || 0),
          name: String(r.name || ''),
          status: String(r.status || ''),
          conclusion: r.conclusion ? String(r.conclusion) : null,
          branch: String(r.head_branch || ''),
          sha: String(r.head_sha || '').slice(0, 10),
          createdAt: String(r.created_at || ''),
          htmlUrl: String(r.html_url || ''),
        })),
      });
    }

    if (action === 'get_workflow_run') {
      const runId = Number(body.runId);
      if (!Number.isInteger(runId) || runId < 1) return jsonResponse({ ok: false, error: 'Valid runId is required.' }, 400);
      const [runRes, jobsRes] = await Promise.all([
        ghFetch(pat, `${baseRepo}/actions/runs/${runId}`),
        ghFetch(pat, `${baseRepo}/actions/runs/${runId}/jobs?per_page=30`),
      ]);
      if (!runRes.ok) return jsonResponse({ ok: false, error: runRes.error }, runRes.status);
      const r = runRes.data as Record<string, unknown>;
      const jobs = jobsRes.ok && jobsRes.data && typeof jobsRes.data === 'object'
        ? (((jobsRes.data as Record<string, unknown>).jobs as Array<Record<string, unknown>>) || []).map((j) => ({
            name: String(j.name || ''),
            status: String(j.status || ''),
            conclusion: j.conclusion || null,
            steps: Array.isArray(j.steps) ? j.steps.map((s: Record<string, unknown>) => ({ name: String(s.name || ''), conclusion: s.conclusion || null })) : [],
          }))
        : [];
      return jsonResponse({
        ok: true,
        id: Number(r.id || 0),
        name: String(r.name || ''),
        status: String(r.status || ''),
        conclusion: r.conclusion || null,
        htmlUrl: String(r.html_url || ''),
        jobs,
      });
    }

    if (action === 'get_workflow_logs') {
      const runId = Number(body.runId);
      if (!Number.isInteger(runId) || runId < 1) return jsonResponse({ ok: false, error: 'Valid runId is required.' }, 400);

      // Manual redirect handling so GITHUB_PAT is NEVER sent to cross-origin storage URLs
      const first = await fetch(`${GITHUB_API_BASE}${baseRepo}/actions/runs/${runId}/logs`, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'HyperCopilot/2.0',
          Authorization: `Bearer ${pat}`,
        },
      });
      if (first.status !== 302 && first.status !== 301 && !first.ok) {
        return jsonResponse({ ok: false, error: `Could not fetch workflow logs (HTTP ${first.status}). Run may still be in progress.` }, first.status);
      }

      let logBytes: Uint8Array;
      if (first.status === 302 || first.status === 301) {
        const location = first.headers.get('location') || '';
        let parsedLoc: URL;
        try {
          parsedLoc = new URL(location);
        } catch {
          return jsonResponse({ ok: false, error: 'Invalid redirect URL for workflow logs.' }, 502);
        }
        if (parsedLoc.protocol !== 'https:' || !isAllowedLogRedirectHost(parsedLoc.hostname)) {
          return jsonResponse({ ok: false, error: 'Blocked unexpected log redirect host.' }, 502);
        }
        const zipRes = await fetch(parsedLoc.toString(), { method: 'GET' });
        if (!zipRes.ok) return jsonResponse({ ok: false, error: `Failed to download logs archive (HTTP ${zipRes.status}).` }, zipRes.status);
        const buf = new Uint8Array(await zipRes.arrayBuffer());
        if (buf.byteLength > MAX_LOG_ZIP_BYTES) return jsonResponse({ ok: false, error: 'Log archive exceeds 5 MB limit.' }, 413);
        logBytes = buf;
      } else {
        logBytes = new Uint8Array(await first.arrayBuffer());
      }

      const zip = await JSZip.loadAsync(logBytes);
      const entries = Object.values(zip.files).filter((f) => !f.dir && f.name.endsWith('.txt')).slice(0, MAX_LOG_FILES);
      const logs: Array<{ file: string; content: string }> = [];
      for (const entry of entries) {
        const text = await entry.async('string');
        logs.push({
          file: entry.name,
          content: redactSecrets(text.slice(-MAX_LOG_CHARS_PER_FILE)),
        });
      }
      return jsonResponse({ ok: true, runId, fileCount: logs.length, logs });
    }

    if (action === 'cancel_workflow_run') {
      const runId = Number(body.runId);
      if (!Number.isInteger(runId) || runId < 1) return jsonResponse({ ok: false, error: 'Valid runId is required.' }, 400);
      const res = await ghFetch(pat, `${baseRepo}/actions/runs/${runId}/cancel`, { method: 'POST' });
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      return jsonResponse({ ok: true, cancelled: true, runId });
    }

    if (action === 'rerun_workflow_run') {
      const runId = Number(body.runId);
      if (!Number.isInteger(runId) || runId < 1) return jsonResponse({ ok: false, error: 'Valid runId is required.' }, 400);
      const res = await ghFetch(pat, `${baseRepo}/actions/runs/${runId}/rerun`, { method: 'POST' });
      if (!res.ok) return jsonResponse({ ok: false, error: res.error }, res.status);
      return jsonResponse({ ok: true, rerunQueued: true, runId });
    }

    return jsonResponse({ ok: false, error: `Unsupported action "${action}".` }, 400);
  } catch (err) {
    return jsonResponse({ ok: false, error: redactSecrets(err instanceof Error ? err.message : 'GitHub request failed.') }, 500);
  }
});
