// Hyper Copilot — Cloudflare Worker Exclusive GitHub Integration Gateway
// Scope: GitHub API, GitHub App Auth, OAuth code exchange, Actions, Pages,
//        Variables/Secrets (write/delete/list-names only), and Webhooks.
// Supabase remains the primary application backend & source of truth.

import {
  clearCachedInstallationToken,
  generateGitHubAppJwt,
  getCachedInstallationToken,
  hmacSha256Hex,
  setCachedInstallationToken,
  verifyServiceSignature,
  verifyWebhookSignature,
} from './auth.ts';
import {
  assertGitHubApiUrl,
  checkRateLimit,
  EXACT_CALLBACK_URL,
  GITHUB_OAUTH_TOKEN_URL,
  getOperationRisk,
  isAllowedLogRedirectHost,
  isAllowedOperation,
  isSecretFilePath,
  MAX_BATCH_FILES,
  MAX_FILE_BYTES,
  MAX_REQUEST_BYTES,
  redactSecrets,
  sanitizeRepoPath,
  validateAndApplyPatch,
  validateBranch,
  validateOwnerRepo,
  validateVarOrSecretName,
  type GatewayOperation,
} from './policy.ts';

export interface Env {
  GITHUB_APP_ID?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GITHUB_PRIVATE_KEY?: string;
  GITHUB_GATEWAY_SHARED_SECRET?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  SUPABASE_GATEWAY_SYNC_URL?: string;
  APP_CALLBACK_URL?: string;
}

interface ExecutePayload {
  userId: string;
  installationId?: number;
  operation: GatewayOperation;
  approvalConfirmed?: boolean;
  approvalId?: string;
  params?: Record<string, unknown>;
}

const RESPONSE_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: RESPONSE_HEADERS });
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
  const binary = atob(b64.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function encodeSegments(filePath: string): string {
  return filePath.split('/').map(encodeURIComponent).join('/');
}

async function githubRequest(
  token: string,
  apiPath: string,
  init?: RequestInit,
  timeoutMs = 15_000,
): Promise<{ ok: boolean; status: number; headers: Headers; data: unknown; error?: string }> {
  const targetUrl = assertGitHubApiUrl(apiPath);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(targetUrl, {
      ...init,
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'HyperCopilot-CloudflareGateway/1.0',
        Authorization: `Bearer ${token}`,
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers || {}),
      },
      signal: ctrl.signal,
    });
    if (res.status === 204) {
      return { ok: true, status: 204, headers: res.headers, data: null };
    }
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: redactSecrets(text.slice(0, 2000)) };
    }
    if (!res.ok) {
      const msg =
        data && typeof data === 'object' && 'message' in data
          ? String((data as { message?: unknown }).message)
          : `GitHub API returned HTTP ${res.status}.`;
      return { ok: false, status: res.status, headers: res.headers, data, error: redactSecrets(msg) };
    }
    return { ok: true, status: res.status, headers: res.headers, data };
  } catch (err) {
    return {
      ok: false,
      status: 500,
      headers: new Headers(),
      data: null,
      error: redactSecrets(err instanceof Error ? err.message : 'GitHub request failed.'),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function getInstallationToken(env: Env, installationId: number): Promise<string> {
  const cached = getCachedInstallationToken(installationId);
  if (cached) return cached;

  if (!env.GITHUB_APP_ID || !env.GITHUB_PRIVATE_KEY) {
    throw new Error('GITHUB_APP_ID and GITHUB_PRIVATE_KEY Worker secrets are required.');
  }
  const jwt = await generateGitHubAppJwt(env.GITHUB_APP_ID, env.GITHUB_PRIVATE_KEY);
  const res = await githubRequest(jwt, `/app/installations/${installationId}/access_tokens`, {
    method: 'POST',
  });
  if (!res.ok || !res.data || typeof res.data !== 'object') {
    clearCachedInstallationToken(installationId);
    throw new Error(res.error || 'Could not generate GitHub installation access token.');
  }
  const tokenData = res.data as { token?: string; expires_at?: string };
  if (!tokenData.token || !tokenData.expires_at) {
    throw new Error('GitHub installation token response was incomplete.');
  }
  setCachedInstallationToken(installationId, tokenData.token, tokenData.expires_at);
  return tokenData.token;
}

async function handleOAuthExchange(env: Env, rawBody: string): Promise<Response> {
  let payload: { userId?: string; code?: string; redirectUri?: string };
  try {
    payload = JSON.parse(rawBody) as typeof payload;
  } catch {
    return json({ ok: false, error: 'Invalid JSON body.' }, 400);
  }

  const userId = String(payload.userId || '').trim();
  const code = String(payload.code || '').trim();
  const expectedCallback = env.APP_CALLBACK_URL?.trim() || EXACT_CALLBACK_URL;
  const redirectUri = String(payload.redirectUri || expectedCallback).trim();

  if (!userId || !code) {
    return json({ ok: false, error: 'Validated userId and authorization code are required.' }, 400);
  }
  if (redirectUri !== expectedCallback) {
    return json({ ok: false, error: 'Callback URL does not match configured redirect URI.' }, 400);
  }
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
    return json({ ok: false, error: 'GitHub OAuth Worker secrets are not configured.' }, 500);
  }

  // Exchange authorization code server-side; NEVER return the raw user token to callers/UI.
  const tokenRes = await fetch(GITHUB_OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'HyperCopilot-CloudflareGateway/1.0',
    },
    body: new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: expectedCallback,
    }),
  });
  const tokenData = (await tokenRes.json().catch(() => ({}))) as {
    access_token?: string;
    scope?: string;
    error?: string;
    error_description?: string;
  };
  if (!tokenRes.ok || !tokenData.access_token) {
    return json(
      { ok: false, error: redactSecrets(tokenData.error_description || tokenData.error || 'OAuth code exchange failed.') },
      400,
    );
  }

  // Fetch verified GitHub identity
  const me = await githubRequest(tokenData.access_token, '/user');
  if (!me.ok || !me.data || typeof me.data !== 'object') {
    return json({ ok: false, error: 'Failed to verify GitHub identity.' }, 400);
  }
  const ghUser = me.data as { id?: number; login?: string; avatar_url?: string };
  if (!ghUser.id || !ghUser.login) {
    return json({ ok: false, error: 'GitHub user profile was incomplete.' }, 400);
  }

  // Discover GitHub App installations accessible to this user
  const instRes = await githubRequest(tokenData.access_token, '/user/installations?per_page=100');
  const rawInstallations =
    instRes.ok && instRes.data && typeof instRes.data === 'object'
      ? ((instRes.data as { installations?: Array<Record<string, unknown>> }).installations ?? [])
      : [];

  const installations = rawInstallations
    .filter((i) => !env.GITHUB_APP_ID || String(i.app_id) === String(env.GITHUB_APP_ID))
    .map((i) => {
      const account = (i.account ?? {}) as { id?: number; login?: string; type?: string };
      return {
        installationId: Number(i.id),
        accountId: Number(account.id || 0),
        accountLogin: String(account.login || ''),
        accountType: account.type === 'Organization' ? 'Organization' : 'User',
        repositorySelection: i.repository_selection === 'all' ? 'all' : 'selected',
        permissions: (i.permissions ?? {}) as Record<string, string>,
        events: Array.isArray(i.events) ? i.events.map(String) : [],
        suspendedAt: i.suspended_at ? String(i.suspended_at) : null,
      };
    });

  return json({
    ok: true,
    userId,
    githubUser: {
      id: ghUser.id,
      login: ghUser.login,
      avatarUrl: ghUser.avatar_url ?? null,
    },
    scopes: tokenData.scope ? tokenData.scope.split(',').map((s) => s.trim()).filter(Boolean) : [],
    installations,
    needsInstallation: installations.length === 0,
  });
}

async function handleExecute(env: Env, rawBody: string): Promise<Response> {
  let payload: ExecutePayload;
  try {
    payload = JSON.parse(rawBody) as ExecutePayload;
  } catch {
    return json({ ok: false, error: 'Invalid JSON body.' }, 400);
  }

  if (!payload.userId || typeof payload.userId !== 'string') {
    return json({ ok: false, error: 'Validated userId is required.' }, 400);
  }
  if (!isAllowedOperation(String(payload.operation || ''))) {
    return json({ ok: false, error: 'Operation is not in the explicit GitHub allowlist.' }, 403);
  }
  if (!checkRateLimit(`gh:${payload.userId}`, 120)) {
    return json({ ok: false, error: 'Rate limit exceeded. Retry in a minute.' }, 429);
  }

  const { riskLevel, approvalRequired } = getOperationRisk(payload.operation);
  if (approvalRequired && (!payload.approvalConfirmed || !payload.approvalId)) {
    return json(
      {
        ok: false,
        error: 'Explicit approval is required for this sensitive or destructive operation.',
        approvalRequired: true,
        riskLevel,
        operation: payload.operation,
      },
      409,
    );
  }

  const p = payload.params ?? {};
  const op = payload.operation;

  // App-level installation discovery (uses App JWT, no installationId required)
  if (op === 'list_installations' || op === 'get_installation') {
    if (!env.GITHUB_APP_ID || !env.GITHUB_PRIVATE_KEY) {
      return json({ ok: false, error: 'GitHub App credentials are not configured.' }, 500);
    }
    const jwt = await generateGitHubAppJwt(env.GITHUB_APP_ID, env.GITHUB_PRIVATE_KEY);
    if (op === 'list_installations') {
      const res = await githubRequest(jwt, '/app/installations?per_page=100');
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    const id = Number(payload.installationId);
    if (!Number.isInteger(id) || id < 1) return json({ ok: false, error: 'Valid installationId required.' }, 400);
    const res = await githubRequest(jwt, `/app/installations/${id}`);
    return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
  }

  const installationId = Number(payload.installationId);
  if (!Number.isInteger(installationId) || installationId < 1) {
    return json({ ok: false, error: 'Valid installationId is required.' }, 400);
  }

  let token: string;
  try {
    token = await getInstallationToken(env, installationId);
  } catch (err) {
    return json({ ok: false, error: redactSecrets(err instanceof Error ? err.message : 'Auth error') }, 500);
  }

  // Installation-wide repository listing
  if (op === 'list_installation_repos' || op === 'list_repos') {
    const res = await githubRequest(token, '/installation/repositories?per_page=100');
    return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
  }

  if (op === 'create_repo') {
    const name = String(p.name || '').trim();
    if (!name || !/^[A-Za-z0-9_.-]{1,100}$/.test(name)) {
      return json({ ok: false, error: 'Valid repository name required.' }, 400);
    }
    const org = typeof p.org === 'string' && p.org.trim() ? p.org.trim() : null;
    const apiPath = org ? `/orgs/${encodeURIComponent(org)}/repos` : '/user/repos';
    const res = await githubRequest(token, apiPath, {
      method: 'POST',
      body: JSON.stringify({
        name,
        description: typeof p.description === 'string' ? p.description : undefined,
        private: Boolean(p.private ?? true),
        auto_init: Boolean(p.autoInit ?? true),
      }),
    });
    return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
  }

  if (op === 'list_packages') {
    const org = typeof p.org === 'string' ? p.org.trim() : '';
    const pkgType = String(p.packageType || 'npm').trim();
    const apiPath = org
      ? `/orgs/${encodeURIComponent(org)}/packages?package_type=${encodeURIComponent(pkgType)}`
      : `/user/packages?package_type=${encodeURIComponent(pkgType)}`;
    const res = await githubRequest(token, apiPath);
    return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
  }

  // All remaining operations require validated owner/repo
  const repoRef = validateOwnerRepo(p.owner, p.repo);
  if (!repoRef) {
    return json({ ok: false, error: 'Valid owner and repo are required.' }, 400);
  }
  const base = `/repos/${encodeURIComponent(repoRef.owner)}/${encodeURIComponent(repoRef.repo)}`;

  switch (op) {
    case 'get_repo': {
      const res = await githubRequest(token, base);
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'update_repo':
    case 'rename_repo':
    case 'update_repo_visibility': {
      const body: Record<string, unknown> = {};
      if (op === 'rename_repo' && typeof p.name === 'string') body.name = p.name.trim();
      if (typeof p.description === 'string') body.description = p.description;
      if (typeof p.homepage === 'string') body.homepage = p.homepage;
      if (op === 'update_repo_visibility' && typeof p.private === 'boolean') body.private = p.private;
      const res = await githubRequest(token, base, { method: 'PATCH', body: JSON.stringify(body) });
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'delete_repo': {
      const res = await githubRequest(token, base, { method: 'DELETE' });
      return json({ ok: res.ok, operation: op, approvalId: payload.approvalId, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'read_file': {
      const fp = sanitizeRepoPath(p.path);
      if (!fp || isSecretFilePath(fp)) return json({ ok: false, error: 'Path is invalid or blocked.' }, 400);
      const branch = validateBranch(p.branch || 'main') || 'main';
      const res = await githubRequest(token, `${base}/contents/${encodeSegments(fp)}?ref=${encodeURIComponent(branch)}`);
      if (!res.ok) return json({ ok: false, operation: op, error: res.error }, res.status);
      const data = res.data as { content?: string; sha?: string; size?: number; path?: string };
      const content = typeof data.content === 'string' ? redactSecrets(decodeBase64ToUtf8(data.content)) : '';
      return json({ ok: true, operation: op, path: data.path || fp, sha: data.sha, size: data.size, content });
    }
    case 'write_file': {
      const fp = sanitizeRepoPath(p.path);
      if (!fp || isSecretFilePath(fp)) return json({ ok: false, error: 'Path is invalid or blocked.' }, 400);
      const content = String(p.content ?? '');
      if (new TextEncoder().encode(content).byteLength > MAX_FILE_BYTES) {
        return json({ ok: false, error: 'File exceeds 350 KB limit.' }, 413);
      }
      const branch = validateBranch(p.branch || 'main') || 'main';
      const message = String(p.message || `chore: update ${fp}`).slice(0, 200);
      const body: Record<string, unknown> = {
        message,
        content: encodeUtf8ToBase64(content),
        branch,
      };
      if (typeof p.sha === 'string' && p.sha.trim()) body.sha = p.sha.trim();
      const res = await githubRequest(token, `${base}/contents/${encodeSegments(fp)}`, {
        method: 'PUT',
        body: JSON.stringify(body),
      });
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'patch_file': {
      const fp = sanitizeRepoPath(p.path);
      if (!fp || isSecretFilePath(fp)) return json({ ok: false, error: 'Path is invalid or blocked.' }, 400);
      const branch = validateBranch(p.branch || 'main') || 'main';
      // Mandatory read -> validate -> diff -> commit sequence
      const cur = await githubRequest(token, `${base}/contents/${encodeSegments(fp)}?ref=${encodeURIComponent(branch)}`);
      if (!cur.ok) return json({ ok: false, operation: op, error: cur.error }, cur.status);
      const curData = cur.data as { content?: string; sha?: string };
      if (!curData.sha || typeof curData.content !== 'string') {
        return json({ ok: false, error: 'Current file content or SHA unavailable.' }, 400);
      }
      const currentContent = decodeBase64ToUtf8(curData.content);
      const patched = validateAndApplyPatch({
        filePath: fp,
        currentContent,
        search: String(p.search ?? ''),
        replace: String(p.replace ?? ''),
        expectedOccurrences: typeof p.expectedOccurrences === 'number' ? p.expectedOccurrences : 1,
      });
      if (!patched.ok) {
        return json({ ok: false, operation: op, error: patched.error }, 409);
      }
      const commit = await githubRequest(token, `${base}/contents/${encodeSegments(fp)}`, {
        method: 'PUT',
        body: JSON.stringify({
          message: String(p.message || `fix: patch ${fp}`).slice(0, 200),
          content: encodeUtf8ToBase64(patched.updatedContent),
          sha: curData.sha,
          branch,
        }),
      });
      return json(
        {
          ok: commit.ok,
          operation: op,
          path: fp,
          replacements: patched.replacements,
          diff: patched.diff,
          data: commit.data,
          error: commit.error,
        },
        commit.ok ? 200 : commit.status,
      );
    }
    case 'delete_file': {
      const fp = sanitizeRepoPath(p.path);
      if (!fp || isSecretFilePath(fp)) return json({ ok: false, error: 'Path is invalid or blocked.' }, 400);
      const sha = String(p.sha || '').trim();
      const branch = validateBranch(p.branch || 'main') || 'main';
      if (!sha) return json({ ok: false, error: 'Current file sha is required to delete safely.' }, 400);
      const res = await githubRequest(token, `${base}/contents/${encodeSegments(fp)}`, {
        method: 'DELETE',
        body: JSON.stringify({ message: String(p.message || `chore: delete ${fp}`).slice(0, 200), sha, branch }),
      });
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'bulk_delete_files': {
      const paths = Array.isArray(p.paths) ? p.paths.slice(0, MAX_BATCH_FILES) : [];
      if (paths.length === 0) return json({ ok: false, error: 'Provide paths array.' }, 400);
      const branch = validateBranch(p.branch || 'main') || 'main';
      const results: Array<{ path: string; ok: boolean; error?: string }> = [];
      for (const raw of paths) {
        const fp = sanitizeRepoPath(raw);
        if (!fp || isSecretFilePath(fp)) {
          results.push({ path: String(raw), ok: false, error: 'Blocked path.' });
          continue;
        }
        const cur = await githubRequest(token, `${base}/contents/${encodeSegments(fp)}?ref=${encodeURIComponent(branch)}`);
        const sha = cur.ok ? (cur.data as { sha?: string })?.sha : undefined;
        if (!sha) {
          results.push({ path: fp, ok: false, error: cur.error || 'File not found.' });
          continue;
        }
        const del = await githubRequest(token, `${base}/contents/${encodeSegments(fp)}`, {
          method: 'DELETE',
          body: JSON.stringify({ message: `chore: delete ${fp}`, sha, branch }),
        });
        results.push({ path: fp, ok: del.ok, error: del.error });
      }
      return json({ ok: results.every((r) => r.ok), operation: op, approvalId: payload.approvalId, results });
    }
    case 'rename_file': {
      const from = sanitizeRepoPath(p.fromPath);
      const to = sanitizeRepoPath(p.toPath);
      if (!from || !to || isSecretFilePath(from) || isSecretFilePath(to)) {
        return json({ ok: false, error: 'Invalid or blocked rename path.' }, 400);
      }
      const branch = validateBranch(p.branch || 'main') || 'main';
      const cur = await githubRequest(token, `${base}/contents/${encodeSegments(from)}?ref=${encodeURIComponent(branch)}`);
      if (!cur.ok) return json({ ok: false, operation: op, error: cur.error }, cur.status);
      const curData = cur.data as { content?: string; sha?: string };
      if (!curData.sha || typeof curData.content !== 'string') {
        return json({ ok: false, error: 'Source file content unavailable.' }, 400);
      }
      const writeNew = await githubRequest(token, `${base}/contents/${encodeSegments(to)}`, {
        method: 'PUT',
        body: JSON.stringify({
          message: String(p.message || `refactor: move ${from} to ${to}`).slice(0, 200),
          content: curData.content.replace(/\s+/g, ''),
          branch,
        }),
      });
      if (!writeNew.ok) return json({ ok: false, operation: op, error: writeNew.error }, writeNew.status);
      const delOld = await githubRequest(token, `${base}/contents/${encodeSegments(from)}`, {
        method: 'DELETE',
        body: JSON.stringify({ message: `refactor: remove ${from} after move`, sha: curData.sha, branch }),
      });
      return json({ ok: delOld.ok, operation: op, from, to, error: delOld.error }, delOld.ok ? 200 : delOld.status);
    }
    case 'batch_commit': {
      const files = Array.isArray(p.files) ? (p.files as Array<{ path?: string; content?: string }>) : [];
      if (files.length === 0 || files.length > MAX_BATCH_FILES) {
        return json({ ok: false, error: `Provide 1-${MAX_BATCH_FILES} files.` }, 400);
      }
      const branch = validateBranch(p.branch || 'main') || 'main';
      const validated: Array<{ path: string; content: string }> = [];
      for (const f of files) {
        const fp = sanitizeRepoPath(f.path);
        if (!fp || isSecretFilePath(fp)) return json({ ok: false, error: `Blocked path: ${String(f.path)}` }, 400);
        validated.push({ path: fp, content: String(f.content ?? '') });
      }
      const refRes = await githubRequest(token, `${base}/git/ref/heads/${encodeURIComponent(branch)}`);
      if (!refRes.ok) return json({ ok: false, operation: op, error: refRes.error }, refRes.status);
      const parentSha = (refRes.data as { object: { sha: string } }).object.sha;
      const commitRes = await githubRequest(token, `${base}/git/commits/${parentSha}`);
      if (!commitRes.ok) return json({ ok: false, operation: op, error: commitRes.error }, commitRes.status);
      const baseTreeSha = (commitRes.data as { tree: { sha: string } }).tree.sha;
      const treeRes = await githubRequest(token, `${base}/git/trees`, {
        method: 'POST',
        body: JSON.stringify({
          base_tree: baseTreeSha,
          tree: validated.map((f) => ({ path: f.path, mode: '100644', type: 'blob', content: f.content })),
        }),
      });
      if (!treeRes.ok) return json({ ok: false, operation: op, error: treeRes.error }, treeRes.status);
      const newCommit = await githubRequest(token, `${base}/git/commits`, {
        method: 'POST',
        body: JSON.stringify({
          message: String(p.message || 'feat: atomic batch commit').slice(0, 200),
          tree: (treeRes.data as { sha: string }).sha,
          parents: [parentSha],
        }),
      });
      if (!newCommit.ok) return json({ ok: false, operation: op, error: newCommit.error }, newCommit.status);
      const newSha = (newCommit.data as { sha: string }).sha;
      const updRef = await githubRequest(token, `${base}/git/refs/heads/${encodeURIComponent(branch)}`, {
        method: 'PATCH',
        body: JSON.stringify({ sha: newSha, force: false }),
      });
      return json(
        { ok: updRef.ok, operation: op, branch, commitSha: newSha, fileCount: validated.length, error: updRef.error },
        updRef.ok ? 200 : updRef.status,
      );
    }
    case 'list_branches': {
      const res = await githubRequest(token, `${base}/branches?per_page=100`);
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'create_branch': {
      const newBranch = validateBranch(p.newBranch);
      const baseBranch = validateBranch(p.baseBranch || 'main') || 'main';
      if (!newBranch) return json({ ok: false, error: 'Valid newBranch required.' }, 400);
      const refRes = await githubRequest(token, `${base}/git/ref/heads/${encodeURIComponent(baseBranch)}`);
      if (!refRes.ok) return json({ ok: false, operation: op, error: refRes.error }, refRes.status);
      const sha = (refRes.data as { object: { sha: string } }).object.sha;
      const res = await githubRequest(token, `${base}/git/refs`, {
        method: 'POST',
        body: JSON.stringify({ ref: `refs/heads/${newBranch}`, sha }),
      });
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'delete_branch': {
      const branch = validateBranch(p.branch);
      if (!branch) return json({ ok: false, error: 'Valid branch required.' }, 400);
      const res = await githubRequest(token, `${base}/git/refs/heads/${encodeURIComponent(branch)}`, {
        method: 'DELETE',
      });
      return json({ ok: res.ok, operation: op, approvalId: payload.approvalId, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'merge_branch': {
      const baseB = validateBranch(p.base);
      const headB = validateBranch(p.head);
      if (!baseB || !headB) return json({ ok: false, error: 'Valid base and head branches required.' }, 400);
      const res = await githubRequest(token, `${base}/merges`, {
        method: 'POST',
        body: JSON.stringify({ base: baseB, head: headB, commit_message: typeof p.message === 'string' ? p.message : undefined }),
      });
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'list_commits': {
      const branch = validateBranch(p.branch || 'main') || 'main';
      const res = await githubRequest(token, `${base}/commits?sha=${encodeURIComponent(branch)}&per_page=30`);
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'get_commit': {
      const sha = String(p.sha || '').trim();
      if (!sha) return json({ ok: false, error: 'Commit sha required.' }, 400);
      const res = await githubRequest(token, `${base}/commits/${encodeURIComponent(sha)}`);
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'compare_refs': {
      const baseRef = String(p.baseRef || '').trim();
      const headRef = String(p.headRef || '').trim();
      if (!baseRef || !headRef) return json({ ok: false, error: 'baseRef and headRef required.' }, 400);
      const res = await githubRequest(token, `${base}/compare/${encodeURIComponent(baseRef)}...${encodeURIComponent(headRef)}`);
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'list_tags': {
      const res = await githubRequest(token, `${base}/tags?per_page=50`);
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'create_tag': {
      const tag = String(p.tag || '').trim();
      const sha = String(p.sha || '').trim();
      if (!tag || !sha) return json({ ok: false, error: 'tag and sha required.' }, 400);
      const res = await githubRequest(token, `${base}/git/refs`, {
        method: 'POST',
        body: JSON.stringify({ ref: `refs/tags/${tag}`, sha }),
      });
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'list_releases': {
      const res = await githubRequest(token, `${base}/releases?per_page=30`);
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'create_release': {
      const tagName = String(p.tagName || '').trim();
      if (!tagName) return json({ ok: false, error: 'tagName required.' }, 400);
      const res = await githubRequest(token, `${base}/releases`, {
        method: 'POST',
        body: JSON.stringify({
          tag_name: tagName,
          name: String(p.title || tagName),
          body: String(p.body || ''),
          draft: Boolean(p.draft ?? false),
          prerelease: Boolean(p.prerelease ?? false),
        }),
      });
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'list_issues': {
      const res = await githubRequest(token, `${base}/issues?state=${encodeURIComponent(String(p.state || 'open'))}&per_page=30`);
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'create_issue': {
      const title = String(p.title || '').trim();
      if (!title) return json({ ok: false, error: 'title required.' }, 400);
      const res = await githubRequest(token, `${base}/issues`, {
        method: 'POST',
        body: JSON.stringify({ title, body: String(p.body || ''), labels: Array.isArray(p.labels) ? p.labels : undefined }),
      });
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'update_issue': {
      const num = Number(p.issueNumber);
      if (!Number.isInteger(num) || num < 1) return json({ ok: false, error: 'Valid issueNumber required.' }, 400);
      const res = await githubRequest(token, `${base}/issues/${num}`, {
        method: 'PATCH',
        body: JSON.stringify({ title: p.title, body: p.body, state: p.state }),
      });
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'comment_issue': {
      const num = Number(p.issueNumber);
      const bodyText = String(p.body || '').trim();
      if (!Number.isInteger(num) || num < 1 || !bodyText) return json({ ok: false, error: 'issueNumber and body required.' }, 400);
      const res = await githubRequest(token, `${base}/issues/${num}/comments`, {
        method: 'POST',
        body: JSON.stringify({ body: bodyText }),
      });
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'list_pulls': {
      const res = await githubRequest(token, `${base}/pulls?state=${encodeURIComponent(String(p.state || 'open'))}&per_page=30`);
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'create_pull': {
      const title = String(p.title || '').trim();
      const head = validateBranch(p.head);
      const baseB = validateBranch(p.base || 'main');
      if (!title || !head || !baseB) return json({ ok: false, error: 'title, head, and base required.' }, 400);
      const res = await githubRequest(token, `${base}/pulls`, {
        method: 'POST',
        body: JSON.stringify({ title, head, base: baseB, body: String(p.body || '') }),
      });
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'merge_pull': {
      const num = Number(p.pullNumber);
      if (!Number.isInteger(num) || num < 1) return json({ ok: false, error: 'Valid pullNumber required.' }, 400);
      const res = await githubRequest(token, `${base}/pulls/${num}/merge`, {
        method: 'PUT',
        body: JSON.stringify({ merge_method: String(p.mergeMethod || 'squash') }),
      });
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'list_variables': {
      const res = await githubRequest(token, `${base}/actions/variables?per_page=100`);
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'upsert_variable': {
      const name = validateVarOrSecretName(p.name);
      if (!name) return json({ ok: false, error: 'Invalid variable name.' }, 400);
      const value = String(p.value ?? '');
      const patch = await githubRequest(token, `${base}/actions/variables/${encodeURIComponent(name)}`, {
        method: 'PATCH',
        body: JSON.stringify({ name, value }),
      });
      if (patch.status === 404) {
        const created = await githubRequest(token, `${base}/actions/variables`, {
          method: 'POST',
          body: JSON.stringify({ name, value }),
        });
        return json({ ok: created.ok, operation: op, name, created: true, error: created.error }, created.ok ? 200 : created.status);
      }
      return json({ ok: patch.ok, operation: op, name, updated: true, error: patch.error }, patch.ok ? 200 : patch.status);
    }
    case 'delete_variable': {
      const name = validateVarOrSecretName(p.name);
      if (!name) return json({ ok: false, error: 'Invalid variable name.' }, 400);
      const res = await githubRequest(token, `${base}/actions/variables/${encodeURIComponent(name)}`, { method: 'DELETE' });
      return json({ ok: res.ok, operation: op, name, deleted: res.ok, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'list_env_variables': {
      const envName = String(p.environment || '').trim();
      if (!envName) return json({ ok: false, error: 'environment required.' }, 400);
      const res = await githubRequest(token, `${base}/environments/${encodeURIComponent(envName)}/variables?per_page=100`);
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'upsert_env_variable': {
      const envName = String(p.environment || '').trim();
      const name = validateVarOrSecretName(p.name);
      if (!envName || !name) return json({ ok: false, error: 'environment and valid name required.' }, 400);
      const value = String(p.value ?? '');
      const patch = await githubRequest(token, `${base}/environments/${encodeURIComponent(envName)}/variables/${encodeURIComponent(name)}`, {
        method: 'PATCH',
        body: JSON.stringify({ name, value }),
      });
      if (patch.status === 404) {
        const created = await githubRequest(token, `${base}/environments/${encodeURIComponent(envName)}/variables`, {
          method: 'POST',
          body: JSON.stringify({ name, value }),
        });
        return json({ ok: created.ok, operation: op, environment: envName, name, error: created.error }, created.ok ? 200 : created.status);
      }
      return json({ ok: patch.ok, operation: op, environment: envName, name, error: patch.error }, patch.ok ? 200 : patch.status);
    }
    case 'delete_env_variable': {
      const envName = String(p.environment || '').trim();
      const name = validateVarOrSecretName(p.name);
      if (!envName || !name) return json({ ok: false, error: 'environment and valid name required.' }, 400);
      const res = await githubRequest(token, `${base}/environments/${encodeURIComponent(envName)}/variables/${encodeURIComponent(name)}`, {
        method: 'DELETE',
      });
      return json({ ok: res.ok, operation: op, environment: envName, name, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'list_secret_names': {
      const res = await githubRequest(token, `${base}/actions/secrets?per_page=100`);
      if (!res.ok) return json({ ok: false, operation: op, error: res.error }, res.status);
      const secrets = ((res.data as { secrets?: Array<{ name: string; created_at: string; updated_at: string }> })?.secrets ?? []).map((s) => ({
        name: s.name,
        createdAt: s.created_at,
        updatedAt: s.updated_at,
      }));
      return json({ ok: true, operation: op, secrets });
    }
    case 'get_actions_public_key': {
      const res = await githubRequest(token, `${base}/actions/secrets/public-key`);
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'upsert_secret': {
      // Expects client/coordinator sealed LibSodium ciphertext + key_id — never logs or returns value
      const name = validateVarOrSecretName(p.name);
      const encryptedValue = String(p.encryptedValue || '').trim();
      const keyId = String(p.keyId || '').trim();
      if (!name || !encryptedValue || !keyId) {
        return json({ ok: false, error: 'name, encryptedValue (sealed with repo public key), and keyId are required.' }, 400);
      }
      const res = await githubRequest(token, `${base}/actions/secrets/${encodeURIComponent(name)}`, {
        method: 'PUT',
        body: JSON.stringify({ encrypted_value: encryptedValue, key_id: keyId }),
      });
      return json({ ok: res.ok, operation: op, name, approvalId: payload.approvalId, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'delete_secret': {
      const name = validateVarOrSecretName(p.name);
      if (!name) return json({ ok: false, error: 'Invalid secret name.' }, 400);
      const res = await githubRequest(token, `${base}/actions/secrets/${encodeURIComponent(name)}`, { method: 'DELETE' });
      return json({ ok: res.ok, operation: op, name, approvalId: payload.approvalId, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'list_env_secret_names': {
      const envName = String(p.environment || '').trim();
      if (!envName) return json({ ok: false, error: 'environment required.' }, 400);
      const res = await githubRequest(token, `${base}/environments/${encodeURIComponent(envName)}/secrets?per_page=100`);
      if (!res.ok) return json({ ok: false, operation: op, error: res.error }, res.status);
      const secrets = ((res.data as { secrets?: Array<{ name: string; created_at: string; updated_at: string }> })?.secrets ?? []).map((s) => ({
        name: s.name,
        createdAt: s.created_at,
        updatedAt: s.updated_at,
      }));
      return json({ ok: true, operation: op, environment: envName, secrets });
    }
    case 'get_env_public_key': {
      const envName = String(p.environment || '').trim();
      if (!envName) return json({ ok: false, error: 'environment required.' }, 400);
      const res = await githubRequest(token, `${base}/environments/${encodeURIComponent(envName)}/secrets/public-key`);
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'upsert_env_secret': {
      const envName = String(p.environment || '').trim();
      const name = validateVarOrSecretName(p.name);
      const encryptedValue = String(p.encryptedValue || '').trim();
      const keyId = String(p.keyId || '').trim();
      if (!envName || !name || !encryptedValue || !keyId) {
        return json({ ok: false, error: 'environment, name, encryptedValue, and keyId are required.' }, 400);
      }
      const res = await githubRequest(token, `${base}/environments/${encodeURIComponent(envName)}/secrets/${encodeURIComponent(name)}`, {
        method: 'PUT',
        body: JSON.stringify({ encrypted_value: encryptedValue, key_id: keyId }),
      });
      return json({ ok: res.ok, operation: op, environment: envName, name, approvalId: payload.approvalId, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'delete_env_secret': {
      const envName = String(p.environment || '').trim();
      const name = validateVarOrSecretName(p.name);
      if (!envName || !name) return json({ ok: false, error: 'environment and valid secret name required.' }, 400);
      const res = await githubRequest(token, `${base}/environments/${encodeURIComponent(envName)}/secrets/${encodeURIComponent(name)}`, {
        method: 'DELETE',
      });
      return json({ ok: res.ok, operation: op, environment: envName, name, approvalId: payload.approvalId, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'list_environments': {
      const res = await githubRequest(token, `${base}/environments`);
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'list_deployments': {
      const res = await githubRequest(token, `${base}/deployments?per_page=25`);
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'trigger_production_deployment': {
      const ref = validateBranch(p.ref || 'main');
      if (!ref) return json({ ok: false, error: 'Valid ref required.' }, 400);
      const res = await githubRequest(token, `${base}/deployments`, {
        method: 'POST',
        body: JSON.stringify({
          ref,
          environment: String(p.environment || 'production'),
          auto_merge: false,
          description: String(p.description || 'Hyper Copilot deployment'),
        }),
      });
      return json({ ok: res.ok, operation: op, approvalId: payload.approvalId, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'list_workflows': {
      const res = await githubRequest(token, `${base}/actions/workflows?per_page=50`);
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'trigger_workflow': {
      const workflowId = String(p.workflowId || '').trim();
      const ref = validateBranch(p.ref || 'main');
      if (!workflowId || !ref) return json({ ok: false, error: 'workflowId and ref required.' }, 400);
      const res = await githubRequest(token, `${base}/actions/workflows/${encodeURIComponent(workflowId)}/dispatches`, {
        method: 'POST',
        body: JSON.stringify({ ref, inputs: typeof p.inputs === 'object' && p.inputs ? p.inputs : undefined }),
      });
      return json({ ok: res.ok, operation: op, dispatched: res.ok, workflowId, ref, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'list_workflow_runs': {
      const res = await githubRequest(token, `${base}/actions/runs?per_page=25`);
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'get_workflow_run': {
      const runId = Number(p.runId);
      if (!Number.isInteger(runId) || runId < 1) return json({ ok: false, error: 'Valid runId required.' }, 400);
      const res = await githubRequest(token, `${base}/actions/runs/${runId}`);
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'get_workflow_logs': {
      const runId = Number(p.runId);
      if (!Number.isInteger(runId) || runId < 1) return json({ ok: false, error: 'Valid runId required.' }, 400);
      const first = await fetch(assertGitHubApiUrl(`${base}/actions/runs/${runId}/logs`), {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'HyperCopilot-CloudflareGateway/1.0',
          Authorization: `Bearer ${token}`,
        },
      });
      if (first.status >= 300 && first.status < 400) {
        const loc = first.headers.get('location') || '';
        let parsed: URL;
        try {
          parsed = new URL(loc);
        } catch {
          return json({ ok: false, error: 'Invalid log redirect URL.' }, 502);
        }
        if (parsed.protocol !== 'https:' || !isAllowedLogRedirectHost(parsed.hostname)) {
          return json({ ok: false, error: 'Blocked unexpected log redirect host.' }, 502);
        }
        return json({ ok: true, operation: op, runId, downloadUrl: parsed.toString(), authStripped: true });
      }
      return json({ ok: first.ok, operation: op, status: first.status });
    }
    case 'list_workflow_artifacts': {
      const runId = Number(p.runId);
      const apiPath = Number.isInteger(runId) && runId > 0
        ? `${base}/actions/runs/${runId}/artifacts`
        : `${base}/actions/artifacts?per_page=30`;
      const res = await githubRequest(token, apiPath);
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'cancel_workflow_run': {
      const runId = Number(p.runId);
      if (!Number.isInteger(runId) || runId < 1) return json({ ok: false, error: 'Valid runId required.' }, 400);
      const res = await githubRequest(token, `${base}/actions/runs/${runId}/cancel`, { method: 'POST' });
      return json({ ok: res.ok, operation: op, runId, cancelled: res.ok, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'rerun_workflow_run': {
      const runId = Number(p.runId);
      if (!Number.isInteger(runId) || runId < 1) return json({ ok: false, error: 'Valid runId required.' }, 400);
      const res = await githubRequest(token, `${base}/actions/runs/${runId}/rerun`, { method: 'POST' });
      return json({ ok: res.ok, operation: op, runId, rerunQueued: res.ok, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'get_pages': {
      const res = await githubRequest(token, `${base}/pages`);
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'enable_pages': {
      const buildType = p.buildType === 'workflow' ? 'workflow' : 'legacy';
      const body: Record<string, unknown> = { build_type: buildType };
      if (buildType === 'legacy') {
        body.source = { branch: validateBranch(p.branch || 'main') || 'main', path: p.path === '/docs' ? '/docs' : '/' };
      }
      const res = await githubRequest(token, `${base}/pages`, { method: 'POST', body: JSON.stringify(body) });
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'update_pages': {
      const body: Record<string, unknown> = {};
      if (typeof p.cname === 'string') body.cname = p.cname.trim() || null;
      if (p.buildType === 'workflow' || p.buildType === 'legacy') body.build_type = p.buildType;
      if (typeof p.httpsEnforced === 'boolean') body.https_enforced = p.httpsEnforced;
      const res = await githubRequest(token, `${base}/pages`, { method: 'PUT', body: JSON.stringify(body) });
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
    case 'deploy_pages': {
      const res = await githubRequest(token, `${base}/pages/builds`, { method: 'POST' });
      return json(
        {
          ok: res.ok,
          operation: op,
          approvalId: payload.approvalId,
          verifiedDeployed: false,
          note: 'Build triggered — poll get_pages / list_pages_builds to verify final deployment status.',
          data: res.data,
          error: res.error,
        },
        res.ok ? 200 : res.status,
      );
    }
    case 'list_pages_builds': {
      const res = await githubRequest(token, `${base}/pages/builds?per_page=15`);
      return json({ ok: res.ok, operation: op, data: res.data, error: res.error }, res.ok ? 200 : res.status);
    }
  }
}

async function handleWebhook(request: Request, env: Env, rawBody: string): Promise<Response> {
  const sig = request.headers.get('x-hub-signature-256');
  const valid = await verifyWebhookSignature(env.GITHUB_WEBHOOK_SECRET, sig, rawBody);
  if (!valid) {
    return json({ ok: false, error: 'Invalid webhook signature.' }, 401);
  }
  const deliveryId = request.headers.get('x-github-delivery') || '';
  const eventName = request.headers.get('x-github-event') || 'unknown';
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return json({ ok: false, error: 'Invalid JSON webhook payload.' }, 400);
  }

  const inst = parsed.installation as { id?: number } | undefined;
  const repo = parsed.repository as { full_name?: string } | undefined;
  const summary = {
    deliveryId,
    eventName,
    action: typeof parsed.action === 'string' ? parsed.action : null,
    installationId: typeof inst?.id === 'number' ? inst.id : null,
    repoFullName: typeof repo?.full_name === 'string' ? repo.full_name : null,
  };

  let forwardedToSupabase = false;
  const syncUrl = env.SUPABASE_GATEWAY_SYNC_URL?.trim();
  const sharedSecret = env.GITHUB_GATEWAY_SHARED_SECRET?.trim();
  if (syncUrl && sharedSecret) {
    try {
      const parsedSync = new URL(syncUrl);
      if (parsedSync.protocol === 'https:') {
        const body = JSON.stringify({ action: 'ingest_webhook', webhook: summary });
        const ts = String(Date.now());
        const forwardSig = await hmacSha256Hex(sharedSecret, `${ts}.${body}`);
        const syncRes = await fetch(parsedSync.toString(), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-hc-timestamp': ts,
            'x-hc-signature': forwardSig,
          },
          body,
        });
        forwardedToSupabase = syncRes.ok;
      }
    } catch {
      forwardedToSupabase = false;
    }
  }

  return json({ ok: true, accepted: true, forwardedToSupabase, summary });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Health check exposes non-secret booleans only
    if (request.method === 'GET' && url.pathname === '/health') {
      return json({
        ok: true,
        service: 'hyper-copilot-github-gateway',
        runtime: 'cloudflare-workers',
        callbackUrl: env.APP_CALLBACK_URL?.trim() || EXACT_CALLBACK_URL,
        appConfigured: Boolean(env.GITHUB_APP_ID && env.GITHUB_PRIVATE_KEY),
        oauthConfigured: Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
        serviceAuthConfigured: Boolean(env.GITHUB_GATEWAY_SHARED_SECRET),
        webhookConfigured: Boolean(env.GITHUB_WEBHOOK_SECRET),
      });
    }

    if (request.method !== 'POST') {
      return json({ ok: false, error: 'Method not allowed.' }, 405);
    }

    const rawBody = await request.text();
    if (rawBody.length > MAX_REQUEST_BYTES) {
      return json({ ok: false, error: 'Request payload exceeds size limit.' }, 413);
    }

    if (url.pathname === '/webhooks/github') {
      return handleWebhook(request, env, rawBody);
    }

    if (url.pathname !== '/internal/oauth/exchange' && url.pathname !== '/internal/github/execute') {
      return json({ ok: false, error: 'Route not found.' }, 404);
    }

    // Strict HMAC service-to-service authentication from Supabase Edge Functions
    const authCheck = await verifyServiceSignature({
      sharedSecret: env.GITHUB_GATEWAY_SHARED_SECRET,
      timestampHeader: request.headers.get('x-hc-timestamp'),
      signatureHeader: request.headers.get('x-hc-signature'),
      rawBody,
    });
    if (!authCheck.ok) {
      return json({ ok: false, error: authCheck.error }, 401);
    }

    if (url.pathname === '/internal/oauth/exchange') {
      return handleOAuthExchange(env, rawBody);
    }
    return handleExecute(env, rawBody);
  },
};
