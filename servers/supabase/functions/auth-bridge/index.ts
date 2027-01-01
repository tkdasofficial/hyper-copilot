// Hyper Copilot — Supabase Edge Function: Auth Bridge
// Enables Email 8-digit OTP, GitHub OAuth, and Google OAuth using credentials
// stored strictly inside Supabase Cloud Secrets (SUPABASE_ANON_KEY,
// GITHUB_CLIENT_ID/SECRET, GOOGLE_CLIENT_ID/SECRET) — so the Express preview
// server never needs duplicated secrets in AI Studio.
//
// Security invariants:
// - Explicit redirect_uri allowlist (origin + exact callback path only).
// - NEVER returns client secrets or service-role keys.
// - Express keeps browser-bound CSRF state, PKCE S256, and HttpOnly session cookies.

import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';

const ALLOWED_ORIGINS = new Set([
  'https://hypercopilot.web.app',
  'https://ais-dev-umelsdmmti2aoagov6t3id-944801376647.asia-southeast1.run.app',
  'https://ais-pre-umelsdmmti2aoagov6t3id-944801376647.asia-southeast1.run.app',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
]);

const PROVIDERS = {
  github: {
    callbackPath: '/auth/github/callback',
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    clientIdEnv: 'GITHUB_CLIENT_ID',
    clientSecretEnv: 'GITHUB_CLIENT_SECRET',
    scope: 'read:user user:email',
  },
  google: {
    callbackPath: '/auth/google/callback',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    clientIdEnv: 'GOOGLE_CLIENT_ID',
    clientSecretEnv: 'GOOGLE_CLIENT_SECRET',
    scope: 'openid email profile',
  },
} as const;

type ProviderId = keyof typeof PROVIDERS;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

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

function isAllowedRedirectUri(provider: ProviderId, raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return ALLOWED_ORIGINS.has(parsed.origin) && parsed.pathname === PROVIDERS[provider].callbackPath;
  } catch {
    return false;
  }
}

async function fetchUserProfile(provider: ProviderId, accessToken: string) {
  try {
    if (provider === 'google') {
      const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) return undefined;
      const d = (await res.json()) as { sub?: string; email?: string; name?: string; picture?: string };
      if (!d.sub) return undefined;
      return {
        uid: `google:${d.sub}`,
        email: d.email ?? null,
        displayName: d.name ?? null,
        photoURL: d.picture ?? null,
        provider: 'google',
      };
    }
    const res = await fetch('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'HyperCopilot-AuthBridge/1.0',
      },
    });
    if (!res.ok) return undefined;
    const d = (await res.json()) as { id?: number; login?: string; name?: string; email?: string | null; avatar_url?: string };
    if (!d.id) return undefined;
    return {
      uid: `github:${d.id}`,
      email: d.email ?? null,
      displayName: d.name || d.login || null,
      photoURL: d.avatar_url ?? null,
      provider: 'github',
    };
  } catch {
    return undefined;
  }
}

serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (req.method !== 'POST') return json({ ok: false, error: 'Method not allowed.' }, 405);

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return json({ ok: false, error: 'Invalid JSON body.' }, 400);
  }

  const action = String(body.action ?? '').trim();
  const supabaseUrl = getEnv('SUPABASE_URL').replace(/\/+$/, '');
  const anonKey = getEnv('SUPABASE_ANON_KEY');

  if (action === 'status') {
    return json({
      ok: true,
      service: 'auth-bridge',
      emailOtpConfigured: Boolean(supabaseUrl && anonKey),
      githubConfigured: Boolean(getEnv('GITHUB_CLIENT_ID') && getEnv('GITHUB_CLIENT_SECRET')),
      googleConfigured: Boolean(getEnv('GOOGLE_CLIENT_ID') && getEnv('GOOGLE_CLIENT_SECRET')),
    });
  }

  if (action === 'send_otp') {
    const email = String(body.email ?? '').trim().toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return json({ ok: false, error: 'Enter a valid email address.' }, 400);
    }
    if (!supabaseUrl || !anonKey) {
      return json({ ok: false, error: 'Email sign-in is not configured.' }, 503);
    }
    const resp = await fetch(`${supabaseUrl}/auth/v1/otp`, {
      method: 'POST',
      headers: { apikey: anonKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, create_user: true }),
    });
    if (!resp.ok) {
      const data = (await resp.json().catch(() => ({}))) as { msg?: string; error_description?: string };
      return json({ ok: false, error: data.msg || data.error_description || 'Could not send verification code.' }, 400);
    }
    return json({ ok: true, email, otpLength: 8, cooldownSec: 30 });
  }

  if (action === 'verify_otp') {
    const email = String(body.email ?? '').trim().toLowerCase();
    const token = String(body.token ?? '').trim();
    if (!email || !/^\d{8}$/.test(token)) {
      return json({ ok: false, error: 'Enter a valid email and 8-digit code.' }, 400);
    }
    if (!supabaseUrl || !anonKey) {
      return json({ ok: false, error: 'Email sign-in is not configured.' }, 503);
    }
    const resp = await fetch(`${supabaseUrl}/auth/v1/verify`, {
      method: 'POST',
      headers: { apikey: anonKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'email', email, token }),
    });
    const data = (await resp.json().catch(() => ({}))) as {
      access_token?: string;
      msg?: string;
      error_description?: string;
      user?: { id?: string; email?: string; user_metadata?: { full_name?: string; name?: string; avatar_url?: string } };
    };
    if (!resp.ok || !data.access_token || !data.user?.id) {
      return json({ ok: false, error: data.msg || data.error_description || 'Invalid or expired code.' }, 400);
    }
    return json({
      ok: true,
      accessToken: data.access_token,
      user: {
        uid: data.user.id,
        email: data.user.email || email,
        displayName:
          data.user.user_metadata?.full_name ||
          data.user.user_metadata?.name ||
          email.split('@')[0] ||
          null,
        photoURL: data.user.user_metadata?.avatar_url ?? null,
        provider: 'email',
      },
    });
  }

  if (action === 'oauth_pkce_exchange') {
    const authCode = String(body.code ?? '').trim();
    const codeVerifier = String(body.codeVerifier ?? '').trim();
    if (!authCode || !codeVerifier) {
      return json({ ok: false, error: 'Missing PKCE code or verifier.' }, 400);
    }
    if (!supabaseUrl || !anonKey) {
      return json({ ok: false, error: 'Supabase Auth is not configured.' }, 503);
    }
    const resp = await fetch(`${supabaseUrl}/auth/v1/token?grant_type=pkce`, {
      method: 'POST',
      headers: { apikey: anonKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ auth_code: authCode, code_verifier: codeVerifier }),
    });
    const data = (await resp.json().catch(() => ({}))) as {
      access_token?: string;
      msg?: string;
      error_description?: string;
      user?: {
        id?: string;
        email?: string;
        app_metadata?: { provider?: string };
        user_metadata?: { full_name?: string; name?: string; avatar_url?: string; picture?: string };
      };
    };
    if (!resp.ok || !data.access_token || !data.user?.id) {
      return json({ ok: false, error: data.msg || data.error_description || 'PKCE token exchange failed.' }, 400);
    }
    const rawProv = data.user.app_metadata?.provider;
    const prov = rawProv === 'github' || rawProv === 'google' ? rawProv : 'email';
    return json({
      ok: true,
      accessToken: data.access_token,
      user: {
        uid: data.user.id,
        email: data.user.email ?? null,
        displayName:
          data.user.user_metadata?.full_name ||
          data.user.user_metadata?.name ||
          data.user.email?.split('@')[0] ||
          null,
        photoURL: data.user.user_metadata?.avatar_url || data.user.user_metadata?.picture || null,
        provider: prov,
      },
    });
  }

  if (action === 'oauth_authorize_url' || action === 'oauth_exchange') {
    const provider = String(body.provider ?? '').trim() as ProviderId;
    if (provider !== 'github' && provider !== 'google') {
      return json({ ok: false, error: 'Unsupported OAuth provider.' }, 400);
    }
    const cfg = PROVIDERS[provider];
    const redirectUri = String(body.redirectUri ?? '').trim();
    if (!isAllowedRedirectUri(provider, redirectUri)) {
      return json({ ok: false, error: 'Callback URL is not allowlisted.' }, 400);
    }
    const clientId = getEnv(cfg.clientIdEnv);
    const clientSecret = getEnv(cfg.clientSecretEnv);
    if (!clientId || !clientSecret) {
      return json({ ok: false, error: `${provider === 'github' ? 'GitHub' : 'Google'} sign-in is not configured.` }, 503);
    }

    if (action === 'oauth_authorize_url') {
      const state = String(body.state ?? '').trim();
      const codeChallenge = String(body.codeChallenge ?? '').trim();
      if (!state) return json({ ok: false, error: 'OAuth state is required.' }, 400);
      const search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: cfg.scope,
        state,
      });
      if (codeChallenge) {
        search.set('code_challenge', codeChallenge);
        search.set('code_challenge_method', 'S256');
      }
      return json({ ok: true, url: `${cfg.authorizeUrl}?${search.toString()}`, redirectUri });
    }

    const code = String(body.code ?? '').trim();
    const codeVerifier = String(body.codeVerifier ?? '').trim();
    if (!code) return json({ ok: false, error: 'Authorization code is required.' }, 400);

    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: redirectUri,
    });
    if (codeVerifier) params.set('code_verifier', codeVerifier);

    const tokenResp = await fetch(cfg.tokenUrl, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params,
    });
    const tokenData = (await tokenResp.json().catch(() => ({}))) as {
      access_token?: string;
      error?: string;
      error_description?: string;
    };
    if (!tokenResp.ok || !tokenData.access_token) {
      return json({ ok: false, error: tokenData.error_description || tokenData.error || 'Token exchange failed.' }, 400);
    }
    const user = await fetchUserProfile(provider, tokenData.access_token);
    return json({ ok: true, accessToken: tokenData.access_token, user });
  }

  return json({ ok: false, error: `Unsupported action: ${action}` }, 400);
});
