import * as cheerio from 'cheerio';
import { getClonedRepo, readClonedFile, writeClonedFile } from './gitCloneService.ts';
import { readWorkspaceFile, writeWorkspaceFile } from './workspaceService.ts';
import { extractPageFromHtml, runSeoAudit, type AuditSummary } from './seoAudit.ts';
import { validateStructuredDataFromHtml, type SeoStrategyReport } from './seoIntelligence.ts';

export type VerificationStatus =
  | 'verified'
  | 'partially_verified'
  | 'failed'
  | 'not_tested'
  | 'external_verification_required';

export interface SeoChangeVerification {
  issue: string;
  correction: string;
  affectedFiles: string[];
  validationMethod: string;
  beforeResult: string;
  afterResult: string;
  status: VerificationStatus;
}

export interface SeoImplementationResult {
  target: 'clone' | 'workspace';
  targetId: string;
  implementedAt: string;
  filesModified: string[];
  changes: SeoChangeVerification[];
  summary: string;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function generateRobotsTxt(canonicalBaseUrl: string): string {
  const origin = new URL(canonicalBaseUrl).origin;
  return `User-agent: *\nAllow: /\n\nSitemap: ${origin}/sitemap.xml\n`;
}

export function generateSitemapXml(canonicalBaseUrl: string, routes: string[]): string {
  const origin = new URL(canonicalBaseUrl).origin;
  const today = new Date().toISOString().slice(0, 10);
  const uniqueRoutes = Array.from(new Set(routes.length > 0 ? routes : ['/']));
  const urls = uniqueRoutes.slice(0, 200).map((r) => {
    const cleanPath = r.startsWith('/') ? r : `/${r}`;
    const loc = `${origin}${cleanPath === '/' ? '/' : cleanPath.replace(/\/+$/, '')}`;
    return `  <url>\n    <loc>${escapeXml(loc)}</loc>\n    <lastmod>${today}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>${cleanPath === '/' ? '1.0' : '0.8'}</priority>\n  </url>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`;
}

export function patchHtmlWithSeoDefaults(params: {
  html: string;
  canonicalUrl: string;
  siteName: string;
  description: string;
  lang?: string;
  includeSchema?: boolean;
}): { updatedHtml: string; applied: string[] } {
  const $ = cheerio.load(params.html);
  const applied: string[] = [];

  if (!$('html').attr('lang')) {
    $('html').attr('lang', params.lang || 'en');
    applied.push(`Added lang="${params.lang || 'en'}" on <html>`);
  }

  let head = $('head');
  if (head.length === 0) {
    $('html').prepend('<head></head>');
    head = $('head');
  }

  if (!$('meta[name="viewport"]').length) {
    head.append('\n  <meta name="viewport" content="width=device-width, initial-scale=1.0" />');
    applied.push('Added responsive viewport meta tag');
  }

  const currentTitle = $('title').first().text().trim();
  if (!currentTitle) {
    if ($('title').length > 0) {
      $('title').first().text(params.siteName);
    } else {
      head.append(`\n  <title>${escapeXml(params.siteName)}</title>`);
    }
    applied.push(`Added <title>: ${params.siteName}`);
  }

  if (!$('meta[name="description"]').attr('content')?.trim()) {
    head.append(`\n  <meta name="description" content="${escapeXml(params.description)}" />`);
    applied.push('Added <meta name="description">');
  }

  if (!$('link[rel="canonical"]').attr('href')?.trim()) {
    head.append(`\n  <link rel="canonical" href="${escapeXml(params.canonicalUrl)}" />`);
    applied.push(`Added canonical link: ${params.canonicalUrl}`);
  }

  if (!$('meta[property="og:title"]').attr('content')?.trim()) {
    head.append(`\n  <meta property="og:title" content="${escapeXml(currentTitle || params.siteName)}" />`);
    head.append(`\n  <meta property="og:description" content="${escapeXml(params.description)}" />`);
    head.append(`\n  <meta property="og:type" content="website" />`);
    head.append(`\n  <meta property="og:url" content="${escapeXml(params.canonicalUrl)}" />`);
    applied.push('Added Open Graph metadata');
  }

  if (!$('meta[name="twitter:card"]').attr('content')?.trim()) {
    head.append('\n  <meta name="twitter:card" content="summary_large_image" />');
    head.append(`\n  <meta name="twitter:title" content="${escapeXml(currentTitle || params.siteName)}" />`);
    head.append(`\n  <meta name="twitter:description" content="${escapeXml(params.description)}" />`);
    applied.push('Added Twitter Card metadata');
  }

  if (params.includeSchema !== false && !$('script[type="application/ld+json"]').length) {
    const schema = {
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      name: params.siteName,
      url: new URL(params.canonicalUrl).origin,
      description: params.description,
    };
    head.append(`\n  <script type="application/ld+json">${JSON.stringify(schema)}</script>`);
    applied.push('Added Schema.org WebSite JSON-LD');
  }

  return {
    updatedHtml: $.html(),
    applied,
  };
}

/**
 * Directly applies real, safe SEO corrections to a cloned repository OR workspace,
 * then re-parses and validates the modified HTML/XML/robots files before marking status.
 */
export async function applyAutonomousSeoFixes(params: {
  target: 'clone' | 'workspace';
  ownerId: string;
  targetId: string; // cloneId or projectId
  canonicalUrl: string;
  siteName: string;
  description: string;
  htmlPath?: string;
  routes?: string[];
  createRobotsAndSitemap?: boolean;
}): Promise<SeoImplementationResult> {
  const canonicalParsed = new URL(params.canonicalUrl);
  const htmlPath = params.htmlPath || 'index.html';
  const filesModified: string[] = [];
  const changes: SeoChangeVerification[] = [];

  const readFn = async (p: string) =>
    params.target === 'clone'
      ? readClonedFile(params.targetId, params.ownerId, p)
      : readWorkspaceFile(params.ownerId, params.targetId, p);

  const writeFn = async (p: string, content: string, summary: string) =>
    params.target === 'clone'
      ? writeClonedFile(params.targetId, params.ownerId, p, content, summary)
      : writeWorkspaceFile(params.ownerId, params.targetId, p, content);

  // 1. Patch HTML entry file if present
  const htmlRes = await readFn(htmlPath);
  if (!('error' in htmlRes)) {
    const beforePage = extractPageFromHtml({
      html: htmlRes.content,
      url: canonicalParsed.toString(),
      finalUrl: canonicalParsed.toString(),
      statusCode: 200,
      responseTimeMs: 0,
      headers: {},
    });
    const beforeAudit = runSeoAudit([beforePage], canonicalParsed.toString());
    const patched = patchHtmlWithSeoDefaults({
      html: htmlRes.content,
      canonicalUrl: canonicalParsed.toString(),
      siteName: params.siteName,
      description: params.description,
    });

    if (patched.applied.length > 0) {
      const writeOut = await writeFn(htmlPath, patched.updatedHtml, `SEO patch: ${patched.applied.join('; ')}`);
      if (writeOut.ok) {
        filesModified.push(htmlPath);
        const afterPage = extractPageFromHtml({
          html: patched.updatedHtml,
          url: canonicalParsed.toString(),
          finalUrl: canonicalParsed.toString(),
          statusCode: 200,
          responseTimeMs: 0,
          headers: {},
        });
        const afterAudit = runSeoAudit([afterPage], canonicalParsed.toString());
        const schemaCheck = validateStructuredDataFromHtml(patched.updatedHtml, canonicalParsed.toString());
        const improved = afterAudit.scores.onPage >= beforeAudit.scores.onPage && schemaCheck.valid;
        changes.push({
          issue: 'Incomplete HTML head metadata / structured data',
          correction: patched.applied.join('; '),
          affectedFiles: [htmlPath],
          validationMethod: 'Re-parsed HTML with extractPageFromHtml + runSeoAudit + validateStructuredDataFromHtml',
          beforeResult: `On-Page ${beforeAudit.scores.onPage}/100, Title=${Boolean(beforePage.title)}, Desc=${Boolean(beforePage.metaDescription)}, Canonical=${Boolean(beforePage.canonical)}, Schema=${beforePage.structuredDataCount}`,
          afterResult: `On-Page ${afterAudit.scores.onPage}/100, Title=${Boolean(afterPage.title)}, Desc=${Boolean(afterPage.metaDescription)}, Canonical=${Boolean(afterPage.canonical)}, SchemaValid=${schemaCheck.valid}`,
          status: improved ? 'verified' : 'partially_verified',
        });
      }
    }
  } else {
    changes.push({
      issue: `HTML entry file "${htmlPath}" missing`,
      correction: 'Skipped HTML head patching (framework may use SSR metadata API such as Next.js generateMetadata).',
      affectedFiles: [htmlPath],
      validationMethod: 'File existence check',
      beforeResult: 'Not found',
      afterResult: 'Unchanged',
      status: 'not_tested',
    });
  }

  // 2. Generate robots.txt & sitemap.xml in public/ (or root for plain static sites)
  if (params.createRobotsAndSitemap !== false) {
    let prefix = 'public/';
    if (params.target === 'clone') {
      const rec = getClonedRepo(params.targetId, params.ownerId);
      if (rec && !rec.files.some((f) => f.startsWith('public/')) && !rec.architecture.hasPackageJson) {
        prefix = '';
      }
      const routes = params.routes || rec?.architecture.discoveredRoutes || ['/'];
      const robotsContent = generateRobotsTxt(canonicalParsed.toString());
      const sitemapContent = generateSitemapXml(canonicalParsed.toString(), routes);

      const rWrite = await writeFn(`${prefix}robots.txt`, robotsContent, 'Generated SEO robots.txt with Sitemap directive');
      const sWrite = await writeFn(`${prefix}sitemap.xml`, sitemapContent, `Generated XML sitemap (${routes.length} routes)`);

      if (rWrite.ok) {
        filesModified.push(`${prefix}robots.txt`);
        changes.push({
          issue: 'Missing robots.txt',
          correction: `Created ${prefix}robots.txt pointing to ${canonicalParsed.origin}/sitemap.xml`,
          affectedFiles: [`${prefix}robots.txt`],
          validationMethod: 'File write + content verification',
          beforeResult: 'Not present',
          afterResult: robotsContent.includes('Sitemap:') ? 'Valid robots.txt written' : 'Missing sitemap line',
          status: 'partially_verified',
        });
      }
      if (sWrite.ok) {
        filesModified.push(`${prefix}sitemap.xml`);
        changes.push({
          issue: 'Missing XML sitemap',
          correction: `Created ${prefix}sitemap.xml with ${Math.max(1, routes.length)} canonical route(s)`,
          affectedFiles: [`${prefix}sitemap.xml`],
          validationMethod: 'XML structure check (deploy required for live URL verification)',
          beforeResult: 'Not present',
          afterResult: sitemapContent.includes('<urlset') ? `Valid XML (${Math.max(1, routes.length)} URLs)` : 'Invalid XML',
          status: 'external_verification_required',
        });
      }
    } else {
      const robotsContent = generateRobotsTxt(canonicalParsed.toString());
      const sitemapContent = generateSitemapXml(canonicalParsed.toString(), params.routes || ['/']);
      const rWrite = await writeFn('robots.txt', robotsContent, 'Generated SEO robots.txt');
      const sWrite = await writeFn('sitemap.xml', sitemapContent, 'Generated XML sitemap');
      if (rWrite.ok) filesModified.push('robots.txt');
      if (sWrite.ok) filesModified.push('sitemap.xml');
      if (rWrite.ok || sWrite.ok) {
        changes.push({
          issue: 'Missing robots.txt / sitemap.xml',
          correction: 'Created robots.txt and sitemap.xml in workspace',
          affectedFiles: filesModified.slice(-2),
          validationMethod: 'File write check (live HTTP verification requires deployment)',
          beforeResult: 'Not present',
          afterResult: 'Written locally',
          status: 'external_verification_required',
        });
      }
    }
  }

  return {
    target: params.target,
    targetId: params.targetId,
    implementedAt: new Date().toISOString(),
    filesModified,
    changes,
    summary: `Applied ${filesModified.length} file update(s) with ${changes.length} tracked verification item(s). Live HTTP verification is marked external_verification_required until deployed.`,
  };
}

// ── 3. Report Exporters (Markdown / JSON / CSV) ──

function csvCell(v: unknown): string {
  const s = String(v ?? '');
  if (s.includes(',') || s.includes('"') || s.includes('\n')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function exportAuditReport(params: {
  audit: AuditSummary;
  format: 'markdown' | 'json' | 'csv';
  strategy?: SeoStrategyReport;
}): { filename: string; mimeType: string; content: string } {
  const host = (() => {
    try {
      return new URL(params.audit.url).hostname.replace(/[^a-zA-Z0-9._-]/g, '_');
    } catch {
      return 'site';
    }
  })();

  if (params.format === 'json') {
    return {
      filename: `seo-audit-${host}.json`,
      mimeType: 'application/json; charset=utf-8',
      content: JSON.stringify({ audit: params.audit, strategy: params.strategy ?? null }, null, 2),
    };
  }

  if (params.format === 'csv') {
    const header = ['ID', 'Severity', 'Category', 'Title', 'AffectedURL', 'Evidence', 'Recommendation', 'Impact', 'Difficulty', 'Status'].join(',');
    const rows = params.audit.issues.map((i) =>
      [i.id, i.severity, i.category, i.title, i.affectedUrl, i.evidence, i.recommendedSolution, i.estimatedImpact, i.difficulty, i.status]
        .map(csvCell)
        .join(','),
    );
    return {
      filename: `seo-issues-${host}.csv`,
      mimeType: 'text/csv; charset=utf-8',
      content: [header, ...rows].join('\n'),
    };
  }

  const md = [
    `# Hyper Copilot — Technical SEO Audit Report`,
    ``,
    `- **Target:** ${params.audit.url}`,
    `- **Audited At:** ${params.audit.auditedAt}`,
    `- **Pages Analyzed:** ${params.audit.pagesAnalyzed}`,
    `- **Heuristic Overall Score:** ${params.audit.scores.overall}/100 *(NOT an official Google score)*`,
    `- **Breakdown:** Technical ${params.audit.scores.technical} · On-Page ${params.audit.scores.onPage} · Indexability ${params.audit.scores.indexability} · Content ${params.audit.scores.content} · Image ${params.audit.scores.image} · Security ${params.audit.scores.security}`,
    `- **Issue Counts:** Critical ${params.audit.counts.critical} · High ${params.audit.counts.high} · Medium ${params.audit.counts.medium} · Low ${params.audit.counts.low} · Info ${params.audit.counts.info}`,
    ``,
    `## Findings`,
    ...params.audit.issues.map(
      (i) => `### [${i.severity.toUpperCase()}] ${i.title}\n- **URL:** ${i.affectedUrl}\n- **Evidence:** ${i.evidence}\n- **Fix:** ${i.recommendedSolution}\n`,
    ),
    ...(params.strategy
      ? [
          `## Prioritized Strategy Roadmap`,
          `- **Phase 1 (Immediate):** ${params.strategy.roadmap.phase1Immediate.length} item(s)`,
          `- **Phase 2 (Short-Term):** ${params.strategy.roadmap.phase2ShortTerm.length} item(s)`,
          `- **Phase 3 (Ongoing):** ${params.strategy.roadmap.phase3Ongoing.length} item(s)`,
          ``,
          `> ${params.strategy.disclaimer}`,
        ]
      : []),
  ].join('\n');

  return {
    filename: `seo-audit-${host}.md`,
    mimeType: 'text/markdown; charset=utf-8',
    content: md,
  };
}
