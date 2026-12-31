import dns from 'node:dns/promises';
import tls from 'node:tls';
import { validatePublicUrlResolved, validatePublicUrlSyntax } from './ssrf.ts';
import {
  extractPageFromHtml,
  isPathDisallowed,
  parseRobotsTxt,
  parseSitemapXml,
  runSeoAudit,
  type AuditSummary,
  type CrawledPageData,
  type RobotsRules,
} from './seoAudit.ts';

const USER_AGENT = 'HyperCopilotBot/1.0 (+https://hyper-copilot.local; SEO audit crawler)';

async function fetchWithTimeout(url: string, timeoutMs = 10000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5',
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

export interface DomainDiagnostics {
  domain: string;
  url: string;
  checkedAt: string;
  reachable: boolean;
  statusCode?: number;
  finalUrl?: string;
  responseTimeMs?: number;
  serverHeader?: string;
  headers: Record<string, string>;
  securityHeaders: Record<string, boolean>;
  dnsRecords: {
    a: string[];
    aaaa: string[];
    mx: Array<{ exchange: string; priority: number }>;
    ns: string[];
    txt: string[];
    cname: string[];
  };
  tlsInfo?: {
    authorized: boolean;
    protocol?: string | null;
    issuer?: string;
    subject?: string;
    validFrom?: string;
    validTo?: string;
    daysRemaining?: number;
    error?: string;
  };
  robots?: RobotsRules;
  sitemapUrl?: string;
  sitemapUrlCount?: number;
  error?: string;
}

async function inspectTls(hostname: string): Promise<DomainDiagnostics['tlsInfo']> {
  return new Promise((resolve) => {
    const socket = tls.connect(
      { host: hostname, port: 443, servername: hostname, rejectUnauthorized: false, timeout: 5000 },
      () => {
        try {
          const cert = socket.getPeerCertificate();
          const protocol = socket.getProtocol();
          const authorized = socket.authorized;
          socket.end();
          if (!cert || !cert.valid_to) {
            resolve({ authorized, protocol, error: 'No TLS certificate presented.' });
            return;
          }
          const validToDate = new Date(cert.valid_to);
          const daysRemaining = Math.floor((validToDate.getTime() - Date.now()) / (1000 * 60 * 60 * 24));
          const rawIssuer = cert.issuer?.O || cert.issuer?.CN || 'Unknown';
          const rawSubject = cert.subject?.CN || hostname;
          resolve({
            authorized,
            protocol,
            issuer: Array.isArray(rawIssuer) ? rawIssuer.join(', ') : String(rawIssuer),
            subject: Array.isArray(rawSubject) ? rawSubject.join(', ') : String(rawSubject),
            validFrom: cert.valid_from,
            validTo: cert.valid_to,
            daysRemaining,
          });
        } catch (err) {
          socket.end();
          resolve({ authorized: false, error: err instanceof Error ? err.message : 'TLS inspection failed' });
        }
      },
    );
    socket.on('timeout', () => {
      socket.destroy();
      resolve({ authorized: false, error: 'TLS handshake timed out.' });
    });
    socket.on('error', (err) => {
      resolve({ authorized: false, error: err.message });
    });
  });
}

export async function diagnoseDomain(rawUrl: string): Promise<DomainDiagnostics> {
  const check = await validatePublicUrlResolved(rawUrl);
  if (!check.ok || !check.url) {
    throw new Error(check.error || 'Invalid URL');
  }
  const url = check.url;
  const hostname = url.hostname;

  const dnsRecords: DomainDiagnostics['dnsRecords'] = {
    a: [],
    aaaa: [],
    mx: [],
    ns: [],
    txt: [],
    cname: [],
  };

  await Promise.all([
    dns.resolve4(hostname).then((r) => { dnsRecords.a = r.slice(0, 10); }).catch(() => {}),
    dns.resolve6(hostname).then((r) => { dnsRecords.aaaa = r.slice(0, 10); }).catch(() => {}),
    dns.resolveMx(hostname).then((r) => { dnsRecords.mx = r.slice(0, 10); }).catch(() => {}),
    dns.resolveNs(hostname).then((r) => { dnsRecords.ns = r.slice(0, 10); }).catch(() => {}),
    dns.resolveTxt(hostname).then((r) => { dnsRecords.txt = r.map((x) => x.join('')).slice(0, 10); }).catch(() => {}),
    dns.resolveCname(hostname).then((r) => { dnsRecords.cname = r.slice(0, 10); }).catch(() => {}),
  ]);

  const tlsInfo = await inspectTls(hostname);

  const headers: Record<string, string> = {};
  let reachable = false;
  let statusCode: number | undefined;
  let finalUrl: string | undefined;
  let responseTimeMs: number | undefined;
  let fetchError: string | undefined;

  const t0 = Date.now();
  try {
    const res = await fetchWithTimeout(url.toString(), 10000);
    responseTimeMs = Date.now() - t0;
    reachable = res.ok || res.status < 500;
    statusCode = res.status;
    finalUrl = res.url;
    res.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
  } catch (err) {
    responseTimeMs = Date.now() - t0;
    fetchError = err instanceof Error ? err.message : String(err);
  }

  let robots: RobotsRules | undefined;
  try {
    const robotsUrl = new URL('/robots.txt', url.origin).toString();
    const rRes = await fetchWithTimeout(robotsUrl, 6000);
    if (rRes.ok) {
      const txt = await rRes.text();
      if (txt && txt.length < 200_000 && !txt.trim().toLowerCase().startsWith('<!doctype html')) {
        robots = parseRobotsTxt(txt);
      }
    }
  } catch {
    // robots.txt optional
  }

  let sitemapUrl: string | undefined;
  let sitemapUrlCount: number | undefined;
  const sitemapCandidates = [
    ...(robots?.sitemaps ?? []),
    new URL('/sitemap.xml', url.origin).toString(),
  ];
  for (const candidate of Array.from(new Set(sitemapCandidates)).slice(0, 3)) {
    const validCand = validatePublicUrlSyntax(candidate);
    if (!validCand.ok || !validCand.url) continue;
    try {
      const sRes = await fetchWithTimeout(validCand.url.toString(), 6000);
      if (sRes.ok) {
        const xml = await sRes.text();
        if (xml.includes('<urlset') || xml.includes('<sitemapindex')) {
          const parsed = parseSitemapXml(xml);
          sitemapUrl = validCand.url.toString();
          sitemapUrlCount = parsed.urls.length || parsed.nestedSitemaps.length;
          break;
        }
      }
    } catch {
      // continue checking next candidate
    }
  }

  return {
    domain: hostname,
    url: url.toString(),
    checkedAt: new Date().toISOString(),
    reachable,
    statusCode,
    finalUrl,
    responseTimeMs,
    serverHeader: headers['server'],
    headers,
    securityHeaders: {
      'Strict-Transport-Security': Boolean(headers['strict-transport-security']),
      'Content-Security-Policy': Boolean(headers['content-security-policy']),
      'X-Content-Type-Options': Boolean(headers['x-content-type-options']),
      'X-Frame-Options': Boolean(headers['x-frame-options']),
      'Referrer-Policy': Boolean(headers['referrer-policy']),
    },
    dnsRecords,
    tlsInfo,
    robots,
    sitemapUrl,
    sitemapUrlCount,
    error: fetchError,
  };
}

export interface CrawlResult {
  targetUrl: string;
  startedAt: string;
  finishedAt: string;
  robots: RobotsRules;
  sitemapUrl?: string;
  sitemapUrlsFound: number;
  pages: CrawledPageData[];
  audit: AuditSummary;
  skippedByRobots: string[];
}

export async function crawlWebsite(params: {
  url: string;
  maxPages?: number;
  maxDepth?: number;
  delayMs?: number;
  respectRobots?: boolean;
}): Promise<CrawlResult> {
  const check = await validatePublicUrlResolved(params.url);
  if (!check.ok || !check.url) {
    throw new Error(check.error || 'Invalid URL');
  }
  const startUrl = check.url;
  const maxPages = Math.min(20, Math.max(1, params.maxPages ?? 6));
  const maxDepth = Math.min(3, Math.max(0, params.maxDepth ?? 2));
  const delayMs = Math.min(2000, Math.max(100, params.delayMs ?? 250));
  const respectRobots = params.respectRobots !== false;
  const startedAt = new Date().toISOString();

  let robots: RobotsRules = { found: false, rawPreview: '', sitemaps: [], disallowedPaths: [] };
  try {
    const rRes = await fetchWithTimeout(new URL('/robots.txt', startUrl.origin).toString(), 6000);
    if (rRes.ok) {
      const txt = await rRes.text();
      if (txt && txt.length < 200_000 && !txt.trim().toLowerCase().startsWith('<!doctype html')) {
        robots = parseRobotsTxt(txt);
      }
    }
  } catch {
    // ignore missing robots
  }

  let sitemapUrl: string | undefined;
  let sitemapUrls: string[] = [];
  for (const cand of Array.from(new Set([...robots.sitemaps, new URL('/sitemap.xml', startUrl.origin).toString()])).slice(0, 2)) {
    const syn = validatePublicUrlSyntax(cand);
    if (!syn.ok || !syn.url) continue;
    try {
      const sRes = await fetchWithTimeout(syn.url.toString(), 6000);
      if (sRes.ok) {
        const xml = await sRes.text();
        if (xml.includes('<urlset') || xml.includes('<sitemapindex')) {
          const parsed = parseSitemapXml(xml);
          sitemapUrl = syn.url.toString();
          sitemapUrls = parsed.urls.filter((u) => {
            try {
              return new URL(u).hostname.toLowerCase() === startUrl.hostname.toLowerCase();
            } catch {
              return false;
            }
          });
          break;
        }
      }
    } catch {
      // skip
    }
  }

  const visited = new Set<string>();
  const skippedByRobots: string[] = [];
  const queue: Array<{ url: string; depth: number }> = [{ url: startUrl.toString(), depth: 0 }];
  for (const su of sitemapUrls.slice(0, maxPages * 2)) {
    queue.push({ url: su, depth: 1 });
  }

  const pages: CrawledPageData[] = [];

  while (queue.length > 0 && pages.length < maxPages) {
    const next = queue.shift()!;
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(next.url);
    } catch {
      continue;
    }
    parsedUrl.hash = '';
    const canonicalKey = parsedUrl.toString();
    if (visited.has(canonicalKey)) continue;
    visited.add(canonicalKey);

    if (parsedUrl.hostname.toLowerCase() !== startUrl.hostname.toLowerCase()) continue;
    if (/\.(pdf|zip|tar|gz|png|jpg|jpeg|webp|avif|gif|svg|css|js|json|xml|woff2?)$/i.test(parsedUrl.pathname)) {
      continue;
    }

    if (respectRobots && robots.found && isPathDisallowed(parsedUrl.pathname, robots.disallowedPaths)) {
      skippedByRobots.push(canonicalKey);
      continue;
    }

    if (pages.length > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }

    const t0 = Date.now();
    try {
      const res = await fetchWithTimeout(canonicalKey, 10000);
      const responseTimeMs = Date.now() - t0;
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      const contentType = headers['content-type'] || '';
      if (!contentType.includes('html') && res.status < 400) {
        continue;
      }
      // Validate final redirected host is still public
      const finalCheck = validatePublicUrlSyntax(res.url);
      if (!finalCheck.ok) {
        continue;
      }
      const rawHtml = await res.text();
      const html = rawHtml.slice(0, 1_500_000);
      const extracted = extractPageFromHtml({
        html,
        url: canonicalKey,
        finalUrl: res.url,
        statusCode: res.status,
        responseTimeMs,
        headers,
      });
      pages.push(extracted);

      if (next.depth < maxDepth) {
        for (const link of extracted.internalLinks) {
          if (!visited.has(link.href) && queue.length < maxPages * 8) {
            queue.push({ url: link.href, depth: next.depth + 1 });
          }
        }
      }
    } catch (err) {
      pages.push({
        url: canonicalKey,
        finalUrl: canonicalKey,
        statusCode: 0,
        redirected: false,
        responseTimeMs: Date.now() - t0,
        contentType: '',
        htmlSizeBytes: 0,
        title: '',
        titleLength: 0,
        metaDescription: '',
        metaDescriptionLength: 0,
        canonical: '',
        robotsMeta: '',
        viewport: '',
        lang: '',
        h1: [],
        h2Count: 0,
        h3Count: 0,
        headingOutline: [],
        wordCount: 0,
        openGraph: {},
        twitterCard: {},
        structuredDataTypes: [],
        structuredDataCount: 0,
        structuredDataValid: false,
        structuredDataErrors: [],
        images: [],
        internalLinks: [],
        externalLinks: [],
        scriptCount: 0,
        stylesheetCount: 0,
        hasHttps: parsedUrl.protocol === 'https:',
        securityHeaders: {
          hsts: false,
          csp: false,
          xContentTypeOptions: false,
          xFrameOptions: false,
          referrerPolicy: false,
        },
        fetchedAt: new Date().toISOString(),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const audit = runSeoAudit(pages, startUrl.toString(), robots, Boolean(sitemapUrl));

  return {
    targetUrl: startUrl.toString(),
    startedAt,
    finishedAt: new Date().toISOString(),
    robots,
    sitemapUrl,
    sitemapUrlsFound: sitemapUrls.length,
    pages,
    audit,
    skippedByRobots,
  };
}
