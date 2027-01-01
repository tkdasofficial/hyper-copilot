import { CLOUDFLARE_CONFIG } from '../servers/cloudflare/config/index.ts';
import { PUBLIC_CONFIG } from '../servers/supabase/config/index.ts';

export interface RepoFileEntry {
  path: string;
  size: number;
  sha?: string;
  type: 'file' | 'dir';
}

export interface RepoInspection {
  owner: string;
  repo: string;
  defaultBranch: string;
  description: string | null;
  stars: number;
  language: string | null;
  updatedAt: string;
  htmlUrl: string;
  files: RepoFileEntry[];
  truncated: boolean;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  detectedFramework: string;
  seoFindings: string[];
  securityFindings: string[];
}

export function parseGitHubRepoInput(input: string): { owner: string; repo: string } | null {
  const cleaned = input.trim().replace(/\.git$/, '').replace(/\/+$/, '');
  // Accept "owner/repo" or "https://github.com/owner/repo"
  const urlMatch = cleaned.match(/^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/i);
  if (urlMatch) return { owner: urlMatch[1], repo: urlMatch[2] };
  const shortMatch = cleaned.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (shortMatch) return { owner: shortMatch[1], repo: shortMatch[2] };
  return null;
}

export async function inspectPublicGitHubRepo(input: string): Promise<RepoInspection> {
  const parsed = parseGitHubRepoInput(input);
  if (!parsed) {
    throw new Error('Provide a valid public GitHub repository URL or owner/repo.');
  }
  const { owner, repo } = parsed;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'CrawlAgent/1.0',
  };

  const metaRes = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
    headers,
  });
  if (!metaRes.ok) {
    if (metaRes.status === 404) {
      throw new Error(`Public repository ${owner}/${repo} was not found (private repositories require optional authorization).`);
    }
    throw new Error(`GitHub API returned HTTP ${metaRes.status}.`);
  }
  const meta = (await metaRes.json()) as any;
  const branch = meta.default_branch || 'main';

  const treeRes = await fetch(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    { headers },
  );
  let files: RepoFileEntry[] = [];
  let truncated = false;
  if (treeRes.ok) {
    const treeJson = (await treeRes.json()) as any;
    truncated = Boolean(treeJson.truncated);
    files = (treeJson.tree ?? [])
      .slice(0, 600)
      .map((item: any) => ({
        path: String(item.path),
        size: Number(item.size || 0),
        sha: item.sha,
        type: item.type === 'tree' ? 'dir' : 'file',
      }));
  }

  let dependencies: Record<string, string> = {};
  let devDependencies: Record<string, string> = {};
  const hasFile = (p: string) => files.some((f) => f.path.toLowerCase() === p.toLowerCase());
  const seoFindings: string[] = [];
  const securityFindings: string[] = [];

  if (hasFile('package.json')) {
    try {
      const pkg = await fetchPublicGitHubFile(owner, repo, branch, 'package.json');
      const parsedPkg = JSON.parse(pkg);
      dependencies = parsedPkg.dependencies || {};
      devDependencies = parsedPkg.devDependencies || {};
    } catch {
      // ignore invalid package.json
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

  if (hasFile('public/robots.txt') || hasFile('robots.txt') || hasFile('app/robots.ts')) {
    seoFindings.push('robots.txt configuration detected.');
  } else {
    seoFindings.push('No robots.txt file found in root or public/.');
  }

  if (hasFile('public/sitemap.xml') || hasFile('sitemap.xml') || hasFile('app/sitemap.ts')) {
    seoFindings.push('XML sitemap generator or static sitemap detected.');
  } else {
    seoFindings.push('No sitemap.xml detected.');
  }

  if (hasFile('index.html') || hasFile('public/index.html') || hasFile('src/app/layout.tsx') || hasFile('app/layout.tsx')) {
    seoFindings.push('HTML entry or layout metadata file identified.');
  }

  if (hasFile('.env')) {
    securityFindings.push('Warning: A committed .env file appears in the repository tree. Rotate credentials and add .env to .gitignore.');
  }
  if (!hasFile('.gitignore')) {
    securityFindings.push('No .gitignore file detected at repository root.');
  }
  if (allDeps.firebase) {
    seoFindings.push('Firebase SDK present — verify firestore.rules before deploying.');
  }

  return {
    owner,
    repo,
    defaultBranch: branch,
    description: meta.description || null,
    stars: Number(meta.stargazers_count || 0),
    language: meta.language || null,
    updatedAt: meta.updated_at || new Date().toISOString(),
    htmlUrl: meta.html_url || `https://github.com/${owner}/${repo}`,
    files,
    truncated,
    dependencies,
    devDependencies,
    detectedFramework,
    seoFindings,
    securityFindings,
  };
}

export async function fetchPublicGitHubFile(
  owner: string,
  repo: string,
  branch: string,
  filePath: string,
): Promise<string> {
  if (!filePath || filePath.includes('..') || filePath.startsWith('/')) {
    throw new Error('Invalid file path.');
  }
  const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
  const res = await fetch(
    `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(branch)}/${encodedPath}`,
    {
      headers: { 'User-Agent': 'CrawlAgent/1.0' },
    },
  );
  if (!res.ok) {
    throw new Error(`Could not fetch ${filePath} (HTTP ${res.status}).`);
  }
  const text = await res.text();
  return text.slice(0, 250_000);
}

export type GitHubEdgeAction =
  | 'status'
  | 'list_repos'
  | 'create_repo'
  | 'update_repo'
  | 'inspect_repo'
  | 'list_collaborators'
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
  | 'list_gists'
  | 'get_gist'
  | 'create_gist'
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
  | 'bootstrap_runner'
  | 'list_workflows'
  | 'trigger_workflow'
  | 'list_workflow_runs'
  | 'get_workflow_run'
  | 'get_workflow_logs'
  | 'cancel_workflow_run'
  | 'rerun_workflow_run';

export interface GitHubEdgeResult<T = Record<string, unknown>> {
  ok: boolean;
  deployed: boolean;
  statusCode: number | null;
  data?: T;
  error?: string;
}

export function getGitHubFunctionUrl(): string {
  return process.env.SUPABASE_GITHUB_FUNCTION_URL?.trim() || PUBLIC_CONFIG.SUPABASE_GITHUB_FUNCTION_URL;
}

/**
 * Calls the deployed Supabase Edge Function `github`, which reads `GITHUB_PAT`
 * strictly from Supabase Secrets. Never sends or logs any GitHub token from Node.
 */
export async function callGitHubEdgeFunction<T = Record<string, unknown>>(
  payload: { action: GitHubEdgeAction } & Record<string, unknown>,
  timeoutMs = 15_000,
): Promise<GitHubEdgeResult<T>> {
  const url = getGitHubFunctionUrl();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    const raw = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      parsed = {};
    }

    if (res.status === 404) {
      return {
        ok: false,
        deployed: false,
        statusCode: 404,
        error: 'Supabase Edge Function "github" is not deployed yet (HTTP 404). Deploy supabase/functions/github/index.ts to use GITHUB_PAT from Supabase Secrets.',
      };
    }

    if (!res.ok || parsed.ok === false) {
      return {
        ok: false,
        deployed: true,
        statusCode: res.status,
        error: typeof parsed.error === 'string' && parsed.error
          ? parsed.error
          : `GitHub Edge Function returned HTTP ${res.status}.`,
      };
    }

    return {
      ok: true,
      deployed: true,
      statusCode: res.status,
      data: parsed as T,
    };
  } catch (err) {
    return {
      ok: false,
      deployed: false,
      statusCode: null,
      error: err instanceof Error ? err.message : 'Could not reach GitHub Edge Function.',
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function inspectGitHubRepoSmart(input: string): Promise<RepoInspection & { authenticated?: boolean; private?: boolean }> {
  const parsed = parseGitHubRepoInput(input);
  if (!parsed) {
    throw new Error('Provide a valid GitHub repository URL or owner/repo.');
  }
  const edge = await callGitHubEdgeFunction<RepoInspection & { authenticated?: boolean; private?: boolean }>({
    action: 'inspect_repo',
    owner: parsed.owner,
    repo: parsed.repo,
  });
  if (edge.ok && edge.data) {
    return edge.data;
  }
  // Honest fallback to unauthenticated public API only when Edge Function is not deployed yet
  if (!edge.deployed) {
    return inspectPublicGitHubRepo(input);
  }
  throw new Error(edge.error || `Could not inspect ${parsed.owner}/${parsed.repo}.`);
}

export async function fetchGitHubFileSmart(
  owner: string,
  repo: string,
  branch: string,
  filePath: string,
): Promise<{ content: string; authenticated: boolean }> {
  const edge = await callGitHubEdgeFunction<{ content?: string }>({
    action: 'read_file',
    owner,
    repo,
    branch,
    path: filePath,
  });
  if (edge.ok && typeof edge.data?.content === 'string') {
    return { content: edge.data.content, authenticated: true };
  }
  if (!edge.deployed) {
    const content = await fetchPublicGitHubFile(owner, repo, branch, filePath);
    return { content, authenticated: false };
  }
  throw new Error(edge.error || `Could not read ${filePath}.`);
}

export interface GitHubGatewayStatus {
  architecture: {
    primaryBackend: 'supabase';
    githubGateway: 'cloudflare-workers';
  };
  cloudflareAccountId: string;
  callbackUrl: string;
  coordinatorUrl: string;
  patFallbackUrl: string;
  gatewayUrlConfigured: boolean;
  sharedSecretConfigured: boolean;
  githubAppConfigured: boolean;
  githubOAuthConfigured: boolean;
}

/**
 * Returns non-secret configuration booleans and public URLs for the
 * Supabase Coordinator + Cloudflare Worker GitHub Gateway architecture.
 */
export function getGitHubGatewayStatus(): GitHubGatewayStatus {
  return {
    architecture: {
      primaryBackend: 'supabase',
      githubGateway: 'cloudflare-workers',
    },
    cloudflareAccountId: CLOUDFLARE_CONFIG.ACCOUNT_ID,
    callbackUrl: CLOUDFLARE_CONFIG.GITHUB_CALLBACK_URL,
    coordinatorUrl:
      process.env.SUPABASE_GITHUB_COORDINATOR_URL?.trim() ||
      PUBLIC_CONFIG.SUPABASE_GITHUB_COORDINATOR_URL,
    patFallbackUrl: getGitHubFunctionUrl(),
    gatewayUrlConfigured: Boolean(
      process.env.GITHUB_GATEWAY_URL?.trim() || CLOUDFLARE_CONFIG.GATEWAY_URL,
    ),
    sharedSecretConfigured: Boolean(process.env.GITHUB_GATEWAY_SHARED_SECRET?.trim()),
    githubAppConfigured: Boolean(
      process.env.GITHUB_APP_ID?.trim() && process.env.GITHUB_PRIVATE_KEY?.trim(),
    ),
    githubOAuthConfigured: Boolean(
      process.env.GITHUB_CLIENT_ID?.trim() && process.env.GITHUB_CLIENT_SECRET?.trim(),
    ),
  };
}

export type GitHubCoordinatorAction =
  | 'status'
  | 'start_oauth'
  | 'complete_oauth'
  | 'list_connections'
  | 'disconnect'
  | 'list_logs'
  | 'list_jobs'
  | 'execute';

/**
 * Calls the Supabase Edge Function `github-coordinator`, which validates the
 * user's Supabase Auth JWT, verifies installation ownership in PostgreSQL, and
 * delegates GitHub API calls over HMAC-signed HTTPS to the Cloudflare Worker.
 */
export async function callGitHubCoordinator<T = Record<string, unknown>>(
  payload: { action: GitHubCoordinatorAction } & Record<string, unknown>,
  userBearerToken?: string,
  timeoutMs = 20_000,
): Promise<GitHubEdgeResult<T>> {
  const url =
    process.env.SUPABASE_GITHUB_COORDINATOR_URL?.trim() ||
    PUBLIC_CONFIG.SUPABASE_GITHUB_COORDINATOR_URL;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (userBearerToken?.trim()) {
      headers.Authorization = `Bearer ${userBearerToken.trim()}`;
    }
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    const raw = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      parsed = {};
    }
    if (res.status === 404) {
      return {
        ok: false,
        deployed: false,
        statusCode: 404,
        error: 'Supabase Edge Function "github-coordinator" is not deployed yet (HTTP 404).',
      };
    }
    if (!res.ok || parsed.ok === false) {
      return {
        ok: false,
        deployed: true,
        statusCode: res.status,
        data: parsed as T,
        error:
          typeof parsed.error === 'string' && parsed.error
            ? parsed.error
            : `GitHub Coordinator returned HTTP ${res.status}.`,
      };
    }
    return {
      ok: true,
      deployed: true,
      statusCode: res.status,
      data: parsed as T,
    };
  } catch (err) {
    return {
      ok: false,
      deployed: false,
      statusCode: null,
      error: err instanceof Error ? err.message : 'Could not reach GitHub Coordinator.',
    };
  } finally {
    clearTimeout(timer);
  }
}


