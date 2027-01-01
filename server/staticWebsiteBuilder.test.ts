import assert from 'node:assert/strict';
import { test } from 'node:test';
import JSZip from 'jszip';
import {
  WEBSITE_BUILD_PHASE_LABELS,
  WEBSITE_BUILD_PHASE_ORDER,
  buildAndPackageStaticWebsite,
  debugAndLintStaticSite,
  detectsWebsiteBuildIntent,
  parseWebsiteFilesFromAI,
  validateStaticFilePath,
  validateStaticSiteStructure,
  writeWebsiteProjectFiles,
} from './staticWebsiteBuilder.ts';
import { buildDistZipBuffer, readPreviewAsset } from './staticBuildService.ts';

test('status phase order starts with Thinking and matches required 9-stage flow', () => {
  assert.deepEqual(WEBSITE_BUILD_PHASE_ORDER, [
    'thinking',
    'working',
    'crafting',
    'coding',
    'validating',
    'checking_quality',
    'checking_errors',
    'checking_preview',
    'delivering',
  ]);
  assert.equal(WEBSITE_BUILD_PHASE_LABELS.thinking, 'Thinking');
  assert.equal(WEBSITE_BUILD_PHASE_LABELS.working, 'Working');
  assert.equal(WEBSITE_BUILD_PHASE_LABELS.crafting, 'Crafting');
  assert.equal(WEBSITE_BUILD_PHASE_LABELS.coding, 'Coding');
  assert.equal(WEBSITE_BUILD_PHASE_LABELS.validating, 'Validating');
  assert.equal(WEBSITE_BUILD_PHASE_LABELS.checking_quality, 'Checking Code Quality');
  assert.equal(WEBSITE_BUILD_PHASE_LABELS.checking_errors, 'Check For Errors');
  assert.equal(WEBSITE_BUILD_PHASE_LABELS.checking_preview, 'Check Preview');
  assert.equal(WEBSITE_BUILD_PHASE_LABELS.delivering, 'Deliver Results');
});

test('detectsWebsiteBuildIntent accurately matches website build requests only', () => {
  assert.equal(detectsWebsiteBuildIntent('Build a modern static portfolio website with HTML, CSS and JS'), true);
  assert.equal(detectsWebsiteBuildIntent('Create a landing page for my coffee shop'), true);
  assert.equal(detectsWebsiteBuildIntent('Generate a multi-page website with JSON data and README'), true);
  assert.equal(detectsWebsiteBuildIntent('Make me a clean pricing page'), true);

  assert.equal(detectsWebsiteBuildIntent('How do I build a website?'), false);
  assert.equal(detectsWebsiteBuildIntent('Audit https://example.com for technical SEO issues'), false);
  assert.equal(detectsWebsiteBuildIntent('Create a Supabase migration SQL table for users'), false);
});

test('validateStaticFilePath allows pure static + data formats and blocks secrets/frameworks/traversal', () => {
  assert.equal(validateStaticFilePath('index.html').ok, true);
  assert.equal(validateStaticFilePath('css/styles.css').ok, true);
  assert.equal(validateStaticFilePath('js/app.js').ok, true);
  assert.equal(validateStaticFilePath('data/content.json').ok, true);
  assert.equal(validateStaticFilePath('scripts/serve.sh').ok, true);
  assert.equal(validateStaticFilePath('README.md').ok, true);
  assert.equal(validateStaticFilePath('assets/logo.svg').ok, true);
  assert.equal(validateStaticFilePath('sitemap.xml').ok, true);

  assert.equal(validateStaticFilePath('../etc/passwd').ok, false);
  assert.equal(validateStaticFilePath('/etc/passwd').ok, false);
  assert.equal(validateStaticFilePath('.env').ok, false);
  assert.equal(validateStaticFilePath('secrets/private.key').ok, false);
  assert.equal(validateStaticFilePath('src/App.tsx').ok, false);
  assert.equal(validateStaticFilePath('components/Card.vue').ok, false);
  assert.equal(validateStaticFilePath('index.php').ok, false);
  assert.equal(validateStaticFilePath('node_modules/pkg/index.js').ok, false);
});

test('parseWebsiteFilesFromAI extracts valid json:website-files blocks cleanly', () => {
  const reply = [
    'Here is your pure static studio website.',
    '```json:website-files',
    JSON.stringify({
      title: 'Minimal Studio',
      summary: 'Multi-page static HTML/CSS/JS site with JSON data and shell script.',
      files: [
        { path: 'index.html', content: '<!DOCTYPE html><html lang="en"><head><title>Studio</title></head><body><h1>Hi</h1></body></html>' },
        { path: 'css/styles.css', content: 'body { margin: 0; }' },
      ],
    }),
    '```',
  ].join('\n');

  const parsed = parseWebsiteFilesFromAI(reply);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.title, 'Minimal Studio');
  assert.equal(parsed.files.length, 2);
  assert.equal(parsed.cleanedReply, 'Here is your pure static studio website.');

  const missing = parseWebsiteFilesFromAI('Just a plain text response with no block.');
  assert.equal(missing.ok, false);
});

test('buildAndPackageStaticWebsite writes nested folders, verifies preview, and builds multi-file ZIP', async () => {
  const ownerId = 'test-static-owner';
  const projectId = `proj-static-${Date.now()}`;

  const result = await buildAndPackageStaticWebsite({
    ownerId,
    projectId,
    title: 'Cafe Static Demo',
    cleanWorkspace: true,
    files: [
      {
        path: 'index.html',
        content: [
          '<!DOCTYPE html>',
          '<html lang="en">',
          '<head>',
          '  <meta charset="UTF-8" />',
          '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
          '  <title>Cafe Demo</title>',
          '  <link rel="stylesheet" href="css/styles.css" />',
          '</head>',
          '<body>',
          '  <header><a href="about.html">About</a></header>',
          '  <main><h1 id="title">Roast</h1></main>',
          '  <script type="module" src="js/app.js"></script>',
          '</body>',
          '</html>',
        ].join('\n'),
      },
      {
        path: 'about.html',
        content: [
          '<!DOCTYPE html>',
          '<html lang="en">',
          '<head>',
          '  <meta charset="UTF-8" />',
          '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
          '  <title>About Cafe</title>',
          '  <link rel="stylesheet" href="css/styles.css" />',
          '</head>',
          '<body><a href="index.html">Home</a></body>',
          '</html>',
        ].join('\n'),
      },
      {
        path: 'css/styles.css',
        content: ':root { --bg: #fff; } body { background: var(--bg); color: #111; }',
      },
      {
        path: 'js/app.js',
        content: 'fetch("./data/menu.json").then((r) => r.json()).then((d) => { document.getElementById("title").textContent = d.name; });',
      },
      {
        path: 'data/menu.json',
        content: JSON.stringify({ name: 'Corner Roast', items: ['Espresso', 'Latte'] }, null, 2),
      },
      {
        path: 'scripts/serve.sh',
        content: '#!/bin/sh\npython3 -m http.server 8000\n',
      },
      {
        path: 'README.md',
        content: '# Cafe Demo\nPure static multi-file site.\n',
      },
    ],
  });

  assert.equal(result.ok, true, `Expected build ok, got errors: ${result.errors.join(', ')}`);
  assert.equal(result.previewVerified, true);
  assert.equal(result.structure.hasIndexHtml, true);
  assert.equal(result.structure.brokenReferences.length, 0);
  assert.equal(result.lint.errorCount, 0);
  assert.ok(result.structure.folders.includes('css'));
  assert.ok(result.structure.folders.includes('js'));
  assert.ok(result.structure.folders.includes('data'));
  assert.ok(result.structure.folders.includes('scripts'));
  assert.ok(result.build?.previewUrl?.startsWith('/api/preview/'));
  assert.ok(result.build?.downloadUrl?.startsWith('/api/build/'));

  // Verify pureStatic preserved js/app.js and data/menu.json without collapsing into bundle.js
  const jsAsset = await readPreviewAsset(result.build!.buildId, 'js/app.js');
  assert.ok(jsAsset && jsAsset.contentType.includes('javascript'));
  const jsonAsset = await readPreviewAsset(result.build!.buildId, 'data/menu.json');
  assert.ok(jsonAsset && jsonAsset.contentType.includes('json'));
  const shAsset = await readPreviewAsset(result.build!.buildId, 'scripts/serve.sh');
  assert.ok(shAsset && shAsset.contentType.includes('shellscript'));

  // Verify downloadable ZIP contains the full nested multi-file website structure
  const zipRes = await buildDistZipBuffer(result.build!.buildId, ownerId);
  assert.ok(zipRes);
  const zip = await JSZip.loadAsync(zipRes!.buffer);
  assert.ok(zip.file('index.html'));
  assert.ok(zip.file('about.html'));
  assert.ok(zip.file('css/styles.css'));
  assert.ok(zip.file('js/app.js'));
  assert.ok(zip.file('data/menu.json'));
  assert.ok(zip.file('scripts/serve.sh'));
  assert.ok(zip.file('README.md'));
});

test('validateStaticSiteStructure and debugAndLintStaticSite catch real broken links and syntax errors', async () => {
  const ownerId = 'test-static-errors';
  const projectId = `proj-err-${Date.now()}`;

  await writeWebsiteProjectFiles({
    ownerId,
    projectId,
    cleanWorkspace: true,
    files: [
      {
        path: 'index.html',
        content: '<!DOCTYPE html><html lang="en"><head><title>Bad</title><link rel="stylesheet" href="css/missing.css" /></head><body><script src="js/broken.js"></script></body></html>',
      },
      {
        path: 'js/broken.js',
        content: 'function broken( { return 1; }',
      },
      {
        path: 'data/bad.json',
        content: '{ "unclosed": true ',
      },
      {
        path: 'css/bad.css',
        content: 'body { color: red; ',
      },
      {
        path: 'scripts/noshebang.sh',
        content: 'echo "hello"\n',
      },
    ],
  });

  const structure = await validateStaticSiteStructure({ ownerId, projectId });
  assert.equal(structure.ok, false);
  assert.equal(structure.brokenReferences.length, 1);
  assert.equal(structure.brokenReferences[0].ref, 'css/missing.css');

  const lint = await debugAndLintStaticSite({ ownerId, projectId, structure });
  assert.equal(lint.ok, false);
  assert.ok(lint.errorCount >= 4, `Expected >= 4 errors (broken ref, JS, JSON, CSS), got ${lint.errorCount}`);
  assert.ok(lint.issues.some((i) => i.file === 'js/broken.js' && i.category === 'syntax'));
  assert.ok(lint.issues.some((i) => i.file === 'data/bad.json' && i.category === 'syntax'));
  assert.ok(lint.issues.some((i) => i.file === 'css/bad.css' && i.category === 'syntax'));
  assert.ok(lint.issues.some((i) => i.file === 'scripts/noshebang.sh' && i.severity === 'warning'));
});
