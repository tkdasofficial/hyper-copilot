// Explicit operation allowlist, approval gates, secret redaction, SSRF guard,
// safe patch validation, and unified diff helpers for the Cloudflare GitHub Gateway.

export const GITHUB_API_ORIGIN = 'https://api.github.com';
export const GITHUB_OAUTH_TOKEN_URL = 'https://github.com/login/oauth/access_token';
export const EXACT_CALLBACK_URL = 'https://hypercopilot.web.app/auth/github/callback';
export const MAX_REQUEST_BYTES = 1_500_000;
export const MAX_FILE_BYTES = 350_000;
export const MAX_BATCH_FILES = 40;

export type GatewayOperation =
  // Installations
  | 'list_installations'
  | 'get_installation'
  | 'list_installation_repos'
  // Repositories
  | 'list_repos'
  | 'get_repo'
  | 'create_repo'
  | 'update_repo'
  | 'rename_repo'
  | 'update_repo_visibility'
  | 'delete_repo'
  // Files, Patches & Diffs
  | 'read_file'
  | 'write_file'
  | 'patch_file'
  | 'delete_file'
  | 'bulk_delete_files'
  | 'rename_file'
  | 'batch_commit'
  // Branches, Commits, Tags & Releases
  | 'list_branches'
  | 'create_branch'
  | 'delete_branch'
  | 'merge_branch'
  | 'list_commits'
  | 'get_commit'
  | 'compare_refs'
  | 'list_tags'
  | 'create_tag'
  | 'list_releases'
  | 'create_release'
  // Pull Requests & Issues
  | 'list_issues'
  | 'create_issue'
  | 'update_issue'
  | 'comment_issue'
  | 'list_pulls'
  | 'create_pull'
  | 'merge_pull'
  // Variables (non-secret repo/env config)
  | 'list_variables'
  | 'upsert_variable'
  | 'delete_variable'
  | 'list_env_variables'
  | 'upsert_env_variable'
  | 'delete_env_variable'
  // Secrets (NEVER reads plaintext values — names/public-key/write/delete only)
  | 'list_secret_names'
  | 'get_actions_public_key'
  | 'upsert_secret'
  | 'delete_secret'
  | 'list_env_secret_names'
  | 'get_env_public_key'
  | 'upsert_env_secret'
  | 'delete_env_secret'
  // Environments & Deployments
  | 'list_environments'
  | 'list_deployments'
  | 'trigger_production_deployment'
  // GitHub Actions & Builds
  | 'list_workflows'
  | 'trigger_workflow'
  | 'list_workflow_runs'
  | 'get_workflow_run'
  | 'get_workflow_logs'
  | 'list_workflow_artifacts'
  | 'cancel_workflow_run'
  | 'rerun_workflow_run'
  // GitHub Pages
  | 'get_pages'
  | 'enable_pages'
  | 'update_pages'
  | 'deploy_pages'
  | 'list_pages_builds'
  // Packages (read-only metadata)
  | 'list_packages';

export const ALLOWED_OPERATIONS = new Set<GatewayOperation>([
  'list_installations',
  'get_installation',
  'list_installation_repos',
  'list_repos',
  'get_repo',
  'create_repo',
  'update_repo',
  'rename_repo',
  'update_repo_visibility',
  'delete_repo',
  'read_file',
  'write_file',
  'patch_file',
  'delete_file',
  'bulk_delete_files',
  'rename_file',
  'batch_commit',
  'list_branches',
  'create_branch',
  'delete_branch',
  'merge_branch',
  'list_commits',
  'get_commit',
  'compare_refs',
  'list_tags',
  'create_tag',
  'list_releases',
  'create_release',
  'list_issues',
  'create_issue',
  'update_issue',
  'comment_issue',
  'list_pulls',
  'create_pull',
  'merge_pull',
  'list_variables',
  'upsert_variable',
  'delete_variable',
  'list_env_variables',
  'upsert_env_variable',
  'delete_env_variable',
  'list_secret_names',
  'get_actions_public_key',
  'upsert_secret',
  'delete_secret',
  'list_env_secret_names',
  'get_env_public_key',
  'upsert_env_secret',
  'delete_env_secret',
  'list_environments',
  'list_deployments',
  'trigger_production_deployment',
  'list_workflows',
  'trigger_workflow',
  'list_workflow_runs',
  'get_workflow_run',
  'get_workflow_logs',
  'list_workflow_artifacts',
  'cancel_workflow_run',
  'rerun_workflow_run',
  'get_pages',
  'enable_pages',
  'update_pages',
  'deploy_pages',
  'list_pages_builds',
  'list_packages',
]);

export type RiskLevel = 'normal' | 'sensitive' | 'destructive';

const DESTRUCTIVE_OPERATIONS = new Set<GatewayOperation>([
  'delete_repo',
  'delete_branch',
  'delete_secret',
  'delete_env_secret',
  'bulk_delete_files',
]);

const SENSITIVE_APPROVAL_OPERATIONS = new Set<GatewayOperation>([
  'upsert_secret',
  'upsert_env_secret',
  'update_repo_visibility',
  'trigger_production_deployment',
  'deploy_pages',
]);

export function getOperationRisk(operation: GatewayOperation): {
  riskLevel: RiskLevel;
  approvalRequired: boolean;
} {
  if (DESTRUCTIVE_OPERATIONS.has(operation)) {
    return { riskLevel: 'destructive', approvalRequired: true };
  }
  if (SENSITIVE_APPROVAL_OPERATIONS.has(operation)) {
    return { riskLevel: 'sensitive', approvalRequired: true };
  }
  return { riskLevel: 'normal', approvalRequired: false };
}

export function isAllowedOperation(op: string): op is GatewayOperation {
  return ALLOWED_OPERATIONS.has(op as GatewayOperation);
}

const OWNER_REPO_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,160}$/;
const SECRET_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export function validateOwnerRepo(owner?: unknown, repo?: unknown): { owner: string; repo: string } | null {
  const o = String(owner ?? '').trim();
  const r = String(repo ?? '').trim().replace(/\.git$/, '');
  if (!OWNER_REPO_RE.test(o) || !OWNER_REPO_RE.test(r)) return null;
  if (o === '.' || o === '..' || r === '.' || r === '..') return null;
  return { owner: o, repo: r };
}

export function validateBranch(raw?: unknown): string | null {
  const b = String(raw ?? '').trim();
  if (!b || !BRANCH_RE.test(b) || b.includes('..') || b.startsWith('/') || b.endsWith('/')) return null;
  return b;
}

export function validateVarOrSecretName(raw?: unknown): string | null {
  const name = String(raw ?? '').trim();
  if (!SECRET_VAR_NAME_RE.test(name) || name.toUpperCase().startsWith('GITHUB_')) {
    return null;
  }
  return name;
}

export function sanitizeRepoPath(raw?: unknown): string | null {
  const p = String(raw ?? '').trim().replace(/\\/g, '/');
  if (!p || p.includes('\0') || p.startsWith('/') || /^[a-zA-Z]:/.test(p)) return null;
  const parts = p.split('/').filter((s) => s.length > 0);
  if (parts.length === 0) return null;
  for (const seg of parts) {
    if (seg === '.' || seg === '..') return null;
  }
  return parts.join('/');
}

export function isSecretFilePath(filePath: string): boolean {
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

export function redactSecrets(text: string): string {
  const rules: RegExp[] = [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    /\bcfk_[A-Za-z0-9_]{16,}\b/g,
    /\bsbp_[A-Za-z0-9]{20,}\b/g,
    /\bAIza[0-9A-Za-z\-_]{35}\b/g,
    /\bsk-[A-Za-z0-9\-_]{20,}\b/g,
    /\bAKIA[0-9A-Z]{16}\b/g,
  ];
  let out = text;
  for (const rx of rules) {
    out = out.replace(rx, '[REDACTED_SECRET]');
  }
  return out;
}

export function assertGitHubApiUrl(path: string): string {
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) {
    throw new Error('Blocked invalid GitHub API path.');
  }
  const url = new URL(`${GITHUB_API_ORIGIN}${path}`);
  if (url.origin !== GITHUB_API_ORIGIN) {
    throw new Error('Blocked non-GitHub API destination.');
  }
  return url.toString();
}

export function isAllowedLogRedirectHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === 'pipelines.actions.githubusercontent.com' ||
    h.endsWith('.actions.githubusercontent.com') ||
    h === 'codeload.github.com' ||
    h === 'objects.githubusercontent.com' ||
    h.endsWith('.blob.core.windows.net')
  );
}

export interface PatchValidationResult {
  ok: true;
  updatedContent: string;
  diff: string;
  replacements: number;
}

export function validateAndApplyPatch(params: {
  filePath: string;
  currentContent: string;
  search: string;
  replace: string;
  expectedOccurrences?: number;
}): PatchValidationResult | { ok: false; error: string } {
  const { filePath, currentContent, search, replace, expectedOccurrences = 1 } = params;
  if (!search) {
    return { ok: false, error: 'Patch search text cannot be empty.' };
  }
  let count = 0;
  let pos = 0;
  while (true) {
    const found = currentContent.indexOf(search, pos);
    if (found === -1) break;
    count += 1;
    pos = found + search.length;
  }
  if (count === 0) {
    return { ok: false, error: `Patch target not found in ${filePath}. Read the latest file first.` };
  }
  if (expectedOccurrences > 0 && count !== expectedOccurrences) {
    return {
      ok: false,
      error: `Expected ${expectedOccurrences} match(es) in ${filePath}, found ${count}. Aborting patch to prevent blind overwrite.`,
    };
  }
  const updatedContent = currentContent.split(search).join(replace);
  const diff = buildSimpleUnifiedDiff(filePath, currentContent, updatedContent);
  return { ok: true, updatedContent, diff, replacements: count };
}

export function buildSimpleUnifiedDiff(filePath: string, before: string, after: string): string {
  const a = before.split('\n');
  const b = after.split('\n');
  const lines: string[] = [`--- a/${filePath}`, `+++ b/${filePath}`];
  const max = Math.max(a.length, b.length);
  let changes = 0;
  for (let i = 0; i < max; i++) {
    if (a[i] === b[i]) continue;
    lines.push(`@@ -${i + 1} +${i + 1} @@`);
    if (i < a.length) lines.push(`-${a[i]}`);
    if (i < b.length) lines.push(`+${b[i]}`);
    changes += 1;
    if (changes >= 60) {
      lines.push('... (diff truncated)');
      break;
    }
  }
  return redactSecrets(lines.join('\n'));
}

// Bounded in-memory per-key rate limiter (sliding 60s window)
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

export function checkRateLimit(key: string, maxPerMin = 120, now = Date.now()): boolean {
  if (rateBuckets.size > 5000) {
    for (const [k, v] of rateBuckets.entries()) {
      if (v.resetAt <= now) rateBuckets.delete(k);
    }
  }
  const entry = rateBuckets.get(key);
  if (!entry || entry.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (entry.count >= maxPerMin) return false;
  entry.count += 1;
  return true;
}
