// Hyper Copilot — Supabase Edge Function: GitHub Integration Coordinator
// Primary backend & source of truth remains Supabase (Auth, PostgreSQL, Storage, RLS).
// All GitHub API calls are delegated over HMAC-signed HTTPS to the exclusive
// Cloudflare Worker GitHub Gateway (`GITHUB_GATEWAY_URL`).
//
// Security invariants:
// - NEVER trusts a client-supplied userId: derives user identity strictly from
//   validated Supabase Auth JWT via `/auth/v1/user`.
// - NEVER stores or returns GitHub App private keys, client secrets,
//   installation access tokens, plaintext OAuth states/codes, or secret values.
// - Enforces single-use expiring `github_authorization_sessions` bound to user_id.
// - Verifies installation ownership in PostgreSQL before dispatching any operation.
// - Gates sensitive/destructive operations on explicit `approvalConfirmed && approvalId`.

import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';

const EXACT_CALLBACK_URL = 'https://hypercopilot.web.app/auth/github/callback';
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const APPROVAL_REQUIRED_OPS = new Set([
  'delete_repo',
  'delete_branch',
  'delete_secret',
  'delete_env_secret',
  'bulk_delete_files',
  'upsert_secret',
  'upsert_env_secret',
  'update_repo_visibility',
  'trigger_production_deployment',
  'deploy_pages',
]);

const DESTRUCTIVE_OPS = new Set([
  'delete_repo',
  'delete_branch',
  'delete_secret',
  'delete_env_secret',
  'bulk_delete_files',
]);

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-hc-timestamp, x-hc-signature',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const enc = new TextEncoder();

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function getEnv(name: string): string {
  return (Deno.env.get(name) ?? '').trim();
}

function randomHex(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(value));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifyServiceSignature(rawBody: string, req: Request): Promise<boolean> {
  const secret = getEnv('GITHUB_GATEWAY_SHARED_SECRET');
  const ts = req.headers.get('x-hc-timestamp')?.trim() ?? '';
  const sig = req.headers.get('x-hc-signature')?.trim().toLowerCase() ?? '';
  if (!secret || !/^\d{10,16}$/.test(ts) || !/^[a-f0-9]{64}$/.test(sig)) return false;
  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum) || Math.abs(Date.now() - tsNum) > 5 * 60 * 1000) return false;
  const expected = await hmacSha256Hex(secret, `${ts}.${rawBody}`);
  return timingSafeEqualHex(expected, sig);
}

interface VerifiedUser {
  id: string;
  email?: string;
}

async function verifySupabaseJwt(req: Request): Promise<VerifiedUser | null> {
  const authHeader = req.headers.get('authorization') ?? '';
  if (!authHeader.toLowerCase().startsWith('bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;
  const supabaseUrl = getEnv('SUPABASE_URL').replace(/\/+$/, '');
  const anonKey = getEnv('SUPABASE_ANON_KEY');
  if (!supabaseUrl || !anonKey) return null;
  try {
    const res = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: anonKey,
      },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { id?: string; email?: string };
    return data.id ? { id: data.id, email: data.email } : null;
  } catch {
    return null;
  }
}

async function restRequest(
  path: string,
  init?: RequestInit,
): Promise<{ ok: boolean; status: number; data: unknown; error?: string }> {
  const supabaseUrl = getEnv('SUPABASE_URL').replace(/\/+$/, '');
  const serviceKey = getEnv('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !serviceKey) {
    return { ok: false, status: 500, data: null, error: 'Supabase service configuration missing.' };
  }
  const res = await fetch(`${supabaseUrl}/rest/v1${path}`, {
    ...init,
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const msg =
      data && typeof data === 'object' && 'message' in data
        ? String((data as { message?: unknown }).message)
        : `Database error (HTTP ${res.status})`;
    return { ok: false, status: res.status, data, error: msg };
  }
  return { ok: true, status: res.status, data };
}

async function callCloudflareGateway(
  route: '/internal/oauth/exchange' | '/internal/github/execute',
  payload: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; data: Record<string, unknown>; error?: string }> {
  const gatewayBase = getEnv('GITHUB_GATEWAY_URL').replace(/\/+$/, '');
  const sharedSecret = getEnv('GITHUB_GATEWAY_SHARED_SECRET');
  if (!gatewayBase || !sharedSecret) {
    return {
      ok: false,
      status: 503,
      data: {},
      error: 'Cloudflare GitHub Gateway is not configured (set GITHUB_GATEWAY_URL and GITHUB_GATEWAY_SHARED_SECRET).',
    };
  }
  let targetUrl: URL;
  try {
    targetUrl = new URL(`${gatewayBase}${route}`);
    if (targetUrl.protocol !== 'https:') {
      throw new Error('Gateway URL must use HTTPS.');
    }
  } catch {
    return { ok: false, status: 500, data: {}, error: 'Invalid GITHUB_GATEWAY_URL.' };
  }
  const rawBody = JSON.stringify(payload);
  const ts = String(Date.now());
  const sig = await hmacSha256Hex(sharedSecret, `${ts}.${rawBody}`);
  const res = await fetch(targetUrl.toString(), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-hc-timestamp': ts,
      'x-hc-signature': sig,
    },
    body: rawBody,
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || data.ok === false) {
    return {
      ok: false,
      status: res.status,
      data,
      error: typeof data.error === 'string' ? data.error : `Gateway returned HTTP ${res.status}.`,
    };
  }
  return { ok: true, status: res.status, data };
}

function getRiskLevel(operation: string): 'normal' | 'sensitive' | 'destructive' {
  if (DESTRUCTIVE_OPS.has(operation)) return 'destructive';
  if (APPROVAL_REQUIRED_OPS.has(operation)) return 'sensitive';
  return 'normal';
}

function safeReturnPath(raw: unknown): string {
  const p = String(raw ?? '/').trim();
  return p.startsWith('/') && !p.startsWith('//') && !p.includes('\\') ? p.slice(0, 200) : '/';
}

async function handleIngestWebhook(rawBody: string, req: Request): Promise<Response> {
  if (!(await verifyServiceSignature(rawBody, req))) {
    return json({ ok: false, error: 'Invalid service signature.' }, 401);
  }
  const payload = JSON.parse(rawBody) as {
    webhook?: {
      deliveryId?: string;
      eventName?: string;
      action?: string | null;
      installationId?: number | null;
      repoFullName?: string | null;
    };
  };
  const wh = payload.webhook;
  if (!wh?.deliveryId || !wh.eventName) {
    return json({ ok: false, error: 'deliveryId and eventName are required.' }, 400);
  }
  const insert = await restRequest('/github_webhook_events?on_conflict=delivery_id', {
    method: 'POST',
    headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
    body: JSON.stringify({
      id: crypto.randomUUID(),
      delivery_id: String(wh.deliveryId).slice(0, 128),
      installation_id: typeof wh.installationId === 'number' ? wh.installationId : null,
      event_name: String(wh.eventName).slice(0, 64),
      action: wh.action ? String(wh.action).slice(0, 64) : null,
      repo_full_name: wh.repoFullName ? String(wh.repoFullName).slice(0, 200) : null,
      processed_status: 'received',
      sanitized_summary: {
        eventName: wh.eventName,
        action: wh.action ?? null,
        repoFullName: wh.repoFullName ?? null,
      },
    }),
  });
  return json({ ok: insert.ok, error: insert.error }, insert.ok ? 200 : 500);
}

serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (req.method !== 'POST') return json({ ok: false, error: 'Method not allowed.' }, 405);

  const rawBody = await req.text();
  if (rawBody.length > 1_000_000) return json({ ok: false, error: 'Payload too large.' }, 413);

  let body: Record<string, unknown>;
  try {
    body = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return json({ ok: false, error: 'Invalid JSON body.' }, 400);
  }

  const action = String(body.action ?? '').trim();

  // Internal HMAC-authenticated webhook ingestion from Cloudflare Worker
  if (action === 'ingest_webhook') {
    return handleIngestWebhook(rawBody, req);
  }

  // Health/configuration probe (non-secret booleans only)
  if (action === 'status') {
    return json({
      ok: true,
      service: 'github-coordinator',
      callbackUrl: EXACT_CALLBACK_URL,
      gatewayConfigured: Boolean(getEnv('GITHUB_GATEWAY_URL') && getEnv('GITHUB_GATEWAY_SHARED_SECRET')),
      oauthClientIdConfigured: Boolean(getEnv('GITHUB_CLIENT_ID')),
      appInstallSlugConfigured: Boolean(getEnv('GITHUB_APP_SLUG')),
    });
  }

  // All user-facing actions require a verified Supabase Auth JWT
  const user = await verifySupabaseJwt(req);
  if (!user) {
    return json({ ok: false, error: 'Sign in with Hyper Copilot first.' }, 401);
  }

  if (action === 'start_oauth') {
    const clientId = getEnv('GITHUB_CLIENT_ID');
    if (!clientId) {
      return json({ ok: false, error: 'GITHUB_CLIENT_ID secret is not configured.' }, 503);
    }
    const rawState = randomHex(32);
    const stateHash = await sha256Hex(rawState);
    const returnPath = safeReturnPath(body.returnPath);
    const expiresAt = new Date(Date.now() + OAUTH_STATE_TTL_MS).toISOString();

    const saved = await restRequest('/github_authorization_sessions', {
      method: 'POST',
      body: JSON.stringify({
        id: crypto.randomUUID(),
        user_id: user.id,
        state_hash: stateHash,
        redirect_uri: EXACT_CALLBACK_URL,
        return_path: returnPath,
        status: 'pending',
        expires_at: expiresAt,
      }),
    });
    if (!saved.ok) {
      return json({ ok: false, error: saved.error || 'Could not initialize GitHub authorization.' }, 500);
    }

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: EXACT_CALLBACK_URL,
      state: rawState,
    });
    return json({
      ok: true,
      authorizeUrl: `https://github.com/login/oauth/authorize?${params.toString()}`,
      redirectUri: EXACT_CALLBACK_URL,
      expiresAt,
    });
  }

  if (action === 'complete_oauth') {
    const code = String(body.code ?? '').trim();
    const state = String(body.state ?? '').trim();
    if (!code || !state || !/^[a-f0-9]{64}$/.test(state)) {
      return json({ ok: false, error: 'Missing or invalid authorization code/state.' }, 400);
    }

    const stateHash = await sha256Hex(state);
    const nowIso = new Date().toISOString();
    // Atomic single-use consume bound strictly to authenticated user.id
    const consumed = await restRequest(
      `/github_authorization_sessions?state_hash=eq.${encodeURIComponent(stateHash)}&user_id=eq.${encodeURIComponent(user.id)}&status=eq.pending&expires_at=gt.${encodeURIComponent(nowIso)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ status: 'consumed', consumed_at: nowIso }),
      },
    );
    const rows = Array.isArray(consumed.data) ? (consumed.data as Array<{ return_path?: string }>) : [];
    if (!consumed.ok || rows.length === 0) {
      return json({ ok: false, error: 'Authorization session is invalid, expired, or already used.' }, 409);
    }

    const exchange = await callCloudflareGateway('/internal/oauth/exchange', {
      userId: user.id,
      code,
      redirectUri: EXACT_CALLBACK_URL,
    });
    if (!exchange.ok) {
      await restRequest(`/github_authorization_sessions?state_hash=eq.${encodeURIComponent(stateHash)}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'failed' }),
      });
      return json({ ok: false, error: exchange.error }, exchange.status >= 400 ? exchange.status : 502);
    }

    const ghUser = (exchange.data.githubUser ?? {}) as { id?: number; login?: string; avatarUrl?: string | null };
    const installations = Array.isArray(exchange.data.installations)
      ? (exchange.data.installations as Array<Record<string, unknown>>)
      : [];
    const scopes = Array.isArray(exchange.data.scopes) ? exchange.data.scopes.map(String) : [];
    const integrationId = `gh_${user.id}_${ghUser.id}`;

    const upInt = await restRequest('/github_integrations?on_conflict=user_id,github_user_id', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
      body: JSON.stringify({
        id: integrationId,
        user_id: user.id,
        github_user_id: Number(ghUser.id),
        github_login: String(ghUser.login),
        github_avatar_url: ghUser.avatarUrl ?? null,
        connection_status: installations.length > 0 ? 'connected' : 'pending_installation',
        scopes,
        last_verified_at: nowIso,
      }),
    });
    if (!upInt.ok) {
      return json({ ok: false, error: upInt.error || 'Could not persist GitHub integration.' }, 500);
    }

    const persistedIntId =
      Array.isArray(upInt.data) && upInt.data[0] && typeof upInt.data[0] === 'object'
        ? String((upInt.data[0] as { id?: string }).id ?? integrationId)
        : integrationId;

    for (const inst of installations) {
      const instId = Number(inst.installationId);
      if (!Number.isInteger(instId) || instId < 1) continue;
      await restRequest('/github_installations?on_conflict=user_id,installation_id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          id: `inst_${user.id}_${instId}`,
          user_id: user.id,
          integration_id: persistedIntId,
          installation_id: instId,
          account_login: String(inst.accountLogin ?? ''),
          account_id: typeof inst.accountId === 'number' ? inst.accountId : null,
          account_type: inst.accountType === 'Organization' ? 'Organization' : 'User',
          repository_selection: inst.repositorySelection === 'all' ? 'all' : 'selected',
          permissions: inst.permissions ?? {},
          events: Array.isArray(inst.events) ? inst.events : [],
          suspended_at: inst.suspendedAt ?? null,
          status: inst.suspendedAt ? 'suspended' : 'active',
        }),
      });
    }

    await restRequest('/github_operation_logs', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        id: crypto.randomUUID(),
        user_id: user.id,
        integration_id: persistedIntId,
        operation: 'complete_oauth',
        risk_level: 'normal',
        approval_required: false,
        status: 'succeeded',
        http_status: 200,
        result_summary: `Linked GitHub account @${ghUser.login} (${installations.length} installation(s)).`,
      }),
    });

    const appSlug = getEnv('GITHUB_APP_SLUG');
    return json({
      ok: true,
      githubUser: ghUser,
      installations,
      needsInstallation: installations.length === 0,
      installAppUrl: appSlug ? `https://github.com/apps/${encodeURIComponent(appSlug)}/installations/new` : null,
      returnPath: rows[0].return_path || '/',
    });
  }

  if (action === 'list_connections') {
    const [integrations, installations, repos] = await Promise.all([
      restRequest(`/github_integrations?user_id=eq.${encodeURIComponent(user.id)}&order=updated_at.desc`),
      restRequest(`/github_installations?user_id=eq.${encodeURIComponent(user.id)}&order=updated_at.desc`),
      restRequest(`/github_repositories?user_id=eq.${encodeURIComponent(user.id)}&order=full_name.asc`),
    ]);
    return json({
      ok: true,
      integrations: integrations.ok ? integrations.data : [],
      installations: installations.ok ? installations.data : [],
      repositories: repos.ok ? repos.data : [],
    });
  }

  if (action === 'disconnect') {
    const nowIso = new Date().toISOString();
    await restRequest(`/github_integrations?user_id=eq.${encodeURIComponent(user.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ connection_status: 'disconnected', disconnected_at: nowIso }),
    });
    await restRequest('/github_operation_logs', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        id: crypto.randomUUID(),
        user_id: user.id,
        operation: 'disconnect',
        risk_level: 'normal',
        approval_required: false,
        status: 'succeeded',
        result_summary: 'Disconnected GitHub integration metadata (Supabase session preserved).',
      }),
    });
    return json({ ok: true, disconnected: true });
  }

  if (action === 'list_logs') {
    const logs = await restRequest(
      `/github_operation_logs?user_id=eq.${encodeURIComponent(user.id)}&order=created_at.desc&limit=50`,
    );
    return json({ ok: logs.ok, logs: logs.ok ? logs.data : [] });
  }

  if (action === 'list_jobs') {
    const jobs = await restRequest(
      `/development_jobs?user_id=eq.${encodeURIComponent(user.id)}&order=created_at.desc&limit=50`,
    );
    return json({ ok: jobs.ok, jobs: jobs.ok ? jobs.data : [] });
  }

  if (action === 'execute') {
    const operation = String(body.operation ?? '').trim();
    const installationId = Number(body.installationId);
    const params = (body.params && typeof body.params === 'object' ? body.params : {}) as Record<string, unknown>;
    const approvalConfirmed = Boolean(body.approvalConfirmed);
    const approvalId = typeof body.approvalId === 'string' && body.approvalId.trim() ? body.approvalId.trim() : undefined;

    if (!operation) return json({ ok: false, error: 'operation is required.' }, 400);
    if (!Number.isInteger(installationId) || installationId < 1) {
      return json({ ok: false, error: 'Valid installationId is required.' }, 400);
    }

    // Strict ownership check against PostgreSQL before delegating to Cloudflare
    const instCheck = await restRequest(
      `/github_installations?user_id=eq.${encodeURIComponent(user.id)}&installation_id=eq.${installationId}&status=eq.active&select=id,integration_id,installation_id`,
    );
    const ownedRows = Array.isArray(instCheck.data)
      ? (instCheck.data as Array<{ integration_id: string }>)
      : [];
    if (!instCheck.ok || ownedRows.length === 0) {
      return json({ ok: false, error: 'You do not have an active authorized installation with that ID.' }, 403);
    }

    const riskLevel = getRiskLevel(operation);
    const approvalRequired = APPROVAL_REQUIRED_OPS.has(operation);
    const repoFullName =
      typeof params.owner === 'string' && typeof params.repo === 'string'
        ? `${params.owner}/${params.repo}`
        : null;

    if (approvalRequired && (!approvalConfirmed || !approvalId)) {
      await restRequest('/github_operation_logs', {
        method: 'POST',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({
          id: crypto.randomUUID(),
          user_id: user.id,
          integration_id: ownedRows[0].integration_id,
          installation_id: installationId,
          repo_full_name: repoFullName,
          operation,
          risk_level: riskLevel,
          approval_required: true,
          status: 'pending_approval',
          http_status: 409,
          result_summary: `Approval required for ${operation}.`,
        }),
      });
      return json(
        {
          ok: false,
          approvalRequired: true,
          riskLevel,
          operation,
          error: 'Explicit user approval is required before executing this sensitive or destructive operation.',
        },
        409,
      );
    }

    const gwRes = await callCloudflareGateway('/internal/github/execute', {
      userId: user.id,
      installationId,
      operation,
      approvalConfirmed,
      approvalId,
      params,
    });

    await restRequest('/github_operation_logs', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        id: crypto.randomUUID(),
        user_id: user.id,
        integration_id: ownedRows[0].integration_id,
        installation_id: installationId,
        repo_full_name: repoFullName,
        operation,
        risk_level: riskLevel,
        approval_required: approvalRequired,
        approval_id: approvalId ?? null,
        status: gwRes.ok ? 'succeeded' : 'failed',
        http_status: gwRes.status,
        result_summary: gwRes.ok ? `Executed ${operation}` : null,
        error_message: gwRes.ok ? null : gwRes.error ?? 'Operation failed',
      }),
    });

    // Track async build/deploy operations in development_jobs
    if (gwRes.ok && (operation === 'trigger_workflow' || operation === 'deploy_pages' || operation === 'trigger_production_deployment')) {
      const jobType =
        operation === 'deploy_pages'
          ? 'pages_deploy'
          : operation === 'trigger_workflow'
            ? 'workflow_dispatch'
            : 'build';
      await restRequest('/development_jobs', {
        method: 'POST',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({
          id: crypto.randomUUID(),
          user_id: user.id,
          repo_full_name: repoFullName,
          job_type: jobType,
          workflow_id: typeof params.workflowId === 'string' ? params.workflowId : null,
          branch: typeof params.ref === 'string' ? params.ref : 'main',
          status: 'queued',
          metadata: { operation, approvalId: approvalId ?? null },
        }),
      });
    }

    return json(gwRes.data && Object.keys(gwRes.data).length > 0 ? gwRes.data : { ok: gwRes.ok, error: gwRes.error }, gwRes.status);
  }

  return json({ ok: false, error: `Unsupported coordinator action: ${action}` }, 400);
});
