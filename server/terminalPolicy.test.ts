import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildStrippedSandboxEnv,
  redactSensitiveOutput,
  validateSandboxCommand,
} from './terminalPolicy';

test('allows safe single commands and blocks shell chaining', () => {
  assert.equal(validateSandboxCommand('node -v').ok, true);
  assert.equal(validateSandboxCommand('python3 --version').ok, true);
  assert.equal(validateSandboxCommand('ls -la').ok, true);
  assert.equal(validateSandboxCommand('node -v && cat /etc/passwd').ok, false);
  assert.equal(validateSandboxCommand('ls | grep secret').ok, false);
  assert.equal(validateSandboxCommand('rm -rf /').ok, false);
  assert.equal(validateSandboxCommand('curl https://evil.com').ok, false);
  assert.equal(validateSandboxCommand('cat ../../.env').ok, false);
  assert.equal(validateSandboxCommand('node -e "console.log(process.env)"').ok, false);
});

test('strips server secrets from child sandbox environment and redacts output', () => {
  const prev = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'AIzaSyFakeKeyForTesting1234567890';
  const env = buildStrippedSandboxEnv('/tmp/sandbox');
  assert.equal(env.GEMINI_API_KEY, undefined);
  assert.equal(env.SECRET_VAULT_KEY, undefined);
  assert.equal(env.HOME, '/tmp/sandbox');
  process.env.GEMINI_API_KEY = prev;

  const redacted = redactSensitiveOutput('Found key AIzaSyFakeKeyForTesting1234567890 and ghp_1234567890abcdefghijkl');
  assert.equal(redacted.includes('AIzaSyFakeKeyForTesting1234567890'), false);
  assert.equal(redacted.includes('ghp_1234567890abcdefghijkl'), false);
});
