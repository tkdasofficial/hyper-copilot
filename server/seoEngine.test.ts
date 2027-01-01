import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import {
  clonePublicGitHubRepo,
  deleteClonedRepo,
  exportClonedRepoToZip,
  getClonedRepoGitDiff,
  restoreClonedRepoToOriginal,
  validateBranchName,
  validatePublicGitHubCloneUrl,
  writeClonedFile,
} from './gitCloneService.ts';
import {
  buildKeywordIntelligence,
  buildSeoStrategy,
  compareTargetAgainstCompetitors,
  validateStructuredDataFromHtml,
} from './seoIntelligence.ts';
import {
  applyAutonomousSeoFixes,
  exportAuditReport,
  generateRobotsTxt,
  generateSitemapXml,
  patchHtmlWithSeoDefaults,
} from './seoImplementer.ts';
import {
  auditEnvironmentAndSecrets,
  auditFirebaseHostingConfig,
  auditSupabaseProjectSource,
  compareLatestCrawlSnapshots,
  getSearchIntegrationsStatus,
  recordCrawlSnapshot,
} from './managementAgents.ts';
import { extractPageFromHtml, runSeoAudit } from './seoAudit.ts';
import { SKILL_REGISTRY } from './skillRegistry.ts';

test('validatePublicGitHubCloneUrl accepts clean GitHub HTTPS URLs and blocks unsafe schemes', () => {
  const ok = validatePublicGitHubCloneUrl('https://github.com/hypercopilotagent/agent');
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.owner, 'hypercopilotagent');
    assert.equal(ok.repo, 'agent');
    assert.equal(ok.normalizedUrl, 'https://github.com/hypercopilotagent/agent.git');
  }

  assert.equal(validatePublicGitHubCloneUrl('file:///etc/passwd').ok, false);
  assert.equal(validatePublicGitHubCloneUrl('https://user:pass@github.com/a/b').ok, false);
  assert.equal(validatePublicGitHubCloneUrl('https://evil.example/a/b').ok, false);
  assert.equal(validatePublicGitHubCloneUrl('https://github.com/a/b;rm -rf /').ok, false);
  assert.equal(validateBranchName('--upload-pack=sh').ok, false);
  assert.equal(validateBranchName('main').ok, true);
});

test('Mode A end-to-end: real git clone, SEO fix, git diff, secret-free ZIP export, rollback & cleanup', async () => {
  const rec = await clonePublicGitHubRepo({
    ownerId: 'test-owner',
    repoUrl: 'https://github.com/hypercopilotagent/agent',
  });

  try {
    assert.equal(rec.repoOwner, 'hypercopilotagent');
    assert.equal(rec.repoName, 'agent');
    assert.ok(rec.commitSha.length >= 6);
    assert.ok(rec.files.includes('README.md'));

    // Create minimal HTML file to exercise autonomous SEO patching + verification
    const w = await writeClonedFile(rec.cloneId, 'test-owner', 'index.html', '<html><head></head><body><h1>Agent</h1></body></html>', 'seed test HTML');
    assert.equal(w.ok, true);

    const seoFix = await applyAutonomousSeoFixes({
      target: 'clone',
      ownerId: 'test-owner',
      targetId: rec.cloneId,
      canonicalUrl: 'https://example.com/',
      siteName: 'Hyper Agent Test',
      description: 'Real autonomous SEO verification test site.',
    });
    assert.ok(seoFix.filesModified.includes('index.html'));
    assert.ok(seoFix.changes.some((c) => c.status === 'verified'));

    const diff = await getClonedRepoGitDiff(rec.cloneId, 'test-owner');
    assert.equal(diff.ok, true);
    if (diff.ok) assert.ok(diff.filesChanged >= 1);

    const exported = await exportClonedRepoToZip(rec.cloneId, 'test-owner');
    assert.equal(exported.ok, true);
    if (exported.ok) {
      const zip = await JSZip.loadAsync(exported.buffer);
      const entries = Object.keys(zip.files);
      assert.ok(entries.includes('index.html'));
      assert.ok(entries.includes('HYPER_COPILOT_CHANGES.md'));
      assert.ok(!entries.some((e) => e.startsWith('.git/') || e.endsWith('.env')));
    }

    const rollback = await restoreClonedRepoToOriginal(rec.cloneId, 'test-owner');
    assert.equal(rollback.ok, true);
  } finally {
    const deleted = await deleteClonedRepo(rec.cloneId, 'test-owner');
    assert.equal(deleted, true);
  }
});

test('validateStructuredDataFromHtml checks JSON-LD required props, Microdata, RDFa, and duplicates', () => {
  const html = `
    <html><body>
      <h1>Acme Store</h1>
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Acme Store"}</script>
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Acme Store","url":"https://acme.example"}</script>
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Acme Store","url":"https://acme.example"}</script>
      <div itemscope itemtype="https://schema.org/BreadcrumbList"><span itemprop="name">Home</span></div>
      <div typeof="WebPage">Content</div>
    </body></html>
  `;
  const rep = validateStructuredDataFromHtml(html, 'https://acme.example/');
  assert.equal(rep.jsonLdBlocks, 3);
  assert.equal(rep.microdataItems, 1);
  assert.equal(rep.rdfaItems, 1);
  assert.ok(rep.duplicateTypes.includes('Organization'));
  assert.equal(rep.valid, false);
  const prod = rep.findings.find((f) => f.type === 'Product');
  assert.ok(prod?.missingRequiredProps.includes('offers'));
});

test('Keyword intelligence, cannibalization, competitor gap, strategy & zero-fabrication check', () => {
  const p1 = extractPageFromHtml({
    html: '<html lang="en"><head><title>Best Cloud Hosting Guide</title><meta name="description" content="Compare fast cloud hosting plans." /></head><body><h1>Best Cloud Hosting</h1><p>Cloud hosting platform for teams.</p><script type="application/ld+json">{"@context":"https://schema.org","@type":"WebSite","name":"A","url":"https://a.example"}</script></body></html>',
    url: 'https://a.example/',
    finalUrl: 'https://a.example/',
    statusCode: 200,
    responseTimeMs: 120,
    headers: {},
  });
  const p2 = extractPageFromHtml({
    html: '<html lang="en"><head><title>Best Cloud Hosting Pricing</title></head><body><h1>Best Cloud Hosting</h1><p>Affordable hosting plans.</p></body></html>',
    url: 'https://a.example/pricing',
    finalUrl: 'https://a.example/pricing',
    statusCode: 200,
    responseTimeMs: 150,
    headers: {},
  });
  const comp = extractPageFromHtml({
    html: '<html lang="en"><head><title>Kubernetes Deployment Platform</title></head><body><h1>Kubernetes Deployment</h1><p>Enterprise cluster management and monitoring tools for developer teams worldwide.</p><script type="application/ld+json">{"@context":"https://schema.org","@type":"FAQPage","mainEntity":[{"@type":"Question","name":"Why?","acceptedAnswer":{"@type":"Answer","text":"Fast"}}]}</script></body></html>',
    url: 'https://comp.example/',
    finalUrl: 'https://comp.example/',
    statusCode: 200,
    responseTimeMs: 110,
    headers: {},
  });

  const kw = buildKeywordIntelligence([p1, p2], 'https://a.example/');
  assert.ok(kw.keywords.length > 0);
  assert.ok(kw.keywords.every((k) => k.monthlySearchVolume === null && k.cpc === null && k.keywordDifficulty === null && k.searchPosition === null));
  assert.ok(kw.cannibalizationRisks.length > 0);

  const gap = compareTargetAgainstCompetitors({
    targetUrl: 'https://a.example/',
    targetPages: [p1, p2],
    competitors: [{ url: 'https://comp.example/', pages: [comp] }],
  });
  assert.ok(gap.schemaGaps.includes('FAQPage'));
  assert.ok(gap.keywordGaps.some((g) => g.keyword.includes('kubernetes')));

  const audit = runSeoAudit([p1, p2], 'https://a.example/');
  const strategy = buildSeoStrategy({ audit, keywords: kw, competitorGap: gap });
  assert.ok(strategy.backlog.length > 0);
  assert.ok(strategy.disclaimer.toLowerCase().includes('no ranking'));

  const md = exportAuditReport({ audit, format: 'markdown', strategy });
  assert.ok(/heuristic/i.test(md.content));
  const csv = exportAuditReport({ audit, format: 'csv' });
  assert.ok(csv.content.startsWith('ID,Severity,Category,Title'));
  const json = exportAuditReport({ audit, format: 'json', strategy });
  assert.ok(JSON.parse(json.content).audit.pagesAnalyzed === 2);

  // Also test crawl snapshot monitoring delta
  recordCrawlSnapshot('mon-owner', audit);
  recordCrawlSnapshot('mon-owner', { ...audit, auditedAt: new Date(Date.now() + 1000).toISOString(), scores: { ...audit.scores, overall: audit.scores.overall + 5 } });
  const delta = compareLatestCrawlSnapshots('mon-owner', audit.url);
  assert.equal(delta.delta?.overallScoreDelta, 5);
});

test('HTML patcher, robots.txt & sitemap.xml generators produce valid output', () => {
  const robots = generateRobotsTxt('https://mysite.example/blog');
  assert.ok(robots.includes('Sitemap: https://mysite.example/sitemap.xml'));
  const sitemap = generateSitemapXml('https://mysite.example/', ['/', '/pricing']);
  assert.ok(sitemap.includes('<loc>https://mysite.example/pricing</loc>'));
  const patched = patchHtmlWithSeoDefaults({
    html: '<html><head></head><body><h1>Hi</h1></body></html>',
    canonicalUrl: 'https://mysite.example/',
    siteName: 'My Site',
    description: 'Clean description for testing.',
  });
  assert.ok(patched.updatedHtml.includes('application/ld+json'));
  assert.ok(patched.updatedHtml.includes('rel="canonical"'));
  assert.ok(patched.updatedHtml.includes('lang="en"'));
});

test('Management agents audit current repo honestly without leaking secrets', async () => {
  const fb = await auditFirebaseHostingConfig({ source: 'current-repo', ownerId: 't' });
  assert.equal(fb.role, 'optional-user-hosting-target');
  assert.equal(fb.deploymentExecuted, false);

  const sb = await auditSupabaseProjectSource({ source: 'current-repo', ownerId: 't' });
  assert.ok(sb.migrationFiles.length >= 3);
  assert.ok(sb.edgeFunctions.includes('chat'));
  assert.ok(sb.edgeFunctions.includes('github'));
  assert.equal(sb.tablesMissingRls.length, 0);

  const env = await auditEnvironmentAndSecrets({ source: 'current-repo', ownerId: 't' });
  assert.equal(env.hasEnvExample, false);
  assert.ok(env.variables.length > 0);
  assert.ok(env.securityNotice.includes('No secret values'));

  const integrations = getSearchIntegrationsStatus();
  assert.equal(integrations.googleSearchConsole.connected, false);
  assert.equal(integrations.googleAnalytics4.connected, false);
});

test('Mandatory 28-skill registry is complete and well-formed', () => {
  assert.equal(SKILL_REGISTRY.length, 28);
  const ids = new Set(SKILL_REGISTRY.map((s) => s.id));
  assert.equal(ids.size, 28);
  for (const s of SKILL_REGISTRY) {
    assert.ok(s.name && s.description && s.errorHandling && s.verificationRequirements);
    assert.ok(['live', 'partial', 'requires_external_credentials'].includes(s.status));
  }
});
