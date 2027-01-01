import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import {
  clearCachedInstallationToken,
  generateGitHubAppJwt,
  getCachedInstallationToken,
  hmacSha256Hex,
  pemToPkcs8Bytes,
  setCachedInstallationToken,
  verifyServiceSignature,
  verifyWebhookSignature,
} from './src/auth.ts';
import {
  assertGitHubApiUrl,
  checkRateLimit,
  EXACT_CALLBACK_URL,
  getOperationRisk,
  isAllowedLogRedirectHost,
  isAllowedOperation,
  isSecretFilePath,
  redactSecrets,
  sanitizeRepoPath,
  validateAndApplyPatch,
  validateBranch,
  validateOwnerRepo,
  validateVarOrSecretName,
} from './src/policy.ts';
import worker from './src/index.ts';

test('verifyServiceSignature validates HMAC, replay window, and rejects tampering', async () => {
  const secret = 'test-shared-secret-value';
  const body = JSON.stringify({ userId: 'u1', operation: 'list_repos' });
  const now = 1_700_000_000_000;
  const ts = String(now);
  const sig = await hmacSha256Hex(secret, `${ts}.${body}`);

  const valid = await verifyServiceSignature({
    sharedSecret: secret,
    timestampHeader: ts,
    signatureHeader: sig,
    rawBody: body,
    nowMs: now + 5_000,
  });
  assert.equal(valid.ok, true);

  const expired = await verifyServiceSignature({
    sharedSecret: secret,
    timestampHeader: String(now - 6 * 60 * 1000),
    signatureHeader: await hmacSha256Hex(secret, `${now - 6 * 60 * 1000}.${body}`),
    rawBody: body,
    nowMs: now,
  });
  assert.equal(expired.ok, false);

  const tampered = await verifyServiceSignature({
    sharedSecret: secret,
    timestampHeader: ts,
    signatureHeader: sig,
    rawBody: body + ' ',
    nowMs: now,
  });
  assert.equal(tampered.ok, false);

  const missing = await verifyServiceSignature({
    sharedSecret: undefined,
    timestampHeader: ts,
    signatureHeader: sig,
    rawBody: body,
    nowMs: now,
  });
  assert.equal(missing.ok, false);
});

test('verifyWebhookSignature validates GitHub X-Hub-Signature-256 header', async () => {
  const secret = 'whsec_test_12345';
  const payload = JSON.stringify({ action: 'created', installation: { id: 42 } });
  const expected = `sha256=${await hmacSha256Hex(secret, payload)}`;

  assert.equal(await verifyWebhookSignature(secret, expected, payload), true);
  assert.equal(await verifyWebhookSignature(secret, expected, payload + 'x'), false);
  assert.equal(await verifyWebhookSignature(secret, 'sha1=deadbeef', payload), false);
  assert.equal(await verifyWebhookSignature(undefined, expected, payload), false);
});

test('generateGitHubAppJwt signs valid RS256 JWT using ephemeral PKCS#8 key', async () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const jwt = await generateGitHubAppJwt('123456', privateKey, 1_700_000_000);
  const parts = jwt.split('.');
  assert.equal(parts.length, 3);

  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  assert.equal(header.alg, 'RS256');
  assert.equal(claims.iss, '123456');
  assert.equal(claims.iat, 1_700_000_000 - 60);
  assert.equal(claims.exp, 1_700_000_000 + 540);

  assert.throws(
    () => pemToPkcs8Bytes('-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----'),
    /PKCS#8/,
  );
});

test('installation token cache refreshes 2 minutes before expiration', () => {
  const id = 99991;
  clearCachedInstallationToken(id);
  const future = new Date(Date.now() + 10 * 60_000).toISOString();
  setCachedInstallationToken(id, 'tok-fresh', future);
  assert.equal(getCachedInstallationToken(id), 'tok-fresh');

  const expiringSoon = new Date(Date.now() + 60_000).toISOString();
  setCachedInstallationToken(id, 'tok-soon', expiringSoon);
  assert.equal(getCachedInstallationToken(id), null);
  clearCachedInstallationToken(id);
});

test('policy enforces allowlist, approval gates, secret redaction, and SSRF guard', () => {
  assert.equal(isAllowedOperation('patch_file'), true);
  assert.equal(isAllowedOperation('force_push_branch'), false);
  assert.equal(isAllowedOperation('read_secret_value'), false);

  assert.deepEqual(getOperationRisk('delete_repo'), { riskLevel: 'destructive', approvalRequired: true });
  assert.deepEqual(getOperationRisk('upsert_secret'), { riskLevel: 'sensitive', approvalRequired: true });
  assert.deepEqual(getOperationRisk('list_repos'), { riskLevel: 'normal', approvalRequired: false });

  assert.equal(isSecretFilePath('.env'), true);
  assert.equal(isSecretFilePath('.env.production'), true);
  assert.equal(isSecretFilePath('.env.example'), false);
  assert.equal(isSecretFilePath('keys/app.pem'), true);
  assert.equal(isSecretFilePath('src/index.ts'), false);

  assert.equal(sanitizeRepoPath('../etc/passwd'), null);
  assert.equal(sanitizeRepoPath('/abs/path.ts'), null);
  assert.equal(sanitizeRepoPath('src/app.ts'), 'src/app.ts');

  assert.deepEqual(validateOwnerRepo('tkdasofficial', 'hyper-copilot'), {
    owner: 'tkdasofficial',
    repo: 'hyper-copilot',
  });
  assert.equal(validateOwnerRepo('..', 'repo'), null);
  assert.equal(validateBranch('feature/add-gateway'), 'feature/add-gateway');
  assert.equal(validateBranch('main..evil'), null);
  assert.equal(validateVarOrSecretName('GITHUB_TOKEN'), null);
  assert.equal(validateVarOrSecretName('DEPLOY_TARGET'), 'DEPLOY_TARGET');

  const fakeCf = `cfk_${'a'.repeat(32)}`;
  const fakeSbp = `sbp_${'b'.repeat(32)}`;
  const fakeGh = `ghp_${'c'.repeat(30)}`;
  const redacted = redactSecrets(`cf=${fakeCf} sb=${fakeSbp} gh=${fakeGh}`);
  assert.equal(redacted.includes(fakeCf), false);
  assert.equal(redacted.includes(fakeSbp), false);
  assert.equal(redacted.includes(fakeGh), false);

  assert.equal(assertGitHubApiUrl('/repos/a/b'), 'https://api.github.com/repos/a/b');
  assert.throws(() => assertGitHubApiUrl('//evil.example/api'));
  assert.equal(isAllowedLogRedirectHost('pipelines.actions.githubusercontent.com'), true);
  assert.equal(isAllowedLogRedirectHost('evil.example.com'), false);
});

test('validateAndApplyPatch aborts on mismatch and generates unified diff on match', () => {
  const okRes = validateAndApplyPatch({
    filePath: 'src/app.ts',
    currentContent: 'const port = 3000;\nconsole.log(port);',
    search: '3000',
    replace: '8080',
    expectedOccurrences: 1,
  });
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(okRes.replacements, 1);
    assert.match(okRes.updatedContent, /8080/);
    assert.match(okRes.diff, /--- a\/src\/app\.ts/);
    assert.match(okRes.diff, /-const port = 3000;/);
    assert.match(okRes.diff, /\+const port = 8080;/);
  }

  const mismatch = validateAndApplyPatch({
    filePath: 'src/app.ts',
    currentContent: 'dup dup',
    search: 'dup',
    replace: 'one',
    expectedOccurrences: 1,
  });
  assert.equal(mismatch.ok, false);
});

test('rate limiter enforces max calls per minute', () => {
  const key = 'test-rl-key';
  const now = 1_700_000_000_000;
  assert.equal(checkRateLimit(key, 2, now), true);
  assert.equal(checkRateLimit(key, 2, now), true);
  assert.equal(checkRateLimit(key, 2, now), false);
  assert.equal(checkRateLimit(key, 2, now + 61_000), true);
});

test('worker enforces health metadata, 401 HMAC guard, 403 allowlist, and 409 approval gate', async () => {
  const env = { GITHUB_GATEWAY_SHARED_SECRET: 'unit-test-shared-secret' };

  const healthRes = await worker.fetch(new Request('https://gw.example/health'), env);
  assert.equal(healthRes.status, 200);
  const health = (await healthRes.json()) as {
    ok: boolean;
    callbackUrl: string;
    serviceAuthConfigured: boolean;
    appConfigured: boolean;
  };
  assert.equal(health.ok, true);
  assert.equal(health.callbackUrl, EXACT_CALLBACK_URL);
  assert.equal(health.serviceAuthConfigured, true);
  assert.equal(health.appConfigured, false);

  // Unsigned request rejected with 401
  const unauthRes = await worker.fetch(
    new Request('https://gw.example/internal/github/execute', {
      method: 'POST',
      body: JSON.stringify({ userId: 'u1', operation: 'list_repos' }),
    }),
    env,
  );
  assert.equal(unauthRes.status, 401);

  // Signed disallowed operation rejected with 403
  const ts = String(Date.now());
  const badOpBody = JSON.stringify({ userId: 'u1', operation: 'not_allowed_op' });
  const badOpSig = await hmacSha256Hex(env.GITHUB_GATEWAY_SHARED_SECRET, `${ts}.${badOpBody}`);
  const forbiddenRes = await worker.fetch(
    new Request('https://gw.example/internal/github/execute', {
      method: 'POST',
      headers: { 'x-hc-timestamp': ts, 'x-hc-signature': badOpSig },
      body: badOpBody,
    }),
    env,
  );
  assert.equal(forbiddenRes.status, 403);

  // Signed destructive operation without approval rejected with 409
  const delBody = JSON.stringify({ userId: 'u1', installationId: 123, operation: 'delete_repo', params: { owner: 'a', repo: 'b' } });
  const delSig = await hmacSha256Hex(env.GITHUB_GATEWAY_SHARED_SECRET, `${ts}.${delBody}`);
  const gateRes = await worker.fetch(
    new Request('https://gw.example/internal/github/execute', {
      method: 'POST',
      headers: { 'x-hc-timestamp': ts, 'x-hc-signature': delSig },
      body: delBody,
    }),
    env,
  );
  assert.equal(gateRes.status, 409);
  const gateJson = (await gateRes.json()) as { approvalRequired: boolean; riskLevel: string };
  assert.equal(gateJson.approvalRequired, true);
  assert.equal(gateJson.riskLevel, 'destructive');
});
