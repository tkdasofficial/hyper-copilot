import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSafePreviewDocument,
  classifyMessageKind,
  detectFenceFormat,
  inspectJson,
  parseDelimitedTable,
  segmentAssistantMessage,
} from './responseClassifier.ts';

test('keeps conversational replies and short checklists unboxed as chat prose', () => {
  const checklist = `## Canonical Tag Technical SEO Checklist

- **Use absolute URLs**: Point every page to its canonical version.
- **Place one tag in head**: Avoid duplicate canonical elements.
- **Target 200 OK pages**: Never canonicalize to redirects or 404s.
- **Align sitemap signals**: Keep internal links consistent.

\`\`\`html
<link rel="canonical" href="https://example.com/page" />
\`\`\``;

  assert.equal(classifyMessageKind(checklist), 'chat');
  const segs = segmentAssistantMessage(checklist);
  assert.equal(segs.length, 1);
  assert.equal(segs[0].type, 'prose');
});

test('promotes genuine long-form SEO reports and briefs to deliverable cards', () => {
  const longBody = Array.from({ length: 18 }, (_, i) => `- Finding ${i + 1}: Detailed evidence and remediation step for page indexability.`).join('\n');
  const report = `Here is your requested report.\n\n# Technical SEO Audit Report\n\n${longBody}`;

  assert.equal(classifyMessageKind(report), 'deliverable');
  const segs = segmentAssistantMessage(report);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].type, 'prose');
  assert.equal(segs[1].type, 'deliverable');
  assert.equal(segs[1].label, 'Audit Report');
});

test('detects html, svg, json, csv, and xml fence formats accurately', () => {
  assert.equal(detectFenceFormat('html', '<div class="hero">Hi</div>').format, 'html');
  assert.equal(detectFenceFormat('', '<svg viewBox="0 0 10 10"><circle r="4"/></svg>').format, 'svg');
  assert.equal(detectFenceFormat('json', '{"a":1}').format, 'json');
  assert.equal(detectFenceFormat('csv', 'a,b\n1,2').format, 'csv');
  assert.equal(detectFenceFormat('xml', '<urlset></urlset>').format, 'xml');
  assert.equal(detectFenceFormat('ts', 'const x = 1;').format, 'code');
});

test('inspects json arrays for table preview and parses quoted csv rows', () => {
  const arr = inspectJson('[{"url":"https://a.com","score":92},{"url":"https://b.com","score":74}]');
  assert.equal(arr.valid, true);
  assert.equal(arr.isArrayOfObjects, true);
  assert.deepEqual(arr.tableHeaders, ['url', 'score']);
  assert.equal(arr.tableRows?.length, 2);

  const csv = parseDelimitedTable('Page,Title,Words\n/,"Home, Main",450\n/about,About Us,320');
  assert.ok(csv);
  assert.deepEqual(csv.headers, ['Page', 'Title', 'Words']);
  assert.equal(csv.rows[0][1], 'Home, Main');
});

test('strips script tags and inline event handlers in safe preview documents', () => {
  const html = '<div onclick="alert(1)">Hello</div><script>alert(2)</script>';
  const doc = buildSafePreviewDocument(html, 'html');
  assert.equal(doc.includes('<script'), false);
  assert.equal(doc.includes('onclick='), false);
  assert.equal(doc.includes('Hello'), true);
});
