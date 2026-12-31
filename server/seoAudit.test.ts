import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractPageFromHtml,
  isPathDisallowed,
  isSecretFilePath,
  parseRobotsTxt,
  parseSitemapXml,
  runSeoAudit,
} from './seoAudit';

test('parses robots.txt directives and disallowed paths', () => {
  const txt = `
User-agent: *
Disallow: /admin/
Disallow: /private/*
Crawl-delay: 2
Sitemap: https://example.com/sitemap.xml
`;
  const parsed = parseRobotsTxt(txt);
  assert.equal(parsed.found, true);
  assert.deepEqual(parsed.sitemaps, ['https://example.com/sitemap.xml']);
  assert.equal(parsed.crawlDelay, 2);
  assert.equal(isPathDisallowed('/admin/dashboard', parsed.disallowedPaths), true);
  assert.equal(isPathDisallowed('/private/notes', parsed.disallowedPaths), true);
  assert.equal(isPathDisallowed('/blog/hello', parsed.disallowedPaths), false);
});

test('parses sitemap XML urlset and sitemapindex', () => {
  const xml = `<?xml version="1.0"?><urlset><url><loc>https://example.com/</loc></url><url><loc>https://example.com/about</loc></url></urlset>`;
  const parsed = parseSitemapXml(xml);
  assert.equal(parsed.urls.length, 2);
  assert.equal(parsed.nestedSitemaps.length, 0);
});

test('extracts SEO signals and scores healthy vs deficient pages', () => {
  const healthyHtml = `<!doctype html><html lang="en"><head>
    <title>Example SaaS Platform — Fast Analytics for Teams</title>
    <meta name="description" content="Real-time product analytics engineered for modern software teams seeking clarity and performance." />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <link rel="canonical" href="https://example.com/" />
    <meta property="og:title" content="Example SaaS" />
    <meta property="og:description" content="Analytics platform." />
    <script type="application/ld+json">{"@context":"https://schema.org","@type":"WebSite","name":"Example"}</script>
  </head><body><h1>Analytics that scale</h1><img src="/hero.webp" alt="Analytics overview" width="800" height="450" /><p>${'word '.repeat(220)}</p></body></html>`;

  const poorHtml = `<html><head></head><body><img src="/banner.png" /><p>Hi</p></body></html>`;

  const healthyPage = extractPageFromHtml({
    html: healthyHtml,
    url: 'https://example.com/',
    finalUrl: 'https://example.com/',
    statusCode: 200,
    responseTimeMs: 120,
    headers: {
      'strict-transport-security': 'max-age=31536000',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin-when-cross-origin',
    },
  });

  const poorPage = extractPageFromHtml({
    html: poorHtml,
    url: 'http://example.com/old',
    finalUrl: 'http://example.com/old',
    statusCode: 200,
    responseTimeMs: 2400,
    headers: {},
  });

  const healthyAudit = runSeoAudit([healthyPage], 'https://example.com/', { found: true, rawPreview: '', sitemaps: [], disallowedPaths: [] }, true);
  const poorAudit = runSeoAudit([poorPage], 'http://example.com/old', { found: false, rawPreview: '', sitemaps: [], disallowedPaths: [] }, false);

  assert.equal(healthyAudit.scores.overall >= 95, true);
  assert.equal(poorAudit.scores.overall < 70, true);
  assert.equal(poorAudit.counts.critical >= 1, true);
});

test('strips sensitive files during export', () => {
  assert.equal(isSecretFilePath('.env'), true);
  assert.equal(isSecretFilePath('.env.local'), true);
  assert.equal(isSecretFilePath('.env.example'), false);
  assert.equal(isSecretFilePath('keys/server.pem'), true);
  assert.equal(isSecretFilePath('service-account.json'), true);
  assert.equal(isSecretFilePath('src/App.tsx'), false);
  assert.equal(isSecretFilePath('node_modules/react/index.js'), true);
});
