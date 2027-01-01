import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildStrippedSandboxEnv,
  redactSensitiveOutput,
  validatePackageSpec,
  validateSandboxCommand,
} from './terminalPolicy.ts';
import { probeRuntimeEnvironment, runSmartTerminalPrompt } from './terminalRunner.ts';
import { detectsPlatformOpIntent } from './platformOps.ts';

test('allows safe single commands and blocks shell chaining, root package managers, and sensitive subcommands', () => {
  assert.equal(validateSandboxCommand('node -v').ok, true);
  assert.equal(validateSandboxCommand('python3 --version').ok, true);
  assert.equal(validateSandboxCommand('supabase --version').ok, true);
  assert.equal(validateSandboxCommand('npm install --no-audit --no-fund lodash').ok, true);
  assert.equal(validateSandboxCommand('ls -la').ok, true);

  assert.equal(validateSandboxCommand('node -v && cat /etc/passwd').ok, false);
  assert.equal(validateSandboxCommand('ls | grep secret').ok, false);
  assert.equal(validateSandboxCommand('rm -rf /').ok, false);
  assert.equal(validateSandboxCommand('apt-get install python3').ok, false);
  assert.equal(validateSandboxCommand('npm install -g supabase').ok, false);
  assert.equal(validateSandboxCommand('supabase login').ok, false);
  assert.equal(validateSandboxCommand('supabase db reset').ok, false);
  assert.equal(validateSandboxCommand('curl https://evil.com').ok, false);
  assert.equal(validateSandboxCommand('cat ../../.env').ok, false);
  assert.equal(validateSandboxCommand('node -e "console.log(process.env)"').ok, false);
});

test('validates npm and pip package specs strictly against flags, URLs, and injection', () => {
  assert.equal(validatePackageSpec('lodash', 'npm').ok, true);
  assert.equal(validatePackageSpec('@types/node@22.0.0', 'npm').ok, true);
  assert.equal(validatePackageSpec('supabase', 'npm').ok, true);
  assert.equal(validatePackageSpec('--global', 'npm').ok, false);
  assert.equal(validatePackageSpec('https://evil.com/pkg.tgz', 'npm').ok, false);
  assert.equal(validatePackageSpec('foo;rm -rf /', 'npm').ok, false);

  assert.equal(validatePackageSpec('requests==2.32.0', 'pip').ok, true);
  assert.equal(validatePackageSpec('httpx[http2]', 'pip').ok, true);
  assert.equal(validatePackageSpec('--break-system-packages', 'pip').ok, false);
  assert.equal(validatePackageSpec('git+https://evil.com/x.git', 'pip').ok, false);
});

test('strips server secrets from child sandbox environment, prepends bin paths, and redacts output', () => {
  const prev = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'AIzaSyFakeKeyForTesting1234567890';
  const env = buildStrippedSandboxEnv('/tmp/sandbox', ['/app/node_modules/.bin']);
  assert.equal(env.GEMINI_API_KEY, undefined);
  assert.equal(env.SECRET_VAULT_KEY, undefined);
  assert.equal(env.HOME, '/tmp/sandbox');
  assert.ok(env.PATH?.includes('/tmp/sandbox/node_modules/.bin'));
  assert.ok(env.PATH?.includes('/app/node_modules/.bin'));
  process.env.GEMINI_API_KEY = prev;

  const redacted = redactSensitiveOutput(
    'Key AIzaSyFakeKeyForTesting1234567890 gh ghp_1234567890abcdefghijkl sb sbp_1234567890abcdefghijkl',
  );
  assert.equal(redacted.includes('AIzaSyFakeKeyForTesting1234567890'), false);
  assert.equal(redacted.includes('ghp_1234567890abcdefghijkl'), false);
  assert.equal(redacted.includes('sbp_1234567890abcdefghijkl'), false);
});

test('probeRuntimeEnvironment returns real live versions and honest non-root notice', async () => {
  const report = await probeRuntimeEnvironment('test-env-owner', 'default');
  const byName = new Map(report.tools.map((t) => [t.name, t]));
  assert.equal(byName.get('node')?.installed, true);
  assert.equal(byName.get('npm')?.installed, true);
  assert.equal(byName.get('supabase')?.installed, true);
  assert.equal(byName.get('python3')?.installed, true);
  assert.ok(report.honestNotice.length > 20);
});

test('runSmartTerminalPrompt handles install supabase cli, install python, check env, and OS-only tools honestly', async () => {
  assert.equal(detectsPlatformOpIntent('install supabase cli'), true);
  assert.equal(detectsPlatformOpIntent('install python'), true);
  assert.equal(detectsPlatformOpIntent('pip install requests'), true);
  assert.equal(detectsPlatformOpIntent('check environment'), true);

  const supa = await runSmartTerminalPrompt({ ownerId: 'test-term-owner', projectId: 'default', prompt: 'install supabase cli' });
  assert.equal(supa.matched, true);
  assert.equal(supa.ok, true);
  assert.ok(supa.evidenceText.toLowerCase().includes('supabase cli is already installed'));

  const py = await runSmartTerminalPrompt({ ownerId: 'test-term-owner', projectId: 'default', prompt: 'install python' });
  assert.equal(py.matched, true);
  assert.equal(py.ok, true);
  assert.ok(py.stdout.includes('Python 3'));

  const docker = await runSmartTerminalPrompt({ ownerId: 'test-term-owner', projectId: 'default', prompt: 'install docker' });
  assert.equal(docker.matched, true);
  assert.equal(docker.ok, false);
  assert.equal(docker.suggestCloudRunner, true);

  const pip = await runSmartTerminalPrompt({ ownerId: 'test-term-owner', projectId: 'default', prompt: 'pip install requests' });
  assert.equal(pip.matched, true);
  assert.equal(pip.exitCode === 0 || pip.suggestCloudRunner, true);
});

