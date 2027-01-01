import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildAuthorizationUrl,
  buildSupabaseAuthorizeUrl,
  checkOtpSendCooldown,
  consumeOAuthState,
  consumeSupabasePkceNonce,
  createOAuthState,
  deleteOAuthSession,
  emailSchema,
  getAllowedOrigins,
  getAuthCallbacksSummary,
  getOAuthSession,
  getPublicRedirectDomain,
  getRedirectUri,
  isAllowedRequestOrigin,
  otpVerifySchema,
  parseCookieHeader,
  renderOAuthCallbackHtml,
  saveOAuthSession,
  saveSupabasePkceNonce,
} from './oauthCallbacks.ts';

test('configures exact public domain and GitHub/Google callback URLs', () => {
  const prevDomain = process.env['AUTH_REDIRECT_DOMAIN'];
  const prevAppUrl = process.env['APP_URL'];
  delete process.env['AUTH_REDIRECT_DOMAIN'];
  process.env['APP_URL'] = 'https://preview.example.run.app/';

  try {
    assert.equal(getPublicRedirectDomain(), 'https://hypercopilot.web.app');
    assert.equal(getRedirectUri('github', 'public'), 'https://hypercopilot.web.app/auth/github/callback');
    assert.equal(getRedirectUri('google', 'public'), 'https://hypercopilot.web.app/auth/google/callback');
    assert.equal(getRedirectUri('github', 'runtime'), 'https://preview.example.run.app/auth/github/callback');
    assert.equal(getRedirectUri('google', 'runtime'), 'https://preview.example.run.app/auth/google/callback');

    const summary = getAuthCallbacksSummary();
    assert.equal(summary.publicDomain, 'https://hypercopilot.web.app');
    assert.equal(summary.otpLength, 8);
    assert.equal(summary.providers.length, 2);
  } finally {
    process.env['AUTH_REDIRECT_DOMAIN'] = prevDomain;
    process.env['APP_URL'] = prevAppUrl;
  }
});

test('enforces strict origin allowlist without wildcards', () => {
  const prevAppUrl = process.env['APP_URL'];
  process.env['APP_URL'] = 'https://ais-dev-test.run.app';
  try {
    const origins = getAllowedOrigins();
    assert.ok(origins.includes('https://hypercopilot.web.app'));
    assert.ok(origins.includes('https://ais-dev-test.run.app'));
    assert.equal(isAllowedRequestOrigin('https://hypercopilot.web.app'), true);
    assert.equal(isAllowedRequestOrigin('https://ais-dev-test.run.app'), true);
    assert.equal(isAllowedRequestOrigin('https://evil.run.app'), false);
    assert.equal(isAllowedRequestOrigin(undefined), false);
  } finally {
    process.env['APP_URL'] = prevAppUrl;
  }
});

test('binds single-use OAuth state to provider and browser nonce cookie', () => {
  const github = createOAuthState('github');
  assert.ok(github.state.length >= 32);
  assert.ok(github.nonce.length >= 32);
  assert.ok(github.codeChallenge);

  // Wrong provider fails closed and consumes the single-use state
  assert.equal(consumeOAuthState('google', github.state, github.nonce).ok, false);
  assert.equal(consumeOAuthState('github', github.state, github.nonce).ok, false);

  // Wrong nonce fails closed
  const googleBad = createOAuthState('google');
  assert.equal(consumeOAuthState('google', googleBad.state, 'wrong-nonce').ok, false);

  // Valid match succeeds once and returns PKCE verifier
  const googleOk = createOAuthState('google');
  const first = consumeOAuthState('google', googleOk.state, googleOk.nonce);
  assert.equal(first.ok, true);
  if (first.ok) assert.equal(first.codeVerifier, googleOk.codeVerifier);
  assert.equal(consumeOAuthState('google', googleOk.state, googleOk.nonce).ok, false);
});

test('builds authorization URLs with PKCE and APP_URL redirect URI', () => {
  const prevId = process.env['GOOGLE_CLIENT_ID'];
  const prevApp = process.env['APP_URL'];
  process.env['GOOGLE_CLIENT_ID'] = 'test-google-client-id';
  process.env['APP_URL'] = 'https://ais-dev-test.run.app';
  try {
    const built = buildAuthorizationUrl('google', { state: 'abc', codeChallenge: 'chal123' });
    assert.ok(!('error' in built));
    if (!('error' in built)) {
      const parsed = new URL(built.url);
      assert.equal(parsed.origin, 'https://accounts.google.com');
      assert.equal(parsed.searchParams.get('redirect_uri'), 'https://ais-dev-test.run.app/auth/google/callback');
      assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(parsed.searchParams.get('code_challenge'), 'chal123');
    }
  } finally {
    process.env['GOOGLE_CLIENT_ID'] = prevId;
    process.env['APP_URL'] = prevApp;
  }
});

test('validates email addresses, 8-digit OTP codes, and resend cooldown', () => {
  assert.equal(emailSchema.safeParse('user@example.com').success, true);
  assert.equal(emailSchema.safeParse('not-an-email').success, false);

  assert.equal(otpVerifySchema.safeParse({ email: 'user@example.com', token: '12345678' }).success, true);
  assert.equal(otpVerifySchema.safeParse({ email: 'user@example.com', token: '123456' }).success, false);
  assert.equal(otpVerifySchema.safeParse({ email: 'user@example.com', token: '1234567a' }).success, false);

  const key = `test-otp-${Date.now()}`;
  const first = checkOtpSendCooldown(key, 1000);
  assert.equal(first.allowed, true);
  const blocked = checkOtpSendCooldown(key, 11000);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSec, 20);
  const after = checkOtpSendCooldown(key, 32000);
  assert.equal(after.allowed, true);
});

test('parses cookies, stores server-side sessions, and escapes callback HTML', () => {
  const parsed = parseCookieHeader('foo=bar; oauth_state_nonce=abc%20123');
  assert.equal(parsed['foo'], 'bar');
  assert.equal(parsed['oauth_state_nonce'], 'abc 123');

  saveOAuthSession('sess-test-1', 'github', 'secret-token-never-in-html');
  assert.equal(getOAuthSession('sess-test-1')?.provider, 'github');
  deleteOAuthSession('sess-test-1');
  assert.equal(getOAuthSession('sess-test-1'), null);

  const html = renderOAuthCallbackHtml('github', false, '</script><script>alert(1)</script>');
  assert.ok(!html.includes('</script><script>alert(1)'));
  assert.ok(html.includes('\\u003c/script>'));
  assert.ok(html.includes('window.location.origin'));
  assert.ok(!html.includes('secret-token-never-in-html'));
});

test('builds Supabase Auth PKCE URL pointing to custom callback paths and consumes nonce once', () => {
  const prevApp = process.env['APP_URL'];
  process.env['APP_URL'] = 'https://ais-dev-test.run.app';
  try {
    const built = buildSupabaseAuthorizeUrl('google', { codeChallenge: 'pkce-chal-123' });
    const parsed = new URL(built.url);
    assert.equal(parsed.pathname, '/auth/v1/authorize');
    assert.equal(parsed.searchParams.get('provider'), 'google');
    assert.equal(parsed.searchParams.get('redirect_to'), 'https://ais-dev-test.run.app/auth/google/callback');
    assert.equal(parsed.searchParams.get('code_challenge'), 'pkce-chal-123');
    assert.equal(parsed.searchParams.get('code_challenge_method'), 's256');

    saveSupabasePkceNonce('google', 'nonce-abc', 'verifier-xyz');
    assert.equal(consumeSupabasePkceNonce('github', 'nonce-abc').ok, false);
    // Consumed on wrong provider mismatch -> fails closed
    saveSupabasePkceNonce('google', 'nonce-ok', 'verifier-ok');
    const ok = consumeSupabasePkceNonce('google', 'nonce-ok');
    assert.equal(ok.ok, true);
    if (ok.ok) assert.equal(ok.codeVerifier, 'verifier-ok');
    assert.equal(consumeSupabasePkceNonce('google', 'nonce-ok').ok, false);
  } finally {
    process.env['APP_URL'] = prevApp;
  }
});
