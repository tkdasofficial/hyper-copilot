import * as cheerio from 'cheerio';

export type IssueSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export interface ExtractedImage {
  src: string;
  alt: string;
  hasAlt: boolean;
  width?: string;
  height?: string;
  loading?: string;
  format: string;
  isModernFormat: boolean;
}

export interface ExtractedLink {
  href: string;
  text: string;
  isInternal: boolean;
  rel?: string;
}

export interface CrawledPageData {
  url: string;
  finalUrl: string;
  statusCode: number;
  redirected: boolean;
  responseTimeMs: number;
  contentType: string;
  htmlSizeBytes: number;
  title: string;
  titleLength: number;
  metaDescription: string;
  metaDescriptionLength: number;
  canonical: string;
  robotsMeta: string;
  viewport: string;
  lang: string;
  h1: string[];
  h2Count: number;
  h3Count: number;
  headingOutline: Array<{ level: string; text: string }>;
  wordCount: number;
  openGraph: Record<string, string>;
  twitterCard: Record<string, string>;
  structuredDataTypes: string[];
  structuredDataCount: number;
  structuredDataValid: boolean;
  structuredDataErrors: string[];
  images: ExtractedImage[];
  internalLinks: ExtractedLink[];
  externalLinks: ExtractedLink[];
  scriptCount: number;
  stylesheetCount: number;
  hasHttps: boolean;
  securityHeaders: {
    hsts: boolean;
    csp: boolean;
    xContentTypeOptions: boolean;
    xFrameOptions: boolean;
    referrerPolicy: boolean;
  };
  fetchedAt: string;
  error?: string;
}

export interface SeoIssue {
  id: string;
  severity: IssueSeverity;
  category: 'technical' | 'onpage' | 'content' | 'image' | 'security' | 'indexability';
  title: string;
  description: string;
  affectedUrl: string;
  evidence: string;
  rootCause: string;
  recommendedSolution: string;
  estimatedImpact: 'High' | 'Medium' | 'Low';
  difficulty: 'Easy' | 'Moderate' | 'Complex';
  priority: number;
  status: 'open' | 'verified' | 'ignored';
}

export interface ScoreBreakdown {
  overall: number;
  technical: number;
  onPage: number;
  content: number;
  image: number;
  security: number;
  indexability: number;
  formulaNote: string;
  weights: Record<string, string>;
}

export interface AuditSummary {
  url: string;
  auditedAt: string;
  pagesAnalyzed: number;
  scores: ScoreBreakdown;
  issues: SeoIssue[];
  counts: Record<IssueSeverity, number>;
  duplicateTitles: string[];
  duplicateDescriptions: string[];
  orphanCandidates: string[];
}

export interface RobotsRules {
  found: boolean;
  rawPreview: string;
  sitemaps: string[];
  disallowedPaths: string[];
  crawlDelay?: number;
}

export function parseRobotsTxt(text: string): RobotsRules {
  const lines = text.split(/\r?\n/);
  const sitemaps: string[] = [];
  const disallowedPaths: string[] = [];
  let inGlobalAgent = false;
  let crawlDelay: number | undefined;

  for (const rawLine of lines) {
    const line = rawLine.split('#')[0].trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();

    if (key === 'sitemap' && val) {
      sitemaps.push(val);
    } else if (key === 'user-agent') {
      inGlobalAgent = val === '*';
    } else if (inGlobalAgent && key === 'disallow' && val) {
      disallowedPaths.push(val);
    } else if (inGlobalAgent && key === 'crawl-delay') {
      const parsed = Number(val);
      if (Number.isFinite(parsed) && parsed >= 0) {
        crawlDelay = parsed;
      }
    }
  }

  return {
    found: true,
    rawPreview: text.slice(0, 2000),
    sitemaps: Array.from(new Set(sitemaps)).slice(0, 20),
    disallowedPaths: Array.from(new Set(disallowedPaths)).slice(0, 50),
    crawlDelay,
  };
}

export function isPathDisallowed(pathname: string, disallowedPaths: string[]): boolean {
  for (const rule of disallowedPaths) {
    if (!rule || rule === '') continue;
    if (rule === '/') return true;
    const normalized = rule.replace(/\*.*$/, '');
    if (normalized && pathname.startsWith(normalized)) {
      return true;
    }
  }
  return false;
}

export function parseSitemapXml(xml: string): { urls: string[]; nestedSitemaps: string[] } {
  const $ = cheerio.load(xml, { xmlMode: true });
  const urls: string[] = [];
  const nestedSitemaps: string[] = [];

  $('url > loc').each((_i, el) => {
    const loc = $(el).text().trim();
    if (loc && /^https?:\/\//i.test(loc)) urls.push(loc);
  });

  $('sitemap > loc').each((_i, el) => {
    const loc = $(el).text().trim();
    if (loc && /^https?:\/\//i.test(loc)) nestedSitemaps.push(loc);
  });

  return {
    urls: Array.from(new Set(urls)).slice(0, 500),
    nestedSitemaps: Array.from(new Set(nestedSitemaps)).slice(0, 20),
  };
}

function detectImageFormat(src: string): string {
  const clean = src.split('?')[0].split('#')[0].toLowerCase();
  if (clean.endsWith('.avif')) return 'avif';
  if (clean.endsWith('.webp')) return 'webp';
  if (clean.endsWith('.svg')) return 'svg';
  if (clean.endsWith('.png')) return 'png';
  if (clean.endsWith('.jpg') || clean.endsWith('.jpeg')) return 'jpeg';
  if (clean.endsWith('.gif')) return 'gif';
  if (clean.endsWith('.ico')) return 'ico';
  if (clean.startsWith('data:image/')) {
    const match = clean.match(/^data:image\/([a-z0-9+]+)/);
    return match ? match[1] : 'data-uri';
  }
  return 'unknown';
}

export function extractPageFromHtml(params: {
  html: string;
  url: string;
  finalUrl: string;
  statusCode: number;
  responseTimeMs: number;
  headers: Record<string, string>;
}): CrawledPageData {
  const { html, url, finalUrl, statusCode, responseTimeMs, headers } = params;
  const $ = cheerio.load(html);
  const baseUrl = new URL(finalUrl);
  const targetHost = baseUrl.hostname.toLowerCase();

  const title = $('title').first().text().replace(/\s+/g, ' ').trim();
  const metaDescription = ($('meta[name="description"]').attr('content') || '').replace(/\s+/g, ' ').trim();
  const canonical = ($('link[rel="canonical"]').attr('href') || '').trim();
  const robotsMeta = ($('meta[name="robots"]').attr('content') || '').trim();
  const viewport = ($('meta[name="viewport"]').attr('content') || '').trim();
  const lang = ($('html').attr('lang') || '').trim();

  const h1: string[] = [];
  $('h1').each((_i, el) => {
    const txt = $(el).text().replace(/\s+/g, ' ').trim();
    if (txt) h1.push(txt.slice(0, 160));
  });

  const headingOutline: Array<{ level: string; text: string }> = [];
  $('h1, h2, h3, h4').each((_i, el) => {
    if (headingOutline.length >= 40) return;
    const tag = el.tagName.toLowerCase();
    const text = $(el).text().replace(/\s+/g, ' ').trim();
    if (text) headingOutline.push({ level: tag, text: text.slice(0, 120) });
  });

  const openGraph: Record<string, string> = {};
  $('meta[property^="og:"]').each((_i, el) => {
    const prop = $(el).attr('property');
    const content = $(el).attr('content');
    if (prop && content) openGraph[prop] = content.slice(0, 240);
  });

  const twitterCard: Record<string, string> = {};
  $('meta[name^="twitter:"]').each((_i, el) => {
    const name = $(el).attr('name');
    const content = $(el).attr('content');
    if (name && content) twitterCard[name] = content.slice(0, 240);
  });

  const structuredDataTypes: string[] = [];
  const structuredDataErrors: string[] = [];
  let structuredDataCount = 0;

  $('script[type="application/ld+json"]').each((_i, el) => {
    structuredDataCount += 1;
    const raw = $(el).contents().text().trim();
    if (!raw) {
      structuredDataErrors.push('Empty JSON-LD script block.');
      return;
    }
    try {
      const parsed = JSON.parse(raw);
      const items = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.['@graph'])
          ? parsed['@graph']
          : [parsed];
      for (const item of items) {
        if (item && typeof item === 'object' && item['@type']) {
          const t = Array.isArray(item['@type']) ? item['@type'].join(',') : String(item['@type']);
          structuredDataTypes.push(t);
        }
      }
    } catch (err) {
      structuredDataErrors.push(err instanceof Error ? err.message : 'Invalid JSON-LD syntax');
    }
  });

  const images: ExtractedImage[] = [];
  $('img').each((_i, el) => {
    if (images.length >= 100) return;
    const rawSrc = ($(el).attr('src') || $(el).attr('data-src') || '').trim();
    if (!rawSrc) return;
    let resolved = rawSrc;
    try {
      resolved = new URL(rawSrc, finalUrl).toString();
    } catch {
      resolved = rawSrc;
    }
    const alt = ($(el).attr('alt') || '').trim();
    const format = detectImageFormat(resolved);
    images.push({
      src: resolved.slice(0, 400),
      alt: alt.slice(0, 200),
      hasAlt: alt.length > 0,
      width: $(el).attr('width'),
      height: $(el).attr('height'),
      loading: $(el).attr('loading'),
      format,
      isModernFormat: format === 'webp' || format === 'avif' || format === 'svg',
    });
  });

  const internalLinks: ExtractedLink[] = [];
  const externalLinks: ExtractedLink[] = [];
  const seenLinks = new Set<string>();

  $('a[href]').each((_i, el) => {
    const rawHref = ($(el).attr('href') || '').trim();
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('mailto:') || rawHref.startsWith('tel:') || rawHref.startsWith('javascript:')) {
      return;
    }
    let resolved: URL;
    try {
      resolved = new URL(rawHref, finalUrl);
    } catch {
      return;
    }
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return;
    resolved.hash = '';
    const hrefStr = resolved.toString();
    if (seenLinks.has(hrefStr)) return;
    seenLinks.add(hrefStr);

    const isInternal = resolved.hostname.toLowerCase() === targetHost;
    const entry: ExtractedLink = {
      href: hrefStr.slice(0, 400),
      text: $(el).text().replace(/\s+/g, ' ').trim().slice(0, 100),
      isInternal,
      rel: $(el).attr('rel'),
    };
    if (isInternal && internalLinks.length < 150) {
      internalLinks.push(entry);
    } else if (!isInternal && externalLinks.length < 80) {
      externalLinks.push(entry);
    }
  });

  const bodyClone = $('body').clone();
  bodyClone.find('script, style, noscript, svg').remove();
  const textContent = bodyClone.text().replace(/\s+/g, ' ').trim();
  const wordCount = textContent ? textContent.split(/\s+/).length : 0;

  const hGet = (key: string) => headers[key.toLowerCase()] || '';

  return {
    url,
    finalUrl,
    statusCode,
    redirected: finalUrl !== url,
    responseTimeMs,
    contentType: hGet('content-type'),
    htmlSizeBytes: Buffer.byteLength(html, 'utf8'),
    title,
    titleLength: title.length,
    metaDescription,
    metaDescriptionLength: metaDescription.length,
    canonical,
    robotsMeta,
    viewport,
    lang,
    h1,
    h2Count: $('h2').length,
    h3Count: $('h3').length,
    headingOutline,
    wordCount,
    openGraph,
    twitterCard,
    structuredDataTypes: Array.from(new Set(structuredDataTypes)),
    structuredDataCount,
    structuredDataValid: structuredDataCount > 0 && structuredDataErrors.length === 0,
    structuredDataErrors,
    images,
    internalLinks,
    externalLinks,
    scriptCount: $('script[src]').length,
    stylesheetCount: $('link[rel="stylesheet"]').length,
    hasHttps: baseUrl.protocol === 'https:',
    securityHeaders: {
      hsts: Boolean(hGet('strict-transport-security')),
      csp: Boolean(hGet('content-security-policy')),
      xContentTypeOptions: Boolean(hGet('x-content-type-options')),
      xFrameOptions: Boolean(hGet('x-frame-options')),
      referrerPolicy: Boolean(hGet('referrer-policy')),
    },
    fetchedAt: new Date().toISOString(),
  };
}

function clamp(n: number): number {
  return Math.max(0, Math.min(100, Math.round(n)));
}

export function runSeoAudit(
  pages: CrawledPageData[],
  targetUrl: string,
  robots?: RobotsRules,
  sitemapFound = false,
): AuditSummary {
  const issues: SeoIssue[] = [];
  let seq = 1;
  const addIssue = (issue: Omit<SeoIssue, 'id' | 'status'>) => {
    issues.push({
      ...issue,
      id: `issue-${seq++}`,
      status: 'open',
    });
  };

  let technicalPenalty = 0;
  let onPagePenalty = 0;
  let contentPenalty = 0;
  let imagePenalty = 0;
  let securityPenalty = 0;
  let indexabilityPenalty = 0;

  if (!robots?.found) {
    technicalPenalty += 6;
    addIssue({
      severity: 'low',
      category: 'technical',
      title: 'Missing robots.txt file',
      description: 'Search engine crawlers rely on robots.txt for crawl directives and sitemap discovery.',
      affectedUrl: new URL('/robots.txt', targetUrl).toString(),
      evidence: 'HTTP request to /robots.txt did not return a valid file.',
      rootCause: 'No robots.txt served at the origin root.',
      recommendedSolution: 'Add a public/robots.txt file specifying User-agent rules and a Sitemap directive.',
      estimatedImpact: 'Low',
      difficulty: 'Easy',
      priority: 6,
    });
  }

  if (!sitemapFound) {
    indexabilityPenalty += 10;
    addIssue({
      severity: 'medium',
      category: 'indexability',
      title: 'XML sitemap not discovered',
      description: 'No accessible sitemap.xml was detected at the standard path or in robots.txt.',
      affectedUrl: new URL('/sitemap.xml', targetUrl).toString(),
      evidence: 'Checked /sitemap.xml and Sitemap lines in robots.txt.',
      rootCause: 'Missing sitemap generation or undisclosed sitemap location.',
      recommendedSolution: 'Generate a valid XML sitemap listing canonical URLs and reference it in robots.txt.',
      estimatedImpact: 'Medium',
      difficulty: 'Easy',
      priority: 5,
    });
  }

  const titleMap = new Map<string, string[]>();
  const descMap = new Map<string, string[]>();
  const inboundCount = new Map<string, number>();

  for (const p of pages) {
    inboundCount.set(p.finalUrl, inboundCount.get(p.finalUrl) ?? 0);
  }
  for (const p of pages) {
    for (const l of p.internalLinks) {
      inboundCount.set(l.href, (inboundCount.get(l.href) ?? 0) + 1);
    }
  }

  for (const page of pages) {
    if (page.error || page.statusCode >= 400 || page.statusCode === 0) {
      technicalPenalty += 25;
      indexabilityPenalty += 25;
      addIssue({
        severity: 'critical',
        category: 'technical',
        title: `HTTP error (${page.statusCode || 'fetch failed'})`,
        description: 'This page could not be retrieved cleanly by the crawler.',
        affectedUrl: page.url,
        evidence: page.error || `Returned HTTP status ${page.statusCode}`,
        rootCause: 'Server error, broken route, DNS issue, or bot access restriction.',
        recommendedSolution: 'Verify route existence, server logs, and return HTTP 200 for indexable pages.',
        estimatedImpact: 'High',
        difficulty: 'Moderate',
        priority: 1,
      });
      continue;
    }

    if (!page.hasHttps) {
      securityPenalty += 35;
      technicalPenalty += 15;
      addIssue({
        severity: 'critical',
        category: 'security',
        title: 'Page served over insecure HTTP',
        description: 'HTTPS is required for user security and modern search ranking expectations.',
        affectedUrl: page.finalUrl,
        evidence: `Protocol resolved to http:// instead of https://`,
        rootCause: 'Missing TLS certificate or missing HTTP-to-HTTPS redirect.',
        recommendedSolution: 'Enable TLS/SSL and enforce a permanent 301 redirect from HTTP to HTTPS.',
        estimatedImpact: 'High',
        difficulty: 'Moderate',
        priority: 1,
      });
    }

    if (page.title) {
      const key = page.title.toLowerCase();
      titleMap.set(key, [...(titleMap.get(key) ?? []), page.finalUrl]);
    } else {
      onPagePenalty += 18;
      addIssue({
        severity: 'high',
        category: 'onpage',
        title: 'Missing <title> tag',
        description: 'Pages without a title tag lack their primary search result headline.',
        affectedUrl: page.finalUrl,
        evidence: '<title> element is missing or empty.',
        rootCause: 'Template or metadata head configuration omits title.',
        recommendedSolution: 'Add a unique, descriptive 30–60 character <title> aligned with page search intent.',
        estimatedImpact: 'High',
        difficulty: 'Easy',
        priority: 2,
      });
    }

    if (page.titleLength > 65) {
      onPagePenalty += 4;
      addIssue({
        severity: 'low',
        category: 'onpage',
        title: 'Title tag may be truncated in SERPs',
        description: 'Titles longer than ~60–65 characters risk clipping in search snippets.',
        affectedUrl: page.finalUrl,
        evidence: `Title length is ${page.titleLength} chars: "${page.title.slice(0, 80)}"`,
        rootCause: 'Overly verbose headline or repeated brand suffix.',
        recommendedSolution: 'Tighten the title to 45–60 characters with the primary topic front-loaded.',
        estimatedImpact: 'Low',
        difficulty: 'Easy',
        priority: 7,
      });
    } else if (page.titleLength > 0 && page.titleLength < 20) {
      onPagePenalty += 4;
      addIssue({
        severity: 'low',
        category: 'onpage',
        title: 'Title tag is very short',
        description: 'Short titles miss descriptive keywords that help users understand the page.',
        affectedUrl: page.finalUrl,
        evidence: `Title length is ${page.titleLength} chars: "${page.title}"`,
        rootCause: 'Minimal or generic page title.',
        recommendedSolution: 'Expand the title naturally to describe the topic and value proposition.',
        estimatedImpact: 'Low',
        difficulty: 'Easy',
        priority: 8,
      });
    }

    if (!page.metaDescription) {
      onPagePenalty += 10;
      addIssue({
        severity: 'medium',
        category: 'onpage',
        title: 'Missing meta description',
        description: 'Search engines use meta descriptions as snippet copy when relevant to the query.',
        affectedUrl: page.finalUrl,
        evidence: 'No <meta name="description"> tag found.',
        rootCause: 'Head component does not output a description meta tag.',
        recommendedSolution: 'Add a unique 120–155 character meta description summarizing page value.',
        estimatedImpact: 'Medium',
        difficulty: 'Easy',
        priority: 4,
      });
    } else {
      const dKey = page.metaDescription.toLowerCase();
      descMap.set(dKey, [...(descMap.get(dKey) ?? []), page.finalUrl]);
      if (page.metaDescriptionLength > 165) {
        onPagePenalty += 3;
        addIssue({
          severity: 'info',
          category: 'onpage',
          title: 'Meta description exceeds 165 characters',
          description: 'Longer descriptions are commonly truncated on desktop and mobile SERPs.',
          affectedUrl: page.finalUrl,
          evidence: `Description length is ${page.metaDescriptionLength} characters.`,
          rootCause: 'Unbounded meta description copy.',
          recommendedSolution: 'Trim to roughly 135–155 characters while preserving the key takeaway.',
          estimatedImpact: 'Low',
          difficulty: 'Easy',
          priority: 9,
        });
      }
    }

    if (page.h1.length === 0) {
      onPagePenalty += 10;
      addIssue({
        severity: 'medium',
        category: 'onpage',
        title: 'Missing H1 heading',
        description: 'A clear H1 establishes the primary topic hierarchy for readers and crawlers.',
        affectedUrl: page.finalUrl,
        evidence: '0 <h1> elements found.',
        rootCause: 'Hero title rendered as div/span/p or missing heading structure.',
        recommendedSolution: 'Render a single descriptive <h1> matching the page topic.',
        estimatedImpact: 'Medium',
        difficulty: 'Easy',
        priority: 4,
      });
    } else if (page.h1.length > 1) {
      onPagePenalty += 4;
      addIssue({
        severity: 'low',
        category: 'onpage',
        title: 'Multiple H1 headings detected',
        description: 'Using more than one H1 can dilute semantic document hierarchy.',
        affectedUrl: page.finalUrl,
        evidence: `Found ${page.h1.length} <h1> elements: ${page.h1.slice(0, 3).join(' | ')}`,
        rootCause: 'Reusable header or card components using <h1> instead of <h2>/<h3>.',
        recommendedSolution: 'Reserve <h1> for the main page heading and demote secondary headings.',
        estimatedImpact: 'Low',
        difficulty: 'Easy',
        priority: 7,
      });
    }

    if (!page.canonical) {
      indexabilityPenalty += 8;
      addIssue({
        severity: 'medium',
        category: 'indexability',
        title: 'Missing canonical link tag',
        description: 'Canonical URLs help prevent duplicate-URL indexing across query parameters or trailing slashes.',
        affectedUrl: page.finalUrl,
        evidence: 'No <link rel="canonical"> element detected.',
        rootCause: 'Head metadata lacks self-referencing canonical URL.',
        recommendedSolution: 'Add <link rel="canonical" href="https://..."> pointing to the preferred URL.',
        estimatedImpact: 'Medium',
        difficulty: 'Easy',
        priority: 4,
      });
    } else {
      try {
        const resolvedCanonical = new URL(page.canonical, page.finalUrl);
        resolvedCanonical.hash = '';
        const normalizedFinal = new URL(page.finalUrl);
        normalizedFinal.hash = '';
        if (resolvedCanonical.toString().replace(/\/+$/, '') !== normalizedFinal.toString().replace(/\/+$/, '')) {
          indexabilityPenalty += 5;
          addIssue({
            severity: 'info',
            category: 'indexability',
            title: 'Canonical URL differs from fetched URL',
            description: 'A non-self-referencing canonical consolidates indexing signals onto another URL.',
            affectedUrl: page.finalUrl,
            evidence: `Fetched: ${page.finalUrl} · Canonical: ${resolvedCanonical.toString()}`,
            rootCause: 'Intentional canonical consolidation or stale template canonical href.',
            recommendedSolution: 'Confirm the canonical target is intentional, reachable (HTTP 200), and preferred for indexing.',
            estimatedImpact: 'Medium',
            difficulty: 'Easy',
            priority: 6,
          });
        }
      } catch {
        indexabilityPenalty += 6;
        addIssue({
          severity: 'medium',
          category: 'indexability',
          title: 'Invalid canonical URL syntax',
          description: 'Malformed canonical tags may be ignored by search engines.',
          affectedUrl: page.finalUrl,
          evidence: `canonical="${page.canonical}"`,
          rootCause: 'Broken template string or invalid URL value.',
          recommendedSolution: 'Replace with a valid absolute HTTPS URL.',
          estimatedImpact: 'Medium',
          difficulty: 'Easy',
          priority: 5,
        });
      }
    }

    if (page.redirected) {
      technicalPenalty += 2;
      addIssue({
        severity: 'info',
        category: 'technical',
        title: 'URL redirected before final response',
        description: 'Internal links or sitemaps pointing to redirected URLs add latency and extra crawl hops.',
        affectedUrl: page.url,
        evidence: `${page.url} → ${page.finalUrl} (final HTTP ${page.statusCode})`,
        rootCause: 'Trailing-slash normalization, HTTP-to-HTTPS redirect, or moved route.',
        recommendedSolution: 'Update internal links and sitemap entries to link directly to the final destination URL.',
        estimatedImpact: 'Low',
        difficulty: 'Easy',
        priority: 8,
      });
    }

    if (page.robotsMeta.toLowerCase().includes('noindex')) {
      indexabilityPenalty += 25;
      addIssue({
        severity: 'high',
        category: 'indexability',
        title: 'Page contains noindex directive',
        description: 'This page explicitly instructs search engines not to index it.',
        affectedUrl: page.finalUrl,
        evidence: `meta robots = "${page.robotsMeta}"`,
        rootCause: 'Staging flag or intentional exclusion left in meta robots.',
        recommendedSolution: 'Remove noindex if this page should appear in search results.',
        estimatedImpact: 'High',
        difficulty: 'Easy',
        priority: 2,
      });
    }

    if (page.robotsMeta.toLowerCase().includes('nofollow')) {
      indexabilityPenalty += 4;
      addIssue({
        severity: 'low',
        category: 'indexability',
        title: 'Page contains nofollow directive',
        description: 'The meta nofollow directive asks crawlers not to follow outgoing links on this page.',
        affectedUrl: page.finalUrl,
        evidence: `meta robots = "${page.robotsMeta}"`,
        rootCause: 'Intentional restriction or default template setting.',
        recommendedSolution: 'Remove nofollow on editorial/navigation pages so internal link discovery flows normally.',
        estimatedImpact: 'Low',
        difficulty: 'Easy',
        priority: 7,
      });
    }

    if (page.headingOutline.length >= 2) {
      let skippedPair: string | null = null;
      for (let i = 1; i < page.headingOutline.length; i += 1) {
        const prevLevel = Number(page.headingOutline[i - 1].level.slice(1));
        const currLevel = Number(page.headingOutline[i].level.slice(1));
        if (Number.isFinite(prevLevel) && Number.isFinite(currLevel) && currLevel - prevLevel > 1) {
          skippedPair = `<h${prevLevel}> → <h${currLevel}> ("${page.headingOutline[i].text.slice(0, 50)}")`;
          break;
        }
      }
      if (skippedPair) {
        onPagePenalty += 3;
        addIssue({
          severity: 'info',
          category: 'onpage',
          title: 'Skipped heading hierarchy level',
          description: 'Jumping heading levels (e.g. H1 directly to H3) weakens document outline clarity and accessibility.',
          affectedUrl: page.finalUrl,
          evidence: skippedPair,
          rootCause: 'Visual sizing achieved by picking heading tags out of order.',
          recommendedSolution: 'Use sequential heading levels (H1 → H2 → H3) and style size with CSS classes.',
          estimatedImpact: 'Low',
          difficulty: 'Easy',
          priority: 8,
        });
      }
    }

    if (!page.viewport) {
      technicalPenalty += 12;
      addIssue({
        severity: 'high',
        category: 'technical',
        title: 'Missing mobile viewport meta tag',
        description: 'Without a viewport tag, mobile browsers render desktop layouts zoomed out.',
        affectedUrl: page.finalUrl,
        evidence: 'No <meta name="viewport"> element found.',
        rootCause: 'HTML entry shell omits responsive viewport configuration.',
        recommendedSolution: 'Add <meta name="viewport" content="width=device-width, initial-scale=1.0">.',
        estimatedImpact: 'High',
        difficulty: 'Easy',
        priority: 2,
      });
    }

    if (!page.lang) {
      technicalPenalty += 4;
      addIssue({
        severity: 'low',
        category: 'technical',
        title: 'Missing HTML lang attribute',
        description: 'Declaring document language improves accessibility and localization signals.',
        affectedUrl: page.finalUrl,
        evidence: '<html> tag has no lang attribute.',
        rootCause: 'Document template omits lang="en" (or appropriate BCP-47 tag).',
        recommendedSolution: 'Add the correct lang attribute to the root <html> element.',
        estimatedImpact: 'Low',
        difficulty: 'Easy',
        priority: 8,
      });
    }

    if (!page.openGraph['og:title'] || !page.openGraph['og:description']) {
      onPagePenalty += 5;
      addIssue({
        severity: 'low',
        category: 'onpage',
        title: 'Incomplete Open Graph metadata',
        description: 'Missing og:title or og:description weakens social preview cards.',
        affectedUrl: page.finalUrl,
        evidence: `og:title=${Boolean(page.openGraph['og:title'])}, og:description=${Boolean(page.openGraph['og:description'])}`,
        rootCause: 'Social metadata tags not populated.',
        recommendedSolution: 'Add og:title, og:description, og:type, and og:image tags.',
        estimatedImpact: 'Low',
        difficulty: 'Easy',
        priority: 7,
      });
    }

    if (page.structuredDataErrors.length > 0) {
      technicalPenalty += 8;
      addIssue({
        severity: 'medium',
        category: 'technical',
        title: 'Invalid JSON-LD structured data',
        description: 'Malformed JSON-LD prevents rich-result eligibility.',
        affectedUrl: page.finalUrl,
        evidence: page.structuredDataErrors.join('; '),
        rootCause: 'Syntax error inside <script type="application/ld+json">.',
        recommendedSolution: 'Fix JSON syntax and validate required Schema.org properties.',
        estimatedImpact: 'Medium',
        difficulty: 'Easy',
        priority: 4,
      });
    } else if (page.structuredDataCount === 0) {
      onPagePenalty += 4;
      addIssue({
        severity: 'info',
        category: 'onpage',
        title: 'No JSON-LD structured data detected',
        description: 'Schema.org markup clarifies entity meaning for search engines.',
        affectedUrl: page.finalUrl,
        evidence: '0 application/ld+json scripts found.',
        rootCause: 'Structured data not yet implemented.',
        recommendedSolution: 'Add appropriate Schema.org JSON-LD (Organization, WebSite, Article, Product, or FAQ).',
        estimatedImpact: 'Medium',
        difficulty: 'Easy',
        priority: 6,
      });
    }

    if (page.wordCount < 150) {
      contentPenalty += 14;
      addIssue({
        severity: 'medium',
        category: 'content',
        title: 'Thin visible text content',
        description: 'Very low word count can indicate insufficient topical depth or client-side JS rendering.',
        affectedUrl: page.finalUrl,
        evidence: `Extracted ${page.wordCount} visible words in static HTML.`,
        rootCause: 'Minimal copy or content rendered strictly by client-side JavaScript.',
        recommendedSolution: 'Add substantive explanatory content or enable SSR/prerendering for key pages.',
        estimatedImpact: 'Medium',
        difficulty: 'Moderate',
        priority: 5,
      });
    }

    const missingAlt = page.images.filter((img) => !img.hasAlt && img.format !== 'svg');
    if (missingAlt.length > 0) {
      imagePenalty += Math.min(25, missingAlt.length * 5);
      addIssue({
        severity: missingAlt.length >= 3 ? 'high' : 'medium',
        category: 'image',
        title: `${missingAlt.length} image(s) missing alt text`,
        description: 'Descriptive alt text improves accessibility and image search indexing.',
        affectedUrl: page.finalUrl,
        evidence: missingAlt.slice(0, 3).map((i) => i.src).join(', '),
        rootCause: '<img> elements omitted the alt attribute or left it blank.',
        recommendedSolution: 'Provide concise, descriptive alt attributes describing each meaningful image.',
        estimatedImpact: 'Medium',
        difficulty: 'Easy',
        priority: 4,
      });
    }

    const legacyImages = page.images.filter((img) => img.format === 'png' || img.format === 'jpeg');
    if (legacyImages.length > 0) {
      imagePenalty += Math.min(12, legacyImages.length * 2);
      addIssue({
        severity: 'low',
        category: 'image',
        title: `${legacyImages.length} image(s) using legacy PNG/JPEG format`,
        description: 'Modern formats like WebP and AVIF typically reduce transfer size significantly.',
        affectedUrl: page.finalUrl,
        evidence: legacyImages.slice(0, 3).map((i) => `${i.format}: ${i.src}`).join(', '),
        rootCause: 'Assets exported without next-gen compression formats.',
        recommendedSolution: 'Provide WebP or AVIF variants via <picture> or responsive srcset.',
        estimatedImpact: 'Low',
        difficulty: 'Moderate',
        priority: 7,
      });
    }

    const missingDims = page.images.filter((img) => !img.width || !img.height);
    if (missingDims.length > 0) {
      imagePenalty += Math.min(8, missingDims.length * 2);
      addIssue({
        severity: 'info',
        category: 'image',
        title: `${missingDims.length} image(s) missing explicit width/height`,
        description: 'Explicit dimensions reserve layout space and help reduce Cumulative Layout Shift.',
        affectedUrl: page.finalUrl,
        evidence: `${missingDims.length} of ${page.images.length} images lack width or height attributes.`,
        rootCause: 'Image markup omits intrinsic dimensions.',
        recommendedSolution: 'Set width and height attributes (or CSS aspect-ratio) on image elements.',
        estimatedImpact: 'Low',
        difficulty: 'Easy',
        priority: 8,
      });
    }

    if (page.responseTimeMs > 1500) {
      technicalPenalty += 10;
      addIssue({
        severity: 'medium',
        category: 'technical',
        title: 'Slow server HTML response (TTFB)',
        description: 'Initial HTML response exceeded 1.5 seconds during crawl.',
        affectedUrl: page.finalUrl,
        evidence: `Measured ${page.responseTimeMs} ms server response time (single observation).`,
        rootCause: 'Uncached dynamic rendering, heavy database queries, or cold-start latency.',
        recommendedSolution: 'Enable CDN edge caching, optimize backend queries, and monitor TTFB across regions.',
        estimatedImpact: 'Medium',
        difficulty: 'Complex',
        priority: 5,
      });
    }

    const missingHeaders: string[] = [];
    if (!page.securityHeaders.hsts && page.hasHttps) missingHeaders.push('Strict-Transport-Security');
    if (!page.securityHeaders.xContentTypeOptions) missingHeaders.push('X-Content-Type-Options');
    if (!page.securityHeaders.referrerPolicy) missingHeaders.push('Referrer-Policy');
    if (missingHeaders.length > 0) {
      securityPenalty += missingHeaders.length * 5;
      addIssue({
        severity: 'low',
        category: 'security',
        title: 'Missing recommended HTTP security headers',
        description: 'Hardening response headers protects users from clickjacking and MIME sniffing.',
        affectedUrl: page.finalUrl,
        evidence: `Missing: ${missingHeaders.join(', ')}`,
        rootCause: 'Default hosting or proxy configuration without security header policies.',
        recommendedSolution: `Configure response headers: ${missingHeaders.join(', ')}.`,
        estimatedImpact: 'Low',
        difficulty: 'Easy',
        priority: 7,
      });
    }
  }

  const duplicateTitles = Array.from(titleMap.entries())
    .filter(([, urls]) => urls.length > 1)
    .map(([t]) => t);
  if (duplicateTitles.length > 0) {
    onPagePenalty += Math.min(20, duplicateTitles.length * 6);
    addIssue({
      severity: 'medium',
      category: 'onpage',
      title: `Duplicate title tags across ${duplicateTitles.length} group(s)`,
      description: 'Multiple pages share identical titles, weakening topical differentiation.',
      affectedUrl: targetUrl,
      evidence: duplicateTitles.slice(0, 3).join(' | '),
      rootCause: 'Shared template fallback title used across multiple routes.',
      recommendedSolution: 'Assign unique, descriptive titles tailored to each page intent.',
      estimatedImpact: 'Medium',
      difficulty: 'Easy',
      priority: 4,
    });
  }

  const duplicateDescriptions = Array.from(descMap.entries())
    .filter(([, urls]) => urls.length > 1)
    .map(([d]) => d);
  if (duplicateDescriptions.length > 0) {
    onPagePenalty += Math.min(12, duplicateDescriptions.length * 4);
    addIssue({
      severity: 'low',
      category: 'onpage',
      title: `Duplicate meta descriptions across ${duplicateDescriptions.length} group(s)`,
      description: 'Unique descriptions prevent boilerplate snippets in search results.',
      affectedUrl: targetUrl,
      evidence: `${duplicateDescriptions.length} repeated meta description values found.`,
      rootCause: 'Static sitewide description tag.',
      recommendedSolution: 'Write unique meta descriptions summarizing each page.',
      estimatedImpact: 'Low',
      difficulty: 'Easy',
      priority: 7,
    });
  }

  const orphanCandidates = pages
    .slice(1)
    .filter((p) => (inboundCount.get(p.finalUrl) ?? 0) === 0)
    .map((p) => p.finalUrl);

  const pageCount = Math.max(1, pages.length);
  const technical = clamp(100 - technicalPenalty / Math.sqrt(pageCount));
  const onPage = clamp(100 - onPagePenalty / Math.sqrt(pageCount));
  const content = clamp(100 - contentPenalty / Math.sqrt(pageCount));
  const image = clamp(100 - imagePenalty / Math.sqrt(pageCount));
  const security = clamp(100 - securityPenalty / Math.sqrt(pageCount));
  const indexability = clamp(100 - indexabilityPenalty / Math.sqrt(pageCount));
  const overall = clamp(
    technical * 0.25 +
      onPage * 0.22 +
      indexability * 0.18 +
      content * 0.15 +
      image * 0.1 +
      security * 0.1,
  );

  const counts: Record<IssueSeverity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0,
  };
  for (const iss of issues) counts[iss.severity] += 1;

  issues.sort((a, b) => a.priority - b.priority);

  return {
    url: targetUrl,
    auditedAt: new Date().toISOString(),
    pagesAnalyzed: pages.length,
    scores: {
      overall,
      technical,
      onPage,
      content,
      image,
      security,
      indexability,
      formulaNote:
        'Hyper Copilot heuristic scores (NOT official Google ranking scores). Each sub-score starts at 100 and deducts normalized issue penalties divided by sqrt(pagesAnalyzed).',
      weights: {
        Technical: '25%',
        'On-Page': '22%',
        Indexability: '18%',
        Content: '15%',
        Image: '10%',
        Security: '10%',
      },
    },
    issues,
    counts,
    duplicateTitles,
    duplicateDescriptions,
    orphanCandidates,
  };
}

export function isSecretFilePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  const base = lower.split('/').pop() || lower;
  if (base === '.env' || (base.startsWith('.env.') && !base.endsWith('.example'))) return true;
  if (base.endsWith('.pem') || base.endsWith('.key') || base.endsWith('.p12') || base.endsWith('.pfx')) return true;
  if (base.includes('service-account') || base.includes('serviceaccount')) return true;
  if (base === 'credentials.json' || base === 'secrets.json') return true;
  if (lower.includes('node_modules/') || lower.includes('.git/')) return true;
  return false;
}
