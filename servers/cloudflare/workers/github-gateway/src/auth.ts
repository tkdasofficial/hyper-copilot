// Pure Web Crypto authentication helpers for the Cloudflare GitHub Gateway.
// Works natively in Cloudflare Workers AND Node.js 22 with zero external deps.

const enc = new TextEncoder();

export function toBase64Url(input: ArrayBuffer | Uint8Array | string): string {
  const bytes =
    typeof input === 'string'
      ? enc.encode(input)
      : input instanceof Uint8Array
        ? input
        : new Uint8Array(input);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64(b64: string): Uint8Array {
  const binary = atob(b64.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(value));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Verifies signed Supabase -> Cloudflare service-to-service requests.
 * Signature format: HMAC-SHA256(sharedSecret, `${timestamp}.${rawBody}`)
 * Enforces a strict 5-minute replay window and constant-time comparison.
 */
export async function verifyServiceSignature(params: {
  sharedSecret: string | undefined;
  timestampHeader: string | null;
  signatureHeader: string | null;
  rawBody: string;
  nowMs?: number;
  maxSkewMs?: number;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const secret = params.sharedSecret?.trim();
  if (!secret) {
    return { ok: false, error: 'Gateway service authentication is not configured.' };
  }
  const tsRaw = params.timestampHeader?.trim();
  const sigRaw = params.signatureHeader?.trim().toLowerCase();
  if (!tsRaw || !sigRaw || !/^\d{10,16}$/.test(tsRaw) || !/^[a-f0-9]{64}$/.test(sigRaw)) {
    return { ok: false, error: 'Missing or malformed service signature headers.' };
  }
  const ts = Number(tsRaw);
  const now = params.nowMs ?? Date.now();
  const maxSkew = params.maxSkewMs ?? 5 * 60 * 1000;
  if (!Number.isFinite(ts) || Math.abs(now - ts) > maxSkew) {
    return { ok: false, error: 'Service signature timestamp expired.' };
  }
  const expected = await hmacSha256Hex(secret, `${tsRaw}.${params.rawBody}`);
  if (!timingSafeEqualHex(expected, sigRaw)) {
    return { ok: false, error: 'Invalid service signature.' };
  }
  return { ok: true };
}

/**
 * Verifies GitHub Webhook X-Hub-Signature-256 header.
 */
export async function verifyWebhookSignature(
  webhookSecret: string | undefined,
  signatureHeader: string | null,
  rawBody: string,
): Promise<boolean> {
  const secret = webhookSecret?.trim();
  if (!secret || !signatureHeader || !signatureHeader.startsWith('sha256=')) {
    return false;
  }
  const provided = signatureHeader.slice('sha256='.length).trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(provided)) return false;
  const expected = await hmacSha256Hex(secret, rawBody);
  return timingSafeEqualHex(expected, provided);
}

/**
 * Strips PEM armor from a PKCS#8 private key for Web Crypto import.
 * Note: GitHub App keys downloaded as PKCS#1 (RSA PRIVATE KEY) must be
 * converted to PKCS#8 (`openssl pkcs8 -topk8 -nocrypt`) before storing in
 * Cloudflare Worker Secrets as GITHUB_PRIVATE_KEY.
 */
export function pemToPkcs8Bytes(pem: string): Uint8Array {
  const normalized = pem.replace(/\\n/g, '\n').trim();
  if (normalized.includes('BEGIN RSA PRIVATE KEY')) {
    throw new Error(
      'GITHUB_PRIVATE_KEY must be PKCS#8 format (BEGIN PRIVATE KEY). Convert with: openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt -in key.pem -out key.pkcs8.pem',
    );
  }
  const body = normalized
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '');
  if (!body) {
    throw new Error('GITHUB_PRIVATE_KEY is empty or invalid.');
  }
  return fromBase64(body);
}

/**
 * Generates a short-lived RS256 GitHub App JWT (max 9 minutes lifetime).
 */
export async function generateGitHubAppJwt(
  appId: string,
  privateKeyPem: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<string> {
  const cleanAppId = appId.trim();
  if (!cleanAppId || !/^\d+$/.test(cleanAppId)) {
    throw new Error('GITHUB_APP_ID must be a numeric GitHub App ID.');
  }
  const keyBytes = pemToPkcs8Bytes(privateKeyPem);
  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    keyBytes.buffer.slice(keyBytes.byteOffset, keyBytes.byteOffset + keyBytes.byteLength) as ArrayBuffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );

  const header = toBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = toBase64Url(
    JSON.stringify({
      iat: nowSec - 60,
      exp: nowSec + 9 * 60,
      iss: cleanAppId,
    }),
  );
  const signingInput = `${header}.${payload}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', cryptoKey, enc.encode(signingInput));
  return `${signingInput}.${toBase64Url(sig)}`;
}

// Short-lived in-memory installation token cache (never persisted or returned to clients)
interface CachedToken {
  token: string;
  expiresAtMs: number;
}

const tokenCache = new Map<number, CachedToken>();
const MAX_CACHED_TOKENS = 200;

export function getCachedInstallationToken(installationId: number, nowMs = Date.now()): string | null {
  const entry = tokenCache.get(installationId);
  if (!entry) return null;
  // Refresh 2 minutes prior to GitHub's 1-hour expiry
  if (entry.expiresAtMs - 120_000 <= nowMs) {
    tokenCache.delete(installationId);
    return null;
  }
  return entry.token;
}

export function setCachedInstallationToken(
  installationId: number,
  token: string,
  expiresAtIso: string,
): void {
  while (tokenCache.size >= MAX_CACHED_TOKENS) {
    const oldest = tokenCache.keys().next().value;
    if (oldest === undefined) break;
    tokenCache.delete(oldest);
  }
  const expiresAtMs = Date.parse(expiresAtIso);
  if (!Number.isFinite(expiresAtMs)) return;
  tokenCache.set(installationId, { token, expiresAtMs });
}

export function clearCachedInstallationToken(installationId: number): void {
  tokenCache.delete(installationId);
}
