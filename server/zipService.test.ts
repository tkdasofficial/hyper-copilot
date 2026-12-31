import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import {
  buildArchiveContextForAI,
  deleteStoredArchive,
  extractAndStoreZip,
  getStoredArchive,
  isSensitiveArchivePath,
  readArchiveFile,
  sanitizeArchiveEntryPath,
} from './zipService.ts';

test('sanitizes archive paths and blocks traversal, absolute paths, and secret files', () => {
  assert.equal(sanitizeArchiveEntryPath('src/App.tsx'), 'src/App.tsx');
  assert.equal(sanitizeArchiveEntryPath('../etc/passwd'), null);
  assert.equal(sanitizeArchiveEntryPath('src/../../secret.txt'), null);
  assert.equal(sanitizeArchiveEntryPath('/abs/secret.txt'), null);
  assert.equal(sanitizeArchiveEntryPath('C:\\Windows\\system32\\cmd.exe'), null);
  assert.equal(sanitizeArchiveEntryPath('file\0name.ts'), null);

  assert.equal(isSensitiveArchivePath('.env'), true);
  assert.equal(isSensitiveArchivePath('app/.env.production'), true);
  assert.equal(isSensitiveArchivePath('.env.example'), false);
  assert.equal(isSensitiveArchivePath('certs/server.key'), true);
  assert.equal(isSensitiveArchivePath('credentials.json'), true);
  assert.equal(isSensitiveArchivePath('src/index.ts'), false);
});

test('extracts zip safely on backend, isolates owner, strips secrets/vendor, and reads files', async () => {
  const zip = new JSZip();
  zip.file('demo-app/package.json', JSON.stringify({ name: 'demo-app', dependencies: { react: '^19.0.0', vite: '^8.0.0' }, scripts: { build: 'vite build' } }));
  zip.file('demo-app/index.html', '<!doctype html><html><head></head><body><img src="logo.png"></body></html>');
  zip.file('demo-app/src/main.js', 'var x = 1;\nconsole.log(x);\ntry { x(); } catch (e) {}\n');
  zip.file('demo-app/.env', 'SECRET_KEY=super_secret_value');
  zip.file('demo-app/node_modules/pkg/index.js', 'module.exports = 1;');

  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  const stored = await extractAndStoreZip(buffer, 'demo-app.zip', 'owner-a');

  try {
    assert.equal(stored.extractedCount, 3);
    assert.equal(stored.excludedSecrets.includes('demo-app/.env'), true);
    assert.equal(stored.skippedVendor, 1);
    assert.equal(stored.analysis.isCodebase, true);
    assert.equal(stored.analysis.framework, 'React + Vite');
    assert.ok(stored.analysis.issues.some((i) => i.ruleId === 'missing-gitignore'));
    assert.ok(stored.analysis.issues.some((i) => i.ruleId === 'html-missing-viewport'));
    assert.ok(stored.analysis.issues.some((i) => i.ruleId === 'empty-catch'));

    // Owner isolation check
    assert.ok(getStoredArchive(stored.id, 'owner-a'));
    assert.equal(getStoredArchive(stored.id, 'owner-b'), null);
    assert.equal(readArchiveFile(stored.id, 'src/main.js', 'owner-b'), null);
    assert.ok(readArchiveFile(stored.id, 'src/main.js', 'owner-a'));
    assert.equal(readArchiveFile(stored.id, '.env', 'owner-a'), null);

    // AI context builder reads all files and never includes secret contents
    const aiCtx = buildArchiveContextForAI(stored, 'Analyze and debug this codebase');
    assert.equal(aiCtx.filesReadCount, 3);
    assert.equal(aiCtx.wantsDebug, true);
    assert.ok(aiCtx.context.includes('FILE: package.json'));
    assert.ok(aiCtx.context.includes('FILE: index.html'));
    assert.ok(aiCtx.context.includes('FILE: src/main.js'));
    assert.equal(aiCtx.context.includes('super_secret_value'), false);
  } finally {
    deleteStoredArchive(stored.id, 'owner-a');
  }
});

test('redacts hardcoded secret tokens inside extracted source files before sending to AI', async () => {
  const zip = new JSZip();
  const fakeKey = 'AIza' + 'X'.repeat(35);
  zip.file('app.js', `export const key = "${fakeKey}";\n`);
  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  const stored = await extractAndStoreZip(buffer, 'secret-check.zip', 'owner-sec');

  try {
    assert.ok(stored.analysis.issues.some((i) => i.ruleId === 'hardcoded-secret'));
    const aiCtx = buildArchiveContextForAI(stored, 'Summarize app.js');
    assert.equal(aiCtx.context.includes(fakeKey), false);
    assert.ok(aiCtx.context.includes('[REDACTED_GOOGLE_KEY]'));
  } finally {
    deleteStoredArchive(stored.id, 'owner-sec');
  }
});
