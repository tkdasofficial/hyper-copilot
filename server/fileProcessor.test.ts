import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { processUploadedFile } from './fileProcessor.ts';

test('processes JSON data file and detects structure', async () => {
  const res = await processUploadedFile({
    filename: 'metrics.json',
    textContent: JSON.stringify([{ page: '/', score: 95 }, { page: '/docs', score: 88 }]),
    ownerId: 'test-owner',
  });
  assert.equal(res.ok, true);
  assert.equal(res.category, 'data');
  assert.equal(res.actionExecuted, 'parse_data');
  assert.match(res.summary, /2 item\(s\)/);
  assert.ok(res.aiContext?.includes('metrics.json'));
});

test('blocks sensitive secret files and redacts tokens in code files', async () => {
  await assert.rejects(
    () =>
      processUploadedFile({
        filename: '.env',
        textContent: 'API_KEY=secret',
        ownerId: 'test-owner',
      }),
    /blocked/i,
  );

  const codeRes = await processUploadedFile({
    filename: 'app.ts',
    textContent: 'const k = "sbp_1234567890abcdefghij123456";\ntry { eval("1"); } catch (e) {}',
    ownerId: 'test-owner',
  });
  assert.equal(codeRes.category, 'code');
  assert.ok((codeRes.redactedSecretsCount ?? 0) >= 1);
  assert.ok(!codeRes.contentPreview?.includes('sbp_1234567890'));
  assert.ok((codeRes.issueCount ?? 0) >= 2);
});

test('extracts ZIP archive and binds owner-scoped archiveId', async () => {
  const zip = new JSZip();
  zip.file('site/package.json', JSON.stringify({ name: 'demo', dependencies: { react: '^19.0.0' } }));
  zip.file('site/index.js', 'export const hello = "world";\n');
  zip.file('site/.env', 'SECRET=never_leak');
  const buf = await zip.generateAsync({ type: 'nodebuffer' });

  const res = await processUploadedFile({
    filename: 'site.zip',
    dataBase64: buf.toString('base64'),
    ownerId: 'owner-1',
  });
  assert.equal(res.ok, true);
  assert.equal(res.category, 'archive');
  assert.ok(res.archiveId);
  assert.equal(res.extractedCount, 2);
  assert.equal(res.excludedSecretsCount, 1);
  assert.match(res.framework || '', /React/i);
});
