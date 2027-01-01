import assert from 'node:assert/strict';
import test from 'node:test';
import { listRegisteredTools, validateToolInput } from './toolRegistry.ts';
import { inspectDeploymentReadiness } from './deploymentService.ts';
import { buildRuntimeMetricsSnapshot } from './platformStats.ts';
import { extractPageFromHtml, runSeoAudit } from './seoAudit.ts';
import { detectsPlatformOpIntent } from './platformOps.ts';

test('toolRegistry lists all tools and validates inputs strictly', () => {
  const all = listRegisteredTools();
  assert.ok(all.length >= 12);
  for (const tool of all) {
    assert.ok(tool.id.length > 0);
    assert.ok(tool.description.length > 10);
    assert.ok(tool.timeoutMs > 0);
    assert.ok(tool.evidenceRequired);
  }

  const seoOnly = listRegisteredTools('seo');
  assert.ok(seoOnly.length >= 2);
  assert.ok(seoOnly.every((t) => t.category === 'seo'));

  const okCrawl = validateToolInput('crawl_website', { url: 'https://example.com', maxPages: 3 });
  assert.equal(okCrawl.ok, true);

  const badCrawl = validateToolInput('crawl_website', { url: 'https://example.com', maxPages: 999 });
  assert.equal(badCrawl.ok, false);

  const unknown = validateToolInput('does_not_exist', {});
  assert.equal(unknown.ok, false);
});

test('deploymentService inspects current repo accurately without executing deploys or leaking secrets', async () => {
  const report = await inspectDeploymentReadiness({
    source: 'current-repo',
    ownerId: 'test-owner',
  });

  assert.equal(report.deploymentExecuted, false);
  assert.equal(report.hasPackageJson, true);
  assert.equal(report.hasBuildScript, true);
  assert.equal(report.hasTestScript, true);
  assert.ok(report.envExampleKeys.includes('GITHUB_PAT'));

  const supabaseTarget = report.targets.find((t) => t.provider === 'supabase-edge-functions');
  assert.ok(supabaseTarget);
  assert.equal(supabaseTarget.role, 'platform-backend');
  assert.equal(supabaseTarget.detected, true);

  const firebaseTarget = report.targets.find((t) => t.provider === 'firebase-hosting');
  assert.ok(firebaseTarget);
  assert.equal(firebaseTarget.role, 'optional-hosting-target');
  assert.equal(firebaseTarget.detected, false);
});

test('platformStats aggregates only real runtime task records honestly', () => {
  const empty = buildRuntimeMetricsSnapshot([]);
  assert.equal(empty.tasks.totalRecorded, 0);
  assert.equal(empty.tasks.averageDurationMs, null);
  assert.equal(empty.source, 'in-memory-runtime');

  const snap = buildRuntimeMetricsSnapshot([
    {
      status: 'COMPLETED',
      createdAt: '2026-12-31T10:00:00.000Z',
      completedAt: '2026-12-31T10:00:02.000Z',
      events: [{ status: 'completed' }, { status: 'completed' }],
      achievementsCount: 1,
    },
    {
      status: 'FAILED',
      createdAt: '2026-12-31T10:01:00.000Z',
      completedAt: '2026-12-31T10:01:04.000Z',
      events: [{ status: 'failed' }],
      achievementsCount: 0,
    },
    {
      status: 'CANCELLED',
      createdAt: '2026-12-31T10:02:00.000Z',
      events: [],
      achievementsCount: 0,
    },
  ]);

  assert.equal(snap.tasks.totalRecorded, 3);
  assert.equal(snap.tasks.completed, 1);
  assert.equal(snap.tasks.failed, 1);
  assert.equal(snap.tasks.cancelled, 1);
  assert.equal(snap.tasks.totalToolEvents, 3);
  assert.equal(snap.tasks.failedToolEvents, 1);
  assert.equal(snap.tasks.totalAchievements, 1);
  assert.equal(snap.tasks.averageDurationMs, 3000);
});

test('seoAudit catches canonical mismatch, redirect hop, nofollow, and skipped heading levels', () => {
  const html = `<!doctype html>
  <html lang="en">
    <head>
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Sample SEO Verification Page</title>
      <meta name="description" content="A sample page built specifically for verifying deterministic canonical, redirect, nofollow, and heading hierarchy checks in unit tests.">
      <link rel="canonical" href="https://example.com/preferred-page">
      <meta name="robots" content="index, nofollow">
    </head>
    <body>
      <h1>Main Title</h1>
      <h3>Skipped Straight To H3</h3>
      <p>${'word '.repeat(160)}</p>
    </body>
  </html>`;

  const page = extractPageFromHtml({
    html,
    url: 'https://example.com/old-url',
    finalUrl: 'https://example.com/new-url',
    statusCode: 200,
    responseTimeMs: 120,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });

  const audit = runSeoAudit([page], 'https://example.com/old-url', { found: true, rawPreview: '', sitemaps: [], disallowedPaths: [] }, true);
  const titles = audit.issues.map((i) => i.title);
  assert.ok(titles.includes('Canonical URL differs from fetched URL'));
  assert.ok(titles.includes('URL redirected before final response'));
  assert.ok(titles.includes('Page contains nofollow directive'));
  assert.ok(titles.includes('Skipped heading hierarchy level'));
});

test('detectsPlatformOpIntent matches deploy readiness and tool registry prompts', () => {
  assert.equal(detectsPlatformOpIntent('check deployment readiness'), true);
  assert.equal(detectsPlatformOpIntent('inspect firebase.json config'), true);
  assert.equal(detectsPlatformOpIntent('list registered tools in tool registry'), true);
});
