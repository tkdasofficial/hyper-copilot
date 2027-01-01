import crypto from 'node:crypto';
import {
  decryptSecret,
  encryptSecret,
  isVaultConfigured,
  maskSecretValue,
} from './vault.ts';
import { validatePublicUrlResolved } from './ssrf.ts';
import { PUBLIC_CONFIG } from '../servers/supabase/config/index.ts';
import { redactSecretsInText } from './zipService.ts';

export interface StoredSecretRecord {
  id: string;
  ownerId: string;
  name: string;
  scope: 'workspace' | 'supabase' | 'api';
  description: string;
  maskedPreview: string;
  enabled: boolean;
  storageMode: 'aes-256-gcm' | 'session-memory';
  encrypted?: { ciphertext: string; iv: string; authTag: string };
  sessionValue?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PublicSecretMetadata {
  id: string;
  name: string;
  scope: 'workspace' | 'supabase' | 'api';
  description: string;
  maskedPreview: string;
  enabled: boolean;
  storageMode: 'aes-256-gcm' | 'session-memory';
  createdAt: string;
  updatedAt: string;
}

const SECRET_STORE = new Map<string, StoredSecretRecord>();
const MAX_SECRETS_PER_OWNER = 80;
const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const PROJECT_REF_RE = /^[a-z0-9]{12,32}$/;

function toPublicSecret(rec: StoredSecretRecord): PublicSecretMetadata {
  return {
    id: rec.id,
    name: rec.name,
    scope: rec.scope,
    description: rec.description,
    maskedPreview: rec.maskedPreview,
    enabled: rec.enabled,
    storageMode: rec.storageMode,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

export function getSecretsStorageStatus(): {
  vaultEncryptionConfigured: boolean;
  storageMode: 'aes-256-gcm' | 'session-memory';
  honestNotice: string;
} {
  const configured = isVaultConfigured();
  return configured
    ? {
        vaultEncryptionConfigured: true,
        storageMode: 'aes-256-gcm',
        honestNotice: 'Secrets are encrypted with AES-256-GCM using server SECRET_VAULT_KEY. Plaintext is never returned.',
      }
    : {
        vaultEncryptionConfigured: false,
        storageMode: 'session-memory',
        honestNotice:
          'SECRET_VAULT_KEY is not set on the server. Secrets are held in server memory for this session only (cleared on restart) and never written to disk or returned in plaintext.',
      };
}

export function listOwnerSecrets(ownerId: string): PublicSecretMetadata[] {
  const out: PublicSecretMetadata[] = [];
  for (const rec of SECRET_STORE.values()) {
    if (rec.ownerId === ownerId) out.push(toPublicSecret(rec));
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

export function upsertOwnerSecret(params: {
  ownerId: string;
  name: string;
  value: string;
  scope?: 'workspace' | 'supabase' | 'api';
  description?: string;
}): { ok: true; secret: PublicSecretMetadata; updated: boolean } | { ok: false; error: string } {
  const name = params.name.trim().toUpperCase();
  if (!SECRET_NAME_RE.test(name)) {
    return {
      ok: false,
      error: 'Secret name must be UPPER_SNAKE_CASE (2–64 chars, starting with A–Z, e.g. MY_API_KEY).',
    };
  }
  const value = params.value;
  if (!value || value.length > 8192) {
    return { ok: false, error: 'Secret value must be between 1 and 8192 characters.' };
  }

  let existing: StoredSecretRecord | undefined;
  let ownerCount = 0;
  for (const rec of SECRET_STORE.values()) {
    if (rec.ownerId === params.ownerId) {
      ownerCount += 1;
      if (rec.name === name) existing = rec;
    }
  }
  if (!existing && ownerCount >= MAX_SECRETS_PER_OWNER) {
    return { ok: false, error: `Maximum ${MAX_SECRETS_PER_OWNER} secrets reached.` };
  }

  const now = new Date().toISOString();
  const useAes = isVaultConfigured();
  const encrypted = useAes ? encryptSecret(value) : undefined;
  const maskedPreview = encrypted ? encrypted.maskedPreview : maskSecretValue(value);

  const record: StoredSecretRecord = {
    id: existing?.id || `sec_${crypto.randomBytes(6).toString('hex')}`,
    ownerId: params.ownerId,
    name,
    scope: params.scope || existing?.scope || 'workspace',
    description: (params.description ?? existing?.description ?? '').trim().slice(0, 160),
    maskedPreview,
    enabled: existing?.enabled ?? true,
    storageMode: useAes ? 'aes-256-gcm' : 'session-memory',
    encrypted: encrypted
      ? { ciphertext: encrypted.ciphertext, iv: encrypted.iv, authTag: encrypted.authTag }
      : undefined,
    sessionValue: useAes ? undefined : value,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };
  SECRET_STORE.set(record.id, record);
  return { ok: true, secret: toPublicSecret(record), updated: Boolean(existing) };
}

export function updateOwnerSecretMeta(
  ownerId: string,
  secretId: string,
  patch: { enabled?: boolean; description?: string; value?: string },
): { ok: true; secret: PublicSecretMetadata } | { ok: false; error: string } {
  const rec = SECRET_STORE.get(secretId);
  if (!rec || rec.ownerId !== ownerId) {
    return { ok: false, error: 'Secret not found.' };
  }
  if (typeof patch.enabled === 'boolean') rec.enabled = patch.enabled;
  if (typeof patch.description === 'string') rec.description = patch.description.trim().slice(0, 160);
  if (typeof patch.value === 'string' && patch.value.length > 0) {
    if (patch.value.length > 8192) {
      return { ok: false, error: 'Secret value exceeds 8192 characters.' };
    }
    if (isVaultConfigured()) {
      const enc = encryptSecret(patch.value);
      rec.storageMode = 'aes-256-gcm';
      rec.encrypted = { ciphertext: enc.ciphertext, iv: enc.iv, authTag: enc.authTag };
      rec.sessionValue = undefined;
      rec.maskedPreview = enc.maskedPreview;
    } else {
      rec.storageMode = 'session-memory';
      rec.encrypted = undefined;
      rec.sessionValue = patch.value;
      rec.maskedPreview = maskSecretValue(patch.value);
    }
  }
  rec.updatedAt = new Date().toISOString();
  SECRET_STORE.set(rec.id, rec);
  return { ok: true, secret: toPublicSecret(rec) };
}

export function deleteOwnerSecret(ownerId: string, secretId: string): boolean {
  const rec = SECRET_STORE.get(secretId);
  if (!rec || rec.ownerId !== ownerId) return false;
  return SECRET_STORE.delete(secretId);
}

/** Internal server-only resolver (never exposed to HTTP responses). */
export function resolveOwnerSecretValue(ownerId: string, name: string): string | null {
  const target = name.trim().toUpperCase();
  for (const rec of SECRET_STORE.values()) {
    if (rec.ownerId === ownerId && rec.name === target && rec.enabled) {
      if (rec.storageMode === 'aes-256-gcm' && rec.encrypted) {
        try {
          return decryptSecret(rec.encrypted);
        } catch {
          return null;
        }
      }
      return rec.sessionValue ?? null;
    }
  }
  return null;
}

export interface EndpointCheckResult {
  name: string;
  url: string;
  reachable: boolean;
  statusCode: number | null;
  latencyMs: number;
  error?: string;
}

async function probeEdgeEndpoint(name: string, url: string): Promise<EndpointCheckResult> {
  const t0 = Date.now();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(url, {
      method: 'OPTIONS',
      signal: controller.signal,
    });
    clearTimeout(timer);
    return {
      name,
      url,
      reachable: res.status > 0 && res.status < 500,
      statusCode: res.status,
      latencyMs: Date.now() - t0,
    };
  } catch (err) {
    return {
      name,
      url,
      reachable: false,
      statusCode: null,
      latencyMs: Date.now() - t0,
      error: err instanceof Error ? err.message : 'Probe failed',
    };
  }
}

export async function getRealBackendStatus(ownerId: string) {
  const [chatProbe, fileProbe, githubProbe] = await Promise.all([
    probeEdgeEndpoint('Supabase Chat Function', process.env.SUPABASE_CHAT_FUNCTION_URL || PUBLIC_CONFIG.SUPABASE_CHAT_FUNCTION_URL),
    probeEdgeEndpoint('Supabase File Processor', process.env.SUPABASE_FILE_FUNCTION_URL || PUBLIC_CONFIG.SUPABASE_FILE_FUNCTION_URL),
    probeEdgeEndpoint('Supabase GitHub Function', process.env.SUPABASE_GITHUB_FUNCTION_URL || PUBLIC_CONFIG.SUPABASE_GITHUB_FUNCTION_URL),
  ]);
  const storage = getSecretsStorageStatus();
  const hasStoredPat = Boolean(resolveOwnerSecretValue(ownerId, 'SUPABASE_ACCESS_TOKEN'));
  const hasEnvPat = Boolean(process.env.SUPABASE_ACCESS_TOKEN);

  return {
    checkedAt: new Date().toISOString(),
    nodeVersion: process.version,
    uptimeSeconds: Math.round(process.uptime()),
    supabaseProjectRef: process.env.SUPABASE_PROJECT_REF || PUBLIC_CONFIG.SUPABASE_PROJECT_REF,
    supabaseUrl: PUBLIC_CONFIG.SUPABASE_URL,
    patConfiguredInSession: hasStoredPat || hasEnvPat,
    secretsStorage: storage,
    secretCount: listOwnerSecrets(ownerId).length,
    endpoints: [chatProbe, fileProbe, githubProbe],
    sandboxPolicy: 'allowlisted-isolated-container',
    localEnvGeminiConfigured: Boolean(process.env.GEMINI_API_KEY),
  };
}

export async function probeCustomPublicApi(params: {
  url: string;
  method?: 'GET' | 'HEAD' | 'POST';
  headers?: Record<string, string>;
  body?: string;
}): Promise<{
  ok: boolean;
  url: string;
  method: string;
  statusCode: number | null;
  latencyMs: number;
  contentType?: string;
  headers: Record<string, string>;
  bodyPreview: string;
  error?: string;
}> {
  const check = await validatePublicUrlResolved(params.url);
  if (!check.ok || !check.url) {
    return {
      ok: false,
      url: params.url,
      method: params.method || 'GET',
      statusCode: null,
      latencyMs: 0,
      headers: {},
      bodyPreview: '',
      error: check.error || 'Blocked URL.',
    };
  }

  const method = params.method || 'GET';
  const safeHeaders: Record<string, string> = {};
  if (params.headers) {
    for (const [k, v] of Object.entries(params.headers)) {
      const key = k.trim();
      if (!key || /^(host|connection|content-length)$/i.test(key)) continue;
      safeHeaders[key] = String(v).slice(0, 1024);
    }
  }

  const t0 = Date.now();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    const res = await fetch(check.url.toString(), {
      method,
      headers: safeHeaders,
      body: method === 'POST' && params.body ? params.body.slice(0, 64_000) : undefined,
      redirect: 'manual',
      signal: controller.signal,
    });
    clearTimeout(timer);

    const outHeaders: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      if (Object.keys(outHeaders).length < 24) {
        outHeaders[k] = redactSecretsInText(v).slice(0, 200);
      }
    });

    const rawText = method === 'HEAD' ? '' : await res.text().catch(() => '');
    return {
      ok: res.ok,
      url: check.url.toString(),
      method,
      statusCode: res.status,
      latencyMs: Date.now() - t0,
      contentType: res.headers.get('content-type') || undefined,
      headers: outHeaders,
      bodyPreview: redactSecretsInText(rawText).slice(0, 6000),
    };
  } catch (err) {
    return {
      ok: false,
      url: check.url.toString(),
      method,
      statusCode: null,
      latencyMs: Date.now() - t0,
      headers: {},
      bodyPreview: '',
      error: err instanceof Error ? err.message : 'Request failed.',
    };
  }
}

function getEffectiveSupabasePat(ownerId: string, providedPat?: string): string | null {
  const clean = providedPat?.trim();
  if (clean) return clean;
  return resolveOwnerSecretValue(ownerId, 'SUPABASE_ACCESS_TOKEN') || process.env.SUPABASE_ACCESS_TOKEN?.trim() || null;
}

async function supabaseMgmtFetch(
  ownerId: string,
  apiPath: string,
  options: { method?: string; pat?: string; body?: unknown },
): Promise<{ ok: true; status: number; data: unknown } | { ok: false; status: number; error: string }> {
  const pat = getEffectiveSupabasePat(ownerId, options.pat);
  if (!pat) {
    return {
      ok: false,
      status: 401,
      error:
        'No Supabase Personal Access Token provided. Enter your PAT for this request or add SUPABASE_ACCESS_TOKEN in the Secrets tab.',
    };
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    const res = await fetch(`https://api.supabase.com${apiPath}`, {
      method: options.method || 'GET',
      headers: {
        Authorization: `Bearer ${pat}`,
        'Content-Type': 'application/json',
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
    clearTimeout(timer);
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    if (!res.ok) {
      const msg =
        json && typeof json === 'object' && 'message' in json
          ? String((json as { message: unknown }).message)
          : `Supabase Management API returned HTTP ${res.status}.`;
      return { ok: false, status: res.status, error: redactSecretsInText(msg) };
    }
    return { ok: true, status: res.status, data: json };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      error: err instanceof Error ? err.message : 'Failed to reach Supabase Management API.',
    };
  }
}

export async function listSupabaseProjects(ownerId: string, pat?: string) {
  return supabaseMgmtFetch(ownerId, '/v1/projects', { pat });
}

export async function listSupabaseFunctions(ownerId: string, projectRef: string, pat?: string) {
  const ref = projectRef.trim();
  if (!PROJECT_REF_RE.test(ref)) {
    return { ok: false as const, status: 400, error: 'Invalid Supabase project ref format.' };
  }
  return supabaseMgmtFetch(ownerId, `/v1/projects/${ref}/functions`, { pat });
}

export async function listSupabaseSecrets(ownerId: string, projectRef: string, pat?: string) {
  const ref = projectRef.trim();
  if (!PROJECT_REF_RE.test(ref)) {
    return { ok: false as const, status: 400, error: 'Invalid Supabase project ref format.' };
  }
  return supabaseMgmtFetch(ownerId, `/v1/projects/${ref}/secrets`, { pat });
}

export async function setSupabaseSecrets(
  ownerId: string,
  projectRef: string,
  secrets: Array<{ name: string; value: string }>,
  pat?: string,
) {
  const ref = projectRef.trim();
  if (!PROJECT_REF_RE.test(ref)) {
    return { ok: false as const, status: 400, error: 'Invalid Supabase project ref format.' };
  }
  const cleanSecrets = secrets.filter((s) => SECRET_NAME_RE.test(s.name.trim().toUpperCase()) && s.value.length > 0);
  if (cleanSecrets.length === 0) {
    return { ok: false as const, status: 400, error: 'Provide at least one valid UPPER_SNAKE_CASE secret and non-empty value.' };
  }
  return supabaseMgmtFetch(ownerId, `/v1/projects/${ref}/secrets`, {
    method: 'POST',
    pat,
    body: cleanSecrets.map((s) => ({ name: s.name.trim().toUpperCase(), value: s.value })),
  });
}

export async function deleteSupabaseSecrets(
  ownerId: string,
  projectRef: string,
  names: string[],
  pat?: string,
) {
  const ref = projectRef.trim();
  if (!PROJECT_REF_RE.test(ref)) {
    return { ok: false as const, status: 400, error: 'Invalid Supabase project ref format.' };
  }
  const validNames = names.map((n) => n.trim().toUpperCase()).filter((n) => SECRET_NAME_RE.test(n));
  if (validNames.length === 0) {
    return { ok: false as const, status: 400, error: 'Provide valid secret names to delete.' };
  }
  return supabaseMgmtFetch(ownerId, `/v1/projects/${ref}/secrets`, {
    method: 'DELETE',
    pat,
    body: validNames,
  });
}
