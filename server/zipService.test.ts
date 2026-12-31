import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import {
  buildArchiveContextForAI,
  deleteArchiveFile,
  deleteStoredArchive,
  extractAndStoreZip,
  getArchiveDiffReport,
  getArchiveFileForDownload,
  getStoredArchive,
  isSensitiveArchivePath,
  parseAndExecuteArchiveOps,
  patchArchiveFile,
  readArchiveFile,
  renameArchiveFile,
  repackArchiveToZipBuffer,
  sanitizeArchiveEntryPath,
  searchArchiveFiles,
  undoArchiveChange,
  writeArchiveFile,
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

test('supports search, write, patch, rename, delete, diff, undo, and secret protection', async () => {
  const zip = new JSZip();
  zip.file('proj/README.md', '# Hello\nFindMeToken here\n');
  zip.file('proj/src/util.ts', 'export const greet = (name: string) => `Hi ${name}`;\n');
  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  const stored = await extractAndStoreZip(buffer, 'proj.zip', 'owner-ops');

  try {
    // Search
    const searchRes = searchArchiveFiles(stored.id, 'FindMeToken', 'owner-ops');
    assert.ok(searchRes);
    assert.equal(searchRes.totalMatches, 1);
    assert.equal(searchRes.matches[0].path, 'README.md');
    assert.equal(searchRes.matches[0].line, 2);
    assert.equal(searchArchiveFiles(stored.id, 'FindMeToken', 'wrong-owner'), null);

    // Block sensitive write / rename
    const badWrite = writeArchiveFile(stored.id, '.env', 'SECRET=1', 'owner-ops');
    assert.equal(badWrite.ok, false);
    const badRename = renameArchiveFile(stored.id, 'README.md', 'keys/server.pem', 'owner-ops');
    assert.equal(badRename.ok, false);
    const badTraversal = writeArchiveFile(stored.id, '../evil.txt', 'nope', 'owner-ops');
    assert.equal(badTraversal.ok, false);

    // Write new file
    const writeRes = writeArchiveFile(stored.id, 'docs/notes.txt', 'line1\nline2\n', 'owner-ops', 'Add notes');
    assert.equal(writeRes.ok, true);
    assert.equal(readArchiveFile(stored.id, 'docs/notes.txt', 'owner-ops')?.content, 'line1\nline2\n');

    // Patch existing file
    const patchRes = patchArchiveFile(
      stored.id,
      'src/util.ts',
      'Hi ${name}',
      'Hello ${name}',
      'owner-ops',
      { summary: 'Formalize greeting' },
    );
    assert.equal(patchRes.ok, true);
    assert.ok(readArchiveFile(stored.id, 'src/util.ts', 'owner-ops')?.content.includes('Hello ${name}'));

    // Rename file
    const renameRes = renameArchiveFile(stored.id, 'docs/notes.txt', 'docs/guide.txt', 'owner-ops');
    assert.equal(renameRes.ok, true);
    assert.equal(readArchiveFile(stored.id, 'docs/notes.txt', 'owner-ops'), null);
    assert.ok(readArchiveFile(stored.id, 'docs/guide.txt', 'owner-ops'));

    // Diff report reflects created + modified vs original upload
    const diff = getArchiveDiffReport(stored.id, 'owner-ops');
    assert.ok(diff);
    assert.equal(diff.created.length, 1);
    assert.equal(diff.created[0].path, 'docs/guide.txt');
    assert.equal(diff.modified.length, 1);
    assert.equal(diff.modified[0].path, 'src/util.ts');
    assert.equal(diff.deleted.length, 0);

    // Delete file
    const delRes = deleteArchiveFile(stored.id, 'docs/guide.txt', 'owner-ops');
    assert.equal(delRes.ok, true);
    assert.equal(readArchiveFile(stored.id, 'docs/guide.txt', 'owner-ops'), null);

    // Undo restores deleted file
    const undoRes = undoArchiveChange(stored.id, 'owner-ops');
    assert.equal(undoRes.ok, true);
    assert.ok(readArchiveFile(stored.id, 'docs/guide.txt', 'owner-ops'));

    // Single file download respects owner scoping and blocks secrets
    const dl = getArchiveFileForDownload(stored.id, 'src/util.ts', 'owner-ops');
    assert.ok(dl);
    assert.equal(dl.filename, 'util.ts');
    assert.ok(dl.buffer.toString('utf8').includes('Hello ${name}'));
    assert.equal(getArchiveFileForDownload(stored.id, 'src/util.ts', 'other-owner'), null);
    assert.equal(getArchiveFileForDownload(stored.id, '.env', 'owner-ops'), null);
  } finally {
    deleteStoredArchive(stored.id, 'owner-ops');
  }
});

test('preserves binary assets on repack into downloadable ZIP and excludes secrets', async () => {
  const zip = new JSZip();
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
  zip.file('site/index.html', '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Old</title></head><body>Hi</body></html>');
  zip.file('site/assets/logo.png', pngBytes);
  zip.file('site/.env', 'API_KEY=do_not_repack');
  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  const stored = await extractAndStoreZip(buffer, 'site.zip', 'owner-pack');

  try {
    assert.equal(stored.binaryEntries.length, 1);
    assert.equal(stored.binaryEntries[0].path, 'assets/logo.png');

    const patchRes = patchArchiveFile(stored.id, 'index.html', '<title>Old</title>', '<title>New</title>', 'owner-pack');
    assert.equal(patchRes.ok, true);

    const repacked = await repackArchiveToZipBuffer(stored.id, 'owner-pack', {
      includeChangeManifest: true,
    });
    assert.ok(repacked);
    assert.equal(repacked.fileCount, 1);
    assert.equal(repacked.binaryCount, 1);
    assert.match(repacked.filename, /^site-v2\.zip$/);

    const reloaded = await JSZip.loadAsync(repacked.buffer);
    const html = await reloaded.file('index.html')?.async('string');
    const logo = await reloaded.file('assets/logo.png')?.async('nodebuffer');
    const manifest = await reloaded.file('HYPER_COPILOT_CHANGES.json')?.async('string');
    assert.ok(html?.includes('<title>New</title>'));
    assert.ok(logo && logo.equals(pngBytes));
    assert.ok(manifest?.includes('index.html'));
    assert.equal(reloaded.file('.env'), null);

    // Individual binary download works too
    const binDl = getArchiveFileForDownload(stored.id, 'assets/logo.png', 'owner-pack');
    assert.ok(binDl);
    assert.equal(binDl.contentType, 'image/png');
    assert.ok(binDl.buffer.equals(pngBytes));
  } finally {
    deleteStoredArchive(stored.id, 'owner-pack');
  }
});

test('parseAndExecuteArchiveOps executes valid ops, blocks sensitive writes, handles invalid JSON, and builds download links', async () => {
  const zip = new JSZip();
  zip.file('app/hello.txt', 'hello world\n');
  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  const stored = await extractAndStoreZip(buffer, 'app.zip', 'owner-ai');

  try {
    // AI context includes archive-ops protocol on mutation intent
    const ctx = buildArchiveContextForAI(stored, 'Update hello.txt and give me the repacked zip');
    assert.equal(ctx.wantsMutation, true);
    assert.ok(ctx.context.includes('json:archive-ops'));

    // Valid ops + blocked .env write
    const reply = [
      'I updated hello.txt and created summary.md.',
      '```json:archive-ops',
      JSON.stringify({
        ops: [
          { op: 'patch', path: 'hello.txt', search: 'world', replace: 'hyper copilot', summary: 'Update greeting' },
          { op: 'write', path: 'summary.md', content: '# Summary\nDone.\n', summary: 'Add summary' },
          { op: 'write', path: '.env', content: 'BAD=1', summary: 'Should be blocked' },
        ],
        exportZip: true,
        zipFilename: 'app-fixed.zip',
      }),
      '```',
    ].join('\n');

    const result = await parseAndExecuteArchiveOps(stored.id, 'owner-ai', reply);
    assert.equal(result.cleanedReply, 'I updated hello.txt and created summary.md.');
    assert.equal(result.appliedChanges.filter((c) => c.ok).length, 2);
    assert.equal(result.appliedChanges.filter((c) => !c.ok).length, 1);
    assert.ok(readArchiveFile(stored.id, 'hello.txt', 'owner-ai')?.content.includes('hyper copilot'));
    assert.ok(readArchiveFile(stored.id, 'summary.md', 'owner-ai'));
    assert.equal(readArchiveFile(stored.id, '.env', 'owner-ai'), null);
    assert.ok(result.downloads.some((d) => d.kind === 'zip' && d.url.startsWith(`/api/zip/${stored.id}/export`)));
    assert.ok(result.downloads.some((d) => d.kind === 'file' && d.path === 'hello.txt'));
    assert.ok(result.downloads.some((d) => d.kind === 'file' && d.path === 'summary.md'));
    assert.ok(result.updatedSummary && result.updatedSummary.revision === 3);

    // Invalid JSON handled safely
    const badResult = await parseAndExecuteArchiveOps(
      stored.id,
      'owner-ai',
      'Oops\n```json:archive-ops\n{ not valid json\n```',
    );
    assert.equal(badResult.cleanedReply, 'Oops');
    assert.equal(badResult.appliedChanges[0]?.ok, false);
    assert.equal(badResult.downloads.length, 0);
  } finally {
    deleteStoredArchive(stored.id, 'owner-ai');
  }
});
