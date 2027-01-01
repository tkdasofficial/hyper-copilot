import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { getWorkspaceDir } from './sandboxRunner.ts';
import {
  deleteWorkspaceFile,
  lintCodeContent,
  listWorkspaceFiles,
  patchWorkspaceFile,
  readWorkspaceFile,
  renameWorkspaceFile,
  writeWorkspaceFile,
} from './workspaceService.ts';
import {
  buildDistZipBuffer,
  readPreviewAsset,
  runStaticBuild,
} from './staticBuildService.ts';
import {
  deleteOwnerSecret,
  getSecretsStorageStatus,
  listOwnerSecrets,
  probeCustomPublicApi,
  updateOwnerSecretMeta,
  upsertOwnerSecret,
} from './secretsAndBackendService.ts';
import {
  buildPlatformContextForAI,
  detectsPlatformOpIntent,
  parseAndExecutePlatformOps,
  runDirectPromptCapabilities,
} from './platformOps.ts';

test('workspace CRUD, targeted line-range patch, rename, delete, and secret blocking work on disk', async () => {
  const owner = 'test-ws-owner';
  const project = `proj-${Date.now()}`;
  const dir = getWorkspaceDir(owner, project);

  try {
    // Secret file write blocked
    const bad = await writeWorkspaceFile(owner, project, '.env', 'KEY=1');
    assert.equal(bad.ok, false);
    const trav = await writeWorkspaceFile(owner, project, '../escape.txt', 'nope');
    assert.equal(trav.ok, false);

    // Create file
    const w = await writeWorkspaceFile(owner, project, 'src/demo.ts', 'line1\nline2\nline3\nline4\n');
    assert.equal(w.ok, true);
    if (w.ok) assert.equal(w.created, true);

    // Patch exact line range (lines 2..3)
    const p = await patchWorkspaceFile(owner, project, 'src/demo.ts', {
      startLine: 2,
      endLine: 3,
      replacement: 'patchedA\npatchedB\npatchedC',
    });
    assert.equal(p.ok, true);
    if (p.ok) {
      assert.equal(p.mode, 'line-range');
      assert.equal(p.content, 'line1\npatchedA\npatchedB\npatchedC\nline4\n');
      assert.ok(p.diffPreview.includes('+patchedA'));
    }

    // Rename & list
    const r = await renameWorkspaceFile(owner, project, 'src/demo.ts', 'src/renamed.ts');
    assert.equal(r.ok, true);
    const list = await listWorkspaceFiles(owner, project);
    assert.equal(list.totalFiles, 1);
    assert.equal(list.files[0].path, 'src/renamed.ts');

    // Read & delete
    const rd = await readWorkspaceFile(owner, project, 'src/renamed.ts');
    assert.ok(!('error' in rd) && rd.content.includes('patchedB'));
    const del = await deleteWorkspaceFile(owner, project, 'src/renamed.ts');
    assert.equal(del.ok, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('lintCodeContent catches real esbuild syntax errors and scopes to line ranges', async () => {
  const broken = 'const a = 1;\nconst b = (;\nconst c = 3;\n';
  const full = await lintCodeContent({ filePath: 'bad.ts', content: broken });
  assert.equal(full.ok, false);
  assert.ok(full.errorCount >= 1);
  assert.equal(full.issues[0].source, 'esbuild');

  // Scoped range excluding broken line 2
  const scopedClean = await lintCodeContent({ filePath: 'bad.ts', content: broken, startLine: 3, endLine: 3 });
  assert.equal(scopedClean.errorCount, 0);

  // Static secret + eval rules
  const risky = 'eval("1+1");\nconst tok = "AIza' + 'Z'.repeat(35) + '";\n';
  const riskyRes = await lintCodeContent({ filePath: 'risky.js', content: risky });
  assert.ok(riskyRes.issues.some((i) => i.ruleId === 'unsafe-eval'));
  assert.ok(riskyRes.issues.some((i) => i.ruleId === 'hardcoded-secret'));
  assert.equal(riskyRes.issues.some((i) => i.snippet?.includes('AIza' + 'Z'.repeat(30))), false);
});

test('static build bundles real TS/HTML project, serves preview asset, builds dist ZIP, and fails honestly on broken code', async () => {
  const owner = 'test-bld-owner';
  const project = `bld-${Date.now()}`;
  const dir = getWorkspaceDir(owner, project);

  try {
    await writeWorkspaceFile(
      owner,
      project,
      'index.html',
      '<!doctype html><html><head><title>Real Build</title></head><body><div id="app"></div><script type="module" src="./src/main.ts"></script></body></html>',
    );
    await writeWorkspaceFile(
      owner,
      project,
      'src/main.ts',
      'const msg: string = "Hello Static Build"; document.getElementById("app")!.textContent = msg;\n',
    );

    const okBuild = await runStaticBuild({ ownerId: owner, projectId: project });
    assert.equal(okBuild.status, 'succeeded');
    assert.ok(okBuild.previewUrl?.startsWith('/api/preview/'));
    assert.ok(okBuild.outputs.some((o) => o.path === 'assets/bundle.js'));

    const htmlAsset = await readPreviewAsset(okBuild.buildId, 'index.html');
    assert.ok(htmlAsset?.buffer.toString('utf8').includes('./assets/bundle.js'));

    const distZip = await buildDistZipBuffer(okBuild.buildId, owner);
    assert.ok(distZip && distZip.buffer.byteLength > 100);

    // Now break syntax and confirm build fails honestly
    await writeWorkspaceFile(owner, project, 'src/main.ts', 'export const broken = (;\n');
    const badBuild = await runStaticBuild({ ownerId: owner, projectId: project });
    assert.equal(badBuild.status, 'failed');
    assert.equal(badBuild.previewUrl, undefined);
    assert.ok(badBuild.errors.length >= 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('honest secrets manager never returns plaintext and blocks invalid names; API probe blocks SSRF', async () => {
  const owner = 'test-sec-owner';
  const status = getSecretsStorageStatus();
  assert.ok(status.storageMode === 'aes-256-gcm' || status.storageMode === 'session-memory');

  const badName = upsertOwnerSecret({ ownerId: owner, name: 'bad-name', value: '123456' });
  assert.equal(badName.ok, false);

  const saved = upsertOwnerSecret({
    ownerId: owner,
    name: 'DEMO_TOKEN',
    value: 'super_private_value_12345',
    scope: 'api',
  });
  assert.equal(saved.ok, true);
  if (saved.ok) {
    assert.equal(JSON.stringify(saved.secret).includes('super_private_value_12345'), false);
    const listed = listOwnerSecrets(owner);
    assert.equal(listed.length, 1);
    assert.equal(JSON.stringify(listed).includes('super_private_value_12345'), false);

    const toggled = updateOwnerSecretMeta(owner, saved.secret.id, { enabled: false });
    assert.equal(toggled.ok, true);
    if (toggled.ok) assert.equal(toggled.secret.enabled, false);

    assert.equal(deleteOwnerSecret('other-owner', saved.secret.id), false);
    assert.equal(deleteOwnerSecret(owner, saved.secret.id), true);
  }

  // SSRF check on custom API probe
  const blocked = await probeCustomPublicApi({ url: 'http://127.0.0.1:3000/api/health' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.statusCode, null);
});

test('platformOps detects chat intents, runs direct capabilities, executes json:platform-ops, and redacts secrets', async () => {
  const owner = 'test-platform-owner';
  const project = `pops-${Date.now()}`;
  const dir = getWorkspaceDir(owner, project);

  try {
    // Intent detection
    assert.equal(detectsPlatformOpIntent('run node -v'), true);
    assert.equal(detectsPlatformOpIntent('check backend status'), true);
    assert.equal(detectsPlatformOpIntent('create a file index.html and static build'), true);
    assert.equal(detectsPlatformOpIntent('list secrets'), true);
    assert.equal(detectsPlatformOpIntent('what is a canonical tag?'), false);

    // Direct capability: real terminal command
    const termRes = await runDirectPromptCapabilities({
      ownerId: owner,
      projectId: project,
      prompt: 'run node -v',
    });
    assert.equal(termRes.results.length, 1);
    assert.equal(termRes.results[0].ok, true);
    assert.ok(termRes.evidenceLines.some((l) => l.includes('v')));

    // Direct capability: secrets metadata (never plaintext)
    const secRes = await runDirectPromptCapabilities({
      ownerId: owner,
      projectId: project,
      prompt: 'list secrets',
    });
    assert.equal(secRes.results.some((r) => r.op === 'secrets_list' && r.ok), true);

    // Direct capability: SSRF-blocked probe
    const probeRes = await runDirectPromptCapabilities({
      ownerId: owner,
      projectId: project,
      prompt: 'probe http://127.0.0.1:3000/api/health',
    });
    assert.equal(probeRes.results.length, 1);
    assert.equal(probeRes.results[0].ok, false);

    // Context builder includes protocol and honest vault mode
    const ctx = await buildPlatformContextForAI({
      ownerId: owner,
      projectId: project,
      userPrompt: 'create index.html',
    });
    assert.ok(ctx.includes('json:platform-ops'));
    assert.ok(ctx.includes('Secrets Vault Mode:'));

    // Execute json:platform-ops: write + patch + build + secret redaction
    const rawSecret = 'super_secret_chat_token_987654321';
    const aiReply = [
      `I created your project and stored your token (${rawSecret}).`,
      '```json:platform-ops',
      JSON.stringify({
        ops: [
          {
            op: 'workspace_write',
            path: 'index.html',
            content: '<!doctype html><html><body><div id="app">Old</div><script type="module" src="./src/main.ts"></script></body></html>',
          },
          {
            op: 'workspace_write',
            path: 'src/main.ts',
            content: 'const label = "one";\ndocument.getElementById("app")!.textContent = label;\n',
          },
          {
            op: 'workspace_patch',
            path: 'src/main.ts',
            startLine: 1,
            endLine: 1,
            replacement: 'const label: string = "Chat Built";',
          },
          { op: 'static_build' },
          { op: 'secret_set', name: 'CHAT_DEMO_KEY', value: rawSecret, scope: 'api' },
        ],
      }),
      '```',
    ].join('\n');

    const exec = await parseAndExecutePlatformOps({
      ownerId: owner,
      projectId: project,
      rawReply: aiReply,
    });
    assert.equal(exec.results.every((r) => r.ok), true);
    assert.equal(exec.cleanedReply.includes(rawSecret), false);
    assert.ok(exec.cleanedReply.includes('[REDACTED_SECRET]'));
    assert.equal(exec.cleanedReply.includes('json:platform-ops'), false);
    assert.ok(exec.dynamicActions.some((a) => a.kind === 'open_preview' && a.url?.startsWith('/api/preview/')));
    assert.ok(exec.dynamicActions.some((a) => a.kind === 'download' && a.url?.startsWith('/api/build/')));
    assert.ok(exec.dynamicActions.some((a) => a.kind === 'view_code' && a.path === 'src/main.ts'));
    assert.ok(exec.dynamicActions.every((a) => a.kind === 'download' || a.kind === 'view_code' || a.kind === 'open_preview'));

    // Invalid JSON block fails safely without crashing
    const badJson = await parseAndExecutePlatformOps({
      ownerId: owner,
      projectId: project,
      rawReply: 'Here:\n```json:platform-ops\n{broken json\n```',
    });
    assert.equal(badJson.results.length, 1);
    assert.equal(badJson.results[0].ok, false);

    // Cleanup secret created in test
    const saved = listOwnerSecrets(owner).find((s) => s.name === 'CHAT_DEMO_KEY');
    if (saved) deleteOwnerSecret(owner, saved.id);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('GitHub chat intent detection and full Edge Function protocol wiring', async () => {
  assert.equal(detectsPlatformOpIntent('check github status'), true);
  assert.equal(detectsPlatformOpIntent('list my github repos'), true);
  assert.equal(detectsPlatformOpIntent('open a pull request for this branch'), true);
  assert.equal(detectsPlatformOpIntent('trigger a github actions workflow'), true);
  assert.equal(detectsPlatformOpIntent('create a release v1.0.0'), true);
  assert.equal(detectsPlatformOpIntent('setup cloud runner'), true);
  assert.equal(detectsPlatformOpIntent('create a gist snippet'), true);

  const ctx = await buildPlatformContextForAI({
    ownerId: 'test-gh-owner',
    projectId: 'default',
    userPrompt: 'list my github repos',
  });
  for (const op of [
    'github_list_repos',
    'github_batch_commit',
    'github_bootstrap_runner',
    'github_trigger_workflow',
    'github_get_workflow_logs',
    'github_create_repo',
    'github_merge_pull',
    'github_create_release',
    'github_create_gist',
    'GITHUB_PAT',
    'functions/v1/github',
  ]) {
    assert.ok(ctx.includes(op), `Missing ${op} in AI platform context`);
  }
  assert.equal(/ghp_|github_pat_/.test(ctx), false);
});
