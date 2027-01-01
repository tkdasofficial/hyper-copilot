import crypto from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import { PUBLIC_CONFIG } from '../servers/supabase/config/index.ts';

export type OAuthProviderId = 'github' | 'google';
export type AuthProviderId = OAuthProviderId | 'email';

export interface AuthUserSummary {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
  provider: AuthProviderId;
}

export interface OAuthProviderConfig {
  id: OAuthProviderId;
  label: string;
  callbackPath: string;
  authorizeUrl: string;
  tokenUrl: string;
  clientIdEnv: string;
  clientSecretEnv: string;
  scope: string;
  usesPkce: boolean;
}

export const OAUTH_PROVIDERS: Record<OAuthProviderId, OAuthProviderConfig> = {
  github: {
    id: 'github',
    label: 'GitHub',
    callbackPath: PUBLIC_CONFIG.AUTH_CALLBACK_PATHS.github,
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    clientIdEnv: 'GITHUB_CLIENT_ID',
    clientSecretEnv: 'GITHUB_CLIENT_SECRET',
    scope: 'read:user user:email',
    usesPkce: true,
  },
  google: {
    id: 'google',
    label: 'Google',
    callbackPath: PUBLIC_CONFIG.AUTH_CALLBACK_PATHS.google,
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    clientIdEnv: 'GOOGLE_CLIENT_ID',
    clientSecretEnv: 'GOOGLE_CLIENT_SECRET',
    scope: 'openid email profile',
    usesPkce: true,
  },
};

export const STATE_COOKIE_NAME = 'oauth_state_nonce';
export const SESSION_COOKIE_NAME = 'oauth_session';
export const OTP_LENGTH = 8;

const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_PENDING_STATES = 1000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const MAX_SESSIONS = 5000;
const OTP_SEND_COOLDOWN_MS = 30 * 1000;
const MAX_OTP_COOLDOWN_ENTRIES = 2000;

interface PendingStateEntry {
  provider: OAuthProviderId;
  nonceHash: string;
  codeVerifier?: string;
  mode?: 'direct' | 'supabase_pkce';
  expiresAt: number;
}

interface SessionEntry {
  provider: AuthProviderId;
  accessToken: string;
  user?: AuthUserSummary;
  expiresAt: number;
}

const globalStore = globalThis as typeof globalThis & {
  __hyperCopilotOAuthPendingStates?: Map<string, PendingStateEntry>;
  __hyperCopilotOAuthSessions?: Map<string, SessionEntry>;
  __hyperCopilotOtpCooldowns?: Map<string, number>;
};

const pendingStates = (globalStore.__hyperCopilotOAuthPendingStates ??= new Map());
const pendingPkceByNonce = ((globalStore as typeof globalThis & {
  __hyperCopilotSupabasePkce?: Map<string, PendingStateEntry>;
}).__hyperCopilotSupabasePkce ??= new Map());
const sessions = (globalStore.__hyperCopilotOAuthSessions ??= new Map());
const otpCooldowns = (globalStore.__hyperCopilotOtpCooldowns ??= new Map());

export const emailSchema = z.string().trim().email().max(254);
export const otpVerifySchema = z.object({
  email: emailSchema,
  token: z
    .string()
    .trim()
    .regex(/^\d{8}$/, 'Enter the 8-digit code.'),
});

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

function isSafeOriginUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:') return true;
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function getAppUrl(): string {
  const configured = process.env['APP_URL'];
  if (configured && isSafeOriginUrl(configured)) {
    return normalizeBaseUrl(configured);
  }
  return `http://localhost:${Number(process.env['PORT'] || PUBLIC_CONFIG.DEFAULT_PORT)}`;
}

export function getPublicRedirectDomain(): string {
  const configured = process.env['AUTH_REDIRECT_DOMAIN'];
  if (configured && isSafeOriginUrl(configured)) {
    return normalizeBaseUrl(configured);
  }
  return normalizeBaseUrl(PUBLIC_CONFIG.AUTH_REDIRECT_DOMAIN);
}

export function getAllowedOrigins(): string[] {
  const origins = new Set<string>();
  try {
    origins.add(new URL(getAppUrl()).origin);
  } catch {
    // ignore malformed runtime URL
  }
  try {
    origins.add(new URL(getPublicRedirectDomain()).origin);
  } catch {
    // ignore malformed public domain
  }
  return Array.from(origins);
}

export function isAllowedRequestOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return false;
  return getAllowedOrigins().includes(originHeader);
}

export function getRedirectUri(
  provider: OAuthProviderId,
  mode: 'runtime' | 'public' = 'runtime',
): string {
  const base = mode === 'public' ? getPublicRedirectDomain() : getAppUrl();
  return `${base}${OAUTH_PROVIDERS[provider].callbackPath}`;
}

export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawValue = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rawValue);
    } catch {
      cookies[key] = rawValue;
    }
  }
  return cookies;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function toBase64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function createPkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = toBase64Url(crypto.randomBytes(32));
  const codeChallenge = toBase64Url(crypto.createHash('sha256').update(codeVerifier).digest());
  return { codeVerifier, codeChallenge };
}

export function createOAuthState(provider: OAuthProviderId): {
  state: string;
  nonce: string;
  codeVerifier?: string;
  codeChallenge?: string;
} {
  const now = Date.now();
  for (const [key, entry] of pendingStates.entries()) {
    if (entry.expiresAt <= now) pendingStates.delete(key);
  }
  while (pendingStates.size >= MAX_PENDING_STATES) {
    const oldestKey = pendingStates.keys().next().value;
    if (!oldestKey) break;
    pendingStates.delete(oldestKey);
  }

  const state = crypto.randomBytes(32).toString('hex');
  const nonce = crypto.randomBytes(32).toString('hex');
  const pkce = OAUTH_PROVIDERS[provider].usesPkce ? createPkcePair() : undefined;

  pendingStates.set(state, {
    provider,
    nonceHash: sha256Hex(nonce),
    codeVerifier: pkce?.codeVerifier,
    expiresAt: now + STATE_TTL_MS,
  });

  return {
    state,
    nonce,
    codeVerifier: pkce?.codeVerifier,
    codeChallenge: pkce?.codeChallenge,
  };
}

export function consumeOAuthState(
  provider: OAuthProviderId,
  incomingState: string | undefined,
  cookieNonce: string | undefined,
): { ok: true; codeVerifier?: string } | { ok: false } {
  if (!incomingState || !cookieNonce) return { ok: false };
  const entry = pendingStates.get(incomingState);
  if (!entry) return { ok: false };
  pendingStates.delete(incomingState); // Single-use
  if (entry.provider !== provider) return { ok: false };
  if (entry.expiresAt <= Date.now()) return { ok: false };

  const expectedBuf = Buffer.from(entry.nonceHash, 'utf8');
  const actualBuf = Buffer.from(sha256Hex(cookieNonce), 'utf8');
  const matched =
    expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);
  if (!matched) return { ok: false };

  return { ok: true, codeVerifier: entry.codeVerifier };
}

export function saveOAuthSession(
  sessionId: string,
  provider: AuthProviderId,
  accessToken: string,
  user?: AuthUserSummary,
): void {
  const now = Date.now();
  for (const [key, entry] of sessions.entries()) {
    if (entry.expiresAt <= now) sessions.delete(key);
  }
  while (sessions.size >= MAX_SESSIONS) {
    const oldestKey = sessions.keys().next().value;
    if (!oldestKey) break;
    sessions.delete(oldestKey);
  }
  sessions.set(sessionId, {
    provider,
    accessToken,
    user,
    expiresAt: now + SESSION_TTL_MS,
  });
}

export function getOAuthSession(
  sessionId: string | undefined,
): { provider: AuthProviderId; accessToken: string; user?: AuthUserSummary } | null {
  if (!sessionId) return null;
  const entry = sessions.get(sessionId);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    sessions.delete(sessionId);
    return null;
  }
  return { provider: entry.provider, accessToken: entry.accessToken, user: entry.user };
}

export function deleteOAuthSession(sessionId: string | undefined): void {
  if (sessionId) sessions.delete(sessionId);
}

export function checkOtpSendCooldown(key: string, now = Date.now()): { allowed: boolean; retryAfterSec: number } {
  for (const [k, expiresAt] of otpCooldowns.entries()) {
    if (expiresAt <= now) otpCooldowns.delete(k);
  }
  while (otpCooldowns.size >= MAX_OTP_COOLDOWN_ENTRIES) {
    const oldestKey = otpCooldowns.keys().next().value;
    if (!oldestKey) break;
    otpCooldowns.delete(oldestKey);
  }
  const existing = otpCooldowns.get(key);
  if (existing && existing > now) {
    return { allowed: false, retryAfterSec: Math.ceil((existing - now) / 1000) };
  }
  otpCooldowns.set(key, now + OTP_SEND_COOLDOWN_MS);
  return { allowed: true, retryAfterSec: 0 };
}

export function buildAuthorizationUrl(
  provider: OAuthProviderId,
  params: { state: string; codeChallenge?: string },
): { url: string; redirectUri: string } | { error: string } {
  const cfg = OAUTH_PROVIDERS[provider];
  const clientId = process.env[cfg.clientIdEnv]?.trim();
  if (!clientId) {
    return { error: `${cfg.label} sign-in is not configured.` };
  }
  const redirectUri = getRedirectUri(provider, 'runtime');
  const search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: cfg.scope,
    state: params.state,
  });
  if (cfg.usesPkce && params.codeChallenge) {
    search.set('code_challenge', params.codeChallenge);
    search.set('code_challenge_method', 'S256');
  }
  return { url: `${cfg.authorizeUrl}?${search.toString()}`, redirectUri };
}

export function buildSupabaseAuthorizeUrl(
  provider: OAuthProviderId,
  params: { codeChallenge: string; redirectTo?: string },
): { url: string; redirectTo: string } {
  const projectRef = process.env['SUPABASE_PROJECT_REF']?.trim();
  const baseUrl = normalizeBaseUrl(
    projectRef ? `https://${projectRef}.supabase.co` : PUBLIC_CONFIG.SUPABASE_URL,
  );
  const redirectTo = params.redirectTo || getRedirectUri(provider, 'runtime');
  const search = new URLSearchParams({
    provider,
    redirect_to: redirectTo,
    code_challenge: params.codeChallenge,
    code_challenge_method: 's256',
  });
  return { url: `${baseUrl}/auth/v1/authorize?${search.toString()}`, redirectTo };
}

export function saveSupabasePkceNonce(
  provider: OAuthProviderId,
  nonce: string,
  codeVerifier: string,
): void {
  const now = Date.now();
  for (const [k, v] of pendingPkceByNonce.entries()) {
    if (v.expiresAt <= now) pendingPkceByNonce.delete(k);
  }
  while (pendingPkceByNonce.size >= MAX_PENDING_STATES) {
    const oldest = pendingPkceByNonce.keys().next().value;
    if (!oldest) break;
    pendingPkceByNonce.delete(oldest);
  }
  const nonceHash = sha256Hex(nonce);
  pendingPkceByNonce.set(nonceHash, {
    provider,
    nonceHash,
    codeVerifier,
    mode: 'supabase_pkce',
    expiresAt: now + STATE_TTL_MS,
  });
}

export function consumeSupabasePkceNonce(
  provider: OAuthProviderId,
  cookieNonce: string | undefined,
): { ok: true; codeVerifier: string } | { ok: false } {
  if (!cookieNonce) return { ok: false };
  const nonceHash = sha256Hex(cookieNonce);
  const entry = pendingPkceByNonce.get(nonceHash);
  if (!entry) return { ok: false };
  pendingPkceByNonce.delete(nonceHash); // Single-use
  if (entry.provider !== provider || entry.expiresAt <= Date.now() || !entry.codeVerifier) {
    return { ok: false };
  }
  return { ok: true, codeVerifier: entry.codeVerifier };
}

export function renderOAuthCallbackHtml(
  provider: OAuthProviderId,
  success: boolean,
  errorMessage?: string,
): string {
  const safeError = (errorMessage || 'Authentication failed').slice(0, 160);
  const payload = success
    ? { type: 'OAUTH_AUTH_SUCCESS', provider }
    : { type: 'OAUTH_AUTH_ERROR', provider, error: safeError };
  const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');
  const statusText = success
    ? `${OAUTH_PROVIDERS[provider].label} authentication successful. This window will close automatically.`
    : `${OAUTH_PROVIDERS[provider].label} authentication failed. You can close this window and try again.`;

  return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>OAuth Callback</title></head>
  <body>
    <script>
      (function () {
        var msg = ${safeJson};
        if (window.opener) {
          window.opener.postMessage(msg, window.location.origin);
          window.close();
        } else {
          window.location.href = '/';
        }
      })();
    </script>
    <p>${statusText}</p>
  </body>
</html>`;
}

const SESSION_COOKIE_BASE = {
  httpOnly: true,
  secure: true,
  sameSite: 'none' as const,
  path: '/',
};

function getStateCookieOptions(provider: OAuthProviderId) {
  return {
    httpOnly: true,
    secure: true,
    sameSite: 'none' as const,
    path: OAUTH_PROVIDERS[provider].callbackPath,
  };
}

function getSupabaseAuthConfig(): { url: string; anonKey: string } | null {
  const anonKey = process.env['SUPABASE_ANON_KEY']?.trim();
  if (!anonKey) return null;
  const projectRef = process.env['SUPABASE_PROJECT_REF']?.trim();
  const baseUrl = projectRef
    ? `https://${projectRef}.supabase.co`
    : PUBLIC_CONFIG.SUPABASE_URL;
  return { url: normalizeBaseUrl(baseUrl), anonKey };
}

function getAuthBridgeUrl(): string {
  return process.env['SUPABASE_AUTH_BRIDGE_URL']?.trim() || PUBLIC_CONFIG.SUPABASE_AUTH_BRIDGE_URL;
}

async function callAuthBridge<T = Record<string, unknown>>(
  payload: Record<string, unknown>,
  timeoutMs = 15_000,
): Promise<{ ok: true; data: T } | { ok: false; status: number; error: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(getAuthBridgeUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    if (resp.status === 404) {
      return {
        ok: false,
        status: 503,
        error: 'Auth bridge Edge Function is not deployed yet.',
      };
    }
    if (!resp.ok || data.ok === false) {
      return {
        ok: false,
        status: resp.status >= 400 ? resp.status : 400,
        error: typeof data.error === 'string' && data.error ? data.error : 'Authentication failed.',
      };
    }
    return { ok: true, data: data as T };
  } catch {
    return { ok: false, status: 503, error: 'Could not reach Supabase auth bridge.' };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchOAuthProfile(
  provider: OAuthProviderId,
  accessToken: string,
): Promise<AuthUserSummary | undefined> {
  try {
    if (provider === 'google') {
      const resp = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!resp.ok) return undefined;
      const data = (await resp.json()) as {
        sub?: string;
        email?: string;
        name?: string;
        picture?: string;
      };
      if (!data.sub) return undefined;
      return {
        uid: `google:${data.sub}`,
        email: data.email ?? null,
        displayName: data.name ?? null,
        photoURL: data.picture ?? null,
        provider: 'google',
      };
    }

    const resp = await fetch('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'hyper-copilot',
      },
    });
    if (!resp.ok) return undefined;
    const data = (await resp.json()) as {
      id?: number;
      login?: string;
      name?: string;
      email?: string | null;
      avatar_url?: string;
    };
    if (!data.id) return undefined;
    return {
      uid: `github:${data.id}`,
      email: data.email ?? null,
      displayName: data.name || data.login || null,
      photoURL: data.avatar_url ?? null,
      provider: 'github',
    };
  } catch {
    return undefined;
  }
}

export function getAuthCallbacksSummary() {
  const publicDomain = getPublicRedirectDomain();
  const runtimeAppUrl = getAppUrl();
  return {
    publicDomain,
    runtimeAppUrl,
    emailOtpConfigured: Boolean(getSupabaseAuthConfig()),
    otpLength: OTP_LENGTH,
    providers: (Object.keys(OAUTH_PROVIDERS) as OAuthProviderId[]).map((id) => {
      const cfg = OAUTH_PROVIDERS[id];
      return {
        provider: id,
        label: cfg.label,
        callbackPath: cfg.callbackPath,
        publicCallbackUrl: `${publicDomain}${cfg.callbackPath}`,
        runtimeCallbackUrl: `${runtimeAppUrl}${cfg.callbackPath}`,
        clientIdConfigured: Boolean(process.env[cfg.clientIdEnv]?.trim()),
        clientSecretConfigured: Boolean(process.env[cfg.clientSecretEnv]?.trim()),
      };
    }),
  };
}

function handleStartAuth(provider: OAuthProviderId) {
  return async (_req: Request, res: Response) => {
    const { state, nonce, codeVerifier, codeChallenge } = createOAuthState(provider);
    const built = buildAuthorizationUrl(provider, { state, codeChallenge });
    let authUrl: string;
    let redirectUri: string;

    if ('error' in built) {
      // Primary path when provider secrets live in Supabase Cloud:
      // Run custom /auth/<provider>/callback through Supabase Auth PKCE URL
      pendingStates.delete(state);
      const bridged = await callAuthBridge<{ url?: string; redirectUri?: string }>({
        action: 'oauth_authorize_url',
        provider,
        state,
        codeChallenge,
        redirectUri: getRedirectUri(provider, 'runtime'),
      });
      if (bridged.ok && bridged.data.url) {
        // Restore pending state entry when auth-bridge handles direct provider OAuth
        pendingStates.set(state, {
          provider,
          nonceHash: sha256Hex(nonce),
          codeVerifier,
          mode: 'direct',
          expiresAt: Date.now() + STATE_TTL_MS,
        });
        authUrl = bridged.data.url;
        redirectUri = getRedirectUri(provider, 'runtime');
      } else {
        // Use Supabase Auth's native /auth/v1/authorize with PKCE -> redirects back to custom /auth/<provider>/callback
        if (!codeVerifier || !codeChallenge) {
          res.status(500).json({ error: 'PKCE initialization failed.' });
          return;
        }
        const supaAuth = buildSupabaseAuthorizeUrl(provider, {
          codeChallenge,
          redirectTo: getRedirectUri(provider, 'runtime'),
        });
        saveSupabasePkceNonce(provider, nonce, codeVerifier);
        authUrl = supaAuth.url;
        redirectUri = supaAuth.redirectTo;
      }
    } else {
      authUrl = built.url;
      redirectUri = built.redirectUri;
    }

    res.cookie(STATE_COOKIE_NAME, nonce, {
      ...getStateCookieOptions(provider),
      maxAge: STATE_TTL_MS,
    });
    res.json({
      provider,
      url: authUrl,
      redirectUri,
    });
  };
}

function handleAuthCallback(provider: OAuthProviderId) {
  return async (req: Request, res: Response, next: () => void) => {
    const cfg = OAUTH_PROVIDERS[provider];
    const error = typeof req.query['error'] === 'string' ? req.query['error'] : undefined;
    const code = typeof req.query['code'] === 'string' ? req.query['code'] : undefined;
    const state = typeof req.query['state'] === 'string' ? req.query['state'] : undefined;
    const cookies = parseCookieHeader(req.headers.cookie);
    const stateNonce = cookies[STATE_COOKIE_NAME];

    // Separate GitHub App integration callback (no login popup cookie, 64-hex state):
    // Hand off to the SPA GitHubCallbackView, which validates state via Supabase Coordinator
    // without touching or replacing the user's Hyper Copilot login session.
    if (provider === 'github' && !stateNonce && code && state && /^[a-f0-9]{64}$/.test(state)) {
      next();
      return;
    }

    res.clearCookie(STATE_COOKIE_NAME, getStateCookieOptions(provider));

    // Check Supabase Auth PKCE callback first (custom /auth/<provider>/callback with ?code=... from Supabase)
    const supaPkce = !state ? consumeSupabasePkceNonce(provider, stateNonce) : { ok: false as const };
    if (supaPkce.ok) {
      if (error || !code) {
        res
          .status(400)
          .type('html')
          .send(renderOAuthCallbackHtml(provider, false, error || 'Authentication cancelled.'));
        return;
      }
      const supabaseAuth = getSupabaseAuthConfig();
      let accessToken: string | undefined;
      let profile: AuthUserSummary | undefined;
      let exchangeError: string | undefined;

      if (supabaseAuth) {
        try {
          const resp = await fetch(`${supabaseAuth.url}/auth/v1/token?grant_type=pkce`, {
            method: 'POST',
            headers: { apikey: supabaseAuth.anonKey, 'Content-Type': 'application/json' },
            body: JSON.stringify({ auth_code: code, code_verifier: supaPkce.codeVerifier }),
          });
          const data = (await resp.json().catch(() => ({}))) as {
            access_token?: string;
            msg?: string;
            error_description?: string;
            user?: {
              id?: string;
              email?: string;
              user_metadata?: { full_name?: string; name?: string; avatar_url?: string; picture?: string };
            };
          };
          if (!resp.ok || !data.access_token || !data.user?.id) {
            exchangeError = data.msg || data.error_description || 'Supabase PKCE exchange failed.';
          } else {
            accessToken = data.access_token;
            profile = {
              uid: data.user.id,
              email: data.user.email ?? null,
              displayName:
                data.user.user_metadata?.full_name ||
                data.user.user_metadata?.name ||
                data.user.email?.split('@')[0] ||
                null,
              photoURL: data.user.user_metadata?.avatar_url || data.user.user_metadata?.picture || null,
              provider,
            };
          }
        } catch {
          exchangeError = 'Supabase PKCE exchange failed.';
        }
      } else {
        const bridged = await callAuthBridge<{ accessToken?: string; user?: AuthUserSummary }>({
          action: 'oauth_pkce_exchange',
          code,
          codeVerifier: supaPkce.codeVerifier,
        });
        if (!bridged.ok || !bridged.data.accessToken) {
          exchangeError = bridged.ok ? 'PKCE exchange failed.' : bridged.error;
        } else {
          accessToken = bridged.data.accessToken;
          profile = bridged.data.user;
        }
      }

      if (!accessToken) {
        res
          .status(supabaseAuth ? 400 : 503)
          .type('html')
          .send(renderOAuthCallbackHtml(provider, false, exchangeError || 'Authentication failed.'));
        return;
      }

      const sessionId = crypto.randomBytes(32).toString('hex');
      saveOAuthSession(sessionId, provider, accessToken, profile);
      res.cookie(SESSION_COOKIE_NAME, sessionId, {
        ...SESSION_COOKIE_BASE,
        maxAge: SESSION_TTL_MS,
      });
      res.type('html').send(renderOAuthCallbackHtml(provider, true));
      return;
    }

    const consumed = consumeOAuthState(provider, state, stateNonce);
    if (error || !code || !consumed.ok) {
      res
        .status(400)
        .type('html')
        .send(renderOAuthCallbackHtml(provider, false, error || 'Invalid OAuth state'));
      return;
    }

    const clientId = process.env[cfg.clientIdEnv]?.trim();
    const clientSecret = process.env[cfg.clientSecretEnv]?.trim();
    const redirectUri = getRedirectUri(provider, 'runtime');

    if (!clientId || !clientSecret) {
      const bridged = await callAuthBridge<{ accessToken?: string; user?: AuthUserSummary }>({
        action: 'oauth_exchange',
        provider,
        code,
        redirectUri,
        codeVerifier: consumed.codeVerifier,
      });
      if (!bridged.ok || !bridged.data.accessToken) {
        res
          .status(bridged.ok ? 500 : bridged.status)
          .type('html')
          .send(renderOAuthCallbackHtml(provider, false, bridged.ok ? 'Token exchange failed' : bridged.error));
        return;
      }
      const sessionId = crypto.randomBytes(32).toString('hex');
      saveOAuthSession(sessionId, provider, bridged.data.accessToken, bridged.data.user);
      res.cookie(SESSION_COOKIE_NAME, sessionId, {
        ...SESSION_COOKIE_BASE,
        maxAge: SESSION_TTL_MS,
      });
      res.type('html').send(renderOAuthCallbackHtml(provider, true));
      return;
    }

    try {
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
      });
      if (cfg.usesPkce && consumed.codeVerifier) {
        body.set('code_verifier', consumed.codeVerifier);
      }

      const tokenResp = await fetch(cfg.tokenUrl, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
      });

      const tokenData = (await tokenResp.json()) as {
        access_token?: string;
        error?: string;
        error_description?: string;
      };
      if (!tokenResp.ok || !tokenData.access_token) {
        throw new Error(tokenData.error_description || tokenData.error || 'Token exchange failed');
      }

      const profile = await fetchOAuthProfile(provider, tokenData.access_token);
      const sessionId = crypto.randomBytes(32).toString('hex');
      saveOAuthSession(sessionId, provider, tokenData.access_token, profile);
      res.cookie(SESSION_COOKIE_NAME, sessionId, {
        ...SESSION_COOKIE_BASE,
        maxAge: SESSION_TTL_MS,
      });
      res.type('html').send(renderOAuthCallbackHtml(provider, true));
    } catch (err) {
      console.error(`${cfg.label} OAuth callback error:`, err instanceof Error ? err.message : 'unknown');
      // Avoid 502/503/504: AI Studio's Nginx proxy intercepts them with warmup.html.
      res
        .status(500)
        .type('html')
        .send(renderOAuthCallbackHtml(provider, false, 'Token exchange failed'));
    }
  };
}

export function registerOAuthRoutes(app: Express): void {
  // Read-only redirect metadata (never exposes secrets)
  app.get('/api/auth/callbacks', (_req, res) => {
    res.json(getAuthCallbacksSummary());
  });

  // Email 8-digit OTP via Supabase Auth
  app.post('/api/auth/email/send-otp', async (req, res) => {
    const parsed = emailSchema.safeParse(req.body?.email);
    if (!parsed.success) {
      res.status(400).json({ error: 'Enter a valid email address.' });
      return;
    }

    const email = parsed.data.toLowerCase();
    const supabaseAuth = getSupabaseAuthConfig();

    const cooldown = checkOtpSendCooldown(`email:${sha256Hex(email)}`);
    if (!cooldown.allowed) {
      res.status(429).json({
        error: `Wait ${cooldown.retryAfterSec}s before requesting another code.`,
        retryAfterSec: cooldown.retryAfterSec,
      });
      return;
    }

    if (!supabaseAuth) {
      const bridged = await callAuthBridge({ action: 'send_otp', email });
      if (!bridged.ok) {
        res.status(bridged.status).json({ error: bridged.error });
        return;
      }
      res.json({ ok: true, email, otpLength: OTP_LENGTH, cooldownSec: 30 });
      return;
    }

    try {
      const resp = await fetch(`${supabaseAuth.url}/auth/v1/otp`, {
        method: 'POST',
        headers: {
          apikey: supabaseAuth.anonKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email,
          create_user: true,
        }),
      });
      if (!resp.ok) {
        const data = (await resp.json().catch(() => ({}))) as { msg?: string; error_description?: string };
        res.status(400).json({
          error: data.msg || data.error_description || 'Could not send verification code.',
        });
        return;
      }
      res.json({ ok: true, email, otpLength: OTP_LENGTH, cooldownSec: 30 });
    } catch {
      res.status(500).json({ error: 'Could not send verification code.' });
    }
  });

  app.post('/api/auth/email/verify-otp', async (req, res) => {
    const parsed = otpVerifySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Enter a valid 8-digit code.' });
      return;
    }

    const email = parsed.data.email.toLowerCase();
    const supabaseAuth = getSupabaseAuthConfig();
    if (!supabaseAuth) {
      const bridged = await callAuthBridge<{ accessToken?: string; user?: AuthUserSummary }>({
        action: 'verify_otp',
        email,
        token: parsed.data.token,
      });
      if (!bridged.ok || !bridged.data.accessToken || !bridged.data.user) {
        res.status(bridged.ok ? 400 : bridged.status).json({
          error: bridged.ok ? 'Invalid or expired code.' : bridged.error,
        });
        return;
      }
      const sessionId = crypto.randomBytes(32).toString('hex');
      saveOAuthSession(sessionId, 'email', bridged.data.accessToken, bridged.data.user);
      res.cookie(SESSION_COOKIE_NAME, sessionId, {
        ...SESSION_COOKIE_BASE,
        maxAge: SESSION_TTL_MS,
      });
      res.json({ ok: true, user: bridged.data.user });
      return;
    }

    try {
      const resp = await fetch(`${supabaseAuth.url}/auth/v1/verify`, {
        method: 'POST',
        headers: {
          apikey: supabaseAuth.anonKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          type: 'email',
          email,
          token: parsed.data.token,
        }),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        access_token?: string;
        msg?: string;
        error_description?: string;
        user?: { id?: string; email?: string; user_metadata?: { full_name?: string; name?: string; avatar_url?: string } };
      };
      if (!resp.ok || !data.access_token || !data.user?.id) {
        res.status(400).json({
          error: data.msg || data.error_description || 'Invalid or expired code.',
        });
        return;
      }

      const userSummary: AuthUserSummary = {
        uid: data.user.id,
        email: data.user.email || email,
        displayName:
          data.user.user_metadata?.full_name ||
          data.user.user_metadata?.name ||
          email.split('@')[0] ||
          null,
        photoURL: data.user.user_metadata?.avatar_url ?? null,
        provider: 'email',
      };

      const sessionId = crypto.randomBytes(32).toString('hex');
      saveOAuthSession(sessionId, 'email', data.access_token, userSummary);
      res.cookie(SESSION_COOKIE_NAME, sessionId, {
        ...SESSION_COOKIE_BASE,
        maxAge: SESSION_TTL_MS,
      });
      res.json({ ok: true, user: userSummary });
    } catch {
      res.status(500).json({ error: 'Verification failed.' });
    }
  });

  // Authorization URL generators
  app.get('/api/auth/github/url', handleStartAuth('github'));
  app.get('/api/auth/google/url', handleStartAuth('google'));

  // Callback handlers (both with and without trailing slash)
  app.get(
    ['/auth/github/callback', '/auth/github/callback/'],
    handleAuthCallback('github'),
  );
  app.get(
    ['/auth/google/callback', '/auth/google/callback/'],
    handleAuthCallback('google'),
  );

  // Session status (never exposes access token)
  app.get('/api/auth/status', (req, res) => {
    const cookies = parseCookieHeader(req.headers.cookie);
    const session = getOAuthSession(cookies[SESSION_COOKIE_NAME]);
    res.json({
      connected: Boolean(session),
      provider: session?.provider ?? null,
      user: session?.user ?? null,
    });
  });

  // CSRF-protected logout for SameSite=None cookie sessions
  app.post('/api/auth/logout', (req, res) => {
    if (!isAllowedRequestOrigin(req.headers.origin)) {
      res.status(403).json({ error: 'Forbidden origin' });
      return;
    }
    const cookies = parseCookieHeader(req.headers.cookie);
    deleteOAuthSession(cookies[SESSION_COOKIE_NAME]);
    res.clearCookie(SESSION_COOKIE_NAME, SESSION_COOKIE_BASE);
    res.json({ ok: true });
  });
}
