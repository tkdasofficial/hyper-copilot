// server.ts
import "dotenv/config";
import express from "express";
import fs8 from "node:fs";
import path8 from "node:path";
import JSZip5 from "jszip";
import { z as z6 } from "zod";
import { createServer as createViteServer } from "vite";

// server/auth.ts
async function requireAuth(_req, res, _next) {
  res.status(401).json({ error: "Authentication required. No auth provider is currently configured." });
}
async function optionalAuth(_req, _res, next) {
  next();
}

// server/crawler.ts
import dns2 from "node:dns/promises";
import tls from "node:tls";

// server/ssrf.ts
import dns from "node:dns/promises";
import net from "node:net";
function isPrivateOrReservedIp(ip) {
  const trimmed = ip.trim().toLowerCase();
  if (trimmed.startsWith("::ffff:")) {
    return isPrivateOrReservedIp(trimmed.slice(7));
  }
  if (net.isIPv4(trimmed)) {
    const parts = trimmed.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0) return true;
    if (a === 10) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0 && parts[2] === 2) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(trimmed)) {
    if (trimmed === "::1" || trimmed === "::") return true;
    if (trimmed.startsWith("fe80:") || trimmed.startsWith("fe9") || trimmed.startsWith("fea") || trimmed.startsWith("feb")) {
      return true;
    }
    if (trimmed.startsWith("fc") || trimmed.startsWith("fd")) return true;
    if (trimmed.startsWith("ff")) return true;
    return false;
  }
  return true;
}
function validatePublicUrlSyntax(raw) {
  if (!raw || typeof raw !== "string") {
    return { ok: false, error: "Please provide a valid website URL." };
  }
  let normalized = raw.trim();
  if (!/^https?:\/\//i.test(normalized)) {
    normalized = `https://${normalized}`;
  }
  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    return { ok: false, error: "Invalid URL format." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Only http:// and https:// URLs are supported." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "URLs with embedded credentials are not allowed." };
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal") || hostname === "metadata.google.internal") {
    return { ok: false, error: "Local, internal, or metadata hosts cannot be crawled." };
  }
  if (net.isIP(hostname) && isPrivateOrReservedIp(hostname)) {
    return { ok: false, error: "Private or reserved IP addresses cannot be crawled." };
  }
  if (!hostname.includes(".") && !net.isIP(hostname)) {
    return { ok: false, error: "Please enter a full public domain name (e.g. example.com)." };
  }
  return { ok: true, url: parsed };
}
async function validatePublicUrlResolved(raw) {
  const syntax = validatePublicUrlSyntax(raw);
  if (!syntax.ok || !syntax.url) return syntax;
  const hostname = syntax.url.hostname;
  if (net.isIP(hostname)) {
    return isPrivateOrReservedIp(hostname) ? { ok: false, error: "Target IP address is private or reserved." } : syntax;
  }
  try {
    const records = await dns.lookup(hostname, { all: true, verbatim: true });
    if (!records.length) {
      return { ok: false, error: `Could not resolve DNS for ${hostname}.` };
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        return { ok: false, error: "Target domain resolves to a private or reserved network address." };
      }
    }
    return syntax;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `DNS lookup failed for ${hostname}: ${msg}` };
  }
}
function sanitizeSegment(input, fallback = "default") {
  const cleaned = input.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  return cleaned || fallback;
}

// server/seoAudit.ts
import * as cheerio from "cheerio";
function parseRobotsTxt(text) {
  const lines = text.split(/\r?\n/);
  const sitemaps = [];
  const disallowedPaths = [];
  let inGlobalAgent = false;
  let crawlDelay;
  for (const rawLine of lines) {
    const line = rawLine.split("#")[0].trim();
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (key === "sitemap" && val) {
      sitemaps.push(val);
    } else if (key === "user-agent") {
      inGlobalAgent = val === "*";
    } else if (inGlobalAgent && key === "disallow" && val) {
      disallowedPaths.push(val);
    } else if (inGlobalAgent && key === "crawl-delay") {
      const parsed = Number(val);
      if (Number.isFinite(parsed) && parsed >= 0) {
        crawlDelay = parsed;
      }
    }
  }
  return {
    found: true,
    rawPreview: text.slice(0, 2e3),
    sitemaps: Array.from(new Set(sitemaps)).slice(0, 20),
    disallowedPaths: Array.from(new Set(disallowedPaths)).slice(0, 50),
    crawlDelay
  };
}
function isPathDisallowed(pathname, disallowedPaths) {
  for (const rule of disallowedPaths) {
    if (!rule || rule === "") continue;
    if (rule === "/") return true;
    const normalized = rule.replace(/\*.*$/, "");
    if (normalized && pathname.startsWith(normalized)) {
      return true;
    }
  }
  return false;
}
function parseSitemapXml(xml) {
  const $ = cheerio.load(xml, { xmlMode: true });
  const urls = [];
  const nestedSitemaps = [];
  $("url > loc").each((_i, el) => {
    const loc = $(el).text().trim();
    if (loc && /^https?:\/\//i.test(loc)) urls.push(loc);
  });
  $("sitemap > loc").each((_i, el) => {
    const loc = $(el).text().trim();
    if (loc && /^https?:\/\//i.test(loc)) nestedSitemaps.push(loc);
  });
  return {
    urls: Array.from(new Set(urls)).slice(0, 500),
    nestedSitemaps: Array.from(new Set(nestedSitemaps)).slice(0, 20)
  };
}
function detectImageFormat(src) {
  const clean = src.split("?")[0].split("#")[0].toLowerCase();
  if (clean.endsWith(".avif")) return "avif";
  if (clean.endsWith(".webp")) return "webp";
  if (clean.endsWith(".svg")) return "svg";
  if (clean.endsWith(".png")) return "png";
  if (clean.endsWith(".jpg") || clean.endsWith(".jpeg")) return "jpeg";
  if (clean.endsWith(".gif")) return "gif";
  if (clean.endsWith(".ico")) return "ico";
  if (clean.startsWith("data:image/")) {
    const match = clean.match(/^data:image\/([a-z0-9+]+)/);
    return match ? match[1] : "data-uri";
  }
  return "unknown";
}
function extractPageFromHtml(params) {
  const { html, url, finalUrl, statusCode, responseTimeMs, headers } = params;
  const $ = cheerio.load(html);
  const baseUrl = new URL(finalUrl);
  const targetHost = baseUrl.hostname.toLowerCase();
  const title = $("title").first().text().replace(/\s+/g, " ").trim();
  const metaDescription = ($('meta[name="description"]').attr("content") || "").replace(/\s+/g, " ").trim();
  const canonical = ($('link[rel="canonical"]').attr("href") || "").trim();
  const robotsMeta = ($('meta[name="robots"]').attr("content") || "").trim();
  const viewport = ($('meta[name="viewport"]').attr("content") || "").trim();
  const lang = ($("html").attr("lang") || "").trim();
  const h1 = [];
  $("h1").each((_i, el) => {
    const txt = $(el).text().replace(/\s+/g, " ").trim();
    if (txt) h1.push(txt.slice(0, 160));
  });
  const headingOutline = [];
  $("h1, h2, h3, h4").each((_i, el) => {
    if (headingOutline.length >= 40) return;
    const tag = el.tagName.toLowerCase();
    const text = $(el).text().replace(/\s+/g, " ").trim();
    if (text) headingOutline.push({ level: tag, text: text.slice(0, 120) });
  });
  const openGraph = {};
  $('meta[property^="og:"]').each((_i, el) => {
    const prop = $(el).attr("property");
    const content = $(el).attr("content");
    if (prop && content) openGraph[prop] = content.slice(0, 240);
  });
  const twitterCard = {};
  $('meta[name^="twitter:"]').each((_i, el) => {
    const name = $(el).attr("name");
    const content = $(el).attr("content");
    if (name && content) twitterCard[name] = content.slice(0, 240);
  });
  const structuredDataTypes = [];
  const structuredDataErrors = [];
  let structuredDataCount = 0;
  $('script[type="application/ld+json"]').each((_i, el) => {
    structuredDataCount += 1;
    const raw = $(el).contents().text().trim();
    if (!raw) {
      structuredDataErrors.push("Empty JSON-LD script block.");
      return;
    }
    try {
      const parsed = JSON.parse(raw);
      const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.["@graph"]) ? parsed["@graph"] : [parsed];
      for (const item of items) {
        if (item && typeof item === "object" && item["@type"]) {
          const t = Array.isArray(item["@type"]) ? item["@type"].join(",") : String(item["@type"]);
          structuredDataTypes.push(t);
        }
      }
    } catch (err) {
      structuredDataErrors.push(err instanceof Error ? err.message : "Invalid JSON-LD syntax");
    }
  });
  const images = [];
  $("img").each((_i, el) => {
    if (images.length >= 100) return;
    const rawSrc = ($(el).attr("src") || $(el).attr("data-src") || "").trim();
    if (!rawSrc) return;
    let resolved = rawSrc;
    try {
      resolved = new URL(rawSrc, finalUrl).toString();
    } catch {
      resolved = rawSrc;
    }
    const alt = ($(el).attr("alt") || "").trim();
    const format = detectImageFormat(resolved);
    images.push({
      src: resolved.slice(0, 400),
      alt: alt.slice(0, 200),
      hasAlt: alt.length > 0,
      width: $(el).attr("width"),
      height: $(el).attr("height"),
      loading: $(el).attr("loading"),
      format,
      isModernFormat: format === "webp" || format === "avif" || format === "svg"
    });
  });
  const internalLinks = [];
  const externalLinks = [];
  const seenLinks = /* @__PURE__ */ new Set();
  $("a[href]").each((_i, el) => {
    const rawHref = ($(el).attr("href") || "").trim();
    if (!rawHref || rawHref.startsWith("#") || rawHref.startsWith("mailto:") || rawHref.startsWith("tel:") || rawHref.startsWith("javascript:")) {
      return;
    }
    let resolved;
    try {
      resolved = new URL(rawHref, finalUrl);
    } catch {
      return;
    }
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return;
    resolved.hash = "";
    const hrefStr = resolved.toString();
    if (seenLinks.has(hrefStr)) return;
    seenLinks.add(hrefStr);
    const isInternal = resolved.hostname.toLowerCase() === targetHost;
    const entry = {
      href: hrefStr.slice(0, 400),
      text: $(el).text().replace(/\s+/g, " ").trim().slice(0, 100),
      isInternal,
      rel: $(el).attr("rel")
    };
    if (isInternal && internalLinks.length < 150) {
      internalLinks.push(entry);
    } else if (!isInternal && externalLinks.length < 80) {
      externalLinks.push(entry);
    }
  });
  const bodyClone = $("body").clone();
  bodyClone.find("script, style, noscript, svg").remove();
  const textContent = bodyClone.text().replace(/\s+/g, " ").trim();
  const wordCount = textContent ? textContent.split(/\s+/).length : 0;
  const hGet = (key) => headers[key.toLowerCase()] || "";
  return {
    url,
    finalUrl,
    statusCode,
    redirected: finalUrl !== url,
    responseTimeMs,
    contentType: hGet("content-type"),
    htmlSizeBytes: Buffer.byteLength(html, "utf8"),
    title,
    titleLength: title.length,
    metaDescription,
    metaDescriptionLength: metaDescription.length,
    canonical,
    robotsMeta,
    viewport,
    lang,
    h1,
    h2Count: $("h2").length,
    h3Count: $("h3").length,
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
    scriptCount: $("script[src]").length,
    stylesheetCount: $('link[rel="stylesheet"]').length,
    hasHttps: baseUrl.protocol === "https:",
    securityHeaders: {
      hsts: Boolean(hGet("strict-transport-security")),
      csp: Boolean(hGet("content-security-policy")),
      xContentTypeOptions: Boolean(hGet("x-content-type-options")),
      xFrameOptions: Boolean(hGet("x-frame-options")),
      referrerPolicy: Boolean(hGet("referrer-policy"))
    },
    fetchedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
}
function clamp(n) {
  return Math.max(0, Math.min(100, Math.round(n)));
}
function runSeoAudit(pages, targetUrl, robots, sitemapFound = false) {
  const issues = [];
  let seq = 1;
  const addIssue = (issue) => {
    issues.push({
      ...issue,
      id: `issue-${seq++}`,
      status: "open"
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
      severity: "low",
      category: "technical",
      title: "Missing robots.txt file",
      description: "Search engine crawlers rely on robots.txt for crawl directives and sitemap discovery.",
      affectedUrl: new URL("/robots.txt", targetUrl).toString(),
      evidence: "HTTP request to /robots.txt did not return a valid file.",
      rootCause: "No robots.txt served at the origin root.",
      recommendedSolution: "Add a public/robots.txt file specifying User-agent rules and a Sitemap directive.",
      estimatedImpact: "Low",
      difficulty: "Easy",
      priority: 6
    });
  }
  if (!sitemapFound) {
    indexabilityPenalty += 10;
    addIssue({
      severity: "medium",
      category: "indexability",
      title: "XML sitemap not discovered",
      description: "No accessible sitemap.xml was detected at the standard path or in robots.txt.",
      affectedUrl: new URL("/sitemap.xml", targetUrl).toString(),
      evidence: "Checked /sitemap.xml and Sitemap lines in robots.txt.",
      rootCause: "Missing sitemap generation or undisclosed sitemap location.",
      recommendedSolution: "Generate a valid XML sitemap listing canonical URLs and reference it in robots.txt.",
      estimatedImpact: "Medium",
      difficulty: "Easy",
      priority: 5
    });
  }
  const titleMap = /* @__PURE__ */ new Map();
  const descMap = /* @__PURE__ */ new Map();
  const inboundCount = /* @__PURE__ */ new Map();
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
        severity: "critical",
        category: "technical",
        title: `HTTP error (${page.statusCode || "fetch failed"})`,
        description: "This page could not be retrieved cleanly by the crawler.",
        affectedUrl: page.url,
        evidence: page.error || `Returned HTTP status ${page.statusCode}`,
        rootCause: "Server error, broken route, DNS issue, or bot access restriction.",
        recommendedSolution: "Verify route existence, server logs, and return HTTP 200 for indexable pages.",
        estimatedImpact: "High",
        difficulty: "Moderate",
        priority: 1
      });
      continue;
    }
    if (!page.hasHttps) {
      securityPenalty += 35;
      technicalPenalty += 15;
      addIssue({
        severity: "critical",
        category: "security",
        title: "Page served over insecure HTTP",
        description: "HTTPS is required for user security and modern search ranking expectations.",
        affectedUrl: page.finalUrl,
        evidence: `Protocol resolved to http:// instead of https://`,
        rootCause: "Missing TLS certificate or missing HTTP-to-HTTPS redirect.",
        recommendedSolution: "Enable TLS/SSL and enforce a permanent 301 redirect from HTTP to HTTPS.",
        estimatedImpact: "High",
        difficulty: "Moderate",
        priority: 1
      });
    }
    if (page.title) {
      const key = page.title.toLowerCase();
      titleMap.set(key, [...titleMap.get(key) ?? [], page.finalUrl]);
    } else {
      onPagePenalty += 18;
      addIssue({
        severity: "high",
        category: "onpage",
        title: "Missing <title> tag",
        description: "Pages without a title tag lack their primary search result headline.",
        affectedUrl: page.finalUrl,
        evidence: "<title> element is missing or empty.",
        rootCause: "Template or metadata head configuration omits title.",
        recommendedSolution: "Add a unique, descriptive 30\u201360 character <title> aligned with page search intent.",
        estimatedImpact: "High",
        difficulty: "Easy",
        priority: 2
      });
    }
    if (page.titleLength > 65) {
      onPagePenalty += 4;
      addIssue({
        severity: "low",
        category: "onpage",
        title: "Title tag may be truncated in SERPs",
        description: "Titles longer than ~60\u201365 characters risk clipping in search snippets.",
        affectedUrl: page.finalUrl,
        evidence: `Title length is ${page.titleLength} chars: "${page.title.slice(0, 80)}"`,
        rootCause: "Overly verbose headline or repeated brand suffix.",
        recommendedSolution: "Tighten the title to 45\u201360 characters with the primary topic front-loaded.",
        estimatedImpact: "Low",
        difficulty: "Easy",
        priority: 7
      });
    } else if (page.titleLength > 0 && page.titleLength < 20) {
      onPagePenalty += 4;
      addIssue({
        severity: "low",
        category: "onpage",
        title: "Title tag is very short",
        description: "Short titles miss descriptive keywords that help users understand the page.",
        affectedUrl: page.finalUrl,
        evidence: `Title length is ${page.titleLength} chars: "${page.title}"`,
        rootCause: "Minimal or generic page title.",
        recommendedSolution: "Expand the title naturally to describe the topic and value proposition.",
        estimatedImpact: "Low",
        difficulty: "Easy",
        priority: 8
      });
    }
    if (!page.metaDescription) {
      onPagePenalty += 10;
      addIssue({
        severity: "medium",
        category: "onpage",
        title: "Missing meta description",
        description: "Search engines use meta descriptions as snippet copy when relevant to the query.",
        affectedUrl: page.finalUrl,
        evidence: 'No <meta name="description"> tag found.',
        rootCause: "Head component does not output a description meta tag.",
        recommendedSolution: "Add a unique 120\u2013155 character meta description summarizing page value.",
        estimatedImpact: "Medium",
        difficulty: "Easy",
        priority: 4
      });
    } else {
      const dKey = page.metaDescription.toLowerCase();
      descMap.set(dKey, [...descMap.get(dKey) ?? [], page.finalUrl]);
      if (page.metaDescriptionLength > 165) {
        onPagePenalty += 3;
        addIssue({
          severity: "info",
          category: "onpage",
          title: "Meta description exceeds 165 characters",
          description: "Longer descriptions are commonly truncated on desktop and mobile SERPs.",
          affectedUrl: page.finalUrl,
          evidence: `Description length is ${page.metaDescriptionLength} characters.`,
          rootCause: "Unbounded meta description copy.",
          recommendedSolution: "Trim to roughly 135\u2013155 characters while preserving the key takeaway.",
          estimatedImpact: "Low",
          difficulty: "Easy",
          priority: 9
        });
      }
    }
    if (page.h1.length === 0) {
      onPagePenalty += 10;
      addIssue({
        severity: "medium",
        category: "onpage",
        title: "Missing H1 heading",
        description: "A clear H1 establishes the primary topic hierarchy for readers and crawlers.",
        affectedUrl: page.finalUrl,
        evidence: "0 <h1> elements found.",
        rootCause: "Hero title rendered as div/span/p or missing heading structure.",
        recommendedSolution: "Render a single descriptive <h1> matching the page topic.",
        estimatedImpact: "Medium",
        difficulty: "Easy",
        priority: 4
      });
    } else if (page.h1.length > 1) {
      onPagePenalty += 4;
      addIssue({
        severity: "low",
        category: "onpage",
        title: "Multiple H1 headings detected",
        description: "Using more than one H1 can dilute semantic document hierarchy.",
        affectedUrl: page.finalUrl,
        evidence: `Found ${page.h1.length} <h1> elements: ${page.h1.slice(0, 3).join(" | ")}`,
        rootCause: "Reusable header or card components using <h1> instead of <h2>/<h3>.",
        recommendedSolution: "Reserve <h1> for the main page heading and demote secondary headings.",
        estimatedImpact: "Low",
        difficulty: "Easy",
        priority: 7
      });
    }
    if (!page.canonical) {
      indexabilityPenalty += 8;
      addIssue({
        severity: "medium",
        category: "indexability",
        title: "Missing canonical link tag",
        description: "Canonical URLs help prevent duplicate-URL indexing across query parameters or trailing slashes.",
        affectedUrl: page.finalUrl,
        evidence: 'No <link rel="canonical"> element detected.',
        rootCause: "Head metadata lacks self-referencing canonical URL.",
        recommendedSolution: 'Add <link rel="canonical" href="https://..."> pointing to the preferred URL.',
        estimatedImpact: "Medium",
        difficulty: "Easy",
        priority: 4
      });
    } else {
      try {
        const resolvedCanonical = new URL(page.canonical, page.finalUrl);
        resolvedCanonical.hash = "";
        const normalizedFinal = new URL(page.finalUrl);
        normalizedFinal.hash = "";
        if (resolvedCanonical.toString().replace(/\/+$/, "") !== normalizedFinal.toString().replace(/\/+$/, "")) {
          indexabilityPenalty += 5;
          addIssue({
            severity: "info",
            category: "indexability",
            title: "Canonical URL differs from fetched URL",
            description: "A non-self-referencing canonical consolidates indexing signals onto another URL.",
            affectedUrl: page.finalUrl,
            evidence: `Fetched: ${page.finalUrl} \xB7 Canonical: ${resolvedCanonical.toString()}`,
            rootCause: "Intentional canonical consolidation or stale template canonical href.",
            recommendedSolution: "Confirm the canonical target is intentional, reachable (HTTP 200), and preferred for indexing.",
            estimatedImpact: "Medium",
            difficulty: "Easy",
            priority: 6
          });
        }
      } catch {
        indexabilityPenalty += 6;
        addIssue({
          severity: "medium",
          category: "indexability",
          title: "Invalid canonical URL syntax",
          description: "Malformed canonical tags may be ignored by search engines.",
          affectedUrl: page.finalUrl,
          evidence: `canonical="${page.canonical}"`,
          rootCause: "Broken template string or invalid URL value.",
          recommendedSolution: "Replace with a valid absolute HTTPS URL.",
          estimatedImpact: "Medium",
          difficulty: "Easy",
          priority: 5
        });
      }
    }
    if (page.redirected) {
      technicalPenalty += 2;
      addIssue({
        severity: "info",
        category: "technical",
        title: "URL redirected before final response",
        description: "Internal links or sitemaps pointing to redirected URLs add latency and extra crawl hops.",
        affectedUrl: page.url,
        evidence: `${page.url} \u2192 ${page.finalUrl} (final HTTP ${page.statusCode})`,
        rootCause: "Trailing-slash normalization, HTTP-to-HTTPS redirect, or moved route.",
        recommendedSolution: "Update internal links and sitemap entries to link directly to the final destination URL.",
        estimatedImpact: "Low",
        difficulty: "Easy",
        priority: 8
      });
    }
    if (page.robotsMeta.toLowerCase().includes("noindex")) {
      indexabilityPenalty += 25;
      addIssue({
        severity: "high",
        category: "indexability",
        title: "Page contains noindex directive",
        description: "This page explicitly instructs search engines not to index it.",
        affectedUrl: page.finalUrl,
        evidence: `meta robots = "${page.robotsMeta}"`,
        rootCause: "Staging flag or intentional exclusion left in meta robots.",
        recommendedSolution: "Remove noindex if this page should appear in search results.",
        estimatedImpact: "High",
        difficulty: "Easy",
        priority: 2
      });
    }
    if (page.robotsMeta.toLowerCase().includes("nofollow")) {
      indexabilityPenalty += 4;
      addIssue({
        severity: "low",
        category: "indexability",
        title: "Page contains nofollow directive",
        description: "The meta nofollow directive asks crawlers not to follow outgoing links on this page.",
        affectedUrl: page.finalUrl,
        evidence: `meta robots = "${page.robotsMeta}"`,
        rootCause: "Intentional restriction or default template setting.",
        recommendedSolution: "Remove nofollow on editorial/navigation pages so internal link discovery flows normally.",
        estimatedImpact: "Low",
        difficulty: "Easy",
        priority: 7
      });
    }
    if (page.headingOutline.length >= 2) {
      let skippedPair = null;
      for (let i = 1; i < page.headingOutline.length; i += 1) {
        const prevLevel = Number(page.headingOutline[i - 1].level.slice(1));
        const currLevel = Number(page.headingOutline[i].level.slice(1));
        if (Number.isFinite(prevLevel) && Number.isFinite(currLevel) && currLevel - prevLevel > 1) {
          skippedPair = `<h${prevLevel}> \u2192 <h${currLevel}> ("${page.headingOutline[i].text.slice(0, 50)}")`;
          break;
        }
      }
      if (skippedPair) {
        onPagePenalty += 3;
        addIssue({
          severity: "info",
          category: "onpage",
          title: "Skipped heading hierarchy level",
          description: "Jumping heading levels (e.g. H1 directly to H3) weakens document outline clarity and accessibility.",
          affectedUrl: page.finalUrl,
          evidence: skippedPair,
          rootCause: "Visual sizing achieved by picking heading tags out of order.",
          recommendedSolution: "Use sequential heading levels (H1 \u2192 H2 \u2192 H3) and style size with CSS classes.",
          estimatedImpact: "Low",
          difficulty: "Easy",
          priority: 8
        });
      }
    }
    if (!page.viewport) {
      technicalPenalty += 12;
      addIssue({
        severity: "high",
        category: "technical",
        title: "Missing mobile viewport meta tag",
        description: "Without a viewport tag, mobile browsers render desktop layouts zoomed out.",
        affectedUrl: page.finalUrl,
        evidence: 'No <meta name="viewport"> element found.',
        rootCause: "HTML entry shell omits responsive viewport configuration.",
        recommendedSolution: 'Add <meta name="viewport" content="width=device-width, initial-scale=1.0">.',
        estimatedImpact: "High",
        difficulty: "Easy",
        priority: 2
      });
    }
    if (!page.lang) {
      technicalPenalty += 4;
      addIssue({
        severity: "low",
        category: "technical",
        title: "Missing HTML lang attribute",
        description: "Declaring document language improves accessibility and localization signals.",
        affectedUrl: page.finalUrl,
        evidence: "<html> tag has no lang attribute.",
        rootCause: 'Document template omits lang="en" (or appropriate BCP-47 tag).',
        recommendedSolution: "Add the correct lang attribute to the root <html> element.",
        estimatedImpact: "Low",
        difficulty: "Easy",
        priority: 8
      });
    }
    if (!page.openGraph["og:title"] || !page.openGraph["og:description"]) {
      onPagePenalty += 5;
      addIssue({
        severity: "low",
        category: "onpage",
        title: "Incomplete Open Graph metadata",
        description: "Missing og:title or og:description weakens social preview cards.",
        affectedUrl: page.finalUrl,
        evidence: `og:title=${Boolean(page.openGraph["og:title"])}, og:description=${Boolean(page.openGraph["og:description"])}`,
        rootCause: "Social metadata tags not populated.",
        recommendedSolution: "Add og:title, og:description, og:type, and og:image tags.",
        estimatedImpact: "Low",
        difficulty: "Easy",
        priority: 7
      });
    }
    if (page.structuredDataErrors.length > 0) {
      technicalPenalty += 8;
      addIssue({
        severity: "medium",
        category: "technical",
        title: "Invalid JSON-LD structured data",
        description: "Malformed JSON-LD prevents rich-result eligibility.",
        affectedUrl: page.finalUrl,
        evidence: page.structuredDataErrors.join("; "),
        rootCause: 'Syntax error inside <script type="application/ld+json">.',
        recommendedSolution: "Fix JSON syntax and validate required Schema.org properties.",
        estimatedImpact: "Medium",
        difficulty: "Easy",
        priority: 4
      });
    } else if (page.structuredDataCount === 0) {
      onPagePenalty += 4;
      addIssue({
        severity: "info",
        category: "onpage",
        title: "No JSON-LD structured data detected",
        description: "Schema.org markup clarifies entity meaning for search engines.",
        affectedUrl: page.finalUrl,
        evidence: "0 application/ld+json scripts found.",
        rootCause: "Structured data not yet implemented.",
        recommendedSolution: "Add appropriate Schema.org JSON-LD (Organization, WebSite, Article, Product, or FAQ).",
        estimatedImpact: "Medium",
        difficulty: "Easy",
        priority: 6
      });
    }
    if (page.wordCount < 150) {
      contentPenalty += 14;
      addIssue({
        severity: "medium",
        category: "content",
        title: "Thin visible text content",
        description: "Very low word count can indicate insufficient topical depth or client-side JS rendering.",
        affectedUrl: page.finalUrl,
        evidence: `Extracted ${page.wordCount} visible words in static HTML.`,
        rootCause: "Minimal copy or content rendered strictly by client-side JavaScript.",
        recommendedSolution: "Add substantive explanatory content or enable SSR/prerendering for key pages.",
        estimatedImpact: "Medium",
        difficulty: "Moderate",
        priority: 5
      });
    }
    const missingAlt = page.images.filter((img) => !img.hasAlt && img.format !== "svg");
    if (missingAlt.length > 0) {
      imagePenalty += Math.min(25, missingAlt.length * 5);
      addIssue({
        severity: missingAlt.length >= 3 ? "high" : "medium",
        category: "image",
        title: `${missingAlt.length} image(s) missing alt text`,
        description: "Descriptive alt text improves accessibility and image search indexing.",
        affectedUrl: page.finalUrl,
        evidence: missingAlt.slice(0, 3).map((i) => i.src).join(", "),
        rootCause: "<img> elements omitted the alt attribute or left it blank.",
        recommendedSolution: "Provide concise, descriptive alt attributes describing each meaningful image.",
        estimatedImpact: "Medium",
        difficulty: "Easy",
        priority: 4
      });
    }
    const legacyImages = page.images.filter((img) => img.format === "png" || img.format === "jpeg");
    if (legacyImages.length > 0) {
      imagePenalty += Math.min(12, legacyImages.length * 2);
      addIssue({
        severity: "low",
        category: "image",
        title: `${legacyImages.length} image(s) using legacy PNG/JPEG format`,
        description: "Modern formats like WebP and AVIF typically reduce transfer size significantly.",
        affectedUrl: page.finalUrl,
        evidence: legacyImages.slice(0, 3).map((i) => `${i.format}: ${i.src}`).join(", "),
        rootCause: "Assets exported without next-gen compression formats.",
        recommendedSolution: "Provide WebP or AVIF variants via <picture> or responsive srcset.",
        estimatedImpact: "Low",
        difficulty: "Moderate",
        priority: 7
      });
    }
    const missingDims = page.images.filter((img) => !img.width || !img.height);
    if (missingDims.length > 0) {
      imagePenalty += Math.min(8, missingDims.length * 2);
      addIssue({
        severity: "info",
        category: "image",
        title: `${missingDims.length} image(s) missing explicit width/height`,
        description: "Explicit dimensions reserve layout space and help reduce Cumulative Layout Shift.",
        affectedUrl: page.finalUrl,
        evidence: `${missingDims.length} of ${page.images.length} images lack width or height attributes.`,
        rootCause: "Image markup omits intrinsic dimensions.",
        recommendedSolution: "Set width and height attributes (or CSS aspect-ratio) on image elements.",
        estimatedImpact: "Low",
        difficulty: "Easy",
        priority: 8
      });
    }
    if (page.responseTimeMs > 1500) {
      technicalPenalty += 10;
      addIssue({
        severity: "medium",
        category: "technical",
        title: "Slow server HTML response (TTFB)",
        description: "Initial HTML response exceeded 1.5 seconds during crawl.",
        affectedUrl: page.finalUrl,
        evidence: `Measured ${page.responseTimeMs} ms server response time (single observation).`,
        rootCause: "Uncached dynamic rendering, heavy database queries, or cold-start latency.",
        recommendedSolution: "Enable CDN edge caching, optimize backend queries, and monitor TTFB across regions.",
        estimatedImpact: "Medium",
        difficulty: "Complex",
        priority: 5
      });
    }
    const missingHeaders = [];
    if (!page.securityHeaders.hsts && page.hasHttps) missingHeaders.push("Strict-Transport-Security");
    if (!page.securityHeaders.xContentTypeOptions) missingHeaders.push("X-Content-Type-Options");
    if (!page.securityHeaders.referrerPolicy) missingHeaders.push("Referrer-Policy");
    if (missingHeaders.length > 0) {
      securityPenalty += missingHeaders.length * 5;
      addIssue({
        severity: "low",
        category: "security",
        title: "Missing recommended HTTP security headers",
        description: "Hardening response headers protects users from clickjacking and MIME sniffing.",
        affectedUrl: page.finalUrl,
        evidence: `Missing: ${missingHeaders.join(", ")}`,
        rootCause: "Default hosting or proxy configuration without security header policies.",
        recommendedSolution: `Configure response headers: ${missingHeaders.join(", ")}.`,
        estimatedImpact: "Low",
        difficulty: "Easy",
        priority: 7
      });
    }
  }
  const duplicateTitles = Array.from(titleMap.entries()).filter(([, urls]) => urls.length > 1).map(([t]) => t);
  if (duplicateTitles.length > 0) {
    onPagePenalty += Math.min(20, duplicateTitles.length * 6);
    addIssue({
      severity: "medium",
      category: "onpage",
      title: `Duplicate title tags across ${duplicateTitles.length} group(s)`,
      description: "Multiple pages share identical titles, weakening topical differentiation.",
      affectedUrl: targetUrl,
      evidence: duplicateTitles.slice(0, 3).join(" | "),
      rootCause: "Shared template fallback title used across multiple routes.",
      recommendedSolution: "Assign unique, descriptive titles tailored to each page intent.",
      estimatedImpact: "Medium",
      difficulty: "Easy",
      priority: 4
    });
  }
  const duplicateDescriptions = Array.from(descMap.entries()).filter(([, urls]) => urls.length > 1).map(([d]) => d);
  if (duplicateDescriptions.length > 0) {
    onPagePenalty += Math.min(12, duplicateDescriptions.length * 4);
    addIssue({
      severity: "low",
      category: "onpage",
      title: `Duplicate meta descriptions across ${duplicateDescriptions.length} group(s)`,
      description: "Unique descriptions prevent boilerplate snippets in search results.",
      affectedUrl: targetUrl,
      evidence: `${duplicateDescriptions.length} repeated meta description values found.`,
      rootCause: "Static sitewide description tag.",
      recommendedSolution: "Write unique meta descriptions summarizing each page.",
      estimatedImpact: "Low",
      difficulty: "Easy",
      priority: 7
    });
  }
  const orphanCandidates = pages.slice(1).filter((p) => (inboundCount.get(p.finalUrl) ?? 0) === 0).map((p) => p.finalUrl);
  const pageCount = Math.max(1, pages.length);
  const technical = clamp(100 - technicalPenalty / Math.sqrt(pageCount));
  const onPage = clamp(100 - onPagePenalty / Math.sqrt(pageCount));
  const content = clamp(100 - contentPenalty / Math.sqrt(pageCount));
  const image = clamp(100 - imagePenalty / Math.sqrt(pageCount));
  const security = clamp(100 - securityPenalty / Math.sqrt(pageCount));
  const indexability = clamp(100 - indexabilityPenalty / Math.sqrt(pageCount));
  const overall = clamp(
    technical * 0.25 + onPage * 0.22 + indexability * 0.18 + content * 0.15 + image * 0.1 + security * 0.1
  );
  const counts = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0
  };
  for (const iss of issues) counts[iss.severity] += 1;
  issues.sort((a, b) => a.priority - b.priority);
  return {
    url: targetUrl,
    auditedAt: (/* @__PURE__ */ new Date()).toISOString(),
    pagesAnalyzed: pages.length,
    scores: {
      overall,
      technical,
      onPage,
      content,
      image,
      security,
      indexability,
      formulaNote: "Hyper Copilot heuristic scores (NOT official Google ranking scores). Each sub-score starts at 100 and deducts normalized issue penalties divided by sqrt(pagesAnalyzed).",
      weights: {
        Technical: "25%",
        "On-Page": "22%",
        Indexability: "18%",
        Content: "15%",
        Image: "10%",
        Security: "10%"
      }
    },
    issues,
    counts,
    duplicateTitles,
    duplicateDescriptions,
    orphanCandidates
  };
}
function isSecretFilePath(filePath) {
  const lower = filePath.toLowerCase();
  const base = lower.split("/").pop() || lower;
  if (base === ".env" || base.startsWith(".env.") && !base.endsWith(".example")) return true;
  if (base.endsWith(".pem") || base.endsWith(".key") || base.endsWith(".p12") || base.endsWith(".pfx")) return true;
  if (base.includes("service-account") || base.includes("serviceaccount")) return true;
  if (base === "credentials.json" || base === "secrets.json") return true;
  if (lower.includes("node_modules/") || lower.includes(".git/")) return true;
  return false;
}

// server/crawler.ts
var USER_AGENT = "HyperCopilotBot/1.0 (+https://hyper-copilot.local; SEO audit crawler)";
async function fetchWithTimeout(url, timeoutMs = 1e4) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5"
      }
    });
  } finally {
    clearTimeout(timer);
  }
}
async function inspectTls(hostname) {
  return new Promise((resolve) => {
    const socket = tls.connect(
      { host: hostname, port: 443, servername: hostname, rejectUnauthorized: false, timeout: 5e3 },
      () => {
        try {
          const cert = socket.getPeerCertificate();
          const protocol = socket.getProtocol();
          const authorized = socket.authorized;
          socket.end();
          if (!cert || !cert.valid_to) {
            resolve({ authorized, protocol, error: "No TLS certificate presented." });
            return;
          }
          const validToDate = new Date(cert.valid_to);
          const daysRemaining = Math.floor((validToDate.getTime() - Date.now()) / (1e3 * 60 * 60 * 24));
          const rawIssuer = cert.issuer?.O || cert.issuer?.CN || "Unknown";
          const rawSubject = cert.subject?.CN || hostname;
          resolve({
            authorized,
            protocol,
            issuer: Array.isArray(rawIssuer) ? rawIssuer.join(", ") : String(rawIssuer),
            subject: Array.isArray(rawSubject) ? rawSubject.join(", ") : String(rawSubject),
            validFrom: cert.valid_from,
            validTo: cert.valid_to,
            daysRemaining
          });
        } catch (err) {
          socket.end();
          resolve({ authorized: false, error: err instanceof Error ? err.message : "TLS inspection failed" });
        }
      }
    );
    socket.on("timeout", () => {
      socket.destroy();
      resolve({ authorized: false, error: "TLS handshake timed out." });
    });
    socket.on("error", (err) => {
      resolve({ authorized: false, error: err.message });
    });
  });
}
async function diagnoseDomain(rawUrl) {
  const check = await validatePublicUrlResolved(rawUrl);
  if (!check.ok || !check.url) {
    throw new Error(check.error || "Invalid URL");
  }
  const url = check.url;
  const hostname = url.hostname;
  const dnsRecords = {
    a: [],
    aaaa: [],
    mx: [],
    ns: [],
    txt: [],
    cname: []
  };
  await Promise.all([
    dns2.resolve4(hostname).then((r) => {
      dnsRecords.a = r.slice(0, 10);
    }).catch(() => {
    }),
    dns2.resolve6(hostname).then((r) => {
      dnsRecords.aaaa = r.slice(0, 10);
    }).catch(() => {
    }),
    dns2.resolveMx(hostname).then((r) => {
      dnsRecords.mx = r.slice(0, 10);
    }).catch(() => {
    }),
    dns2.resolveNs(hostname).then((r) => {
      dnsRecords.ns = r.slice(0, 10);
    }).catch(() => {
    }),
    dns2.resolveTxt(hostname).then((r) => {
      dnsRecords.txt = r.map((x) => x.join("")).slice(0, 10);
    }).catch(() => {
    }),
    dns2.resolveCname(hostname).then((r) => {
      dnsRecords.cname = r.slice(0, 10);
    }).catch(() => {
    })
  ]);
  const tlsInfo = await inspectTls(hostname);
  const headers = {};
  let reachable = false;
  let statusCode;
  let finalUrl;
  let responseTimeMs;
  let fetchError;
  const t0 = Date.now();
  try {
    const res = await fetchWithTimeout(url.toString(), 1e4);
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
  let robots;
  try {
    const robotsUrl = new URL("/robots.txt", url.origin).toString();
    const rRes = await fetchWithTimeout(robotsUrl, 6e3);
    if (rRes.ok) {
      const txt = await rRes.text();
      if (txt && txt.length < 2e5 && !txt.trim().toLowerCase().startsWith("<!doctype html")) {
        robots = parseRobotsTxt(txt);
      }
    }
  } catch {
  }
  let sitemapUrl;
  let sitemapUrlCount;
  const sitemapCandidates = [
    ...robots?.sitemaps ?? [],
    new URL("/sitemap.xml", url.origin).toString()
  ];
  for (const candidate of Array.from(new Set(sitemapCandidates)).slice(0, 3)) {
    const validCand = validatePublicUrlSyntax(candidate);
    if (!validCand.ok || !validCand.url) continue;
    try {
      const sRes = await fetchWithTimeout(validCand.url.toString(), 6e3);
      if (sRes.ok) {
        const xml = await sRes.text();
        if (xml.includes("<urlset") || xml.includes("<sitemapindex")) {
          const parsed = parseSitemapXml(xml);
          sitemapUrl = validCand.url.toString();
          sitemapUrlCount = parsed.urls.length || parsed.nestedSitemaps.length;
          break;
        }
      }
    } catch {
    }
  }
  return {
    domain: hostname,
    url: url.toString(),
    checkedAt: (/* @__PURE__ */ new Date()).toISOString(),
    reachable,
    statusCode,
    finalUrl,
    responseTimeMs,
    serverHeader: headers["server"],
    headers,
    securityHeaders: {
      "Strict-Transport-Security": Boolean(headers["strict-transport-security"]),
      "Content-Security-Policy": Boolean(headers["content-security-policy"]),
      "X-Content-Type-Options": Boolean(headers["x-content-type-options"]),
      "X-Frame-Options": Boolean(headers["x-frame-options"]),
      "Referrer-Policy": Boolean(headers["referrer-policy"])
    },
    dnsRecords,
    tlsInfo,
    robots,
    sitemapUrl,
    sitemapUrlCount,
    error: fetchError
  };
}
async function crawlWebsite(params) {
  const check = await validatePublicUrlResolved(params.url);
  if (!check.ok || !check.url) {
    throw new Error(check.error || "Invalid URL");
  }
  const startUrl = check.url;
  const maxPages = Math.min(20, Math.max(1, params.maxPages ?? 6));
  const maxDepth = Math.min(3, Math.max(0, params.maxDepth ?? 2));
  const delayMs = Math.min(2e3, Math.max(100, params.delayMs ?? 250));
  const respectRobots = params.respectRobots !== false;
  const startedAt = (/* @__PURE__ */ new Date()).toISOString();
  let robots = { found: false, rawPreview: "", sitemaps: [], disallowedPaths: [] };
  try {
    const rRes = await fetchWithTimeout(new URL("/robots.txt", startUrl.origin).toString(), 6e3);
    if (rRes.ok) {
      const txt = await rRes.text();
      if (txt && txt.length < 2e5 && !txt.trim().toLowerCase().startsWith("<!doctype html")) {
        robots = parseRobotsTxt(txt);
      }
    }
  } catch {
  }
  let sitemapUrl;
  let sitemapUrls = [];
  for (const cand of Array.from(/* @__PURE__ */ new Set([...robots.sitemaps, new URL("/sitemap.xml", startUrl.origin).toString()])).slice(0, 2)) {
    const syn = validatePublicUrlSyntax(cand);
    if (!syn.ok || !syn.url) continue;
    try {
      const sRes = await fetchWithTimeout(syn.url.toString(), 6e3);
      if (sRes.ok) {
        const xml = await sRes.text();
        if (xml.includes("<urlset") || xml.includes("<sitemapindex")) {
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
    }
  }
  const visited = /* @__PURE__ */ new Set();
  const skippedByRobots = [];
  const queue = [{ url: startUrl.toString(), depth: 0 }];
  for (const su of sitemapUrls.slice(0, maxPages * 2)) {
    queue.push({ url: su, depth: 1 });
  }
  const pages = [];
  while (queue.length > 0 && pages.length < maxPages) {
    const next = queue.shift();
    let parsedUrl;
    try {
      parsedUrl = new URL(next.url);
    } catch {
      continue;
    }
    parsedUrl.hash = "";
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
      const res = await fetchWithTimeout(canonicalKey, 1e4);
      const responseTimeMs = Date.now() - t0;
      const headers = {};
      res.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      const contentType = headers["content-type"] || "";
      if (!contentType.includes("html") && res.status < 400) {
        continue;
      }
      const finalCheck = validatePublicUrlSyntax(res.url);
      if (!finalCheck.ok) {
        continue;
      }
      const rawHtml = await res.text();
      const html = rawHtml.slice(0, 15e5);
      const extracted = extractPageFromHtml({
        html,
        url: canonicalKey,
        finalUrl: res.url,
        statusCode: res.status,
        responseTimeMs,
        headers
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
        contentType: "",
        htmlSizeBytes: 0,
        title: "",
        titleLength: 0,
        metaDescription: "",
        metaDescriptionLength: 0,
        canonical: "",
        robotsMeta: "",
        viewport: "",
        lang: "",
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
        hasHttps: parsedUrl.protocol === "https:",
        securityHeaders: {
          hsts: false,
          csp: false,
          xContentTypeOptions: false,
          xFrameOptions: false,
          referrerPolicy: false
        },
        fetchedAt: (/* @__PURE__ */ new Date()).toISOString(),
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }
  const audit = runSeoAudit(pages, startUrl.toString(), robots, Boolean(sitemapUrl));
  return {
    targetUrl: startUrl.toString(),
    startedAt,
    finishedAt: (/* @__PURE__ */ new Date()).toISOString(),
    robots,
    sitemapUrl,
    sitemapUrlsFound: sitemapUrls.length,
    pages,
    audit,
    skippedByRobots
  };
}

// servers/cloudflare/config/index.ts
var CLOUDFLARE_CONFIG = {
  PROVIDER: "cloudflare",
  ACCOUNT_ID: "2229b10f66bdf3be281ea9338c76b1c2",
  API_BASE_URL: "https://api.cloudflare.com/client/v4",
  ACCOUNT_API_BASE_URL: "https://api.cloudflare.com/client/v4/accounts/2229b10f66bdf3be281ea9338c76b1c2",
  WORKERS_SUBDOMAIN: "hyper-copilot",
  GATEWAY_URL: "https://hyper-copilot-github-gateway.hyper-copilot.workers.dev",
  GITHUB_CALLBACK_URL: "https://hypercopilot.web.app/auth/github/callback",
  GATEWAY_ROUTES: {
    health: "/health",
    oauthExchange: "/internal/oauth/exchange",
    execute: "/internal/github/execute",
    webhooks: "/webhooks/github"
  }
};
var {
  PROVIDER: CLOUDFLARE_PROVIDER,
  ACCOUNT_ID: CLOUDFLARE_ACCOUNT_ID,
  API_BASE_URL: CLOUDFLARE_API_BASE_URL,
  ACCOUNT_API_BASE_URL: CLOUDFLARE_ACCOUNT_API_BASE_URL,
  WORKERS_SUBDOMAIN: CLOUDFLARE_WORKERS_SUBDOMAIN,
  GATEWAY_URL: CLOUDFLARE_GATEWAY_URL,
  GITHUB_CALLBACK_URL: CLOUDFLARE_GITHUB_CALLBACK_URL,
  GATEWAY_ROUTES: CLOUDFLARE_GATEWAY_ROUTES
} = CLOUDFLARE_CONFIG;

// servers/supabase/config/index.ts
var PUBLIC_CONFIG = {
  APP_NAME: "Hyper Copilot",
  APP_SLUG: "hyper-copilot",
  DEFAULT_PORT: 3e3,
  // Public Supabase project identifiers and Edge Function endpoints
  SUPABASE_PROJECT_REF: "hrdxnbijbsohtsgkxsww",
  SUPABASE_URL: "https://hrdxnbijbsohtsgkxsww.supabase.co",
  SUPABASE_CHAT_FUNCTION_URL: "https://hrdxnbijbsohtsgkxsww.supabase.co/functions/v1/chat",
  SUPABASE_FILE_FUNCTION_URL: "https://hrdxnbijbsohtsgkxsww.supabase.co/functions/v1/file-processor",
  SUPABASE_GITHUB_FUNCTION_URL: "https://hrdxnbijbsohtsgkxsww.supabase.co/functions/v1/github",
  SUPABASE_GITHUB_COORDINATOR_URL: "https://hrdxnbijbsohtsgkxsww.supabase.co/functions/v1/github-coordinator",
  SUPABASE_AUTH_BRIDGE_URL: "https://hrdxnbijbsohtsgkxsww.supabase.co/functions/v1/auth-bridge",
  // Public auth redirect domain and OAuth callback paths (non-secret)
  AUTH_REDIRECT_DOMAIN: "https://hypercopilot.web.app",
  AUTH_CALLBACK_PATHS: {
    github: "/auth/github/callback",
    google: "/auth/google/callback"
  },
  // Free-tier Gemini model defaults
  GEMINI_MODEL_FAST: "gemini-3.5-flash-lite",
  GEMINI_MODEL_GENERAL: "gemini-helium",
  GEMINI_MODEL_DEEP: "gemini-helium"
};
var {
  APP_NAME,
  APP_SLUG,
  DEFAULT_PORT,
  SUPABASE_PROJECT_REF,
  SUPABASE_URL,
  SUPABASE_CHAT_FUNCTION_URL,
  SUPABASE_FILE_FUNCTION_URL,
  SUPABASE_GITHUB_FUNCTION_URL,
  SUPABASE_GITHUB_COORDINATOR_URL,
  SUPABASE_AUTH_BRIDGE_URL,
  AUTH_REDIRECT_DOMAIN,
  AUTH_CALLBACK_PATHS,
  GEMINI_MODEL_FAST,
  GEMINI_MODEL_GENERAL,
  GEMINI_MODEL_DEEP
} = PUBLIC_CONFIG;

// server/github.ts
function parseGitHubRepoInput(input) {
  const cleaned = input.trim().replace(/\.git$/, "").replace(/\/+$/, "");
  const urlMatch = cleaned.match(/^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/i);
  if (urlMatch) return { owner: urlMatch[1], repo: urlMatch[2] };
  const shortMatch = cleaned.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (shortMatch) return { owner: shortMatch[1], repo: shortMatch[2] };
  return null;
}
async function inspectPublicGitHubRepo(input) {
  const parsed = parseGitHubRepoInput(input);
  if (!parsed) {
    throw new Error("Provide a valid public GitHub repository URL or owner/repo.");
  }
  const { owner, repo } = parsed;
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "CrawlAgent/1.0"
  };
  const metaRes = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
    headers
  });
  if (!metaRes.ok) {
    if (metaRes.status === 404) {
      throw new Error(`Public repository ${owner}/${repo} was not found (private repositories require optional authorization).`);
    }
    throw new Error(`GitHub API returned HTTP ${metaRes.status}.`);
  }
  const meta = await metaRes.json();
  const branch = meta.default_branch || "main";
  const treeRes = await fetch(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    { headers }
  );
  let files = [];
  let truncated = false;
  if (treeRes.ok) {
    const treeJson = await treeRes.json();
    truncated = Boolean(treeJson.truncated);
    files = (treeJson.tree ?? []).slice(0, 600).map((item) => ({
      path: String(item.path),
      size: Number(item.size || 0),
      sha: item.sha,
      type: item.type === "tree" ? "dir" : "file"
    }));
  }
  let dependencies = {};
  let devDependencies = {};
  const hasFile = (p) => files.some((f) => f.path.toLowerCase() === p.toLowerCase());
  const seoFindings = [];
  const securityFindings = [];
  if (hasFile("package.json")) {
    try {
      const pkg = await fetchPublicGitHubFile(owner, repo, branch, "package.json");
      const parsedPkg = JSON.parse(pkg);
      dependencies = parsedPkg.dependencies || {};
      devDependencies = parsedPkg.devDependencies || {};
    } catch {
    }
  }
  const allDeps = { ...dependencies, ...devDependencies };
  let detectedFramework = "Static / Custom";
  if (allDeps.next) detectedFramework = "Next.js";
  else if (allDeps.nuxt) detectedFramework = "Nuxt";
  else if (allDeps.astro) detectedFramework = "Astro";
  else if (allDeps.vite && allDeps.react) detectedFramework = "React + Vite";
  else if (allDeps.react) detectedFramework = "React";
  else if (allDeps.vue) detectedFramework = "Vue";
  else if (allDeps.svelte) detectedFramework = "Svelte";
  else if (allDeps.express) detectedFramework = "Express / Node.js";
  else if (hasFile("requirements.txt") || hasFile("pyproject.toml")) detectedFramework = "Python";
  if (hasFile("public/robots.txt") || hasFile("robots.txt") || hasFile("app/robots.ts")) {
    seoFindings.push("robots.txt configuration detected.");
  } else {
    seoFindings.push("No robots.txt file found in root or public/.");
  }
  if (hasFile("public/sitemap.xml") || hasFile("sitemap.xml") || hasFile("app/sitemap.ts")) {
    seoFindings.push("XML sitemap generator or static sitemap detected.");
  } else {
    seoFindings.push("No sitemap.xml detected.");
  }
  if (hasFile("index.html") || hasFile("public/index.html") || hasFile("src/app/layout.tsx") || hasFile("app/layout.tsx")) {
    seoFindings.push("HTML entry or layout metadata file identified.");
  }
  if (hasFile(".env")) {
    securityFindings.push("Warning: A committed .env file appears in the repository tree. Rotate credentials and add .env to .gitignore.");
  }
  if (!hasFile(".gitignore")) {
    securityFindings.push("No .gitignore file detected at repository root.");
  }
  if (allDeps.firebase) {
    seoFindings.push("Firebase SDK present \u2014 verify firestore.rules before deploying.");
  }
  return {
    owner,
    repo,
    defaultBranch: branch,
    description: meta.description || null,
    stars: Number(meta.stargazers_count || 0),
    language: meta.language || null,
    updatedAt: meta.updated_at || (/* @__PURE__ */ new Date()).toISOString(),
    htmlUrl: meta.html_url || `https://github.com/${owner}/${repo}`,
    files,
    truncated,
    dependencies,
    devDependencies,
    detectedFramework,
    seoFindings,
    securityFindings
  };
}
async function fetchPublicGitHubFile(owner, repo, branch, filePath) {
  if (!filePath || filePath.includes("..") || filePath.startsWith("/")) {
    throw new Error("Invalid file path.");
  }
  const encodedPath = filePath.split("/").map(encodeURIComponent).join("/");
  const res = await fetch(
    `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(branch)}/${encodedPath}`,
    {
      headers: { "User-Agent": "CrawlAgent/1.0" }
    }
  );
  if (!res.ok) {
    throw new Error(`Could not fetch ${filePath} (HTTP ${res.status}).`);
  }
  const text = await res.text();
  return text.slice(0, 25e4);
}
function getGitHubFunctionUrl() {
  return process.env.SUPABASE_GITHUB_FUNCTION_URL?.trim() || PUBLIC_CONFIG.SUPABASE_GITHUB_FUNCTION_URL;
}
async function callGitHubEdgeFunction(payload, timeoutMs = 15e3) {
  const url = getGitHubFunctionUrl();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: ctrl.signal
    });
    const raw = await res.text();
    let parsed = {};
    try {
      parsed = raw ? JSON.parse(raw) : {};
    } catch {
      parsed = {};
    }
    if (res.status === 404) {
      return {
        ok: false,
        deployed: false,
        statusCode: 404,
        error: 'Supabase Edge Function "github" is not deployed yet (HTTP 404). Deploy supabase/functions/github/index.ts to use GITHUB_PAT from Supabase Secrets.'
      };
    }
    if (!res.ok || parsed.ok === false) {
      return {
        ok: false,
        deployed: true,
        statusCode: res.status,
        error: typeof parsed.error === "string" && parsed.error ? parsed.error : `GitHub Edge Function returned HTTP ${res.status}.`
      };
    }
    return {
      ok: true,
      deployed: true,
      statusCode: res.status,
      data: parsed
    };
  } catch (err) {
    return {
      ok: false,
      deployed: false,
      statusCode: null,
      error: err instanceof Error ? err.message : "Could not reach GitHub Edge Function."
    };
  } finally {
    clearTimeout(timer);
  }
}
async function inspectGitHubRepoSmart(input) {
  const parsed = parseGitHubRepoInput(input);
  if (!parsed) {
    throw new Error("Provide a valid GitHub repository URL or owner/repo.");
  }
  const edge = await callGitHubEdgeFunction({
    action: "inspect_repo",
    owner: parsed.owner,
    repo: parsed.repo
  });
  if (edge.ok && edge.data) {
    return edge.data;
  }
  if (!edge.deployed) {
    return inspectPublicGitHubRepo(input);
  }
  throw new Error(edge.error || `Could not inspect ${parsed.owner}/${parsed.repo}.`);
}
function getGitHubGatewayStatus() {
  return {
    architecture: {
      primaryBackend: "supabase",
      githubGateway: "cloudflare-workers"
    },
    cloudflareAccountId: CLOUDFLARE_CONFIG.ACCOUNT_ID,
    callbackUrl: CLOUDFLARE_CONFIG.GITHUB_CALLBACK_URL,
    coordinatorUrl: process.env.SUPABASE_GITHUB_COORDINATOR_URL?.trim() || PUBLIC_CONFIG.SUPABASE_GITHUB_COORDINATOR_URL,
    patFallbackUrl: getGitHubFunctionUrl(),
    gatewayUrlConfigured: Boolean(
      process.env.GITHUB_GATEWAY_URL?.trim() || CLOUDFLARE_CONFIG.GATEWAY_URL
    ),
    sharedSecretConfigured: Boolean(process.env.GITHUB_GATEWAY_SHARED_SECRET?.trim()),
    githubAppConfigured: Boolean(
      process.env.GITHUB_APP_ID?.trim() && process.env.GITHUB_PRIVATE_KEY?.trim()
    ),
    githubOAuthConfigured: Boolean(
      process.env.GITHUB_CLIENT_ID?.trim() && process.env.GITHUB_CLIENT_SECRET?.trim()
    )
  };
}
async function callGitHubCoordinator(payload, userBearerToken, timeoutMs = 2e4) {
  const url = process.env.SUPABASE_GITHUB_COORDINATOR_URL?.trim() || PUBLIC_CONFIG.SUPABASE_GITHUB_COORDINATOR_URL;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers = { "Content-Type": "application/json" };
    if (userBearerToken?.trim()) {
      headers.Authorization = `Bearer ${userBearerToken.trim()}`;
    }
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: ctrl.signal
    });
    const raw = await res.text();
    let parsed = {};
    try {
      parsed = raw ? JSON.parse(raw) : {};
    } catch {
      parsed = {};
    }
    if (res.status === 404) {
      return {
        ok: false,
        deployed: false,
        statusCode: 404,
        error: 'Supabase Edge Function "github-coordinator" is not deployed yet (HTTP 404).'
      };
    }
    if (!res.ok || parsed.ok === false) {
      return {
        ok: false,
        deployed: true,
        statusCode: res.status,
        data: parsed,
        error: typeof parsed.error === "string" && parsed.error ? parsed.error : `GitHub Coordinator returned HTTP ${res.status}.`
      };
    }
    return {
      ok: true,
      deployed: true,
      statusCode: res.status,
      data: parsed
    };
  } catch (err) {
    return {
      ok: false,
      deployed: false,
      statusCode: null,
      error: err instanceof Error ? err.message : "Could not reach GitHub Coordinator."
    };
  } finally {
    clearTimeout(timer);
  }
}

// server/modelRegistry.ts
import { GoogleGenAI } from "@google/genai";
var MODEL_REGISTRY = {
  fast: {
    tier: "fast",
    id: process.env.GEMINI_MODEL_FAST || PUBLIC_CONFIG.GEMINI_MODEL_FAST,
    label: "Fast (Economical)",
    description: "Low-latency model for quick extraction, alt-text suggestions, and summaries.",
    thinkingLevel: "minimal",
    supportsGrounding: true
  },
  general: {
    tier: "general",
    id: process.env.GEMINI_MODEL_GENERAL || PUBLIC_CONFIG.GEMINI_MODEL_GENERAL,
    label: "General + Grounding",
    description: "Strongest free-tier model with balanced reasoning, fast replies, and grounding support.",
    thinkingLevel: "low",
    supportsGrounding: true
  },
  deep: {
    tier: "deep",
    id: process.env.GEMINI_MODEL_DEEP || PUBLIC_CONFIG.GEMINI_MODEL_DEEP,
    label: "Deep Analysis",
    description: "Balanced deeper reasoning for technical audits, root-cause diagnosis, and architecture planning.",
    thinkingLevel: "medium",
    supportsGrounding: true
  }
};
var MODEL_FALLBACK_ORDER = {
  fast: [MODEL_REGISTRY.fast.id, MODEL_REGISTRY.general.id],
  general: [MODEL_REGISTRY.general.id, MODEL_REGISTRY.fast.id],
  deep: [MODEL_REGISTRY.deep.id, MODEL_REGISTRY.general.id, MODEL_REGISTRY.fast.id]
};
var clientInstance = null;
function getGeminiClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not configured in the server environment.");
  }
  if (!clientInstance) {
    clientInstance = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: { "User-Agent": "aistudio-build" }
      }
    });
  }
  return clientInstance;
}
function isGeminiConfigured() {
  return Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
}
async function withRetry(fn, retries = 2, baseDelayMs = 600) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const message = err instanceof Error ? err.message : String(err);
      const isQuotaError = message.includes("429") || message.includes("exceeded your current quota") || message.includes("RESOURCE_EXHAUSTED");
      const isRetryable = !isQuotaError && (message.includes("503") || message.includes("500") || message.includes("UNAVAILABLE"));
      if (!isRetryable || attempt === retries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, baseDelayMs * Math.pow(2, attempt)));
    }
  }
  throw lastError;
}
function extractGroundedSources(interaction) {
  const byUrl = /* @__PURE__ */ new Map();
  for (const step of interaction?.steps ?? []) {
    if (step.type === "google_maps_result") {
      for (const res of step.result ?? []) {
        for (const place of res.places ?? []) {
          if (place.url && !byUrl.has(place.url)) {
            byUrl.set(place.url, {
              url: place.url,
              title: place.name || place.url,
              type: "maps",
              reviewSnippets: place.review_snippets
            });
          }
        }
      }
    } else if (step.type === "model_output") {
      for (const block of step.content ?? []) {
        if (block.type === "text") {
          for (const ann of block.annotations ?? []) {
            if (ann.type === "place_citation" && ann.url && !byUrl.has(ann.url)) {
              byUrl.set(ann.url, {
                url: ann.url,
                title: ann.name || ann.url,
                type: "maps",
                reviewSnippets: ann.review_snippets
              });
            } else if (ann.type === "url_citation" && ann.url && !byUrl.has(ann.url)) {
              byUrl.set(ann.url, {
                url: ann.url,
                title: ann.title || ann.url,
                type: "web"
              });
            }
          }
        }
      }
    }
  }
  return Array.from(byUrl.values());
}

// server/sandboxRunner.ts
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

// server/terminalPolicy.ts
var ALLOWED_BINARIES = /* @__PURE__ */ new Set([
  "node",
  "python3",
  "python",
  "pip",
  "pip3",
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "bun",
  "tsc",
  "esbuild",
  "tsx",
  "supabase",
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "find",
  "echo",
  "pwd",
  "date",
  "uname",
  "which",
  "git",
  "mkdir",
  "touch"
]);
var BLOCKED_SUBCOMMANDS = /* @__PURE__ */ new Set([
  "rm",
  "rmdir",
  "sudo",
  "su",
  "chmod",
  "chown",
  "mkfs",
  "dd",
  "curl",
  "wget",
  "nc",
  "netcat",
  "ssh",
  "scp",
  "env",
  "printenv",
  "export",
  "kill",
  "pkill",
  "shutdown",
  "reboot",
  "apt",
  "apt-get",
  "yum",
  "dnf",
  "apk"
]);
var NPM_PKG_SPEC_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(?:@[0-9a-zA-Z.^~>=<*-]+)?$/;
var PIP_PKG_SPEC_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[A-Za-z0-9,._-]+\])?(?:(?:==|>=|<=|~=|!=|<|>)[A-Za-z0-9.*+-]+)?$/;
function validatePackageSpec(rawSpec, ecosystem) {
  const spec = rawSpec.trim();
  if (!spec || spec.length > 120) {
    return { ok: false, error: "Provide a valid package name (1\u2013120 characters)." };
  }
  if (spec.startsWith("-") || /[;&|`$<>\\/\s]/.test(spec.replace(/^@[a-z0-9-~][a-z0-9-._~]*\//, ""))) {
    return { ok: false, error: `Invalid ${ecosystem} package spec "${spec}". Flags, URLs, paths, and shell operators are blocked.` };
  }
  if (spec.includes("..") || spec.includes("http:") || spec.includes("https:") || spec.includes("git+")) {
    return { ok: false, error: `Only registry package names are permitted (no URLs or traversal).` };
  }
  const rx = ecosystem === "npm" ? NPM_PKG_SPEC_RE : PIP_PKG_SPEC_RE;
  if (!rx.test(spec)) {
    return { ok: false, error: `Package name "${spec}" does not match valid ${ecosystem} registry syntax.` };
  }
  return { ok: true, spec };
}
function tokenizeCommand(raw) {
  const tokens = [];
  let current = "";
  let quote = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}
function validateSandboxCommand(rawCommand) {
  const trimmed = rawCommand.trim();
  if (!trimmed) {
    return { ok: false, error: "Command cannot be empty." };
  }
  if (trimmed.length > 500) {
    return { ok: false, error: "Command exceeds maximum allowed length (500 characters)." };
  }
  if (/[;&|`$<>]/.test(trimmed)) {
    return {
      ok: false,
      error: "Shell chaining, redirection, pipes, and command substitution are disabled in the isolated sandbox. Run single commands directly."
    };
  }
  const tokens = tokenizeCommand(trimmed);
  if (tokens.length === 0) {
    return { ok: false, error: "Command cannot be empty." };
  }
  const executable = tokens[0];
  const args = tokens.slice(1);
  if (BLOCKED_SUBCOMMANDS.has(executable)) {
    return {
      ok: false,
      error: `Command '${executable}' is blocked by the sandbox safety policy (system/root package managers require the GitHub Actions Cloud Runner).`
    };
  }
  if (!ALLOWED_BINARIES.has(executable)) {
    return {
      ok: false,
      error: `Command '${executable}' is not in the sandbox allowlist. Allowed: ${Array.from(ALLOWED_BINARIES).join(", ")}.`
    };
  }
  for (const arg of args) {
    if (arg.includes("..") || arg.startsWith("/etc") || arg.startsWith("/proc") || arg.startsWith("/root") || arg.includes(".env")) {
      return {
        ok: false,
        error: `Argument '${arg}' is restricted to prevent access outside the project workspace.`
      };
    }
  }
  if (executable === "git" && args[0] && ["push", "reset", "clean", "checkout"].includes(args[0])) {
    return {
      ok: false,
      error: `git ${args[0]} modifies repository state or remote branches and is disabled in this sandbox.`,
      requiresApproval: true
    };
  }
  if (executable === "npm" && args[0] && ["publish", "login", "adduser", "token", "config"].includes(args[0])) {
    return {
      ok: false,
      error: `npm ${args[0]} requires external account authorization and is blocked in this sandbox.`
    };
  }
  if (executable === "npm" && args[0] === "install" && args.some((a) => a === "-g" || a === "--global")) {
    return {
      ok: false,
      error: "Global npm installs are blocked in the non-root sandbox. Run `npm install <pkg>` to install inside the isolated workspace instead."
    };
  }
  if (executable === "supabase" && args[0] && ["login", "logout", "link", "unlink", "secrets", "db"].includes(args[0])) {
    return {
      ok: false,
      error: `supabase ${args[0]} requires account credentials or remote database mutation and is disabled in the stripped sandbox.`,
      requiresApproval: true
    };
  }
  const joinedArgs = args.join(" ").toLowerCase();
  if (joinedArgs.includes("process.env") || joinedArgs.includes("os.environ") || joinedArgs.includes("gemini_api_key") || joinedArgs.includes("secret_vault_key") || joinedArgs.includes("github_pat") || joinedArgs.includes("supabase_access_token")) {
    return {
      ok: false,
      error: "Inspecting environment variables or secrets is blocked in the sandbox."
    };
  }
  return { ok: true, executable, args };
}
function buildStrippedSandboxEnv(workspaceDir, extraBinDirs = []) {
  const basePath = process.env.PATH || "/usr/local/bin:/usr/bin:/bin";
  const combinedPath = [
    `${workspaceDir}/node_modules/.bin`,
    `${workspaceDir}/.venv/bin`,
    ...extraBinDirs,
    basePath
  ].filter(Boolean).join(":");
  return {
    PATH: combinedPath,
    HOME: workspaceDir,
    TMPDIR: workspaceDir,
    NPM_CONFIG_CACHE: `${workspaceDir}/.npm-cache`,
    PIP_DISABLE_PIP_VERSION_CHECK: "1",
    LANG: "en_US.UTF-8",
    NO_COLOR: "1",
    CI: "1"
  };
}
function redactSensitiveOutput(text) {
  return text.replace(/AIza[0-9A-Za-z\-_]{20,}/g, "[REDACTED_API_KEY]").replace(/(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{20,}/g, "[REDACTED_GITHUB_TOKEN]").replace(/github_pat_[0-9A-Za-z_]{20,}/g, "[REDACTED_GITHUB_TOKEN]").replace(/sbp_[0-9A-Za-z]{20,}/g, "[REDACTED_SUPABASE_TOKEN]").replace(/sk-[0-9A-Za-z\-_]{20,}/g, "[REDACTED_SECRET_KEY]");
}

// server/sandboxRunner.ts
var SANDBOX_ROOT = path.join(os.tmpdir(), "hyper-copilot-sandboxes");
var APP_BIN_DIR = path.resolve(process.cwd(), "node_modules", ".bin");
var MAX_OUTPUT_BYTES = 64 * 1024;
var DEFAULT_TIMEOUT_MS = 15e3;
var MAX_TIMEOUT_MS = 9e4;
var activeProcesses = /* @__PURE__ */ new Map();
function getWorkspaceDir(ownerId, projectId) {
  const ownerHash = crypto.createHash("sha256").update(ownerId).digest("hex").slice(0, 16);
  const safeProject = sanitizeSegment(projectId, "default");
  return path.join(SANDBOX_ROOT, ownerHash, safeProject);
}
async function ensureWorkspace(ownerId, projectId) {
  const dir = getWorkspaceDir(ownerId, projectId);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}
async function syncFilesToWorkspace(ownerId, projectId, files) {
  const dir = await ensureWorkspace(ownerId, projectId);
  for (const file of files.slice(0, 200)) {
    const cleanRel = file.path.replace(/^\/+/, "");
    if (!cleanRel || cleanRel.includes("..")) continue;
    const target = path.resolve(dir, cleanRel);
    if (!target.startsWith(dir + path.sep)) continue;
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, file.content.slice(0, 3e5), "utf8");
  }
  return dir;
}
async function runSandboxCommand(params) {
  const validation = validateSandboxCommand(params.command);
  const executionId = params.executionId || `exec-${crypto.randomUUID().slice(0, 8)}`;
  const startedAt = (/* @__PURE__ */ new Date()).toISOString();
  if (!validation.ok || !validation.executable || !validation.args) {
    return {
      executionId,
      command: params.command,
      stdout: "",
      stderr: validation.error || "Command rejected by sandbox policy.",
      exitCode: 126,
      durationMs: 0,
      timedOut: false,
      cancelled: false,
      environment: "isolated-container-sandbox",
      startedAt
    };
  }
  const workspaceDir = await ensureWorkspace(params.ownerId, params.projectId);
  const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1e3, params.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const t0 = Date.now();
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    const finish = (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeProcesses.delete(executionId);
      resolve({
        executionId,
        command: params.command,
        stdout: redactSensitiveOutput(stdout),
        stderr: redactSensitiveOutput(stderr),
        exitCode,
        durationMs: Date.now() - t0,
        timedOut,
        cancelled,
        environment: "isolated-container-sandbox",
        startedAt
      });
    };
    const proc = spawn(validation.executable, validation.args, {
      cwd: workspaceDir,
      env: buildStrippedSandboxEnv(workspaceDir, [APP_BIN_DIR]),
      shell: false,
      stdio: ["ignore", "pipe", "pipe"]
    });
    activeProcesses.set(executionId, {
      id: executionId,
      proc,
      startedAt: t0,
      ownerScope: `${params.ownerId}:${params.projectId}`
    });
    const timer = setTimeout(() => {
      timedOut = true;
      stderr += `
[Execution timed out after ${timeoutMs / 1e3}s]`;
      proc.kill("SIGKILL");
    }, timeoutMs);
    proc.stdout?.on("data", (chunk) => {
      if (stdout.length < MAX_OUTPUT_BYTES) {
        stdout += chunk.toString("utf8").slice(0, MAX_OUTPUT_BYTES - stdout.length);
      }
    });
    proc.stderr?.on("data", (chunk) => {
      if (stderr.length < MAX_OUTPUT_BYTES) {
        stderr += chunk.toString("utf8").slice(0, MAX_OUTPUT_BYTES - stderr.length);
      }
    });
    proc.on("error", (err) => {
      stderr += `
Failed to start '${validation.executable}': ${err.message}`;
      finish(127);
    });
    proc.on("close", (code) => {
      finish(code);
    });
  });
}
async function runPackageInstall(params) {
  const checked = validatePackageSpec(params.packageName, params.ecosystem);
  const startedAt = (/* @__PURE__ */ new Date()).toISOString();
  const executionId = `inst-${crypto.randomUUID().slice(0, 8)}`;
  if (!checked.ok) {
    return {
      executionId,
      command: `${params.ecosystem} install ${params.packageName}`,
      stdout: "",
      stderr: checked.error,
      exitCode: 126,
      durationMs: 0,
      timedOut: false,
      cancelled: false,
      environment: "isolated-container-sandbox",
      startedAt
    };
  }
  const workspaceDir = await ensureWorkspace(params.ownerId, params.projectId);
  const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(5e3, params.timeoutMs ?? 6e4));
  if (params.ecosystem === "npm") {
    const pkgJsonPath = path.join(workspaceDir, "package.json");
    try {
      await fs.access(pkgJsonPath);
    } catch {
      await fs.writeFile(
        pkgJsonPath,
        JSON.stringify({ name: "hyper-copilot-sandbox", private: true, version: "1.0.0" }, null, 2),
        "utf8"
      );
    }
    return runSandboxCommand({
      ownerId: params.ownerId,
      projectId: params.projectId,
      command: `npm install --no-audit --no-fund --prefer-offline ${checked.spec}`,
      executionId,
      timeoutMs
    });
  }
  const pipCheck = await runSandboxCommand({
    ownerId: params.ownerId,
    projectId: params.projectId,
    command: "python3 -m pip --version",
    timeoutMs: 8e3
  });
  if (pipCheck.exitCode !== 0) {
    return {
      executionId,
      command: `python3 -m pip install --target .pydeps ${checked.spec}`,
      stdout: pipCheck.stdout,
      stderr: `${pipCheck.stderr.trim() || "pip is not installed in this non-root container."}
Use the GitHub Actions Cloud Runner (ubuntu-latest) for pip/Python package installs or apt-get system installs.`,
      exitCode: pipCheck.exitCode ?? 127,
      durationMs: pipCheck.durationMs,
      timedOut: false,
      cancelled: false,
      environment: "isolated-container-sandbox",
      startedAt
    };
  }
  return runSandboxCommand({
    ownerId: params.ownerId,
    projectId: params.projectId,
    command: `python3 -m pip install --disable-pip-version-check --target .pydeps ${checked.spec}`,
    executionId,
    timeoutMs
  });
}
function cancelSandboxExecution(executionId, ownerId, projectId) {
  const entry = activeProcesses.get(executionId);
  if (!entry) return false;
  if (entry.ownerScope !== `${ownerId}:${projectId}`) return false;
  entry.proc.kill("SIGTERM");
  return true;
}
function getPythonBridgeScript() {
  return `#!/usr/bin/env python3
"""
Hyper Copilot \u2014 Optional Local Python Agent Bridge
Enables Crawl4AI / Playwright / BeautifulSoup execution on your own workstation
when headless browser binaries are not provisioned in the cloud container.

Usage:
  pip install httpx beautifulsoup4
  python3 crawl_agent_bridge.py --url https://example.com
"""
import argparse
import json
from datetime import datetime, timezone

def crawl_basic(url: str) -> dict:
    import httpx
    from bs4 import BeautifulSoup
    with httpx.Client(follow_redirects=True, timeout=15.0) as client:
        resp = client.get(url, headers={"User-Agent": "CrawlAgentLocalBridge/1.0"})
    soup = BeautifulSoup(resp.text, "html.parser")
    title = soup.title.string.strip() if soup.title and soup.title.string else ""
    desc_tag = soup.find("meta", attrs={"name": "description"})
    desc = desc_tag.get("content", "").strip() if desc_tag else ""
    return {
        "url": url,
        "finalUrl": str(resp.url),
        "statusCode": resp.status_code,
        "title": title,
        "metaDescription": desc,
        "h1": [h.get_text(strip=True) for h in soup.find_all("h1")],
        "imageCount": len(soup.find_all("img")),
        "missingAltCount": sum(1 for img in soup.find_all("img") if not (img.get("alt") or "").strip()),
        "fetchedAt": datetime.now(timezone.utc).isoformat(),
        "runner": "local-python-bridge",
    }

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Hyper Copilot Local Python Bridge")
    parser.add_argument("--url", required=True, help="Public URL to crawl")
    args = parser.parse_args()
    print(json.dumps(crawl_basic(args.url), indent=2))
`;
}

// server/zipService.ts
import crypto2 from "node:crypto";
import JSZip from "jszip";
import { z } from "zod";
var MAX_ZIP_UPLOAD_BYTES = 15 * 1024 * 1024;
var MAX_EXTRACTED_FILES = 300;
var MAX_SINGLE_FILE_BYTES = 35e4;
var MAX_TOTAL_EXTRACTED_BYTES = 8 * 1024 * 1024;
var MAX_PRESERVED_BINARY_BYTES = 12 * 1024 * 1024;
var MAX_UNDO_SNAPSHOTS = 10;
var MAX_STORED_ARCHIVES = 40;
var ARCHIVE_TTL_MS = 2 * 60 * 60 * 1e3;
var BINARY_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|ico|pdf|zip|gz|tar|rar|7z|mp3|mp4|mov|webm|wav|woff2?|ttf|otf|eot|exe|dll|so|dylib|class|pyc|wasm|sqlite|db)$/i;
var VENDOR_DIR_RE = /(^|\/)(node_modules|\.git|\.next|dist|build|coverage|__pycache__|\.venv|venv|\.turbo|\.cache)(\/|$)/i;
var ARCHIVE_STORE = /* @__PURE__ */ new Map();
function purgeExpiredArchives() {
  const now = Date.now();
  for (const [id, arch] of ARCHIVE_STORE.entries()) {
    if (arch.expiresAt <= now) {
      ARCHIVE_STORE.delete(id);
    }
  }
}
function isSensitiveArchivePath(filePath) {
  const clean = filePath.replace(/\\/g, "/").toLowerCase();
  const base = clean.split("/").pop() || "";
  if (base === ".env" || base.startsWith(".env.") && !base.endsWith(".example") && !base.endsWith(".sample")) {
    return true;
  }
  if (/\.(pem|key|p12|pfx|keystore|jks)$/i.test(base)) return true;
  if (/^(id_rsa|id_ed25519|id_dsa|credentials\.json|service-account.*\.json|secrets?\.json)$/i.test(
    base
  )) {
    return true;
  }
  return false;
}
function sanitizeArchiveEntryPath(rawPath) {
  if (!rawPath || rawPath.includes("\0")) return null;
  if (rawPath.startsWith("/") || rawPath.startsWith("\\")) return null;
  if (/^[a-zA-Z]:/.test(rawPath)) return null;
  const normalized = rawPath.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.some((p) => p === ".." || p === ".")) return null;
  return parts.join("/");
}
function stripCommonRootFolder(paths) {
  if (paths.length === 0) return (p) => p;
  const firstSegments = new Set(paths.map((p) => p.includes("/") ? p.split("/")[0] : ""));
  if (firstSegments.size === 1) {
    const root = [...firstSegments][0];
    if (root && paths.every((p) => p.startsWith(`${root}/`))) {
      return (p) => p.slice(root.length + 1);
    }
  }
  return (p) => p;
}
function redactSecretsInText(text) {
  return text.replace(
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
    "[REDACTED_PRIVATE_KEY]"
  ).replace(/\bAIza[0-9A-Za-z_-]{30,}\b/g, "[REDACTED_GOOGLE_KEY]").replace(/\bsk-[A-Za-z0-9_-]{24,}\b/g, "[REDACTED_SECRET_KEY]").replace(/\b(?:ghp|gho|github_pat)_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_GITHUB_TOKEN]").replace(/\bsbp_[A-Za-z0-9]{20,}\b/g, "[REDACTED_SUPABASE_TOKEN]");
}
function detectLanguage(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".tsx")) return "TSX";
  if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts")) return "TypeScript";
  if (lower.endsWith(".jsx")) return "JSX";
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return "JavaScript";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "HTML";
  if (lower.endsWith(".css") || lower.endsWith(".scss") || lower.endsWith(".sass")) return "CSS";
  if (lower.endsWith(".json")) return "JSON";
  if (lower.endsWith(".md") || lower.endsWith(".mdx")) return "Markdown";
  if (lower.endsWith(".py")) return "Python";
  if (lower.endsWith(".go")) return "Go";
  if (lower.endsWith(".rs")) return "Rust";
  if (lower.endsWith(".java") || lower.endsWith(".kt")) return "Java/Kotlin";
  if (lower.endsWith(".php")) return "PHP";
  if (lower.endsWith(".rb")) return "Ruby";
  if (lower.endsWith(".sql")) return "SQL";
  if (lower.endsWith(".svg") || lower.endsWith(".xml")) return "XML/SVG";
  if (lower.endsWith(".yml") || lower.endsWith(".yaml")) return "YAML";
  if (lower.endsWith(".sh") || lower.endsWith(".bash")) return "Shell";
  if (lower.endsWith(".txt") || lower.endsWith(".csv")) return "Text";
  return "Other";
}
function findLineNumber(content, index) {
  let line = 1;
  for (let i = 0; i < index && i < content.length; i++) {
    if (content.charCodeAt(i) === 10) line += 1;
  }
  return line;
}
function snippetAt(content, line) {
  const lines = content.split("\n");
  return redactSecretsInText((lines[line - 1] || "").trim()).slice(0, 140);
}
function safeParseJson(content) {
  try {
    return { ok: true, data: JSON.parse(content) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Invalid JSON syntax" };
  }
}
function analyzeArchiveFiles(files, archiveName, excludedSecrets = []) {
  const issues = [];
  const langMap = /* @__PURE__ */ new Map();
  const stackTags = /* @__PURE__ */ new Set();
  const entryPoints = [];
  let totalLines = 0;
  let totalBytes = 0;
  let dependenciesCount = 0;
  let devDependenciesCount = 0;
  let framework = "General Archive / Documents";
  const hasFile = (re) => files.some((f) => re.test(f.path));
  const getFile = (re) => files.find((f) => re.test(f.path));
  const codeFileCount = files.filter(
    (f) => /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|php|rb|c|cpp|h|cs|html|htm|css|scss|sql)$/i.test(
      f.path
    )
  ).length;
  const isCodebase = codeFileCount > 0 || hasFile(/(^|\/)(package\.json|pyproject\.toml|requirements\.txt|Cargo\.toml|go\.mod)$/i);
  const pkgFile = getFile(/(^|\/)package\.json$/i);
  if (pkgFile) {
    const parsed = safeParseJson(pkgFile.content);
    if (parsed.ok && parsed.data && typeof parsed.data === "object") {
      const pkg = parsed.data;
      const deps = pkg.dependencies && typeof pkg.dependencies === "object" ? pkg.dependencies : {};
      const devDeps = pkg.devDependencies && typeof pkg.devDependencies === "object" ? pkg.devDependencies : {};
      const allDeps = { ...deps, ...devDeps };
      dependenciesCount = Object.keys(deps).length;
      devDependenciesCount = Object.keys(devDeps).length;
      if (allDeps.next) {
        framework = "Next.js";
        stackTags.add("Next.js");
      } else if (allDeps.vite && allDeps.react) {
        framework = "React + Vite";
        stackTags.add("React");
        stackTags.add("Vite");
      } else if (allDeps.react) {
        framework = "React";
        stackTags.add("React");
      } else if (allDeps.vue) {
        framework = "Vue";
        stackTags.add("Vue");
      } else if (allDeps.svelte) {
        framework = "Svelte";
        stackTags.add("Svelte");
      } else if (allDeps.express) {
        framework = "Node.js + Express";
        stackTags.add("Express");
      } else {
        framework = "Node.js / JavaScript";
        stackTags.add("Node.js");
      }
      if (allDeps.typescript || hasFile(/tsconfig\.json$/i)) stackTags.add("TypeScript");
      if (allDeps.tailwindcss || allDeps["@tailwindcss/vite"]) stackTags.add("Tailwind CSS");
      if (allDeps["@supabase/supabase-js"]) stackTags.add("Supabase");
      if (allDeps.firebase) stackTags.add("Firebase");
      if (allDeps["@google/genai"]) stackTags.add("Gemini SDK");
      const scripts = pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
      if (!scripts.build && !scripts.start) {
        issues.push({
          ruleId: "pkg-missing-scripts",
          severity: "low",
          category: "config",
          title: "package.json has no build or start script",
          description: "Adding standard scripts helps testing, CI, and deployment run cleanly.",
          filePath: pkgFile.path
        });
      }
      for (const [dep, ver] of Object.entries(allDeps)) {
        if (ver === "*" || ver === "latest") {
          issues.push({
            ruleId: "pkg-unpinned-dep",
            severity: "medium",
            category: "config",
            title: `Unpinned dependency version: ${dep}`,
            description: `Dependency "${dep}" uses "${ver}", which can cause unexpected breaking updates.`,
            filePath: pkgFile.path,
            evidence: `"${dep}": "${ver}"`
          });
        }
      }
    }
  } else if (hasFile(/(^|\/)(requirements\.txt|pyproject\.toml)$/i) || hasFile(/\.py$/i)) {
    framework = "Python";
    stackTags.add("Python");
  } else if (hasFile(/(^|\/)go\.mod$/i) || hasFile(/\.go$/i)) {
    framework = "Go";
    stackTags.add("Go");
  } else if (hasFile(/(^|\/)Cargo\.toml$/i) || hasFile(/\.rs$/i)) {
    framework = "Rust";
    stackTags.add("Rust");
  } else if (hasFile(/\.html?$/i)) {
    framework = "Static HTML";
    stackTags.add("HTML");
  }
  if (isCodebase) {
    const gitignoreFile = getFile(/(^|\/)\.gitignore$/i);
    if (!gitignoreFile) {
      issues.push({
        ruleId: "missing-gitignore",
        severity: "medium",
        category: "security",
        title: "Missing .gitignore file",
        description: "Without .gitignore, .env files, dependencies, and build output risk being committed.",
        filePath: ".gitignore"
      });
    } else if (!/^\.env\b/m.test(gitignoreFile.content)) {
      issues.push({
        ruleId: "gitignore-missing-env",
        severity: "high",
        category: "security",
        title: ".gitignore does not ignore .env files",
        description: "Ignoring .env files prevents accidental exposure of API keys and secrets.",
        filePath: gitignoreFile.path
      });
    }
  }
  if (excludedSecrets.length > 0) {
    issues.push({
      ruleId: "archive-contained-secrets",
      severity: "high",
      category: "security",
      title: `Excluded ${excludedSecrets.length} sensitive file(s) automatically`,
      description: "Sensitive files were blocked during backend extraction and never sent to AI.",
      filePath: excludedSecrets[0],
      evidence: excludedSecrets.slice(0, 5).join(", ")
    });
  }
  const SECRET_PATTERNS = [
    { name: "Hardcoded Google API key", re: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
    { name: "Hardcoded secret key (sk-...)", re: /\bsk-[A-Za-z0-9_-]{24,}\b/g },
    { name: "Hardcoded GitHub token", re: /\b(?:ghp|gho|github_pat)_[A-Za-z0-9_]{20,}\b/g },
    { name: "Hardcoded Supabase access token", re: /\bsbp_[A-Za-z0-9]{20,}\b/g },
    { name: "Private key block detected", re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g }
  ];
  for (const file of files) {
    totalLines += file.lines;
    totalBytes += file.bytes;
    const prev = langMap.get(file.language) || { files: 0, lines: 0 };
    langMap.set(file.language, { files: prev.files + 1, lines: prev.lines + file.lines });
    if (/(^|\/)(index\.html|src\/main\.(t|j)sx?|src\/App\.(t|j)sx?|server\.(t|j)s|app\/page\.(t|j)sx?|app\/layout\.(t|j)sx?|main\.py|app\.py|main\.go|src\/main\.rs)$/i.test(
      file.path
    )) {
      entryPoints.push(file.path);
    }
    const lower = file.path.toLowerCase();
    const isCode = /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(lower);
    const isMarkup = /\.(html|htm|tsx|jsx)$/.test(lower);
    const isJson = lower.endsWith(".json");
    const isTest = /\.(test|spec)\.(ts|tsx|js|jsx)$/.test(lower);
    if (isJson) {
      const parsed = safeParseJson(file.content);
      if (!parsed.ok) {
        issues.push({
          ruleId: "invalid-json",
          severity: "critical",
          category: "syntax",
          title: "Invalid JSON syntax",
          description: parsed.error,
          filePath: file.path
        });
      }
    }
    if (isCode || isMarkup || isJson) {
      for (const pat of SECRET_PATTERNS) {
        pat.re.lastIndex = 0;
        const m = pat.re.exec(file.content);
        if (m) {
          const line = findLineNumber(file.content, m.index);
          issues.push({
            ruleId: "hardcoded-secret",
            severity: "critical",
            category: "security",
            title: pat.name,
            description: "Move credentials to server environment secrets and rotate the exposed value.",
            filePath: file.path,
            line,
            evidence: snippetAt(file.content, line)
          });
        }
      }
    }
    if (isCode) {
      const evalMatch = /\beval\s*\(|new\s+Function\s*\(/.exec(file.content);
      if (evalMatch) {
        const line = findLineNumber(file.content, evalMatch.index);
        issues.push({
          ruleId: "unsafe-eval",
          severity: "high",
          category: "security",
          title: "Dynamic code execution (eval / new Function)",
          description: "Replace dynamic evaluation with structured parsing.",
          filePath: file.path,
          line,
          evidence: snippetAt(file.content, line)
        });
      }
      const sinkMatch = /dangerouslySetInnerHTML|\.(?:innerHTML|outerHTML)\s*=|document\.write\s*\(/.exec(
        file.content
      );
      if (sinkMatch) {
        const line = findLineNumber(file.content, sinkMatch.index);
        issues.push({
          ruleId: "raw-html-sink",
          severity: "high",
          category: "security",
          title: "Raw HTML sink detected",
          description: "Avoid injecting untrusted content into raw HTML sinks; use safe text rendering.",
          filePath: file.path,
          line,
          evidence: snippetAt(file.content, line)
        });
      }
      const emptyCatchMatch = /catch\s*(?:\([^)]*\))?\s*\{\s*\}/.exec(file.content);
      if (emptyCatchMatch) {
        const line = findLineNumber(file.content, emptyCatchMatch.index);
        issues.push({
          ruleId: "empty-catch",
          severity: "medium",
          category: "bug",
          title: "Empty catch block swallows errors silently",
          description: "Handle or log errors explicitly so root causes are visible.",
          filePath: file.path,
          line,
          evidence: snippetAt(file.content, line)
        });
      }
      if (!isTest) {
        const varMatch = /\bvar\s+[A-Za-z_$]/.exec(file.content);
        if (varMatch) {
          const line = findLineNumber(file.content, varMatch.index);
          issues.push({
            ruleId: "legacy-var",
            severity: "low",
            category: "bug",
            title: "Legacy var declaration",
            description: "Use block-scoped let/const to avoid accidental hoisting bugs.",
            filePath: file.path,
            line,
            evidence: snippetAt(file.content, line)
          });
        }
        const consoleMatch = /^\s*console\.log\s*\([^;\n]*\);\s*$/m.exec(file.content);
        if (consoleMatch) {
          const line = findLineNumber(file.content, consoleMatch.index);
          issues.push({
            ruleId: "console-log",
            severity: "low",
            category: "bug",
            title: "Debug console.log left in source",
            description: "Remove stray debug logs before shipping.",
            filePath: file.path,
            line,
            evidence: snippetAt(file.content, line)
          });
        }
      }
      const todoMatch = /\/\/\s*(?:TODO|FIXME)\b.*$/im.exec(file.content);
      if (todoMatch) {
        const line = findLineNumber(file.content, todoMatch.index);
        issues.push({
          ruleId: "todo-marker",
          severity: "info",
          category: "bug",
          title: "Unresolved TODO / FIXME note",
          description: "Review pending work notes before release.",
          filePath: file.path,
          line,
          evidence: snippetAt(file.content, line)
        });
      }
    }
    if (isMarkup) {
      const blankRe = /<a\b[^>]*target\s*=\s*["']_blank["'][^>]*>/gi;
      let bm;
      while ((bm = blankRe.exec(file.content)) !== null) {
        if (!/rel\s*=\s*["'][^"']*noopener/i.test(bm[0])) {
          const line = findLineNumber(file.content, bm.index);
          issues.push({
            ruleId: "target-blank-noopener",
            severity: "medium",
            category: "security",
            title: 'External link missing rel="noopener noreferrer"',
            description: 'Links opening in a new tab should include rel="noopener noreferrer".',
            filePath: file.path,
            line,
            evidence: bm[0].slice(0, 120)
          });
          break;
        }
      }
      const imgRe = /<img\b[^>]*>/gi;
      let im;
      while ((im = imgRe.exec(file.content)) !== null) {
        if (!/\balt\s*=/i.test(im[0])) {
          const line = findLineNumber(file.content, im.index);
          issues.push({
            ruleId: "img-missing-alt",
            severity: "medium",
            category: "accessibility",
            title: "Image element missing alt attribute",
            description: 'Add descriptive alt text (or alt="" for decorative images).',
            filePath: file.path,
            line,
            evidence: im[0].slice(0, 120)
          });
          break;
        }
      }
    }
    if (/(^|\/)index\.html?$/i.test(file.path)) {
      if (!/<html\b[^>]*\blang\s*=/i.test(file.content) && /<html\b/i.test(file.content)) {
        issues.push({
          ruleId: "html-missing-lang",
          severity: "medium",
          category: "accessibility",
          title: "HTML tag missing lang attribute",
          description: 'Add lang="en" (or primary language) for accessibility and SEO.',
          filePath: file.path
        });
      }
      if (!/<meta\b[^>]*name\s*=\s*["']viewport["']/i.test(file.content) && /<\/head>/i.test(file.content)) {
        issues.push({
          ruleId: "html-missing-viewport",
          severity: "high",
          category: "seo",
          title: "Missing mobile viewport meta tag",
          description: "Include a responsive viewport meta tag for mobile browsers.",
          filePath: file.path
        });
      }
      if (!/<title\b[^>]*>[^<]+<\/title>/i.test(file.content) && /<\/head>/i.test(file.content)) {
        issues.push({
          ruleId: "html-missing-title",
          severity: "medium",
          category: "seo",
          title: "Missing or empty <title> tag",
          description: "Provide a concise descriptive title for tabs and search snippets.",
          filePath: file.path
        });
      }
    }
  }
  const sevWeight = {
    critical: 5,
    high: 4,
    medium: 3,
    low: 2,
    info: 1
  };
  issues.sort((a, b) => sevWeight[b.severity] - sevWeight[a.severity] || a.filePath.localeCompare(b.filePath));
  const counts = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0
  };
  for (const iss of issues) counts[iss.severity] += 1;
  const penalty = counts.critical * 18 + counts.high * 10 + counts.medium * 4 + counts.low * 1.5;
  const healthScore = Math.max(0, Math.min(100, Math.round(100 - penalty)));
  const languages = Array.from(langMap.entries()).map(([language, stat]) => ({ language, ...stat })).sort((a, b) => b.lines - a.lines);
  return {
    archiveName,
    isCodebase,
    framework,
    stackTags: Array.from(stackTags),
    entryPoints,
    totalFiles: files.length,
    totalLines,
    totalBytes,
    healthScore,
    counts,
    languages,
    dependenciesCount,
    devDependenciesCount,
    issues
  };
}
async function extractAndStoreZip(buffer, rawArchiveName, ownerId) {
  purgeExpiredArchives();
  if (buffer.byteLength === 0) {
    throw new Error("The uploaded ZIP archive is empty.");
  }
  if (buffer.byteLength > MAX_ZIP_UPLOAD_BYTES) {
    throw new Error(`ZIP archive exceeds the ${Math.round(MAX_ZIP_UPLOAD_BYTES / (1024 * 1024))} MB limit.`);
  }
  const safeArchiveName = rawArchiveName.replace(/[^a-zA-Z0-9._ -]/g, "_").trim().slice(0, 140) || "archive.zip";
  const zip = await JSZip.loadAsync(buffer);
  const rawEntries = Object.values(zip.files).filter((e) => !e.dir);
  const excludedSecrets = [];
  let skippedBinary = 0;
  let skippedLarge = 0;
  let skippedVendor = 0;
  let skippedOverflow = 0;
  const candidates = [];
  for (const entry of rawEntries) {
    const clean = sanitizeArchiveEntryPath(entry.name);
    if (!clean) continue;
    if (VENDOR_DIR_RE.test(clean)) {
      skippedVendor += 1;
      continue;
    }
    if (isSensitiveArchivePath(clean)) {
      excludedSecrets.push(clean);
      continue;
    }
    candidates.push({ raw: entry, cleanPath: clean, isBinaryExt: BINARY_EXT_RE.test(clean) });
  }
  const stripRoot = stripCommonRootFolder(candidates.map((c) => c.cleanPath));
  const files = [];
  const binaryEntries = [];
  let totalExtractedBytes = 0;
  let totalBinaryBytes = 0;
  for (const item of candidates) {
    const finalPath = stripRoot(item.cleanPath);
    if (!finalPath || isSensitiveArchivePath(finalPath)) continue;
    if (item.isBinaryExt) {
      skippedBinary += 1;
      if (totalBinaryBytes < MAX_PRESERVED_BINARY_BYTES) {
        const binBytes = await item.raw.async("uint8array");
        if (totalBinaryBytes + binBytes.byteLength <= MAX_PRESERVED_BINARY_BYTES) {
          binaryEntries.push({ path: finalPath, bytes: binBytes, sizeBytes: binBytes.byteLength });
          totalBinaryBytes += binBytes.byteLength;
        }
      }
      continue;
    }
    if (files.length >= MAX_EXTRACTED_FILES || totalExtractedBytes >= MAX_TOTAL_EXTRACTED_BYTES) {
      skippedOverflow += 1;
      continue;
    }
    const rawBytes = await item.raw.async("uint8array");
    const text = new TextDecoder("utf-8", { fatal: false }).decode(rawBytes);
    if (text.includes("\0")) {
      skippedBinary += 1;
      if (totalBinaryBytes + rawBytes.byteLength <= MAX_PRESERVED_BINARY_BYTES) {
        binaryEntries.push({ path: finalPath, bytes: rawBytes, sizeBytes: rawBytes.byteLength });
        totalBinaryBytes += rawBytes.byteLength;
      }
      continue;
    }
    const byteLen = Buffer.byteLength(text, "utf8");
    if (byteLen > MAX_SINGLE_FILE_BYTES) {
      skippedLarge += 1;
      continue;
    }
    if (totalExtractedBytes + byteLen > MAX_TOTAL_EXTRACTED_BYTES) {
      skippedOverflow += 1;
      continue;
    }
    totalExtractedBytes += byteLen;
    files.push({
      path: finalPath,
      content: text,
      bytes: byteLen,
      lines: text.split("\n").length,
      language: detectLanguage(finalPath)
    });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  const analysis = analyzeArchiveFiles(files, safeArchiveName, excludedSecrets);
  const archiveId = `zip_${crypto2.randomBytes(8).toString("hex")}`;
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  if (ARCHIVE_STORE.size >= MAX_STORED_ARCHIVES) {
    const oldestKey = ARCHIVE_STORE.keys().next().value;
    if (oldestKey) ARCHIVE_STORE.delete(oldestKey);
  }
  const record = {
    id: archiveId,
    ownerId,
    name: safeArchiveName,
    sizeBytes: buffer.byteLength,
    totalEntries: rawEntries.length,
    extractedCount: files.length,
    excludedSecrets,
    skippedBinary,
    skippedLarge,
    skippedVendor,
    skippedOverflow,
    files,
    initialFiles: files.map((f) => ({ ...f })),
    binaryEntries,
    revision: 1,
    changeLog: [],
    undoStack: [],
    analysis,
    createdAt: nowIso,
    updatedAt: nowIso,
    expiresAt: Date.now() + ARCHIVE_TTL_MS
  };
  ARCHIVE_STORE.set(archiveId, record);
  return record;
}
function getStoredArchive(archiveId, ownerId) {
  purgeExpiredArchives();
  const arch = ARCHIVE_STORE.get(archiveId);
  if (!arch || arch.ownerId !== ownerId) return null;
  return arch;
}
function readArchiveFile(archiveId, rawFilePath, ownerId) {
  const arch = getStoredArchive(archiveId, ownerId);
  if (!arch) return null;
  const clean = sanitizeArchiveEntryPath(rawFilePath);
  if (!clean || isSensitiveArchivePath(clean)) return null;
  return arch.files.find((f) => f.path === clean) || null;
}
function deleteStoredArchive(archiveId, ownerId) {
  const arch = ARCHIVE_STORE.get(archiveId);
  if (!arch || arch.ownerId !== ownerId) return false;
  return ARCHIVE_STORE.delete(archiveId);
}
function buildCompactDiffPreview(before, after, filePath) {
  const beforeLines = before === "" ? [] : before.split("\n");
  const afterLines = after === "" ? [] : after.split("\n");
  let prefix = 0;
  const maxPrefix = Math.min(beforeLines.length, afterLines.length);
  while (prefix < maxPrefix && beforeLines[prefix] === afterLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  const maxSuffix = Math.min(beforeLines.length - prefix, afterLines.length - prefix);
  while (suffix < maxSuffix && beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]) {
    suffix += 1;
  }
  const removed = beforeLines.slice(prefix, beforeLines.length - suffix);
  const added = afterLines.slice(prefix, afterLines.length - suffix);
  const header = `--- a/${filePath}
+++ b/${filePath}
@@ -${prefix + 1},${removed.length} +${prefix + 1},${added.length} @@`;
  const contextBefore = beforeLines.slice(Math.max(0, prefix - 2), prefix).map((l) => ` ${l}`);
  const removedLines = removed.slice(0, 40).map((l) => `-${l}`);
  const addedLines = added.slice(0, 40).map((l) => `+${l}`);
  const contextAfter = afterLines.slice(afterLines.length - suffix, Math.min(afterLines.length, afterLines.length - suffix + 2)).map((l) => ` ${l}`);
  const lines = [header, ...contextBefore, ...removedLines, ...addedLines, ...contextAfter];
  if (removed.length > 40 || added.length > 40) {
    lines.push("... (diff truncated for preview)");
  }
  return {
    linesAdded: added.length,
    linesRemoved: removed.length,
    diffPreview: redactSecretsInText(lines.join("\n")).slice(0, 4e3)
  };
}
function pushUndoSnapshot(arch, label) {
  arch.undoStack.push({
    revision: arch.revision,
    files: arch.files.map((f) => ({ ...f })),
    label
  });
  if (arch.undoStack.length > MAX_UNDO_SNAPSHOTS) {
    arch.undoStack.shift();
  }
}
function refreshArchiveAnalysis(arch) {
  arch.files.sort((a, b) => a.path.localeCompare(b.path));
  arch.extractedCount = arch.files.length;
  arch.analysis = analyzeArchiveFiles(arch.files, arch.name, arch.excludedSecrets);
  arch.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
  arch.expiresAt = Date.now() + ARCHIVE_TTL_MS;
}
function makeFileRecord(cleanPath, content) {
  const normalized = content.replace(/\r\n/g, "\n");
  return {
    path: cleanPath,
    content: normalized,
    bytes: Buffer.byteLength(normalized, "utf8"),
    lines: normalized.length === 0 ? 0 : normalized.split("\n").length,
    language: detectLanguage(cleanPath)
  };
}
function searchArchiveFiles(archiveId, query, ownerId, options) {
  const arch = getStoredArchive(archiveId, ownerId);
  if (!arch) return null;
  const needle = query.trim().toLowerCase();
  if (!needle) return { query, totalMatches: 0, matches: [] };
  const maxResults = Math.min(100, Math.max(1, options?.maxResults ?? 40));
  const pathFilter = options?.pathFilter?.trim().toLowerCase();
  const matches = [];
  let totalMatches = 0;
  for (const file of arch.files) {
    if (pathFilter && !file.path.toLowerCase().includes(pathFilter)) continue;
    const lines = file.content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(needle)) {
        totalMatches += 1;
        if (matches.length < maxResults) {
          matches.push({
            path: file.path,
            line: i + 1,
            preview: redactSecretsInText(lines[i].trim()).slice(0, 180)
          });
        }
      }
    }
  }
  return { query, totalMatches, matches };
}
function writeArchiveFile(archiveId, rawFilePath, content, ownerId, summary) {
  const arch = getStoredArchive(archiveId, ownerId);
  if (!arch) return { ok: false, error: "Archive not found or expired." };
  const clean = sanitizeArchiveEntryPath(rawFilePath);
  if (!clean) return { ok: false, error: `Invalid file path: ${rawFilePath}` };
  if (isSensitiveArchivePath(clean)) {
    return { ok: false, error: `Refusing to write sensitive file path: ${clean}` };
  }
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > MAX_SINGLE_FILE_BYTES) {
    return { ok: false, error: `File "${clean}" exceeds the ${Math.round(MAX_SINGLE_FILE_BYTES / 1e3)} KB limit.` };
  }
  const existingIdx = arch.files.findIndex((f) => f.path === clean);
  if (existingIdx < 0 && arch.files.length >= MAX_EXTRACTED_FILES) {
    return { ok: false, error: `Archive file limit (${MAX_EXTRACTED_FILES}) reached.` };
  }
  const beforeContent = existingIdx >= 0 ? arch.files[existingIdx].content : "";
  const nextFile = makeFileRecord(clean, content);
  pushUndoSnapshot(arch, existingIdx >= 0 ? `Before updating ${clean}` : `Before creating ${clean}`);
  arch.revision += 1;
  if (existingIdx >= 0) {
    arch.files[existingIdx] = nextFile;
  } else {
    arch.files.push(nextFile);
  }
  arch.binaryEntries = arch.binaryEntries.filter((b) => b.path !== clean);
  const diff = buildCompactDiffPreview(beforeContent, nextFile.content, clean);
  const change = {
    id: `chg_${crypto2.randomBytes(4).toString("hex")}`,
    revision: arch.revision,
    op: "write",
    path: clean,
    summary: summary || (existingIdx >= 0 ? `Updated ${clean}` : `Created ${clean}`),
    linesAdded: diff.linesAdded,
    linesRemoved: diff.linesRemoved,
    diffPreview: diff.diffPreview,
    timestamp: (/* @__PURE__ */ new Date()).toISOString()
  };
  arch.changeLog.push(change);
  refreshArchiveAnalysis(arch);
  return { ok: true, file: nextFile, change, summary: toArchiveSummary(arch) };
}
function patchArchiveFile(archiveId, rawFilePath, search, replace, ownerId, options) {
  const arch = getStoredArchive(archiveId, ownerId);
  if (!arch) return { ok: false, error: "Archive not found or expired." };
  const clean = sanitizeArchiveEntryPath(rawFilePath);
  if (!clean || isSensitiveArchivePath(clean)) {
    return { ok: false, error: `Invalid or protected file path: ${rawFilePath}` };
  }
  const idx = arch.files.findIndex((f) => f.path === clean);
  if (idx < 0) return { ok: false, error: `File not found in archive: ${clean}` };
  if (!search) return { ok: false, error: "Patch search text cannot be empty." };
  const current = arch.files[idx].content;
  const normalizedSearch = search.replace(/\r\n/g, "\n");
  const normalizedReplace = replace.replace(/\r\n/g, "\n");
  if (!current.includes(normalizedSearch)) {
    return { ok: false, error: `Search text not found in "${clean}". Read the file again before patching.` };
  }
  const nextContent = options?.replaceAll ? current.split(normalizedSearch).join(normalizedReplace) : current.replace(normalizedSearch, () => normalizedReplace);
  if (Buffer.byteLength(nextContent, "utf8") > MAX_SINGLE_FILE_BYTES) {
    return { ok: false, error: `Patched file "${clean}" exceeds the single-file size limit.` };
  }
  pushUndoSnapshot(arch, `Before patching ${clean}`);
  arch.revision += 1;
  const nextFile = makeFileRecord(clean, nextContent);
  arch.files[idx] = nextFile;
  const diff = buildCompactDiffPreview(current, nextFile.content, clean);
  const change = {
    id: `chg_${crypto2.randomBytes(4).toString("hex")}`,
    revision: arch.revision,
    op: "patch",
    path: clean,
    summary: options?.summary || `Patched ${clean}`,
    linesAdded: diff.linesAdded,
    linesRemoved: diff.linesRemoved,
    diffPreview: diff.diffPreview,
    timestamp: (/* @__PURE__ */ new Date()).toISOString()
  };
  arch.changeLog.push(change);
  refreshArchiveAnalysis(arch);
  return { ok: true, file: nextFile, change, summary: toArchiveSummary(arch) };
}
function renameArchiveFile(archiveId, rawFromPath, rawToPath, ownerId) {
  const arch = getStoredArchive(archiveId, ownerId);
  if (!arch) return { ok: false, error: "Archive not found or expired." };
  const fromClean = sanitizeArchiveEntryPath(rawFromPath);
  const toClean = sanitizeArchiveEntryPath(rawToPath);
  if (!fromClean || !toClean) return { ok: false, error: "Invalid source or destination path." };
  if (isSensitiveArchivePath(fromClean) || isSensitiveArchivePath(toClean)) {
    return { ok: false, error: "Refusing to rename sensitive file paths." };
  }
  const idx = arch.files.findIndex((f) => f.path === fromClean);
  if (idx < 0) return { ok: false, error: `Source file not found: ${fromClean}` };
  if (arch.files.some((f) => f.path === toClean)) {
    return { ok: false, error: `Destination already exists: ${toClean}` };
  }
  pushUndoSnapshot(arch, `Before renaming ${fromClean} to ${toClean}`);
  arch.revision += 1;
  arch.files[idx] = makeFileRecord(toClean, arch.files[idx].content);
  const change = {
    id: `chg_${crypto2.randomBytes(4).toString("hex")}`,
    revision: arch.revision,
    op: "rename",
    path: toClean,
    fromPath: fromClean,
    summary: `Renamed ${fromClean} \u2192 ${toClean}`,
    linesAdded: 0,
    linesRemoved: 0,
    timestamp: (/* @__PURE__ */ new Date()).toISOString()
  };
  arch.changeLog.push(change);
  refreshArchiveAnalysis(arch);
  return { ok: true, change, summary: toArchiveSummary(arch) };
}
function deleteArchiveFile(archiveId, rawFilePath, ownerId) {
  const arch = getStoredArchive(archiveId, ownerId);
  if (!arch) return { ok: false, error: "Archive not found or expired." };
  const clean = sanitizeArchiveEntryPath(rawFilePath);
  if (!clean) return { ok: false, error: `Invalid file path: ${rawFilePath}` };
  const idx = arch.files.findIndex((f) => f.path === clean);
  if (idx < 0) return { ok: false, error: `File not found in archive: ${clean}` };
  const removed = arch.files[idx];
  pushUndoSnapshot(arch, `Before deleting ${clean}`);
  arch.revision += 1;
  arch.files.splice(idx, 1);
  const change = {
    id: `chg_${crypto2.randomBytes(4).toString("hex")}`,
    revision: arch.revision,
    op: "delete",
    path: clean,
    summary: `Deleted ${clean}`,
    linesAdded: 0,
    linesRemoved: removed.lines,
    timestamp: (/* @__PURE__ */ new Date()).toISOString()
  };
  arch.changeLog.push(change);
  refreshArchiveAnalysis(arch);
  return { ok: true, change, summary: toArchiveSummary(arch) };
}
function undoArchiveChange(archiveId, ownerId) {
  const arch = getStoredArchive(archiveId, ownerId);
  if (!arch) return { ok: false, error: "Archive not found or expired." };
  const snap = arch.undoStack.pop();
  if (!snap) return { ok: false, error: "No earlier archive snapshot available to undo." };
  arch.files = snap.files.map((f) => ({ ...f }));
  arch.revision += 1;
  arch.changeLog.push({
    id: `chg_${crypto2.randomBytes(4).toString("hex")}`,
    revision: arch.revision,
    op: "undo",
    path: "*",
    summary: `Reverted (${snap.label})`,
    linesAdded: 0,
    linesRemoved: 0,
    timestamp: (/* @__PURE__ */ new Date()).toISOString()
  });
  refreshArchiveAnalysis(arch);
  return { ok: true, restoredLabel: snap.label, summary: toArchiveSummary(arch) };
}
function getArchiveDiffReport(archiveId, ownerId) {
  const arch = getStoredArchive(archiveId, ownerId);
  if (!arch) return null;
  const initialMap = new Map(arch.initialFiles.map((f) => [f.path, f]));
  const currentMap = new Map(arch.files.map((f) => [f.path, f]));
  const created = [];
  const deleted = [];
  const modified = [];
  for (const [p, cur] of currentMap.entries()) {
    const init = initialMap.get(p);
    if (!init) {
      created.push({ path: p, lines: cur.lines });
    } else if (init.content !== cur.content) {
      const d = buildCompactDiffPreview(init.content, cur.content, p);
      modified.push({ path: p, ...d });
    }
  }
  for (const [p, init] of initialMap.entries()) {
    if (!currentMap.has(p)) {
      deleted.push({ path: p, lines: init.lines });
    }
  }
  return {
    archiveId: arch.id,
    name: arch.name,
    revision: arch.revision,
    totalChangedFiles: created.length + modified.length + deleted.length,
    created,
    modified,
    deleted,
    changeLog: arch.changeLog.slice(-30)
  };
}
function guessMimeType(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html; charset=utf-8";
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return "text/javascript; charset=utf-8";
  if (lower.endsWith(".ts") || lower.endsWith(".tsx") || lower.endsWith(".jsx")) return "text/plain; charset=utf-8";
  if (lower.endsWith(".md") || lower.endsWith(".mdx")) return "text/markdown; charset=utf-8";
  if (lower.endsWith(".csv")) return "text/csv; charset=utf-8";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".xml")) return "application/xml; charset=utf-8";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".pdf")) return "application/pdf";
  return "application/octet-stream";
}
function getArchiveFileForDownload(archiveId, rawFilePath, ownerId) {
  const arch = getStoredArchive(archiveId, ownerId);
  if (!arch) return null;
  const clean = sanitizeArchiveEntryPath(rawFilePath);
  if (!clean || isSensitiveArchivePath(clean)) return null;
  const baseName = clean.split("/").pop()?.replace(/[^a-zA-Z0-9._ -]/g, "_") || "file.txt";
  const textFile = arch.files.find((f) => f.path === clean);
  if (textFile) {
    return {
      filename: baseName,
      contentType: guessMimeType(clean),
      buffer: Buffer.from(textFile.content, "utf8")
    };
  }
  const binFile = arch.binaryEntries.find((b) => b.path === clean);
  if (binFile) {
    return {
      filename: baseName,
      contentType: guessMimeType(clean),
      buffer: Buffer.from(binFile.bytes)
    };
  }
  return null;
}
async function repackArchiveToZipBuffer(archiveId, ownerId, options) {
  const arch = getStoredArchive(archiveId, ownerId);
  if (!arch) return null;
  const zip = new JSZip();
  let fileCount = 0;
  let binaryCount = 0;
  for (const f of arch.files) {
    const clean = sanitizeArchiveEntryPath(f.path);
    if (!clean || isSensitiveArchivePath(clean)) continue;
    zip.file(clean, f.content);
    fileCount += 1;
  }
  for (const b of arch.binaryEntries) {
    const clean = sanitizeArchiveEntryPath(b.path);
    if (!clean || isSensitiveArchivePath(clean)) continue;
    zip.file(clean, b.bytes);
    binaryCount += 1;
  }
  if (options?.includeChangeManifest && arch.changeLog.length > 0) {
    zip.file(
      "HYPER_COPILOT_CHANGES.json",
      JSON.stringify(
        {
          archiveName: arch.name,
          revision: arch.revision,
          repackedAt: (/* @__PURE__ */ new Date()).toISOString(),
          changes: arch.changeLog
        },
        null,
        2
      )
    );
  }
  const buffer = await zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 6 }
  });
  const baseStem = arch.name.replace(/\.zip$/i, "").replace(/[^a-zA-Z0-9._-]/g, "-") || "archive";
  const requestedName = options?.filename ? options.filename.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 100) : arch.revision > 1 ? `${baseStem}-v${arch.revision}.zip` : `${baseStem}.zip`;
  const finalName = requestedName.toLowerCase().endsWith(".zip") ? requestedName : `${requestedName}.zip`;
  return {
    filename: finalName,
    buffer,
    fileCount,
    binaryCount,
    revision: arch.revision
  };
}
function toArchiveSummary(arch) {
  return {
    archiveId: arch.id,
    name: arch.name,
    sizeBytes: arch.sizeBytes,
    totalEntries: arch.totalEntries,
    extractedCount: arch.extractedCount,
    binaryCount: arch.binaryEntries.length,
    revision: arch.revision,
    changeCount: arch.changeLog.length,
    canUndo: arch.undoStack.length > 0,
    excludedSecrets: arch.excludedSecrets,
    skippedBinary: arch.skippedBinary,
    skippedLarge: arch.skippedLarge,
    skippedVendor: arch.skippedVendor,
    skippedOverflow: arch.skippedOverflow,
    isCodebase: arch.analysis.isCodebase,
    framework: arch.analysis.framework,
    stackTags: arch.analysis.stackTags,
    totalLines: arch.analysis.totalLines,
    totalBytes: arch.analysis.totalBytes,
    healthScore: arch.analysis.healthScore,
    counts: arch.analysis.counts,
    languages: arch.analysis.languages,
    fileList: arch.files.map((f) => ({
      path: f.path,
      lines: f.lines,
      bytes: f.bytes,
      language: f.language
    })),
    topIssues: arch.analysis.issues.slice(0, 40),
    recentChanges: arch.changeLog.slice(-15),
    createdAt: arch.createdAt,
    updatedAt: arch.updatedAt
  };
}
function filePriority(file, promptLower, promptTerms, flaggedPaths, entryPoints, wantsDebug, recentlyModified) {
  const lowerPath = file.path.toLowerCase();
  const baseName = lowerPath.split("/").pop() || lowerPath;
  let score = 0;
  if (promptLower.includes(lowerPath)) {
    score += 200;
  } else if (baseName.length >= 3 && promptLower.includes(baseName)) {
    score += 140;
  }
  if (recentlyModified.has(file.path)) {
    score += 90;
  }
  if (/(^|\/)(package\.json|pyproject\.toml|requirements\.txt|cargo\.toml|go\.mod|tsconfig\.json|readme\.md)$/i.test(file.path)) {
    score += 65;
  }
  if (entryPoints.has(file.path)) {
    score += 55;
  }
  if (flaggedPaths.has(file.path)) {
    score += wantsDebug ? 80 : 40;
  }
  if (promptTerms.length > 0) {
    const contentSample = file.content.slice(0, 8e3).toLowerCase();
    let hits = 0;
    for (const term of promptTerms) {
      if (lowerPath.includes(term)) hits += 2;
      else if (contentSample.includes(term)) hits += 1;
    }
    score += Math.min(45, hits * 8);
  }
  if (/\.(ts|tsx|js|jsx|py|go|rs|html|css|sql|json)$/i.test(lowerPath)) {
    score += 20;
  }
  if (file.bytes < 12e3) score += 8;
  return score;
}
var STOP_WORDS = /* @__PURE__ */ new Set([
  "the",
  "and",
  "for",
  "that",
  "this",
  "with",
  "from",
  "your",
  "about",
  "what",
  "which",
  "into",
  "have",
  "does",
  "read",
  "file",
  "files",
  "zip",
  "archive",
  "please",
  "make",
  "edit",
  "modify",
  "update",
  "change",
  "create",
  "write",
  "delete",
  "rename",
  "repack",
  "download",
  "give",
  "show",
  "check",
  "analyze",
  "summarize",
  "explain",
  "code",
  "project"
]);
function detectsArchiveMutationIntent(prompt) {
  return /\b(edit|modify|update|change|patch|replace|fix|refactor|create|add\s+(?:a\s+)?file|write\s+(?:a\s+)?(?:new\s+)?file|delete|remove\s+(?:file|the)|rename|move|repack|rebuild\s+zip|export\s+(?:zip|file)|download|give\s+me\s+(?:the\s+)?(?:updated|modified|new|repacked|fixed|file|zip)|save\s+to|undo|revert|restore|diff|changes)\b/i.test(
    prompt
  );
}
function buildArchiveContextForAI(arch, userPrompt, maxChars = 44e3) {
  const promptLower = userPrompt.toLowerCase();
  const wantsDebug = /\b(debug|bug|error|fix|broken|crash|issue|problem|vulnerab|security|audit|review|refactor|optimiz|patch|repair)\b/.test(
    promptLower
  );
  const wantsMutation = detectsArchiveMutationIntent(userPrompt);
  const promptTerms = Array.from(
    new Set(
      promptLower.replace(/[^a-z0-9_./-]+/g, " ").split(/\s+/).filter((t) => t.length >= 4 && !STOP_WORDS.has(t))
    )
  ).slice(0, 12);
  const a = arch.analysis;
  const headerLines = [
    `## Uploaded ZIP Archive: ${arch.name} (archiveId: ${arch.id}, revision: v${arch.revision})`,
    `- Type: ${a.isCodebase ? "Software Codebase / Source Project" : "Documents / General Archive"}`,
    `- Detected Framework / Stack: ${a.framework}${a.stackTags.length ? ` (${a.stackTags.join(", ")})` : ""}`,
    `- Extracted Files: ${arch.extractedCount} editable text file(s) \xB7 ${arch.binaryEntries.length} preserved binary asset(s) \xB7 ${a.totalLines.toLocaleString()} lines \xB7 ${(a.totalBytes / 1024).toFixed(1)} KB`,
    `- Static Health Score (Heuristic): ${a.healthScore}/100`,
    `- Changes Applied So Far: ${arch.changeLog.length}${arch.undoStack.length > 0 ? " (undo available)" : ""}`,
    `- Skipped Automatically: ${arch.excludedSecrets.length} sensitive secret file(s), ${arch.skippedVendor} vendor file(s), ${arch.skippedLarge} oversized file(s)`,
    a.languages.length ? `- Languages: ${a.languages.map((l) => `${l.language} (${l.files} files, ${l.lines} lines)`).join(", ")}` : "",
    arch.excludedSecrets.length > 0 ? `- Excluded sensitive paths (contents NEVER read): ${arch.excludedSecrets.join(", ")}` : "",
    "",
    "### Complete Extracted Text File Tree",
    ...arch.files.map((f) => `- ${f.path} (${f.lines} lines, ${f.language})`),
    arch.binaryEntries.length > 0 ? `
### Preserved Binary Assets (kept on ZIP repack)
${arch.binaryEntries.slice(0, 60).map((b) => `- ${b.path} (${Math.max(1, Math.round(b.sizeBytes / 1024))} KB)`).join("\n")}` : "",
    arch.changeLog.length > 0 ? `
### Recent Revisions
${arch.changeLog.slice(-10).map((c) => `- v${c.revision} [${c.op}] ${c.summary} (+${c.linesAdded}/-${c.linesRemoved})`).join("\n")}` : "",
    "",
    "### Deterministic Static Analysis Findings",
    a.issues.length === 0 ? "No static syntax, security, bug, accessibility, or SEO issues were detected." : a.issues.slice(0, 50).map(
      (i) => `- [${i.severity.toUpperCase()}] (${i.category}) ${i.title} at ${i.filePath}${i.line ? `:${i.line}` : ""}: ${i.description}${i.evidence ? ` | Evidence: ${i.evidence}` : ""}`
    ).join("\n"),
    "",
    "### Extracted File Contents"
  ].filter(Boolean);
  let usedChars = headerLines.join("\n").length;
  const fileBlocks = [];
  const flaggedPaths = new Set(a.issues.map((i) => i.filePath));
  const entryPoints = new Set(a.entryPoints);
  const recentlyModified = new Set(arch.changeLog.slice(-5).map((c) => c.path));
  const ranked = [...arch.files].sort(
    (x, y) => filePriority(y, promptLower, promptTerms, flaggedPaths, entryPoints, wantsDebug, recentlyModified) - filePriority(x, promptLower, promptTerms, flaggedPaths, entryPoints, wantsDebug, recentlyModified) || x.path.localeCompare(y.path)
  );
  let filesReadCount = 0;
  let filesTruncatedCount = 0;
  let filesOmittedCount = 0;
  for (const file of ranked) {
    const remaining = maxChars - usedChars;
    if (remaining < 350) {
      filesOmittedCount += 1;
      continue;
    }
    const sanitizedContent = redactSecretsInText(file.content);
    const openFence = `
#### FILE: ${file.path} (${file.lines} lines, ${file.language})
\`\`\`
`;
    const closeFence = "\n```\n";
    const availableBudget = remaining - openFence.length - closeFence.length - 80;
    if (availableBudget < 120) {
      filesOmittedCount += 1;
      continue;
    }
    const maxFileSlice = Math.min(sanitizedContent.length, availableBudget);
    let body = sanitizedContent;
    if (sanitizedContent.length > maxFileSlice) {
      body = `${sanitizedContent.slice(0, maxFileSlice)}
... [truncated for context budget; ${sanitizedContent.length - maxFileSlice} chars remaining]`;
      filesTruncatedCount += 1;
    }
    const block = `${openFence}${body}${closeFence}`;
    fileBlocks.push(block);
    usedChars += block.length;
    filesReadCount += 1;
  }
  const opsProtocol = wantsMutation ? [
    "",
    "### Backend Archive Action Protocol (ACTIVE)",
    "You can REALLY modify, create, patch, rename, delete, undo, repack into a downloadable `.zip`, and provide downloadable individual files from this archive.",
    "When the user asks to perform any archive change or download, include **EXACTLY ONE** fenced code block with language `json:archive-ops` containing valid JSON matching this schema:",
    "```json:archive-ops",
    "{",
    '  "ops": [',
    '    { "op": "write", "path": "relative/path.ext", "content": "full file text", "summary": "short reason" },',
    '    { "op": "patch", "path": "relative/path.ext", "search": "exact existing snippet", "replace": "replacement text", "replaceAll": false, "summary": "short reason" },',
    '    { "op": "rename", "from": "old/path.ext", "to": "new/path.ext" },',
    '    { "op": "delete", "path": "relative/path.ext" },',
    '    { "op": "undo" }',
    "  ],",
    '  "exportZip": true,',
    '  "zipFilename": "optional-output-name.zip",',
    '  "exportFiles": ["relative/path.ext"]',
    "}",
    "```",
    "Rules:",
    "- Omit unused op types; keep `ops` minimal and exact. Use `patch` for targeted edits to existing files (copy `search` verbatim from the file content above!) and `write` for new files or complete rewrites.",
    "- Set `exportZip: true` when the user wants a repacked/updated `.zip` download.",
    "- List paths in `exportFiles` when the user wants individual downloadable files (modified/created files are automatically offered too!).",
    "- NEVER write sensitive files (`.env`, `*.pem`, `*.key`, credentials).",
    "- The backend will execute your `json:archive-ops` block directly and attach verified download cards & diffs to your message."
  ].join("\n") : "";
  const footer = `
### Coverage Note
Read ${filesReadCount} of ${arch.files.length} extracted text files` + (filesTruncatedCount > 0 ? ` (${filesTruncatedCount} partially truncated due to size)` : "") + (filesOmittedCount > 0 ? ` (${filesOmittedCount} omitted from this prompt budget \u2014 user can ask about any specific path by name to inspect it fully).` : " in full.");
  return {
    context: [...headerLines, ...fileBlocks, footer, opsProtocol].filter(Boolean).join("\n"),
    filesReadCount,
    filesTruncatedCount,
    filesOmittedCount,
    wantsDebug,
    wantsMutation
  };
}
var archiveOpSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("write"),
    path: z.string().min(1).max(300),
    content: z.string().max(MAX_SINGLE_FILE_BYTES),
    summary: z.string().max(200).optional()
  }),
  z.object({
    op: z.literal("patch"),
    path: z.string().min(1).max(300),
    search: z.string().min(1).max(12e4),
    replace: z.string().max(12e4),
    replaceAll: z.boolean().optional(),
    summary: z.string().max(200).optional()
  }),
  z.object({
    op: z.literal("rename"),
    from: z.string().min(1).max(300),
    to: z.string().min(1).max(300)
  }),
  z.object({
    op: z.literal("delete"),
    path: z.string().min(1).max(300)
  }),
  z.object({
    op: z.literal("undo")
  }),
  z.object({
    op: z.literal("export_zip"),
    filename: z.string().max(120).optional()
  }),
  z.object({
    op: z.literal("export_file"),
    path: z.string().min(1).max(300)
  })
]);
var archiveOpsBlockSchema = z.object({
  ops: z.array(archiveOpSchema).max(40).optional().default([]),
  exportZip: z.boolean().optional(),
  zipFilename: z.string().max(120).optional(),
  exportFiles: z.array(z.string().min(1).max(300)).max(25).optional()
});
var ARCHIVE_OPS_FENCE_RE = /```(?:json:archive-ops|archive-ops)\s*\n([\s\S]*?)```/i;
async function parseAndExecuteArchiveOps(archiveId, ownerId, rawReply) {
  const match = ARCHIVE_OPS_FENCE_RE.exec(rawReply);
  if (!match) {
    return {
      cleanedReply: rawReply,
      appliedChanges: [],
      downloads: [],
      updatedSummary: null
    };
  }
  const cleanedReply = rawReply.replace(ARCHIVE_OPS_FENCE_RE, "").trim();
  const appliedChanges = [];
  const downloads = [];
  const fileExportPaths = /* @__PURE__ */ new Set();
  let wantsZipExport = false;
  let zipFilename;
  let parsedPayload;
  try {
    const jsonRaw = JSON.parse(match[1].trim());
    const validated = archiveOpsBlockSchema.safeParse(jsonRaw);
    if (!validated.success) {
      return {
        cleanedReply,
        appliedChanges: [
          {
            op: "parse",
            ok: false,
            message: "Archive operation block had an invalid schema and was skipped safely."
          }
        ],
        downloads: [],
        updatedSummary: null
      };
    }
    parsedPayload = validated.data;
  } catch {
    return {
      cleanedReply,
      appliedChanges: [
        {
          op: "parse",
          ok: false,
          message: "Archive operation JSON could not be parsed and was skipped safely."
        }
      ],
      downloads: [],
      updatedSummary: null
    };
  }
  if (parsedPayload.exportZip) wantsZipExport = true;
  if (parsedPayload.zipFilename) zipFilename = parsedPayload.zipFilename;
  for (const p of parsedPayload.exportFiles || []) {
    const clean = sanitizeArchiveEntryPath(p);
    if (clean && !isSensitiveArchivePath(clean)) fileExportPaths.add(clean);
  }
  let mutated = false;
  for (const op of parsedPayload.ops) {
    if (op.op === "write") {
      const res = writeArchiveFile(archiveId, op.path, op.content, ownerId, op.summary);
      if (res.ok) {
        mutated = true;
        fileExportPaths.add(res.file.path);
        appliedChanges.push({
          op: "write",
          path: res.file.path,
          ok: true,
          message: res.change.summary,
          linesAdded: res.change.linesAdded,
          linesRemoved: res.change.linesRemoved
        });
      } else {
        appliedChanges.push({ op: "write", path: op.path, ok: false, message: res.error });
      }
    } else if (op.op === "patch") {
      const res = patchArchiveFile(archiveId, op.path, op.search, op.replace, ownerId, {
        replaceAll: op.replaceAll,
        summary: op.summary
      });
      if (res.ok) {
        mutated = true;
        fileExportPaths.add(res.file.path);
        appliedChanges.push({
          op: "patch",
          path: res.file.path,
          ok: true,
          message: res.change.summary,
          linesAdded: res.change.linesAdded,
          linesRemoved: res.change.linesRemoved
        });
      } else {
        appliedChanges.push({ op: "patch", path: op.path, ok: false, message: res.error });
      }
    } else if (op.op === "rename") {
      const res = renameArchiveFile(archiveId, op.from, op.to, ownerId);
      if (res.ok) {
        mutated = true;
        appliedChanges.push({
          op: "rename",
          from: op.from,
          to: op.to,
          path: res.change.path,
          ok: true,
          message: res.change.summary
        });
      } else {
        appliedChanges.push({ op: "rename", from: op.from, to: op.to, ok: false, message: res.error });
      }
    } else if (op.op === "delete") {
      const res = deleteArchiveFile(archiveId, op.path, ownerId);
      if (res.ok) {
        mutated = true;
        appliedChanges.push({
          op: "delete",
          path: res.change.path,
          ok: true,
          message: res.change.summary,
          linesRemoved: res.change.linesRemoved
        });
      } else {
        appliedChanges.push({ op: "delete", path: op.path, ok: false, message: res.error });
      }
    } else if (op.op === "undo") {
      const res = undoArchiveChange(archiveId, ownerId);
      if (res.ok) {
        mutated = true;
        appliedChanges.push({
          op: "undo",
          ok: true,
          message: `Undid last change (${res.restoredLabel})`
        });
      } else {
        appliedChanges.push({ op: "undo", ok: false, message: res.error });
      }
    } else if (op.op === "export_zip") {
      wantsZipExport = true;
      if (op.filename) zipFilename = op.filename;
    } else if (op.op === "export_file") {
      const clean = sanitizeArchiveEntryPath(op.path);
      if (clean && !isSensitiveArchivePath(clean)) fileExportPaths.add(clean);
    }
  }
  const arch = getStoredArchive(archiveId, ownerId);
  if (!arch) {
    return { cleanedReply, appliedChanges, downloads, updatedSummary: null };
  }
  if (wantsZipExport || mutated) {
    const baseStem = arch.name.replace(/\.zip$/i, "").replace(/[^a-zA-Z0-9._-]/g, "-") || "archive";
    const outZipName = zipFilename ? zipFilename.replace(/[^a-zA-Z0-9._-]/g, "-").endsWith(".zip") ? zipFilename.replace(/[^a-zA-Z0-9._-]/g, "-") : `${zipFilename.replace(/[^a-zA-Z0-9._-]/g, "-")}.zip` : `${baseStem}-v${arch.revision}.zip`;
    const params = new URLSearchParams({ filename: outZipName });
    downloads.push({
      kind: "zip",
      archiveId: arch.id,
      filename: outZipName,
      url: `/api/zip/${encodeURIComponent(arch.id)}/export?${params.toString()}`,
      revision: arch.revision,
      label: `Download ${outZipName}`
    });
  }
  for (const filePath of fileExportPaths) {
    const fileEntry = arch.files.find((f) => f.path === filePath) || arch.binaryEntries.find((b) => b.path === filePath);
    if (!fileEntry) continue;
    const baseName = filePath.split("/").pop() || filePath;
    const sizeBytes = "sizeBytes" in fileEntry ? fileEntry.sizeBytes : fileEntry.bytes;
    downloads.push({
      kind: "file",
      archiveId: arch.id,
      path: filePath,
      filename: baseName,
      url: `/api/zip/${encodeURIComponent(arch.id)}/file/download?path=${encodeURIComponent(filePath)}`,
      sizeBytes,
      revision: arch.revision,
      label: filePath
    });
  }
  return {
    cleanedReply: cleanedReply || (appliedChanges.length > 0 ? `Executed ${appliedChanges.filter((c) => c.ok).length} archive update(s). Use the download buttons below to grab the updated ZIP or individual files.` : rawReply),
    appliedChanges,
    downloads,
    updatedSummary: toArchiveSummary(arch)
  };
}

// server/agentOrchestrator.ts
var AGENT_TOOLS = [
  {
    type: "function",
    name: "crawl_website",
    description: "Crawl a public website URL respecting robots.txt and run a technical, on-page, image, content, and security SEO audit.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Public http/https website URL to crawl and audit." },
        maxPages: { type: "number", description: "Maximum pages to crawl (1 to 10)." }
      },
      required: ["url"]
    }
  },
  {
    type: "function",
    name: "diagnose_domain",
    description: "Inspect DNS records (A, AAAA, MX, NS, TXT, CNAME), TLS/SSL certificate validity, HTTP headers, robots.txt, and sitemap for a domain.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Public website URL or domain." }
      },
      required: ["url"]
    }
  },
  {
    type: "function",
    name: "inspect_github_repo",
    description: "Inspect a public GitHub repository structure, dependencies, detected framework, SEO files, and basic security findings without requiring credentials.",
    parameters: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Public GitHub URL or owner/repo." }
      },
      required: ["repo"]
    }
  },
  {
    type: "function",
    name: "run_sandbox_command",
    description: "Run a safe allowlisted command (e.g. node -v, python3 --version, ls, cat) inside the isolated project sandbox workspace.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Single allowlisted shell command without pipes or chaining." }
      },
      required: ["command"]
    }
  }
];
var ZIP_ARCHIVE_TOOLS = [
  {
    type: "function",
    name: "zip_read_file",
    description: "Read the full text content of a specific file inside the uploaded ZIP archive.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Relative path inside the archive." } },
      required: ["path"]
    }
  },
  {
    type: "function",
    name: "zip_search",
    description: "Search text across all files in the uploaded ZIP archive.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Case-insensitive text to search for." },
        pathFilter: { type: "string", description: "Optional path substring filter." }
      },
      required: ["query"]
    }
  },
  {
    type: "function",
    name: "zip_write_file",
    description: "Create or overwrite a text file inside the uploaded ZIP archive.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative path inside the archive." },
        content: { type: "string", description: "Full new file content." },
        summary: { type: "string", description: "Brief change description." }
      },
      required: ["path", "content"]
    }
  },
  {
    type: "function",
    name: "zip_patch_file",
    description: "Apply an exact search-and-replace patch inside a file in the uploaded ZIP archive.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative path inside the archive." },
        search: { type: "string", description: "Exact existing snippet to replace." },
        replace: { type: "string", description: "Replacement text." },
        replaceAll: { type: "boolean", description: "Replace all occurrences if true." },
        summary: { type: "string", description: "Brief change description." }
      },
      required: ["path", "search", "replace"]
    }
  },
  {
    type: "function",
    name: "zip_rename_file",
    description: "Rename or move a file inside the uploaded ZIP archive.",
    parameters: {
      type: "object",
      properties: {
        from: { type: "string" },
        to: { type: "string" }
      },
      required: ["from", "to"]
    }
  },
  {
    type: "function",
    name: "zip_delete_file",
    description: "Delete a file inside the uploaded ZIP archive.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"]
    }
  },
  {
    type: "function",
    name: "zip_undo",
    description: "Undo the most recent modification to the uploaded ZIP archive.",
    parameters: { type: "object", properties: {} }
  }
];
async function runMasterAgent(params) {
  if (!isGeminiConfigured()) {
    throw new Error("GEMINI_API_KEY is not configured in Settings > Secrets.");
  }
  const ai = getGeminiClient();
  const tier = params.tier || "general";
  const modelSpec = MODEL_REGISTRY[tier];
  const candidateModels = MODEL_FALLBACK_ORDER[tier];
  const events = [];
  const structuredArtifacts = {};
  const ctxLines = [
    `Project Name: ${params.projectContext?.name || "Active Project"}`,
    params.projectContext?.websiteUrl ? `Target Website: ${params.projectContext.websiteUrl}` : "",
    params.projectContext?.repoUrl ? `Linked Repository: ${params.projectContext.repoUrl}` : "",
    `Autonomy Level: Level ${params.projectContext?.autonomyLevel ?? 2} (1=Research, 2=Recommend, 3=Prepare Changes, 4=Apply & Test, 5=Authorized Deploy)`,
    params.projectContext?.lastHealthScore != null ? `Latest Hyper Copilot Heuristic Health Score: ${params.projectContext.lastHealthScore}/100` : ""
  ].filter(Boolean);
  const systemInstruction = `You are Hyper Copilot, a senior autonomous website intelligence, SEO research, and full-stack engineering agent.

Context:
${ctxLines.join("\n")}

Operating Rules:
1. Be honest and evidence-backed. NEVER invent search volume, keyword difficulty, CPC, traffic numbers, or official Google ranking scores. Clearly label heuristic scores and model-generated estimates.
2. When the user asks to audit, crawl, inspect headers/DNS/TLS, inspect a public GitHub repo, or run a safe sandbox command, call the provided tools and base your answer strictly on the actual tool output returned.
3. Require explicit user approval before recommending destructive edits, production deployments, DNS changes, or credential operations.
4. Format responses clearly with concise Markdown headings, bullet lists, tables, and fenced code blocks when helpful.`;
  const attachedArchive = params.archiveId ? getStoredArchive(params.archiveId, params.ownerId) : null;
  const archiveSection = attachedArchive ? buildArchiveContextForAI(attachedArchive, params.prompt).context : "";
  const historySnippet = (params.history ?? []).slice(-8).map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content.slice(0, 1200)}`).join("\n\n");
  const combinedInput = [
    historySnippet ? `Previous conversation context:
${historySnippet}` : "",
    archiveSection ? `Uploaded Archive Context:
${archiveSection}` : "",
    `Current User Request:
${params.prompt}`
  ].filter(Boolean).join("\n\n");
  const tools = [];
  if (params.useMapsGrounding) {
    const mapsTool = { type: "google_maps" };
    if (params.location) {
      mapsTool.latitude = params.location.latitude;
      mapsTool.longitude = params.location.longitude;
    }
    tools.push(mapsTool);
  } else {
    if (params.useSearchGrounding === true) {
      tools.push({ type: "google_search" });
    }
    tools.push(...AGENT_TOOLS);
    if (attachedArchive) {
      tools.push(...ZIP_ARCHIVE_TOOLS);
    }
  }
  let usedModel = candidateModels[0];
  let interaction;
  let lastErr;
  let groundingFallbackNote = "";
  const buildPayload = (modelId, toolList) => {
    const requestPayload = {
      model: modelId,
      input: combinedInput,
      system_instruction: systemInstruction,
      tools: toolList,
      store: true
    };
    if (modelSpec.thinkingLevel && !modelId.includes("flash-lite")) {
      requestPayload.generation_config = { thinking_level: modelSpec.thinkingLevel };
    } else if (modelSpec.thinkingLevel === "minimal" && modelId.includes("flash-lite")) {
      requestPayload.generation_config = { thinking_level: "minimal" };
    }
    return requestPayload;
  };
  for (const modelId of candidateModels) {
    usedModel = modelId;
    try {
      interaction = await withRetry(() => ai.interactions.create(buildPayload(modelId, tools)), 1);
      break;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isGroundingQuota = (params.useSearchGrounding || params.useMapsGrounding) && (msg.includes("429") || msg.includes("exceeded your current quota") || msg.includes("RESOURCE_EXHAUSTED"));
      if (isGroundingQuota) {
        try {
          interaction = await ai.interactions.create(buildPayload(modelId, AGENT_TOOLS));
          groundingFallbackNote = "Note: Live Google Search/Maps grounding is currently unavailable due to API quota limits. This response uses Hyper Copilot\u2019s model and live crawling/inspection tools instead.";
          break;
        } catch (fallbackErr) {
          lastErr = fallbackErr;
        }
      }
    }
  }
  if (!interaction) {
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }
  const allSources = [...extractGroundedSources(interaction)];
  for (let round = 0; round < 3; round++) {
    const functionCalls = (interaction.steps ?? []).filter(
      (step) => step.type === "function_call"
    );
    if (functionCalls.length === 0) break;
    const resultSteps = await Promise.all(
      functionCalls.map(async (call) => {
        const t0 = Date.now();
        let output;
        let status = "completed";
        let label = call.name;
        let detail = "";
        try {
          const args = call.arguments || {};
          if (call.name === "crawl_website") {
            label = `Crawling ${args.url}`;
            const crawl = await crawlWebsite({
              url: String(args.url),
              maxPages: Math.min(10, Math.max(1, Number(args.maxPages || 5))),
              maxDepth: 2,
              delayMs: 200,
              respectRobots: true
            });
            structuredArtifacts.crawlSummary = crawl;
            detail = `${crawl.pages.length} page(s) crawled \xB7 Health ${crawl.audit.scores.overall}/100 \xB7 ${crawl.audit.issues.length} issue(s)`;
            output = {
              targetUrl: crawl.targetUrl,
              pagesCrawled: crawl.pages.length,
              robotsFound: crawl.robots.found,
              sitemapUrl: crawl.sitemapUrl,
              scores: crawl.audit.scores,
              issueCounts: crawl.audit.counts,
              topIssues: crawl.audit.issues.slice(0, 12),
              pages: crawl.pages.map((p) => ({
                url: p.finalUrl,
                statusCode: p.statusCode,
                title: p.title,
                metaDescriptionLength: p.metaDescriptionLength,
                h1Count: p.h1.length,
                wordCount: p.wordCount,
                imageCount: p.images.length,
                missingAltCount: p.images.filter((i) => !i.hasAlt).length,
                structuredDataTypes: p.structuredDataTypes,
                responseTimeMs: p.responseTimeMs
              }))
            };
          } else if (call.name === "diagnose_domain") {
            label = `Diagnosing domain ${args.url}`;
            const diag = await diagnoseDomain(String(args.url));
            structuredArtifacts.domainDiagnostics = diag;
            detail = `HTTP ${diag.statusCode ?? "err"} \xB7 A:${diag.dnsRecords.a.length} MX:${diag.dnsRecords.mx.length} \xB7 TLS ${diag.tlsInfo?.authorized ? "valid" : "unverified"}`;
            output = diag;
          } else if (call.name === "inspect_github_repo") {
            label = `Inspecting GitHub ${args.repo}`;
            const repoData = await inspectPublicGitHubRepo(String(args.repo));
            structuredArtifacts.repoInspection = repoData;
            detail = `${repoData.detectedFramework} \xB7 ${repoData.files.length} files indexed`;
            output = {
              ...repoData,
              files: repoData.files.slice(0, 120)
            };
          } else if (call.name === "run_sandbox_command") {
            label = `Sandbox: ${args.command}`;
            const execRes = await runSandboxCommand({
              ownerId: params.ownerId,
              projectId: params.projectId,
              command: String(args.command)
            });
            detail = `Exit ${execRes.exitCode ?? "null"} \xB7 ${execRes.durationMs}ms`;
            status = execRes.exitCode === 0 ? "completed" : "failed";
            output = execRes;
          } else if (attachedArchive && call.name === "zip_read_file") {
            label = `Read ${args.path}`;
            const file = readArchiveFile(attachedArchive.id, String(args.path), params.ownerId);
            if (!file) {
              status = "failed";
              detail = "File not found or blocked";
              output = { error: detail };
            } else {
              detail = `${file.lines} lines \xB7 ${file.language}`;
              output = file;
            }
          } else if (attachedArchive && call.name === "zip_search") {
            label = `Search "${args.query}"`;
            const res = searchArchiveFiles(attachedArchive.id, String(args.query), params.ownerId, {
              pathFilter: args.pathFilter ? String(args.pathFilter) : void 0
            });
            detail = res ? `${res.totalMatches} match(es)` : "Archive unavailable";
            output = res || { error: detail };
          } else if (attachedArchive && call.name === "zip_write_file") {
            label = `Write ${args.path}`;
            const res = writeArchiveFile(
              attachedArchive.id,
              String(args.path),
              String(args.content ?? ""),
              params.ownerId,
              args.summary ? String(args.summary) : void 0
            );
            status = res.ok ? "completed" : "failed";
            detail = res.ok ? res.change.summary : res.error;
            if (res.ok) structuredArtifacts.archiveUpdated = res.summary;
            output = res;
          } else if (attachedArchive && call.name === "zip_patch_file") {
            label = `Patch ${args.path}`;
            const res = patchArchiveFile(
              attachedArchive.id,
              String(args.path),
              String(args.search ?? ""),
              String(args.replace ?? ""),
              params.ownerId,
              {
                replaceAll: Boolean(args.replaceAll),
                summary: args.summary ? String(args.summary) : void 0
              }
            );
            status = res.ok ? "completed" : "failed";
            detail = res.ok ? res.change.summary : res.error;
            if (res.ok) structuredArtifacts.archiveUpdated = res.summary;
            output = res;
          } else if (attachedArchive && call.name === "zip_rename_file") {
            label = `Rename ${args.from} \u2192 ${args.to}`;
            const res = renameArchiveFile(attachedArchive.id, String(args.from), String(args.to), params.ownerId);
            status = res.ok ? "completed" : "failed";
            detail = res.ok ? res.change.summary : res.error;
            if (res.ok) structuredArtifacts.archiveUpdated = res.summary;
            output = res;
          } else if (attachedArchive && call.name === "zip_delete_file") {
            label = `Delete ${args.path}`;
            const res = deleteArchiveFile(attachedArchive.id, String(args.path), params.ownerId);
            status = res.ok ? "completed" : "failed";
            detail = res.ok ? res.change.summary : res.error;
            if (res.ok) structuredArtifacts.archiveUpdated = res.summary;
            output = res;
          } else if (attachedArchive && call.name === "zip_undo") {
            label = "Undo last archive change";
            const res = undoArchiveChange(attachedArchive.id, params.ownerId);
            status = res.ok ? "completed" : "failed";
            detail = res.ok ? res.restoredLabel : res.error;
            if (res.ok) structuredArtifacts.archiveUpdated = res.summary;
            output = res;
          } else {
            status = "failed";
            detail = `Unknown tool: ${call.name}`;
            output = { error: detail };
          }
        } catch (err) {
          status = "failed";
          detail = err instanceof Error ? err.message : String(err);
          output = { error: detail };
        }
        events.push({
          id: `evt-${events.length + 1}-${Date.now()}`,
          timestamp: (/* @__PURE__ */ new Date()).toISOString(),
          tool: call.name,
          label,
          status,
          detail,
          durationMs: Date.now() - t0
        });
        return {
          type: "function_result",
          call_id: call.id,
          name: call.name,
          result: JSON.stringify(output)
        };
      })
    );
    interaction = await withRetry(
      () => ai.interactions.create({
        model: usedModel,
        previous_interaction_id: interaction.id,
        input: resultSteps,
        system_instruction: systemInstruction,
        tools: groundingFallbackNote ? AGENT_TOOLS : tools,
        store: true
      }),
      1
    );
    allSources.push(...extractGroundedSources(interaction));
  }
  const seenUrls = /* @__PURE__ */ new Set();
  const dedupedSources = allSources.filter((s) => {
    if (seenUrls.has(s.url)) return false;
    seenUrls.add(s.url);
    return true;
  });
  const rawReply = interaction.output_text || "The agent completed tool execution but returned no trailing text summary.";
  const reply = groundingFallbackNote ? `> ${groundingFallbackNote}

${rawReply}` : rawReply;
  return {
    reply,
    modelUsed: usedModel,
    tier,
    events,
    sources: dedupedSources,
    structuredArtifacts
  };
}

// server/supabaseChat.ts
var REQUEST_TIMEOUT_MS = 5e4;
function getSupabaseChatFunctionUrl() {
  const configured = process.env.SUPABASE_CHAT_FUNCTION_URL?.trim();
  const candidate = configured || PUBLIC_CONFIG.SUPABASE_CHAT_FUNCTION_URL;
  try {
    const parsed = new URL(candidate);
    const isLocal = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
    if (parsed.protocol !== "https:" && !(isLocal && parsed.protocol === "http:")) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}
function isSupabaseChatConfigured() {
  return Boolean(getSupabaseChatFunctionUrl());
}
async function callSupabaseChat(payload) {
  const endpoint = getSupabaseChatFunctionUrl();
  if (!endpoint) {
    throw new Error("Supabase chat Edge Function URL is not configured or invalid.");
  }
  const headers = {
    "Content-Type": "application/json"
  };
  const optionalToken = process.env.SUPABASE_CHAT_AUTH_TOKEN?.trim();
  if (optionalToken) {
    headers["Authorization"] = `Bearer ${optionalToken}`;
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    const text = await res.text();
    let data = {};
    try {
      data = JSON.parse(text);
    } catch {
      data = {};
    }
    if (!res.ok) {
      const message = typeof data.error === "string" && data.error || `Supabase chat function returned HTTP ${res.status}.`;
      throw new Error(message);
    }
    const reply = typeof data.reply === "string" ? data.reply : "";
    const modelUsed = typeof data.modelUsed === "string" ? data.modelUsed : "gemini-helium";
    const tierRaw = data.tier;
    const tier = tierRaw === "fast" || tierRaw === "general" || tierRaw === "deep" ? tierRaw : payload.tier || "general";
    const sources = Array.isArray(data.sources) ? data.sources : [];
    const fallbackNote = typeof data.fallbackNote === "string" ? data.fallbackNote : void 0;
    return { reply, modelUsed, tier, sources, fallbackNote };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error("AI chat request timed out. Please retry.");
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}
function extractFirstGitHubRepoUrl(text) {
  const match = text.match(/https?:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/i);
  if (!match) return null;
  return match[0].replace(/[.,;!?)]+$/, "");
}
function extractFirstPublicUrl(text) {
  const match = text.match(/https?:\/\/[^\s"'<>]+/i);
  if (!match) return null;
  const cleaned = match[0].replace(/[.,;!?)]+$/, "");
  if (/^https?:\/\/github\.com\//i.test(cleaned)) return null;
  return cleaned;
}
async function runSupabaseAgentChat(params) {
  const events = [];
  const structuredArtifacts = {};
  const toolSections = [];
  if (params.archiveId && params.ownerId) {
    const archive = getStoredArchive(params.archiveId, params.ownerId);
    if (archive) {
      const t0 = Date.now();
      const zipCtx = buildArchiveContextForAI(archive, params.prompt);
      toolSections.push(zipCtx.context);
      events.push({
        id: `evt-zip-${Date.now()}`,
        timestamp: (/* @__PURE__ */ new Date()).toISOString(),
        tool: "read_zip_archive",
        label: `Read ${archive.name}`,
        status: "completed",
        detail: `${zipCtx.filesReadCount}/${archive.extractedCount} files read \xB7 ${archive.analysis.framework}`,
        durationMs: Date.now() - t0
      });
    }
  }
  const lowerPrompt = params.prompt.toLowerCase();
  const repoUrl = extractFirstGitHubRepoUrl(params.prompt);
  const websiteUrl = extractFirstPublicUrl(params.prompt);
  if (repoUrl && /\b(inspect|analyze|audit|review|check|repo|code|structure|files)\b/.test(lowerPrompt)) {
    const t0 = Date.now();
    try {
      const repoData = await inspectPublicGitHubRepo(repoUrl);
      structuredArtifacts.repoInspection = repoData;
      events.push({
        id: `evt-repo-${Date.now()}`,
        timestamp: (/* @__PURE__ */ new Date()).toISOString(),
        tool: "inspect_github_repo",
        label: `Inspecting GitHub ${repoUrl}`,
        status: "completed",
        detail: `${repoData.detectedFramework} \xB7 ${repoData.files.length} files indexed`,
        durationMs: Date.now() - t0
      });
      toolSections.push(
        `GitHub Repository Inspection (${repoUrl}):
${JSON.stringify({
          ...repoData,
          files: repoData.files.slice(0, 80)
        }).slice(0, 1e4)}`
      );
    } catch (err) {
      events.push({
        id: `evt-repo-${Date.now()}`,
        timestamp: (/* @__PURE__ */ new Date()).toISOString(),
        tool: "inspect_github_repo",
        label: `Inspecting GitHub ${repoUrl}`,
        status: "failed",
        detail: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - t0
      });
    }
  }
  const wantsDiagnose = /\b(dns|tls|ssl|cert|certificate|headers?|robots|sitemap|diagnos)\b/.test(lowerPrompt);
  const wantsCrawl = /\b(crawl|audit|seo|scan|inspect|check|analyz)\b/.test(lowerPrompt);
  if (websiteUrl && wantsDiagnose) {
    const t0 = Date.now();
    try {
      const diag = await diagnoseDomain(websiteUrl);
      structuredArtifacts.domainDiagnostics = diag;
      events.push({
        id: `evt-diag-${Date.now()}`,
        timestamp: (/* @__PURE__ */ new Date()).toISOString(),
        tool: "diagnose_domain",
        label: `Diagnosing domain ${websiteUrl}`,
        status: "completed",
        detail: `HTTP ${diag.statusCode ?? "err"} \xB7 A:${diag.dnsRecords.a.length} MX:${diag.dnsRecords.mx.length} \xB7 TLS ${diag.tlsInfo?.authorized ? "valid" : "unverified"}`,
        durationMs: Date.now() - t0
      });
      toolSections.push(`Domain Diagnostics (${websiteUrl}):
${JSON.stringify(diag).slice(0, 8e3)}`);
    } catch (err) {
      events.push({
        id: `evt-diag-${Date.now()}`,
        timestamp: (/* @__PURE__ */ new Date()).toISOString(),
        tool: "diagnose_domain",
        label: `Diagnosing domain ${websiteUrl}`,
        status: "failed",
        detail: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - t0
      });
    }
  } else if (websiteUrl && wantsCrawl) {
    const t0 = Date.now();
    try {
      const crawl = await crawlWebsite({
        url: websiteUrl,
        maxPages: 4,
        maxDepth: 1,
        delayMs: 200,
        respectRobots: true
      });
      structuredArtifacts.crawlSummary = crawl;
      events.push({
        id: `evt-crawl-${Date.now()}`,
        timestamp: (/* @__PURE__ */ new Date()).toISOString(),
        tool: "crawl_website",
        label: `Crawling ${websiteUrl}`,
        status: "completed",
        detail: `${crawl.pages.length} page(s) crawled \xB7 Health ${crawl.audit.scores.overall}/100 \xB7 ${crawl.audit.issues.length} issue(s)`,
        durationMs: Date.now() - t0
      });
      toolSections.push(
        `Website Crawl & SEO Audit (${websiteUrl}):
${JSON.stringify({
          targetUrl: crawl.targetUrl,
          pagesCrawled: crawl.pages.length,
          robotsFound: crawl.robots.found,
          sitemapUrl: crawl.sitemapUrl,
          scores: crawl.audit.scores,
          issueCounts: crawl.audit.counts,
          topIssues: crawl.audit.issues.slice(0, 12),
          pages: crawl.pages.map((p) => ({
            url: p.finalUrl,
            statusCode: p.statusCode,
            title: p.title,
            metaDescriptionLength: p.metaDescriptionLength,
            h1Count: p.h1.length,
            wordCount: p.wordCount,
            imageCount: p.images.length,
            missingAltCount: p.images.filter((i) => !i.hasAlt).length,
            structuredDataTypes: p.structuredDataTypes,
            responseTimeMs: p.responseTimeMs
          }))
        }).slice(0, 1e4)}`
      );
    } catch (err) {
      events.push({
        id: `evt-crawl-${Date.now()}`,
        timestamp: (/* @__PURE__ */ new Date()).toISOString(),
        tool: "crawl_website",
        label: `Crawling ${websiteUrl}`,
        status: "failed",
        detail: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - t0
      });
    }
  }
  let chatRes;
  const requestedTier = params.tier || "general";
  try {
    chatRes = await callSupabaseChat({
      prompt: params.prompt,
      history: params.history,
      projectContext: params.projectContext,
      toolContext: toolSections.length > 0 ? toolSections.join("\n\n") : void 0,
      tier: requestedTier,
      useSearchGrounding: params.useSearchGrounding,
      useMapsGrounding: params.useMapsGrounding,
      location: params.location
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (requestedTier !== "fast" && /timed out|502|504|429/i.test(msg)) {
      chatRes = await callSupabaseChat({
        prompt: params.prompt,
        history: params.history,
        projectContext: params.projectContext,
        toolContext: toolSections.length > 0 ? toolSections.join("\n\n") : void 0,
        tier: "fast",
        useSearchGrounding: params.useSearchGrounding,
        useMapsGrounding: params.useMapsGrounding,
        location: params.location
      });
    } else {
      throw err;
    }
  }
  let replyText = chatRes.reply;
  if (params.archiveId && params.ownerId) {
    const opsResult = await parseAndExecuteArchiveOps(
      params.archiveId,
      params.ownerId,
      chatRes.reply
    );
    replyText = opsResult.cleanedReply;
    if (opsResult.appliedChanges.length > 0 || opsResult.downloads.length > 0) {
      structuredArtifacts.archiveChanges = opsResult.appliedChanges;
      structuredArtifacts.archiveDownloads = opsResult.downloads;
      if (opsResult.updatedSummary) {
        structuredArtifacts.archiveUpdated = opsResult.updatedSummary;
      }
    }
  }
  return {
    reply: replyText,
    modelUsed: chatRes.modelUsed,
    tier: chatRes.tier,
    events,
    sources: chatRes.sources,
    structuredArtifacts
  };
}

// server/autonomousOrchestrator.ts
import crypto10 from "node:crypto";

// server/platformOps.ts
import crypto9 from "node:crypto";
import { z as z3 } from "zod";

// server/workspaceService.ts
import crypto3 from "node:crypto";
import fs2 from "node:fs/promises";
import path2 from "node:path";
import JSZip2 from "jszip";
import * as esbuild from "esbuild";
var MAX_LIST_FILES = 500;
var MAX_SINGLE_FILE_BYTES2 = 5e5;
var VENDOR_SKIP_RE = /(^|\/)(node_modules|\.git|\.next|coverage|__pycache__|\.venv|venv|\.turbo|\.cache)(\/|$)/i;
var BINARY_EXT_RE2 = /\.(png|jpe?g|webp|gif|bmp|ico|pdf|zip|gz|tar|rar|7z|mp3|mp4|mov|webm|wav|woff2?|ttf|otf|eot|exe|dll|so|dylib|class|pyc|wasm|sqlite|db)$/i;
function detectLang(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".tsx")) return "TSX";
  if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts")) return "TypeScript";
  if (lower.endsWith(".jsx")) return "JSX";
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return "JavaScript";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "HTML";
  if (lower.endsWith(".css") || lower.endsWith(".scss")) return "CSS";
  if (lower.endsWith(".json")) return "JSON";
  if (lower.endsWith(".md") || lower.endsWith(".mdx")) return "Markdown";
  if (lower.endsWith(".svg")) return "SVG";
  if (lower.endsWith(".py")) return "Python";
  if (lower.endsWith(".sql")) return "SQL";
  if (lower.endsWith(".yml") || lower.endsWith(".yaml")) return "YAML";
  if (lower.endsWith(".sh")) return "Shell";
  return "Text";
}
function guessLoader(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".tsx")) return "tsx";
  if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts")) return "ts";
  if (lower.endsWith(".jsx")) return "jsx";
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return "js";
  if (lower.endsWith(".css")) return "css";
  if (lower.endsWith(".json")) return "json";
  return null;
}
function guessMimeType2(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html; charset=utf-8";
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return "text/javascript; charset=utf-8";
  if (lower.endsWith(".ts") || lower.endsWith(".tsx") || lower.endsWith(".jsx")) return "text/plain; charset=utf-8";
  if (lower.endsWith(".md")) return "text/markdown; charset=utf-8";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".ico")) return "image/x-icon";
  if (lower.endsWith(".woff2")) return "font/woff2";
  return "application/octet-stream";
}
function resolveSafeWorkspaceTarget(baseDir, rawPath) {
  const cleanRel = sanitizeArchiveEntryPath(rawPath);
  if (!cleanRel) return null;
  if (isSensitiveArchivePath(cleanRel)) return null;
  if (VENDOR_SKIP_RE.test(cleanRel)) return null;
  const resolvedBase = path2.resolve(baseDir);
  const absPath = path2.resolve(resolvedBase, cleanRel);
  if (!absPath.startsWith(resolvedBase + path2.sep)) return null;
  return { cleanRel, absPath };
}
function buildUnifiedDiff(before, after, filePath) {
  const beforeLines = before === "" ? [] : before.split("\n");
  const afterLines = after === "" ? [] : after.split("\n");
  let prefix = 0;
  const maxPrefix = Math.min(beforeLines.length, afterLines.length);
  while (prefix < maxPrefix && beforeLines[prefix] === afterLines[prefix]) prefix += 1;
  let suffix = 0;
  const maxSuffix = Math.min(beforeLines.length - prefix, afterLines.length - prefix);
  while (suffix < maxSuffix && beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]) {
    suffix += 1;
  }
  const removed = beforeLines.slice(prefix, beforeLines.length - suffix);
  const added = afterLines.slice(prefix, afterLines.length - suffix);
  const header = `--- a/${filePath}
+++ b/${filePath}
@@ -${prefix + 1},${removed.length} +${prefix + 1},${added.length} @@`;
  const ctxBefore = beforeLines.slice(Math.max(0, prefix - 2), prefix).map((l) => ` ${l}`);
  const remLines = removed.slice(0, 40).map((l) => `-${l}`);
  const addLines = added.slice(0, 40).map((l) => `+${l}`);
  const ctxAfter = afterLines.slice(afterLines.length - suffix, Math.min(afterLines.length, afterLines.length - suffix + 2)).map((l) => ` ${l}`);
  const lines = [header, ...ctxBefore, ...remLines, ...addLines, ...ctxAfter];
  if (removed.length > 40 || added.length > 40) lines.push("... (diff truncated)");
  return {
    linesAdded: added.length,
    linesRemoved: removed.length,
    diffPreview: redactSecretsInText(lines.join("\n")).slice(0, 4e3)
  };
}
async function walkWorkspace(rootDir, currentDir, out) {
  if (out.length >= MAX_LIST_FILES) return;
  let entries;
  try {
    entries = await fs2.readdir(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (out.length >= MAX_LIST_FILES) return;
    const abs = path2.join(currentDir, entry.name);
    const rel = path2.relative(rootDir, abs).replace(/\\/g, "/");
    if (VENDOR_SKIP_RE.test(rel) || isSensitiveArchivePath(rel)) continue;
    if (entry.isDirectory()) {
      await walkWorkspace(rootDir, abs, out);
    } else if (entry.isFile()) {
      try {
        const stat = await fs2.stat(abs);
        const isBinary = BINARY_EXT_RE2.test(rel);
        let lines = 0;
        if (!isBinary && stat.size <= MAX_SINGLE_FILE_BYTES2) {
          const text = await fs2.readFile(abs, "utf8");
          lines = text.length === 0 ? 0 : text.split("\n").length;
        }
        out.push({
          path: rel,
          sizeBytes: stat.size,
          lines,
          language: detectLang(rel),
          isBinary,
          updatedAt: stat.mtime.toISOString()
        });
      } catch {
      }
    }
  }
}
async function listWorkspaceFiles(ownerId, projectId) {
  const dir = await ensureWorkspace(ownerId, projectId);
  const files = [];
  await walkWorkspace(dir, dir, files);
  return {
    workspaceDirName: path2.basename(dir),
    totalFiles: files.length,
    files
  };
}
async function readWorkspaceFile(ownerId, projectId, rawPath) {
  const dir = await ensureWorkspace(ownerId, projectId);
  const target = resolveSafeWorkspaceTarget(dir, rawPath);
  if (!target) return { error: "Invalid, restricted, or sensitive file path." };
  if (BINARY_EXT_RE2.test(target.cleanRel)) {
    return { error: "Binary files cannot be opened in the text editor. Use download instead." };
  }
  try {
    const stat = await fs2.stat(target.absPath);
    if (!stat.isFile()) return { error: "Path is not a file." };
    if (stat.size > MAX_SINGLE_FILE_BYTES2) {
      return { error: `File exceeds the ${Math.round(MAX_SINGLE_FILE_BYTES2 / 1e3)} KB editor limit.` };
    }
    const content = await fs2.readFile(target.absPath, "utf8");
    if (content.includes("\0")) {
      return { error: "File contains binary bytes and cannot be edited as text." };
    }
    return {
      path: target.cleanRel,
      content,
      lines: content.length === 0 ? 0 : content.split("\n").length,
      sizeBytes: stat.size,
      language: detectLang(target.cleanRel),
      updatedAt: stat.mtime.toISOString()
    };
  } catch {
    return { error: `File not found in workspace: ${target.cleanRel}` };
  }
}
async function writeWorkspaceFile(ownerId, projectId, rawPath, content) {
  const dir = await ensureWorkspace(ownerId, projectId);
  const target = resolveSafeWorkspaceTarget(dir, rawPath);
  if (!target) return { ok: false, error: "Refusing to write invalid, vendor, or sensitive file path." };
  const normalized = content.replace(/\r\n/g, "\n");
  const sizeBytes = Buffer.byteLength(normalized, "utf8");
  if (sizeBytes > MAX_SINGLE_FILE_BYTES2) {
    return { ok: false, error: `File exceeds ${Math.round(MAX_SINGLE_FILE_BYTES2 / 1e3)} KB limit.` };
  }
  let before = "";
  let created = true;
  try {
    before = await fs2.readFile(target.absPath, "utf8");
    created = false;
  } catch {
    created = true;
  }
  await fs2.mkdir(path2.dirname(target.absPath), { recursive: true });
  await fs2.writeFile(target.absPath, normalized, "utf8");
  const diff = buildUnifiedDiff(before, normalized, target.cleanRel);
  return {
    ok: true,
    path: target.cleanRel,
    created,
    sizeBytes,
    lines: normalized.length === 0 ? 0 : normalized.split("\n").length,
    ...diff
  };
}
async function patchWorkspaceFile(ownerId, projectId, rawPath, options) {
  const dir = await ensureWorkspace(ownerId, projectId);
  const target = resolveSafeWorkspaceTarget(dir, rawPath);
  if (!target) return { ok: false, error: "Invalid, vendor, or sensitive file path." };
  let current;
  try {
    current = (await fs2.readFile(target.absPath, "utf8")).replace(/\r\n/g, "\n");
  } catch {
    return { ok: false, error: `File not found: ${target.cleanRel}` };
  }
  let nextContent;
  let mode;
  if (typeof options.startLine === "number" && typeof options.endLine === "number") {
    const lines = current.split("\n");
    const start = Math.floor(options.startLine);
    const end = Math.floor(options.endLine);
    if (start < 1 || end < start || start > lines.length + 1) {
      return { ok: false, error: `Invalid line range ${start}-${end} (file has ${lines.length} lines).` };
    }
    const clampedEnd = Math.min(end, lines.length);
    const repLines = (options.replacement ?? "").replace(/\r\n/g, "\n").split("\n");
    lines.splice(start - 1, Math.max(0, clampedEnd - (start - 1)), ...repLines);
    nextContent = lines.join("\n");
    mode = "line-range";
  } else if (typeof options.search === "string" && options.search.length > 0) {
    const needle = options.search.replace(/\r\n/g, "\n");
    const rep = (options.replace ?? "").replace(/\r\n/g, "\n");
    if (!current.includes(needle)) {
      return { ok: false, error: `Search text not found in "${target.cleanRel}". Read the file first.` };
    }
    nextContent = options.replaceAll ? current.split(needle).join(rep) : current.replace(needle, () => rep);
    mode = "search-replace";
  } else {
    return { ok: false, error: "Provide either (startLine, endLine, replacement) or (search, replace)." };
  }
  const sizeBytes = Buffer.byteLength(nextContent, "utf8");
  if (sizeBytes > MAX_SINGLE_FILE_BYTES2) {
    return { ok: false, error: `Patched file exceeds ${Math.round(MAX_SINGLE_FILE_BYTES2 / 1e3)} KB limit.` };
  }
  await fs2.writeFile(target.absPath, nextContent, "utf8");
  const diff = buildUnifiedDiff(current, nextContent, target.cleanRel);
  return {
    ok: true,
    path: target.cleanRel,
    content: nextContent,
    lines: nextContent.length === 0 ? 0 : nextContent.split("\n").length,
    sizeBytes,
    mode,
    ...diff
  };
}
async function renameWorkspaceFile(ownerId, projectId, rawFrom, rawTo) {
  const dir = await ensureWorkspace(ownerId, projectId);
  const fromTarget = resolveSafeWorkspaceTarget(dir, rawFrom);
  const toTarget = resolveSafeWorkspaceTarget(dir, rawTo);
  if (!fromTarget || !toTarget) {
    return { ok: false, error: "Invalid, vendor, or sensitive source/destination path." };
  }
  try {
    await fs2.access(fromTarget.absPath);
  } catch {
    return { ok: false, error: `Source file not found: ${fromTarget.cleanRel}` };
  }
  try {
    await fs2.access(toTarget.absPath);
    return { ok: false, error: `Destination already exists: ${toTarget.cleanRel}` };
  } catch {
  }
  await fs2.mkdir(path2.dirname(toTarget.absPath), { recursive: true });
  await fs2.rename(fromTarget.absPath, toTarget.absPath);
  return { ok: true, from: fromTarget.cleanRel, to: toTarget.cleanRel };
}
async function deleteWorkspaceFile(ownerId, projectId, rawPath) {
  const dir = await ensureWorkspace(ownerId, projectId);
  const target = resolveSafeWorkspaceTarget(dir, rawPath);
  if (!target) return { ok: false, error: "Invalid, vendor, or sensitive file path." };
  try {
    await fs2.unlink(target.absPath);
    return { ok: true, path: target.cleanRel };
  } catch {
    return { ok: false, error: `File not found in workspace: ${target.cleanRel}` };
  }
}
async function syncZipArchiveToWorkspace(ownerId, projectId, archiveId, options) {
  const arch = getStoredArchive(archiveId, ownerId);
  if (!arch) {
    return { ok: false, error: "Uploaded ZIP archive not found or expired." };
  }
  const dir = await ensureWorkspace(ownerId, projectId);
  if (options?.cleanFirst) {
    const existing = await fs2.readdir(dir).catch(() => []);
    for (const entry of existing) {
      if (entry === "node_modules") continue;
      await fs2.rm(path2.join(dir, entry), { recursive: true, force: true }).catch(() => {
      });
    }
  }
  let syncedText = 0;
  let syncedBinary = 0;
  for (const f of arch.files) {
    const target = resolveSafeWorkspaceTarget(dir, f.path);
    if (!target) continue;
    await fs2.mkdir(path2.dirname(target.absPath), { recursive: true });
    await fs2.writeFile(target.absPath, f.content, "utf8");
    syncedText += 1;
  }
  for (const b of arch.binaryEntries) {
    const target = resolveSafeWorkspaceTarget(dir, b.path);
    if (!target) continue;
    await fs2.mkdir(path2.dirname(target.absPath), { recursive: true });
    await fs2.writeFile(target.absPath, b.bytes);
    syncedBinary += 1;
  }
  return {
    ok: true,
    syncedText,
    syncedBinary,
    skippedSecrets: arch.excludedSecrets.length,
    archiveName: arch.name
  };
}
async function getWorkspaceFileForDownload(ownerId, projectId, rawPath) {
  const dir = getWorkspaceDir(ownerId, projectId);
  const target = resolveSafeWorkspaceTarget(dir, rawPath);
  if (!target) return null;
  try {
    const buffer = await fs2.readFile(target.absPath);
    const baseName = target.cleanRel.split("/").pop()?.replace(/[^a-zA-Z0-9._ -]/g, "_") || "file.txt";
    return {
      filename: baseName,
      contentType: guessMimeType2(target.cleanRel),
      buffer
    };
  } catch {
    return null;
  }
}
async function exportWorkspaceToZipBuffer(ownerId, projectId) {
  const dir = await ensureWorkspace(ownerId, projectId);
  const listed = await listWorkspaceFiles(ownerId, projectId);
  const zip = new JSZip2();
  let fileCount = 0;
  for (const entry of listed.files) {
    const target = resolveSafeWorkspaceTarget(dir, entry.path);
    if (!target) continue;
    const data = await fs2.readFile(target.absPath);
    zip.file(target.cleanRel, data);
    fileCount += 1;
  }
  const buffer = await zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 6 }
  });
  return {
    filename: `hyper-copilot-workspace-${crypto3.randomBytes(3).toString("hex")}.zip`,
    buffer,
    fileCount
  };
}
function lineNumberOfIndex(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}
async function lintCodeContent(params) {
  const cleanPath = sanitizeArchiveEntryPath(params.filePath) || params.filePath;
  const normalized = params.content.replace(/\r\n/g, "\n");
  const allLines = normalized.split("\n");
  const issues = [];
  const loader = guessLoader(cleanPath);
  const rangeStart = typeof params.startLine === "number" && params.startLine >= 1 ? Math.floor(params.startLine) : void 0;
  const rangeEnd = typeof params.endLine === "number" && params.endLine >= (rangeStart ?? 1) ? Math.floor(params.endLine) : void 0;
  const inRange = (line) => {
    if (rangeStart !== void 0 && line < rangeStart) return false;
    if (rangeEnd !== void 0 && line > rangeEnd) return false;
    return true;
  };
  if (loader === "json") {
    try {
      JSON.parse(normalized);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Invalid JSON syntax";
      const lineMatch = /line\s+(\d+)/i.exec(msg);
      const line = lineMatch ? Number(lineMatch[1]) : 1;
      issues.push({
        ruleId: "json-syntax",
        severity: "error",
        source: "json-parse",
        line,
        message: msg,
        snippet: redactSecretsInText((allLines[line - 1] || "").trim()).slice(0, 140)
      });
    }
  } else if (loader) {
    try {
      const transformed = await esbuild.transform(normalized, {
        loader,
        sourcefile: cleanPath,
        target: "es2022"
      });
      for (const w of transformed.warnings) {
        const line = w.location?.line ?? 1;
        issues.push({
          ruleId: "esbuild-warning",
          severity: "warning",
          source: "esbuild",
          line,
          column: w.location?.column,
          message: w.text,
          snippet: w.location?.lineText ? redactSecretsInText(w.location.lineText.trim()).slice(0, 140) : void 0
        });
      }
    } catch (err) {
      const ebErr = err;
      if (Array.isArray(ebErr.errors) && ebErr.errors.length > 0) {
        for (const e of ebErr.errors) {
          const line = e.location?.line ?? 1;
          issues.push({
            ruleId: "esbuild-syntax",
            severity: "error",
            source: "esbuild",
            line,
            column: e.location?.column,
            message: e.text,
            snippet: e.location?.lineText ? redactSecretsInText(e.location.lineText.trim()).slice(0, 140) : void 0
          });
        }
      } else {
        issues.push({
          ruleId: "esbuild-syntax",
          severity: "error",
          source: "esbuild",
          line: 1,
          message: err instanceof Error ? err.message : "Syntax check failed."
        });
      }
    }
  }
  const RULES = [
    { ruleId: "hardcoded-secret", severity: "error", re: /\b(?:AIza[0-9A-Za-z_-]{30,}|sk-[A-Za-z0-9_-]{24,}|(?:ghp|gho|github_pat)_[A-Za-z0-9_]{20,}|sbp_[A-Za-z0-9]{20,})\b/g, message: "Possible hardcoded API key or token detected. Move to server secrets." },
    { ruleId: "unsafe-eval", severity: "error", re: /\beval\s*\(|new\s+Function\s*\(/g, message: "Dynamic evaluation (eval / new Function) introduces security risk.", codeOnly: true },
    { ruleId: "raw-html-sink", severity: "warning", re: /dangerouslySetInnerHTML|\.(?:innerHTML|outerHTML)\s*=|document\.write\s*\(/g, message: "Raw HTML sink detected. Prefer safe text rendering.", codeOnly: true },
    { ruleId: "empty-catch", severity: "warning", re: /catch\s*(?:\([^)]*\))?\s*\{\s*\}/g, message: "Empty catch block swallows errors silently.", codeOnly: true },
    { ruleId: "legacy-var", severity: "info", re: /\bvar\s+[A-Za-z_$]/g, message: "Use block-scoped const/let instead of var.", codeOnly: true },
    { ruleId: "debugger-statement", severity: "warning", re: /^\s*debugger\s*;?\s*$/gm, message: "Remove leftover debugger statement.", codeOnly: true },
    { ruleId: "console-log", severity: "info", re: /^\s*console\.log\s*\(/gm, message: "Stray console.log left in source.", codeOnly: true },
    { ruleId: "target-blank-noopener", severity: "warning", re: /<a\b(?![^>]*\brel\s*=\s*["'][^"']*noopener)[^>]*target\s*=\s*["']_blank["'][^>]*>/gi, message: 'External link with target="_blank" should include rel="noopener noreferrer".', htmlOnly: true },
    { ruleId: "img-missing-alt", severity: "warning", re: /<img\b(?![^>]*\balt\s*=)[^>]*>/gi, message: "<img> tag is missing an alt attribute.", htmlOnly: true }
  ];
  const isCode = loader === "js" || loader === "jsx" || loader === "ts" || loader === "tsx";
  const isMarkup = /\.(html?|tsx|jsx)$/i.test(cleanPath);
  for (const rule of RULES) {
    if (rule.codeOnly && !isCode) continue;
    if (rule.htmlOnly && !isMarkup) continue;
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(normalized)) !== null) {
      const line = lineNumberOfIndex(normalized, m.index);
      issues.push({
        ruleId: rule.ruleId,
        severity: rule.severity,
        source: "static-rule",
        line,
        message: rule.message,
        snippet: redactSecretsInText((allLines[line - 1] || "").trim()).slice(0, 140)
      });
      if (issues.length >= 120) break;
    }
  }
  const scoped = rangeStart !== void 0 ? issues.filter((i) => inRange(i.line)) : issues;
  scoped.sort((a, b) => {
    const w = { error: 0, warning: 1, info: 2 };
    return w[a.severity] - w[b.severity] || a.line - b.line;
  });
  const errorCount = scoped.filter((i) => i.severity === "error").length;
  const warningCount = scoped.filter((i) => i.severity === "warning").length;
  const infoCount = scoped.filter((i) => i.severity === "info").length;
  return {
    path: cleanPath,
    lineRange: rangeStart !== void 0 ? { startLine: rangeStart, endLine: rangeEnd ?? allLines.length } : void 0,
    loader: loader || (isMarkup ? "html" : "text"),
    ok: errorCount === 0,
    errorCount,
    warningCount,
    infoCount,
    issues: scoped,
    checkedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
}

// server/staticBuildService.ts
import crypto4 from "node:crypto";
import fs3 from "node:fs/promises";
import os2 from "node:os";
import path3 from "node:path";
import JSZip3 from "jszip";
import * as esbuild2 from "esbuild";
var BUILD_ROOT = path3.join(os2.tmpdir(), "hyper-copilot-static-builds");
var BUILD_TTL_MS = 2 * 60 * 60 * 1e3;
var MAX_BUILDS = 30;
var BUILD_STORE = /* @__PURE__ */ new Map();
var VENDOR_RE = /(^|\/)(node_modules|\.git|\.next|dist|build|coverage|__pycache__)(\/|$)/i;
var SCRIPT_SRC_RE = /<script\b([^>]*?)\bsrc\s*=\s*["']([^"']+)["']([^>]*)>\s*<\/script>/gi;
function purgeExpiredBuilds() {
  const now = Date.now();
  for (const [id, rec] of BUILD_STORE.entries()) {
    if (rec.expiresAt <= now) {
      BUILD_STORE.delete(id);
      void fs3.rm(rec.outDir, { recursive: true, force: true }).catch(() => {
      });
    }
  }
}
async function copyStaticAssets(srcDir, curDir, outDir, skipRels, logs) {
  let entries;
  try {
    entries = await fs3.readdir(curDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const abs = path3.join(curDir, entry.name);
    const rel = path3.relative(srcDir, abs).replace(/\\/g, "/");
    if (VENDOR_RE.test(rel) || isSensitiveArchivePath(rel) || skipRels.has(rel)) continue;
    if (entry.isDirectory()) {
      await copyStaticAssets(srcDir, abs, outDir, skipRels, logs);
    } else if (entry.isFile()) {
      if (/\.(tsx?|jsx|mts|cts)$/i.test(rel)) continue;
      const dest = path3.join(outDir, rel);
      await fs3.mkdir(path3.dirname(dest), { recursive: true });
      await fs3.copyFile(abs, dest);
      logs.push(`copied ${rel}`);
    }
  }
}
async function collectOutputs(rootDir, curDir, out) {
  const entries = await fs3.readdir(curDir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const abs = path3.join(curDir, e.name);
    const rel = path3.relative(rootDir, abs).replace(/\\/g, "/");
    if (e.isDirectory()) {
      await collectOutputs(rootDir, abs, out);
    } else if (e.isFile()) {
      const st = await fs3.stat(abs);
      out.push({ path: rel, sizeBytes: st.size });
    }
  }
}
function guessMime(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html; charset=utf-8";
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "text/javascript; charset=utf-8";
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".webmanifest")) return "application/manifest+json; charset=utf-8";
  if (lower.endsWith(".md")) return "text/markdown; charset=utf-8";
  if (lower.endsWith(".sh")) return "text/x-shellscript; charset=utf-8";
  if (lower.endsWith(".csv")) return "text/csv; charset=utf-8";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".ico")) return "image/x-icon";
  if (lower.endsWith(".woff2")) return "font/woff2";
  if (lower.endsWith(".woff")) return "font/woff";
  if (lower.endsWith(".txt")) return "text/plain; charset=utf-8";
  if (lower.endsWith(".xml")) return "application/xml; charset=utf-8";
  return "application/octet-stream";
}
async function runStaticBuild(params) {
  purgeExpiredBuilds();
  const t0 = Date.now();
  const workspaceDir = await ensureWorkspace(params.ownerId, params.projectId);
  const buildId = `bld_${crypto4.randomBytes(8).toString("hex")}`;
  const outDir = path3.join(BUILD_ROOT, buildId);
  await fs3.mkdir(outDir, { recursive: true });
  const logs = [];
  const errors = [];
  const warnings = [];
  let detectedEntry;
  const indexHtmlPath = path3.join(workspaceDir, "index.html");
  const hasIndexHtml = await fs3.access(indexHtmlPath).then(() => true).catch(() => false);
  const publicDir = path3.join(workspaceDir, "public");
  const hasPublicDir = await fs3.access(publicDir).then(() => true).catch(() => false);
  try {
    const candidateEntries = [
      params.entryPoint,
      "src/main.tsx",
      "src/main.ts",
      "src/main.jsx",
      "src/main.js",
      "src/index.tsx",
      "src/index.ts",
      "src/index.jsx",
      "src/index.js",
      "main.tsx",
      "main.ts",
      "main.jsx",
      "main.js",
      "index.tsx",
      "index.ts",
      "index.jsx",
      "index.js",
      "app.tsx",
      "app.ts",
      "app.jsx",
      "app.js"
    ].filter(Boolean);
    let htmlContent = "";
    if (hasIndexHtml) {
      htmlContent = await fs3.readFile(indexHtmlPath, "utf8");
      SCRIPT_SRC_RE.lastIndex = 0;
      let m;
      while ((m = SCRIPT_SRC_RE.exec(htmlContent)) !== null) {
        const src = m[2].trim();
        if (/^https?:\/\//i.test(src) || src.startsWith("//")) continue;
        const cleanSrc = sanitizeArchiveEntryPath(src.replace(/^\.?\/+/, ""));
        if (cleanSrc && /\.(tsx?|jsx|mjs|js)$/i.test(cleanSrc)) {
          candidateEntries.unshift(cleanSrc);
        }
      }
    }
    for (const rel of candidateEntries) {
      const clean = sanitizeArchiveEntryPath(rel);
      if (!clean || isSensitiveArchivePath(clean)) continue;
      const abs = path3.join(workspaceDir, clean);
      if (!abs.startsWith(path3.resolve(workspaceDir) + path3.sep)) continue;
      const exists = await fs3.access(abs).then(() => true).catch(() => false);
      if (exists) {
        detectedEntry = clean;
        break;
      }
    }
    if (!hasIndexHtml && !detectedEntry) {
      errors.push({
        message: "No index.html or JS/TS entry file found in the workspace. Sync a ZIP project or create index.html / src/main.tsx first."
      });
    } else {
      const skipRels = /* @__PURE__ */ new Set(["index.html"]);
      let bundledJsRel = null;
      let bundledCssRel = null;
      const needsBundle = !params.pureStatic && Boolean(detectedEntry) && (/\.(tsx?|jsx|mjs)$/i.test(detectedEntry) || /type\s*=\s*["']module["']/i.test(htmlContent) || !hasIndexHtml);
      if (detectedEntry && needsBundle) {
        logs.push(`esbuild bundling entry: ${detectedEntry}`);
        try {
          const result = await esbuild2.build({
            entryPoints: [path3.join(workspaceDir, detectedEntry)],
            bundle: true,
            minify: true,
            sourcemap: false,
            format: "esm",
            target: "es2020",
            outfile: path3.join(outDir, "assets", "bundle.js"),
            logLevel: "silent",
            jsx: "automatic",
            loader: {
              ".png": "dataurl",
              ".jpg": "dataurl",
              ".jpeg": "dataurl",
              ".webp": "dataurl",
              ".gif": "dataurl",
              ".svg": "dataurl",
              ".woff2": "dataurl"
            }
          });
          bundledJsRel = "assets/bundle.js";
          logs.push("built assets/bundle.js");
          skipRels.add(detectedEntry);
          for (const w of result.warnings) {
            warnings.push({
              file: w.location?.file,
              line: w.location?.line,
              message: w.text
            });
          }
          const cssPath = path3.join(outDir, "assets", "bundle.css");
          const hasCss = await fs3.access(cssPath).then(() => true).catch(() => false);
          if (hasCss) {
            bundledCssRel = "assets/bundle.css";
            logs.push("built assets/bundle.css");
          }
        } catch (err) {
          const ebErr = err;
          if (Array.isArray(ebErr.errors) && ebErr.errors.length > 0) {
            for (const e of ebErr.errors) {
              errors.push({
                file: e.location?.file,
                line: e.location?.line,
                column: e.location?.column,
                message: e.text
              });
            }
          } else {
            errors.push({ message: err instanceof Error ? err.message : "Static bundle build failed." });
          }
        }
      }
      if (errors.length === 0) {
        if (hasPublicDir) {
          await copyStaticAssets(publicDir, publicDir, outDir, /* @__PURE__ */ new Set(), logs);
        }
        await copyStaticAssets(workspaceDir, workspaceDir, outDir, skipRels, logs);
        if (hasIndexHtml) {
          let finalHtml = htmlContent;
          if (bundledJsRel && detectedEntry) {
            const escapedEntry = detectedEntry.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const scriptRe = new RegExp(
              `<script\\b[^>]*src\\s*=\\s*["']\\.?\\/?${escapedEntry}["'][^>]*>\\s*<\\/script>`,
              "i"
            );
            const bundleTag = `<script type="module" src="./${bundledJsRel}"></script>`;
            if (scriptRe.test(finalHtml)) {
              finalHtml = finalHtml.replace(scriptRe, bundleTag);
            } else {
              finalHtml = /<\/body>/i.test(finalHtml) ? finalHtml.replace(/<\/body>/i, `${bundleTag}
</body>`) : `${finalHtml}
${bundleTag}`;
            }
          }
          if (bundledCssRel) {
            const cssTag = `<link rel="stylesheet" href="./${bundledCssRel}" />`;
            if (!finalHtml.includes(bundledCssRel)) {
              finalHtml = /<\/head>/i.test(finalHtml) ? finalHtml.replace(/<\/head>/i, `${cssTag}
</head>`) : `${cssTag}
${finalHtml}`;
            }
          }
          await fs3.writeFile(path3.join(outDir, "index.html"), finalHtml, "utf8");
          logs.push("wrote index.html");
        } else if (bundledJsRel) {
          const generatedHtml = [
            "<!doctype html>",
            '<html lang="en">',
            "<head>",
            '  <meta charset="UTF-8" />',
            '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
            "  <title>Static Build Preview</title>",
            bundledCssRel ? `  <link rel="stylesheet" href="./${bundledCssRel}" />` : "",
            "</head>",
            "<body>",
            '  <div id="root"></div>',
            `  <script type="module" src="./${bundledJsRel}"></script>`,
            "</body>",
            "</html>"
          ].filter(Boolean).join("\n");
          await fs3.writeFile(path3.join(outDir, "index.html"), generatedHtml, "utf8");
          logs.push("generated index.html shell");
        }
      }
    }
  } catch (err) {
    errors.push({ message: err instanceof Error ? err.message : "Unexpected static build failure." });
  }
  const outputs = [];
  if (errors.length === 0) {
    await collectOutputs(outDir, outDir, outputs);
    outputs.sort((a, b) => a.path.localeCompare(b.path));
  } else {
    await fs3.rm(outDir, { recursive: true, force: true }).catch(() => {
    });
  }
  const totalSizeBytes = outputs.reduce((acc, o) => acc + o.sizeBytes, 0);
  const status = errors.length === 0 && outputs.length > 0 ? "succeeded" : "failed";
  if (BUILD_STORE.size >= MAX_BUILDS) {
    const oldest = BUILD_STORE.keys().next().value;
    if (oldest) {
      const oldRec = BUILD_STORE.get(oldest);
      BUILD_STORE.delete(oldest);
      if (oldRec) void fs3.rm(oldRec.outDir, { recursive: true, force: true }).catch(() => {
      });
    }
  }
  const record = {
    buildId,
    ownerId: params.ownerId,
    projectId: params.projectId,
    status,
    durationMs: Date.now() - t0,
    entryPoint: detectedEntry,
    outDir,
    outputs,
    totalSizeBytes,
    logs,
    errors,
    warnings,
    previewUrl: status === "succeeded" ? `/api/preview/${buildId}/` : void 0,
    downloadUrl: status === "succeeded" ? `/api/build/${buildId}/download` : void 0,
    builtAt: (/* @__PURE__ */ new Date()).toISOString(),
    expiresAt: Date.now() + BUILD_TTL_MS
  };
  BUILD_STORE.set(buildId, record);
  return record;
}
function getStaticBuild(buildId, ownerId) {
  purgeExpiredBuilds();
  const rec = BUILD_STORE.get(buildId);
  if (!rec) return null;
  if (ownerId && rec.ownerId !== ownerId) return null;
  return rec;
}
function toPublicBuildSummary(rec) {
  return {
    buildId: rec.buildId,
    projectId: rec.projectId,
    status: rec.status,
    durationMs: rec.durationMs,
    entryPoint: rec.entryPoint,
    outputs: rec.outputs,
    totalSizeBytes: rec.totalSizeBytes,
    logs: rec.logs,
    errors: rec.errors,
    warnings: rec.warnings,
    previewUrl: rec.previewUrl,
    downloadUrl: rec.downloadUrl,
    builtAt: rec.builtAt
  };
}
async function readPreviewAsset(buildId, subPath) {
  const rec = getStaticBuild(buildId);
  if (!rec || rec.status !== "succeeded") return null;
  const requested = subPath.replace(/^\/+/, "") || "index.html";
  const clean = sanitizeArchiveEntryPath(requested);
  if (!clean || isSensitiveArchivePath(clean)) return null;
  const resolvedBase = path3.resolve(rec.outDir);
  let target = path3.resolve(resolvedBase, clean);
  if (!target.startsWith(resolvedBase + path3.sep)) return null;
  try {
    const buffer = await fs3.readFile(target);
    return { contentType: guessMime(clean), buffer };
  } catch {
    if (!path3.extname(clean)) {
      const idxTarget = path3.resolve(resolvedBase, "index.html");
      try {
        const buffer = await fs3.readFile(idxTarget);
        return { contentType: "text/html; charset=utf-8", buffer };
      } catch {
        return null;
      }
    }
    return null;
  }
}
async function buildDistZipBuffer(buildId, ownerId) {
  const rec = getStaticBuild(buildId, ownerId);
  if (!rec || rec.status !== "succeeded") return null;
  const zip = new JSZip3();
  for (const out of rec.outputs) {
    const clean = sanitizeArchiveEntryPath(out.path);
    if (!clean || isSensitiveArchivePath(clean)) continue;
    const data = await fs3.readFile(path3.join(rec.outDir, clean));
    zip.file(clean, data);
  }
  const buffer = await zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 6 }
  });
  return {
    filename: `static-build-${rec.buildId.slice(4, 12)}.zip`,
    buffer
  };
}

// server/terminalRunner.ts
async function probeTool(ownerId, projectId, name, versionCmd, whichCmd, note) {
  const [ver, loc] = await Promise.all([
    runSandboxCommand({ ownerId, projectId, command: versionCmd, timeoutMs: 8e3 }),
    runSandboxCommand({ ownerId, projectId, command: whichCmd, timeoutMs: 5e3 })
  ]);
  const rawVersion = (ver.stdout || ver.stderr).trim().split(/\r?\n/)[0] || "";
  const installed = ver.exitCode === 0 && rawVersion.length > 0;
  return {
    name,
    installed,
    version: installed ? rawVersion.slice(0, 100) : null,
    path: loc.exitCode === 0 ? loc.stdout.trim().split(/\r?\n/)[0] || null : null,
    note
  };
}
async function probeRuntimeEnvironment(ownerId, projectId = "default") {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const isRoot = uid === 0;
  const tools = await Promise.all([
    probeTool(ownerId, projectId, "node", "node -v", "which node"),
    probeTool(ownerId, projectId, "npm", "npm -v", "which npm"),
    probeTool(ownerId, projectId, "supabase", "supabase --version", "which supabase", "Available locally via project node_modules/.bin"),
    probeTool(ownerId, projectId, "python3", "python3 --version", "which python3"),
    probeTool(ownerId, projectId, "pip", "python3 -m pip --version", "which pip3", "Optional; missing globally in slim containers"),
    probeTool(ownerId, projectId, "git", "git --version", "which git"),
    probeTool(ownerId, projectId, "tsx", "tsx --version", "which tsx"),
    probeTool(ownerId, projectId, "yarn", "yarn --version", "which yarn"),
    probeTool(ownerId, projectId, "bun", "bun --version", "which bun")
  ]);
  return {
    checkedAt: (/* @__PURE__ */ new Date()).toISOString(),
    isRoot,
    uid,
    platform: process.platform,
    arch: process.arch,
    systemPackageInstallSupported: isRoot,
    honestNotice: isRoot ? "Container runs as root; system installs are technically permitted." : `Container runs as non-root (uid=${uid ?? "unknown"}). User-space npm installs work inside your isolated sandbox workspace, while root/OS-level apt-get installs must run on the GitHub Actions Cloud Runner (ubuntu-latest).`,
    cloudRunnerAvailable: true,
    tools
  };
}
function formatResult(command, res, extraNote = "", suggestCloudRunner = false) {
  const evidenceText = [
    `Real Terminal Execution: \`${command}\``,
    `- Exit code: ${res.exitCode ?? "null"}`,
    `- Duration: ${res.durationMs}ms`,
    `- stdout:
${res.stdout.trim() || "(empty)"}`,
    `- stderr:
${res.stderr.trim() || "(empty)"}`,
    extraNote ? `- Note: ${extraNote}` : "",
    suggestCloudRunner ? "- Cloud Runner option: This container is non-root for OS-level installs. The real GitHub Actions Cloud Runner (`github_bootstrap_runner` + `github_trigger_workflow` on e.g. `hypercopilotagent/agent`) can execute full `ubuntu-latest` commands with root/apt-get, Python/pip, and CLI installs." : ""
  ].filter(Boolean).join("\n");
  return {
    matched: true,
    command,
    ok: res.exitCode === 0,
    exitCode: res.exitCode,
    durationMs: res.durationMs,
    stdout: res.stdout,
    stderr: res.stderr,
    suggestCloudRunner,
    evidenceText
  };
}
async function runSmartTerminalPrompt(params) {
  const p = params.prompt.trim();
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const isRoot = uid === 0;
  const directMatch = /^(?:please\s+)?(?:(?:run|execute)(?:\s+command)?|terminal\s*:|\$)\s+[`"']?((?:node|python3?|pip3?|npm|npx|pnpm|yarn|bun|tsc|esbuild|tsx|supabase|ls|cat|head|tail|wc|grep|find|echo|pwd|date|uname|which|git|mkdir|touch)\b[^`"'\n]{0,220})[`"']?$/i.exec(p);
  if (directMatch) {
    const cmd = directMatch[1].trim();
    const res = await runSandboxCommand({ ownerId: params.ownerId, projectId: params.projectId, command: cmd, timeoutMs: 6e4 });
    return formatResult(cmd, res);
  }
  if (/\b(check\s+(?:environment|runtime|installed\s+tools)|what(?:'s|\s+is)\s+installed|installed\s+(?:tools|cli|runtimes?)|terminal\s+env)\b/i.test(p)) {
    const t0 = Date.now();
    const env = await probeRuntimeEnvironment(params.ownerId, params.projectId);
    const lines = env.tools.map(
      (t) => t.installed ? `- ${t.name}: INSTALLED (${t.version})${t.path ? ` at ${t.path}` : ""}` : `- ${t.name}: NOT installed${t.note ? ` (${t.note})` : ""}`
    );
    return {
      matched: true,
      command: "env probe",
      ok: true,
      exitCode: 0,
      durationMs: Date.now() - t0,
      stdout: lines.join("\n"),
      stderr: "",
      suggestCloudRunner: false,
      evidenceText: `Real Runtime Environment Probe (${env.platform}/${env.arch}, uid=${env.uid}, isRoot=${env.isRoot}):
${lines.join("\n")}
- Notice: ${env.honestNotice}`
    };
  }
  if (/\b(?:install|setup|set\s+up|check|verify)\s+(?:the\s+)?supabase(?:\s+cli)?\b/i.test(p) && !/\bsecrets?\b|\bfunctions?\b|\bprojects?\b/i.test(p)) {
    const wantsWorkspaceInstall = /\bin\s+(?:my\s+)?workspace\b|\bforce\s+install\b/i.test(p);
    if (wantsWorkspaceInstall) {
      const res = await runPackageInstall({ ownerId: params.ownerId, projectId: params.projectId, ecosystem: "npm", packageName: "supabase", timeoutMs: 9e4 });
      return formatResult("npm install --no-audit --no-fund supabase", res, "Installed inside isolated sandbox workspace.");
    }
    const ver = await runSandboxCommand({ ownerId: params.ownerId, projectId: params.projectId, command: "supabase --version", timeoutMs: 1e4 });
    const loc = await runSandboxCommand({ ownerId: params.ownerId, projectId: params.projectId, command: "which supabase", timeoutMs: 5e3 });
    if (ver.exitCode === 0) {
      return formatResult(
        "supabase --version",
        ver,
        `Supabase CLI is ALREADY installed and ready in this container (${ver.stdout.trim()}, path: ${loc.stdout.trim() || "node_modules/.bin/supabase"}). No reinstall needed. Ask "install supabase in workspace" if you want a separate copy inside the isolated sandbox folder.`
      );
    }
    const inst = await runPackageInstall({ ownerId: params.ownerId, projectId: params.projectId, ecosystem: "npm", packageName: "supabase", timeoutMs: 9e4 });
    return formatResult("npm install --no-audit --no-fund supabase", inst, "Attempted real user-space install of Supabase CLI in sandbox workspace.");
  }
  if (/\b(?:install|setup|set\s+up|check|verify)\s+python(?:\s*3)?\b(?!\s+package\b)/i.test(p)) {
    const ver = await runSandboxCommand({ ownerId: params.ownerId, projectId: params.projectId, command: "python3 --version", timeoutMs: 8e3 });
    const loc = await runSandboxCommand({ ownerId: params.ownerId, projectId: params.projectId, command: "which python3", timeoutMs: 5e3 });
    const pip = await runSandboxCommand({ ownerId: params.ownerId, projectId: params.projectId, command: "python3 -m pip --version", timeoutMs: 8e3 });
    const venv = await runSandboxCommand({ ownerId: params.ownerId, projectId: params.projectId, command: "python3 -m venv --help", timeoutMs: 8e3 });
    if (ver.exitCode === 0) {
      const pipStatus = pip.exitCode === 0 ? `pip available (${pip.stdout.trim()})` : "pip is NOT installed globally in this container";
      const venvStatus = venv.exitCode === 0 ? "python3 -m venv IS available" : "venv module missing";
      return formatResult(
        "python3 --version",
        ver,
        `Python is ALREADY installed (${ver.stdout.trim()} at ${loc.stdout.trim() || "/usr/bin/python3"}). ${pipStatus}; ${venvStatus}. To install system Python packages or pip in a full Ubuntu environment, use the GitHub Actions Cloud Runner.`,
        pip.exitCode !== 0
      );
    }
    return formatResult(
      "python3 --version",
      ver,
      "Python is not installed and this non-root container cannot run apt-get.",
      !isRoot
    );
  }
  const pipMatch = /\bpip3?\s+install\s+([A-Za-z0-9._\-\[\]=<>~!,+]+)/i.exec(p) || /\binstall\s+python\s+(?:package|library|module|lib)\s+([A-Za-z0-9._\-\[\]=<>~!,+]+)/i.exec(p);
  if (pipMatch) {
    const rawPkg = pipMatch[1].trim();
    const checked = validatePackageSpec(rawPkg, "pip");
    if (!checked.ok) {
      return {
        matched: true,
        command: `pip install ${rawPkg}`,
        ok: false,
        exitCode: 126,
        durationMs: 0,
        stdout: "",
        stderr: checked.error,
        suggestCloudRunner: false,
        evidenceText: `Rejected invalid pip package spec "${rawPkg}": ${checked.error}`
      };
    }
    const res = await runPackageInstall({ ownerId: params.ownerId, projectId: params.projectId, ecosystem: "pip", packageName: checked.spec, timeoutMs: 9e4 });
    return formatResult(`python3 -m pip install --target .pydeps ${checked.spec}`, res, res.exitCode === 0 ? "Installed in sandbox .pydeps folder." : "Container lacks pip.", res.exitCode !== 0);
  }
  const npmMatch = /\bnpm\s+(?:install|i)\s+((?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(?:@[0-9a-zA-Z.^~>=<*-]+)?)/i.exec(p) || /\binstall\s+(?:npm\s+)?(?:package|library|module|dependency|dep)\s+((?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(?:@[0-9a-zA-Z.^~>=<*-]+)?)/i.exec(p);
  if (npmMatch) {
    const rawPkg = npmMatch[1].trim();
    const res = await runPackageInstall({ ownerId: params.ownerId, projectId: params.projectId, ecosystem: "npm", packageName: rawPkg, timeoutMs: 9e4 });
    return formatResult(`npm install --no-audit --no-fund ${rawPkg}`, res, res.exitCode === 0 ? "Installed in isolated sandbox workspace node_modules." : "npm install failed in sandbox workspace.");
  }
  const genericInstallMatch = /^(?:please\s+)?(?:can\s+you\s+)?install\s+([a-z0-9@._/-]{2,60})(?:\s+cli)?$/i.exec(p);
  if (genericInstallMatch) {
    const target = genericInstallMatch[1].trim().toLowerCase();
    if (!["this", "that", "it", "them", "all", "dependencies", "deps", "everything"].includes(target)) {
      const check = await runSandboxCommand({ ownerId: params.ownerId, projectId: params.projectId, command: `which ${target}`, timeoutMs: 5e3 });
      if (check.exitCode === 0 && check.stdout.trim()) {
        const ver = await runSandboxCommand({ ownerId: params.ownerId, projectId: params.projectId, command: `${target} --version`, timeoutMs: 6e3 });
        return formatResult(
          `which ${target}`,
          check,
          `"${target}" is already present at ${check.stdout.trim()}${ver.exitCode === 0 ? ` (${ver.stdout.trim().split(/\r?\n/)[0]})` : ""}.`
        );
      }
      const osOnlyTools = /* @__PURE__ */ new Set(["docker", "ffmpeg", "postgres", "postgresql", "mysql", "redis", "nginx", "apt", "apt-get", "brew", "go", "rust", "cargo", "java", "gh", "jq", "curl", "wget", "playwright", "chromium"]);
      if (osOnlyTools.has(target)) {
        return {
          matched: true,
          command: `which ${target}`,
          ok: false,
          exitCode: 127,
          durationMs: check.durationMs,
          stdout: "",
          stderr: `"${target}" is not installed in this container, and system package installation (apt-get/sudo) is blocked because the container runs as non-root.`,
          suggestCloudRunner: true,
          evidenceText: `Real Terminal Check (\`which ${target}\`): NOT installed in this container (non-root uid=${uid ?? "unknown"}). Cannot run apt-get/sudo locally. Offer or run via the real GitHub Actions Cloud Runner (ubuntu-latest, full apt-get/CLI support) using \`github_bootstrap_runner\` + \`github_trigger_workflow\`.`
        };
      }
      return {
        matched: true,
        command: `which ${target}`,
        ok: false,
        exitCode: 127,
        durationMs: check.durationMs,
        stdout: "",
        stderr: `"${target}" was not found on PATH. Say "npm install ${target}" to install it from npm inside your isolated sandbox workspace, "pip install ${target}" for Python, or run on the GitHub Actions Cloud Runner for OS-level tools.`,
        suggestCloudRunner: true,
        evidenceText: `Real Terminal Check (\`which ${target}\`): NOT found locally. To install an npm package in the sandbox, run \`npm install ${target}\` (via terminal_install ecosystem="npm"). For Python/OS binaries, note pip is ${"missing globally"} and apt-get requires the GitHub Actions Cloud Runner.`
      };
    }
  }
  return {
    matched: false,
    command: "",
    ok: false,
    exitCode: null,
    durationMs: 0,
    stdout: "",
    stderr: "",
    suggestCloudRunner: false,
    evidenceText: ""
  };
}

// server/secretsAndBackendService.ts
import crypto6 from "node:crypto";

// server/vault.ts
import crypto5 from "node:crypto";
var SALT = "crawl-agent-vault-v1";
function getDerivedKey() {
  const raw = process.env.SECRET_VAULT_KEY;
  if (!raw || raw.trim().length < 16) {
    return null;
  }
  return crypto5.scryptSync(raw.trim(), SALT, 32);
}
function isVaultConfigured() {
  return getDerivedKey() !== null;
}
function maskSecretValue(secret) {
  const trimmed = secret.trim();
  if (trimmed.length <= 6) {
    return "\u2022\u2022\u2022\u2022\u2022\u2022";
  }
  const prefix = trimmed.slice(0, Math.min(4, trimmed.length - 4));
  const suffix = trimmed.slice(-4);
  return `${prefix}\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022${suffix}`;
}
function encryptSecret(plaintext) {
  const key = getDerivedKey();
  if (!key) {
    throw new Error(
      "Secret Vault encryption key is not configured on the server. Set SECRET_VAULT_KEY (at least 16 characters) in Settings > Secrets to enable persistent encrypted storage."
    );
  }
  const iv = crypto5.randomBytes(12);
  const cipher = crypto5.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    ciphertext: encrypted.toString("base64"),
    iv: iv.toString("base64"),
    authTag: authTag.toString("base64"),
    maskedPreview: maskSecretValue(plaintext)
  };
}
function decryptSecret(payload) {
  const key = getDerivedKey();
  if (!key) {
    throw new Error("SECRET_VAULT_KEY is not configured on the server.");
  }
  const decipher = crypto5.createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(payload.iv, "base64")
  );
  decipher.setAuthTag(Buffer.from(payload.authTag, "base64"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(payload.ciphertext, "base64")),
    decipher.final()
  ]);
  return decrypted.toString("utf8");
}

// server/secretsAndBackendService.ts
var SECRET_STORE = /* @__PURE__ */ new Map();
var MAX_SECRETS_PER_OWNER = 80;
var SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
var PROJECT_REF_RE = /^[a-z0-9]{12,32}$/;
function toPublicSecret(rec) {
  return {
    id: rec.id,
    name: rec.name,
    scope: rec.scope,
    description: rec.description,
    maskedPreview: rec.maskedPreview,
    enabled: rec.enabled,
    storageMode: rec.storageMode,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt
  };
}
function getSecretsStorageStatus() {
  const configured = isVaultConfigured();
  return configured ? {
    vaultEncryptionConfigured: true,
    storageMode: "aes-256-gcm",
    honestNotice: "Secrets are encrypted with AES-256-GCM using server SECRET_VAULT_KEY. Plaintext is never returned."
  } : {
    vaultEncryptionConfigured: false,
    storageMode: "session-memory",
    honestNotice: "SECRET_VAULT_KEY is not set on the server. Secrets are held in server memory for this session only (cleared on restart) and never written to disk or returned in plaintext."
  };
}
function listOwnerSecrets(ownerId) {
  const out = [];
  for (const rec of SECRET_STORE.values()) {
    if (rec.ownerId === ownerId) out.push(toPublicSecret(rec));
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}
function upsertOwnerSecret(params) {
  const name = params.name.trim().toUpperCase();
  if (!SECRET_NAME_RE.test(name)) {
    return {
      ok: false,
      error: "Secret name must be UPPER_SNAKE_CASE (2\u201364 chars, starting with A\u2013Z, e.g. MY_API_KEY)."
    };
  }
  const value = params.value;
  if (!value || value.length > 8192) {
    return { ok: false, error: "Secret value must be between 1 and 8192 characters." };
  }
  let existing;
  let ownerCount = 0;
  for (const rec of SECRET_STORE.values()) {
    if (rec.ownerId === params.ownerId) {
      ownerCount += 1;
      if (rec.name === name) existing = rec;
    }
  }
  if (!existing && ownerCount >= MAX_SECRETS_PER_OWNER) {
    return { ok: false, error: `Maximum ${MAX_SECRETS_PER_OWNER} secrets reached.` };
  }
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const useAes = isVaultConfigured();
  const encrypted = useAes ? encryptSecret(value) : void 0;
  const maskedPreview = encrypted ? encrypted.maskedPreview : maskSecretValue(value);
  const record = {
    id: existing?.id || `sec_${crypto6.randomBytes(6).toString("hex")}`,
    ownerId: params.ownerId,
    name,
    scope: params.scope || existing?.scope || "workspace",
    description: (params.description ?? existing?.description ?? "").trim().slice(0, 160),
    maskedPreview,
    enabled: existing?.enabled ?? true,
    storageMode: useAes ? "aes-256-gcm" : "session-memory",
    encrypted: encrypted ? { ciphertext: encrypted.ciphertext, iv: encrypted.iv, authTag: encrypted.authTag } : void 0,
    sessionValue: useAes ? void 0 : value,
    createdAt: existing?.createdAt || now,
    updatedAt: now
  };
  SECRET_STORE.set(record.id, record);
  return { ok: true, secret: toPublicSecret(record), updated: Boolean(existing) };
}
function updateOwnerSecretMeta(ownerId, secretId, patch) {
  const rec = SECRET_STORE.get(secretId);
  if (!rec || rec.ownerId !== ownerId) {
    return { ok: false, error: "Secret not found." };
  }
  if (typeof patch.enabled === "boolean") rec.enabled = patch.enabled;
  if (typeof patch.description === "string") rec.description = patch.description.trim().slice(0, 160);
  if (typeof patch.value === "string" && patch.value.length > 0) {
    if (patch.value.length > 8192) {
      return { ok: false, error: "Secret value exceeds 8192 characters." };
    }
    if (isVaultConfigured()) {
      const enc = encryptSecret(patch.value);
      rec.storageMode = "aes-256-gcm";
      rec.encrypted = { ciphertext: enc.ciphertext, iv: enc.iv, authTag: enc.authTag };
      rec.sessionValue = void 0;
      rec.maskedPreview = enc.maskedPreview;
    } else {
      rec.storageMode = "session-memory";
      rec.encrypted = void 0;
      rec.sessionValue = patch.value;
      rec.maskedPreview = maskSecretValue(patch.value);
    }
  }
  rec.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
  SECRET_STORE.set(rec.id, rec);
  return { ok: true, secret: toPublicSecret(rec) };
}
function deleteOwnerSecret(ownerId, secretId) {
  const rec = SECRET_STORE.get(secretId);
  if (!rec || rec.ownerId !== ownerId) return false;
  return SECRET_STORE.delete(secretId);
}
function resolveOwnerSecretValue(ownerId, name) {
  const target = name.trim().toUpperCase();
  for (const rec of SECRET_STORE.values()) {
    if (rec.ownerId === ownerId && rec.name === target && rec.enabled) {
      if (rec.storageMode === "aes-256-gcm" && rec.encrypted) {
        try {
          return decryptSecret(rec.encrypted);
        } catch {
          return null;
        }
      }
      return rec.sessionValue ?? null;
    }
  }
  return null;
}
async function probeEdgeEndpoint(name, url) {
  const t0 = Date.now();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5e3);
    const res = await fetch(url, {
      method: "OPTIONS",
      signal: controller.signal
    });
    clearTimeout(timer);
    return {
      name,
      url,
      reachable: res.status > 0 && res.status < 500,
      statusCode: res.status,
      latencyMs: Date.now() - t0
    };
  } catch (err) {
    return {
      name,
      url,
      reachable: false,
      statusCode: null,
      latencyMs: Date.now() - t0,
      error: err instanceof Error ? err.message : "Probe failed"
    };
  }
}
async function getRealBackendStatus(ownerId) {
  const [chatProbe, fileProbe, githubProbe] = await Promise.all([
    probeEdgeEndpoint("Supabase Chat Function", process.env.SUPABASE_CHAT_FUNCTION_URL || PUBLIC_CONFIG.SUPABASE_CHAT_FUNCTION_URL),
    probeEdgeEndpoint("Supabase File Processor", process.env.SUPABASE_FILE_FUNCTION_URL || PUBLIC_CONFIG.SUPABASE_FILE_FUNCTION_URL),
    probeEdgeEndpoint("Supabase GitHub Function", process.env.SUPABASE_GITHUB_FUNCTION_URL || PUBLIC_CONFIG.SUPABASE_GITHUB_FUNCTION_URL)
  ]);
  const storage = getSecretsStorageStatus();
  const hasStoredPat = Boolean(resolveOwnerSecretValue(ownerId, "SUPABASE_ACCESS_TOKEN"));
  const hasEnvPat = Boolean(process.env.SUPABASE_ACCESS_TOKEN);
  return {
    checkedAt: (/* @__PURE__ */ new Date()).toISOString(),
    nodeVersion: process.version,
    uptimeSeconds: Math.round(process.uptime()),
    supabaseProjectRef: process.env.SUPABASE_PROJECT_REF || PUBLIC_CONFIG.SUPABASE_PROJECT_REF,
    supabaseUrl: PUBLIC_CONFIG.SUPABASE_URL,
    patConfiguredInSession: hasStoredPat || hasEnvPat,
    secretsStorage: storage,
    secretCount: listOwnerSecrets(ownerId).length,
    endpoints: [chatProbe, fileProbe, githubProbe],
    sandboxPolicy: "allowlisted-isolated-container",
    localEnvGeminiConfigured: Boolean(process.env.GEMINI_API_KEY)
  };
}
async function probeCustomPublicApi(params) {
  const check = await validatePublicUrlResolved(params.url);
  if (!check.ok || !check.url) {
    return {
      ok: false,
      url: params.url,
      method: params.method || "GET",
      statusCode: null,
      latencyMs: 0,
      headers: {},
      bodyPreview: "",
      error: check.error || "Blocked URL."
    };
  }
  const method = params.method || "GET";
  const safeHeaders = {};
  if (params.headers) {
    for (const [k, v] of Object.entries(params.headers)) {
      const key = k.trim();
      if (!key || /^(host|connection|content-length)$/i.test(key)) continue;
      safeHeaders[key] = String(v).slice(0, 1024);
    }
  }
  const t0 = Date.now();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1e4);
    const res = await fetch(check.url.toString(), {
      method,
      headers: safeHeaders,
      body: method === "POST" && params.body ? params.body.slice(0, 64e3) : void 0,
      redirect: "manual",
      signal: controller.signal
    });
    clearTimeout(timer);
    const outHeaders = {};
    res.headers.forEach((v, k) => {
      if (Object.keys(outHeaders).length < 24) {
        outHeaders[k] = redactSecretsInText(v).slice(0, 200);
      }
    });
    const rawText = method === "HEAD" ? "" : await res.text().catch(() => "");
    return {
      ok: res.ok,
      url: check.url.toString(),
      method,
      statusCode: res.status,
      latencyMs: Date.now() - t0,
      contentType: res.headers.get("content-type") || void 0,
      headers: outHeaders,
      bodyPreview: redactSecretsInText(rawText).slice(0, 6e3)
    };
  } catch (err) {
    return {
      ok: false,
      url: check.url.toString(),
      method,
      statusCode: null,
      latencyMs: Date.now() - t0,
      headers: {},
      bodyPreview: "",
      error: err instanceof Error ? err.message : "Request failed."
    };
  }
}
function getEffectiveSupabasePat(ownerId, providedPat) {
  const clean = providedPat?.trim();
  if (clean) return clean;
  return resolveOwnerSecretValue(ownerId, "SUPABASE_ACCESS_TOKEN") || process.env.SUPABASE_ACCESS_TOKEN?.trim() || null;
}
async function supabaseMgmtFetch(ownerId, apiPath, options) {
  const pat = getEffectiveSupabasePat(ownerId, options.pat);
  if (!pat) {
    return {
      ok: false,
      status: 401,
      error: "No Supabase Personal Access Token provided. Enter your PAT for this request or add SUPABASE_ACCESS_TOKEN in the Secrets tab."
    };
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12e3);
    const res = await fetch(`https://api.supabase.com${apiPath}`, {
      method: options.method || "GET",
      headers: {
        Authorization: `Bearer ${pat}`,
        "Content-Type": "application/json"
      },
      body: options.body !== void 0 ? JSON.stringify(options.body) : void 0,
      signal: controller.signal
    });
    clearTimeout(timer);
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    if (!res.ok) {
      const msg = json && typeof json === "object" && "message" in json ? String(json.message) : `Supabase Management API returned HTTP ${res.status}.`;
      return { ok: false, status: res.status, error: redactSecretsInText(msg) };
    }
    return { ok: true, status: res.status, data: json };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      error: err instanceof Error ? err.message : "Failed to reach Supabase Management API."
    };
  }
}
async function listSupabaseProjects(ownerId, pat) {
  return supabaseMgmtFetch(ownerId, "/v1/projects", { pat });
}
async function listSupabaseFunctions(ownerId, projectRef, pat) {
  const ref = projectRef.trim();
  if (!PROJECT_REF_RE.test(ref)) {
    return { ok: false, status: 400, error: "Invalid Supabase project ref format." };
  }
  return supabaseMgmtFetch(ownerId, `/v1/projects/${ref}/functions`, { pat });
}
async function listSupabaseSecrets(ownerId, projectRef, pat) {
  const ref = projectRef.trim();
  if (!PROJECT_REF_RE.test(ref)) {
    return { ok: false, status: 400, error: "Invalid Supabase project ref format." };
  }
  return supabaseMgmtFetch(ownerId, `/v1/projects/${ref}/secrets`, { pat });
}
async function setSupabaseSecrets(ownerId, projectRef, secrets, pat) {
  const ref = projectRef.trim();
  if (!PROJECT_REF_RE.test(ref)) {
    return { ok: false, status: 400, error: "Invalid Supabase project ref format." };
  }
  const cleanSecrets = secrets.filter((s) => SECRET_NAME_RE.test(s.name.trim().toUpperCase()) && s.value.length > 0);
  if (cleanSecrets.length === 0) {
    return { ok: false, status: 400, error: "Provide at least one valid UPPER_SNAKE_CASE secret and non-empty value." };
  }
  return supabaseMgmtFetch(ownerId, `/v1/projects/${ref}/secrets`, {
    method: "POST",
    pat,
    body: cleanSecrets.map((s) => ({ name: s.name.trim().toUpperCase(), value: s.value }))
  });
}
async function deleteSupabaseSecrets(ownerId, projectRef, names, pat) {
  const ref = projectRef.trim();
  if (!PROJECT_REF_RE.test(ref)) {
    return { ok: false, status: 400, error: "Invalid Supabase project ref format." };
  }
  const validNames = names.map((n) => n.trim().toUpperCase()).filter((n) => SECRET_NAME_RE.test(n));
  if (validNames.length === 0) {
    return { ok: false, status: 400, error: "Provide valid secret names to delete." };
  }
  return supabaseMgmtFetch(ownerId, `/v1/projects/${ref}/secrets`, {
    method: "DELETE",
    pat,
    body: validNames
  });
}

// server/deploymentService.ts
import fs4 from "node:fs/promises";
import path4 from "node:path";
var IGNORED_DIRS = /* @__PURE__ */ new Set(["node_modules", ".git", "dist", "build", ".local"]);
async function walkDirPaths(baseDir, current = "") {
  const full = path4.join(baseDir, current);
  const entries = await fs4.readdir(full, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const rel = current ? `${current}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      const nested = await walkDirPaths(baseDir, rel);
      results.push(...nested);
    } else if (entry.isFile() && !isSecretFilePath(rel)) {
      results.push(rel.replace(/\\/g, "/"));
    }
    if (results.length >= 400) break;
  }
  return results;
}
function parseEnvExampleKeys(content) {
  const keys = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (/^[A-Z][A-Z0-9_]*$/.test(key)) {
      keys.push(key);
    }
  }
  return Array.from(new Set(keys)).slice(0, 60);
}
async function inspectDeploymentReadiness(params) {
  let accessor;
  if (params.source === "zip-archive") {
    if (!params.archiveId) {
      throw new Error("Provide an archiveId when inspecting a ZIP archive.");
    }
    const stored = getStoredArchive(params.archiveId, params.ownerId);
    if (!stored) {
      throw new Error("ZIP archive not found or expired.");
    }
    accessor = {
      listPaths: async () => stored.files.map((f) => f.path),
      readText: async (relPath) => stored.files.find((f) => f.path.toLowerCase() === relPath.toLowerCase())?.content ?? null
    };
  } else if (params.source === "workspace") {
    const pid = params.projectId || "default";
    accessor = {
      listPaths: async () => {
        const listing = await listWorkspaceFiles(params.ownerId, pid);
        return listing.files.map((f) => f.path);
      },
      readText: async (relPath) => {
        const file = await readWorkspaceFile(params.ownerId, pid, relPath);
        return "error" in file ? null : file.content;
      }
    };
  } else {
    const root = process.cwd();
    accessor = {
      listPaths: async () => walkDirPaths(root),
      readText: async (relPath) => {
        if (isSecretFilePath(relPath) || relPath.includes("..")) return null;
        try {
          const full = path4.resolve(root, relPath);
          if (!full.startsWith(root)) return null;
          return await fs4.readFile(full, "utf8");
        } catch {
          return null;
        }
      }
    };
  }
  const paths = await accessor.listPaths();
  const pathSet = new Set(paths.map((p) => p.toLowerCase()));
  const has = (p) => pathSet.has(p.toLowerCase());
  let projectName = null;
  let buildScript = null;
  let startScript = null;
  let hasTestScript = false;
  let hasLintScript = false;
  let deps = {};
  let devDeps = {};
  if (has("package.json")) {
    const pkgRaw = await accessor.readText("package.json");
    if (pkgRaw) {
      try {
        const pkg = JSON.parse(pkgRaw);
        projectName = pkg.name || null;
        buildScript = pkg.scripts?.build || null;
        startScript = pkg.scripts?.start || null;
        hasTestScript = Boolean(pkg.scripts?.test);
        hasLintScript = Boolean(pkg.scripts?.lint);
        deps = pkg.dependencies || {};
        devDeps = pkg.devDependencies || {};
      } catch {
      }
    }
  }
  const allDeps = { ...deps, ...devDeps };
  let framework = "Static / Custom";
  if (allDeps.next) framework = "Next.js";
  else if (allDeps.nuxt) framework = "Nuxt";
  else if (allDeps.astro) framework = "Astro";
  else if (allDeps.vite && allDeps.react) framework = "React + Vite";
  else if (allDeps.react) framework = "React";
  else if (allDeps.vue) framework = "Vue";
  else if (allDeps.svelte) framework = "Svelte";
  else if (allDeps.express) framework = "Express / Node.js";
  const envExampleRaw = has(".env.example") ? await accessor.readText(".env.example") : null;
  const envExampleKeys = envExampleRaw ? parseEnvExampleKeys(envExampleRaw) : [];
  const targets = [];
  let firebaseHostingDetails;
  if (has("firebase.json")) {
    const fbRaw = await accessor.readText("firebase.json");
    const warnings = [];
    let publicDir;
    let hasSpaRewrite = false;
    let fbProjectId;
    if (has(".firebaserc")) {
      const rcRaw = await accessor.readText(".firebaserc");
      if (rcRaw) {
        try {
          const rc = JSON.parse(rcRaw);
          fbProjectId = rc.projects?.default;
        } catch {
          warnings.push(".firebaserc could not be parsed as valid JSON.");
        }
      }
    } else {
      warnings.push("Missing .firebaserc default project alias.");
    }
    if (fbRaw) {
      try {
        const fb = JSON.parse(fbRaw);
        if (fb.hosting) {
          publicDir = fb.hosting.public;
          hasSpaRewrite = Boolean(
            fb.hosting.rewrites?.some((r) => r.destination?.includes("index.html"))
          );
          if (!publicDir) warnings.push("firebase.json hosting.public directory is not set.");
          if (!hasSpaRewrite && (allDeps.react || allDeps.vue)) {
            warnings.push("No SPA rewrite to /index.html configured for client-side routing.");
          }
        } else {
          warnings.push('firebase.json exists but has no "hosting" block.');
        }
      } catch {
        warnings.push("firebase.json is invalid JSON.");
      }
    }
    firebaseHostingDetails = {
      projectId: fbProjectId,
      publicDir,
      hasSpaRewrite,
      warnings
    };
    targets.push({
      provider: "firebase-hosting",
      detected: true,
      configFile: "firebase.json",
      readiness: warnings.length === 0 ? "ready-for-dry-run" : "needs-config",
      role: "optional-hosting-target",
      notes: [
        "Detected optional Firebase Hosting config (separate from Hyper Copilot Supabase backend).",
        ...publicDir ? [`Hosting public dir: ${publicDir}`] : [],
        ...fbProjectId ? [`Firebase project alias: ${fbProjectId}`] : [],
        ...warnings
      ]
    });
  } else {
    targets.push({
      provider: "firebase-hosting",
      detected: false,
      readiness: "adapter-only",
      role: "optional-hosting-target",
      notes: ["No firebase.json found. Add firebase.json & .firebaserc only if deploying a user site to Firebase Hosting."]
    });
  }
  const supabaseFnFiles = paths.filter(
    (p) => (p.startsWith("servers/supabase/functions/") || p.startsWith("supabase/functions/")) && p.endsWith("/index.ts")
  );
  targets.push({
    provider: "supabase-edge-functions",
    detected: supabaseFnFiles.length > 0 || has("servers/supabase/config.jsonc") || has("supabase/config.toml"),
    configFile: supabaseFnFiles.length > 0 ? `${supabaseFnFiles.length} Edge Function(s)` : void 0,
    readiness: supabaseFnFiles.length > 0 ? "ready-for-dry-run" : "needs-config",
    role: "platform-backend",
    notes: supabaseFnFiles.length > 0 ? [
      `Detected Edge Functions: ${supabaseFnFiles.map((f) => {
        const parts = f.split("/");
        return parts[0] === "servers" ? parts[3] : parts[2];
      }).join(", ")}`
    ] : ["No supabase/functions/*/index.ts files found in inspected source."]
  });
  if (has("server.ts") || has("server.js") || Boolean(startScript)) {
    targets.push({
      provider: "node-express",
      detected: true,
      configFile: has("server.ts") ? "server.ts" : has("server.js") ? "server.js" : "package.json",
      readiness: buildScript && startScript ? "ready-for-dry-run" : "needs-config",
      role: "app-runtime",
      notes: [
        buildScript ? `Build script: ${buildScript}` : "Missing build script.",
        startScript ? `Start script: ${startScript}` : "Missing start script."
      ]
    });
  }
  if (has("vercel.json")) {
    targets.push({
      provider: "vercel",
      detected: true,
      configFile: "vercel.json",
      readiness: "ready-for-dry-run",
      role: "optional-hosting-target",
      notes: ["vercel.json detected (requires Vercel CLI/token authorization for live deploy)."]
    });
  }
  if (has("netlify.toml")) {
    targets.push({
      provider: "netlify",
      detected: true,
      configFile: "netlify.toml",
      readiness: "ready-for-dry-run",
      role: "optional-hosting-target",
      notes: ["netlify.toml detected (requires Netlify CLI/token authorization for live deploy)."]
    });
  }
  if (has("index.html") || has("public/index.html")) {
    targets.push({
      provider: "static-dist",
      detected: true,
      configFile: has("index.html") ? "index.html" : "public/index.html",
      readiness: "ready-for-dry-run",
      role: "optional-hosting-target",
      notes: ["Compatible with Hyper Copilot esbuild Static Build & sandboxed live preview."]
    });
  }
  const missingConfigs = [];
  if (!has(".gitignore")) missingConfigs.push(".gitignore");
  if (!has(".env.example") && paths.some((p) => p.endsWith(".ts") || p.endsWith(".js"))) {
    missingConfigs.push(".env.example");
  }
  if (has("package.json") && !buildScript) missingConfigs.push("package.json scripts.build");
  if (has("package.json") && !hasTestScript) missingConfigs.push("package.json scripts.test");
  const rollbackChecklist = [
    "Tag or record the current production commit SHA / Supabase Edge Function deployment version before shipping.",
    "Confirm database migrations are additive and reversible before applying schema updates.",
    "Run type-checking, unit tests, and production build before authorizing deployment.",
    "Verify the deployed health endpoint and critical user flow immediately after rollout.",
    "Never deploy directly from unreviewed branches or commit secrets into build artifacts."
  ];
  return {
    source: params.source,
    inspectedAt: (/* @__PURE__ */ new Date()).toISOString(),
    projectName,
    framework,
    hasPackageJson: has("package.json"),
    hasBuildScript: Boolean(buildScript),
    hasStartScript: Boolean(startScript),
    hasTestScript,
    hasLintScript,
    buildScript,
    startScript,
    envExampleKeys,
    missingConfigs,
    targets,
    firebaseHostingDetails,
    rollbackChecklist,
    deploymentExecuted: false,
    authorizationNotice: "Inspection only \u2014 no production deployment was executed. Live deployments require explicit user authorization and configured target credentials."
  };
}

// server/toolRegistry.ts
import { z as z2 } from "zod";
var TOOL_DEFINITIONS = [
  {
    id: "diagnose_domain",
    name: "Domain Diagnostics",
    category: "seo",
    description: "Checks live DNS records (A/AAAA/MX/NS/TXT/CNAME), TLS certificate status, HTTP status, response headers, robots.txt, and sitemap availability.",
    inputSchemaSummary: "{ url: string }",
    outputSummary: "DNS records, TLS certificate info, HTTP status, latency, security headers, robots.txt & sitemap summary.",
    requiredPermissions: ["outbound:public-http", "outbound:dns"],
    executionEnv: "node-server",
    timeoutMs: 15e3,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: "public-read",
    evidenceRequired: true,
    inputValidator: z2.object({ url: z2.string().min(3).max(500) })
  },
  {
    id: "crawl_website",
    name: "Website Crawler & Technical SEO Audit",
    category: "seo",
    description: "SSRF-safe crawler respecting robots.txt that extracts metadata, headings, links, images, JSON-LD, and generates deterministic heuristic SEO scores.",
    inputSchemaSummary: "{ url: string, maxPages?: 1..20, maxDepth?: 0..3, delayMs?: 100..2000, respectRobots?: boolean }",
    outputSummary: "Crawled page records, prioritized SEO issues, duplicate checks, orphan candidates, and labeled heuristic scores.",
    requiredPermissions: ["outbound:public-http"],
    executionEnv: "node-server",
    timeoutMs: 45e3,
    retryPolicy: { maxAttempts: 2, retryOn: ["timeout", "502", "503", "ECONNRESET"] },
    securityClass: "public-read",
    evidenceRequired: true,
    inputValidator: z2.object({
      url: z2.string().min(3).max(500),
      maxPages: z2.number().int().min(1).max(20).optional(),
      maxDepth: z2.number().int().min(0).max(3).optional(),
      delayMs: z2.number().int().min(100).max(2e3).optional(),
      respectRobots: z2.boolean().optional()
    })
  },
  {
    id: "web_research",
    name: "Grounded Web & Maps Research",
    category: "research",
    description: "Uses Gemini via Supabase Edge Function with Google Search or Maps grounding to retrieve cited public sources without fabricating URLs.",
    inputSchemaSummary: '{ query: string, mode?: "search" | "maps" }',
    outputSummary: "Grounded synthesis with source URLs and explicit fallback note when grounding quota is unavailable.",
    requiredPermissions: ["ai:supabase-edge-function"],
    executionEnv: "supabase-edge-function",
    timeoutMs: 3e4,
    retryPolicy: { maxAttempts: 2, retryOn: ["timeout", "429", "502", "504"] },
    securityClass: "public-read",
    evidenceRequired: true,
    inputValidator: z2.object({
      query: z2.string().min(2).max(2e3),
      mode: z2.enum(["search", "maps"]).optional()
    })
  },
  {
    id: "zip_archive_ops",
    name: "Backend ZIP Extraction, Analysis & Repack",
    category: "files",
    description: "Owner-scoped ZIP extraction (max 15 MB, zip-slip blocked, secrets excluded), static analysis, targeted edits, undo history, and lossless repack.",
    inputSchemaSummary: '{ archiveId: string, op: "read" | "search" | "write" | "patch" | "rename" | "delete" | "undo" | "export" }',
    outputSummary: "Extracted file index, static findings, diffs, revision count, and verified download URLs.",
    requiredPermissions: ["storage:owner-archive"],
    executionEnv: "node-server",
    timeoutMs: 2e4,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: "workspace-scoped",
    evidenceRequired: true,
    inputValidator: z2.object({ archiveId: z2.string().min(1).max(128) })
  },
  {
    id: "workspace_files",
    name: "Workspace Filesystem CRUD & Line-Range Patch",
    category: "code",
    description: "Owner-scoped sandbox file creation, reading, exact line-range replacement, search/replace patching, renaming, deletion, and ZIP export.",
    inputSchemaSummary: "{ path: string, content?: string, startLine?: number, endLine?: number, replacement?: string }",
    outputSummary: "Updated file metadata, unified diff summary, and download/view-code links.",
    requiredPermissions: ["fs:owner-workspace"],
    executionEnv: "isolated-sandbox",
    timeoutMs: 1e4,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: "workspace-scoped",
    evidenceRequired: true,
    inputValidator: z2.object({ path: z2.string().min(1).max(300) })
  },
  {
    id: "code_lint",
    name: "Code-Lint & Syntax Verification",
    category: "testing",
    description: "Per-file or line-range syntax checking via esbuild.transform combined with deterministic security, bug, and HTML quality rules.",
    inputSchemaSummary: "{ path: string, content?: string, startLine?: number, endLine?: number }",
    outputSummary: "Structured errors, warnings, and info findings with line and column numbers.",
    requiredPermissions: ["fs:owner-workspace"],
    executionEnv: "node-server",
    timeoutMs: 1e4,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: "workspace-scoped",
    evidenceRequired: true,
    inputValidator: z2.object({
      path: z2.string().min(1).max(300),
      startLine: z2.number().int().min(1).optional(),
      endLine: z2.number().int().min(1).optional()
    })
  },
  {
    id: "static_build",
    name: "Static Build & Sandboxed Live Preview",
    category: "deployment",
    description: "Bundles workspace or synced ZIP web projects using esbuild, serving a CSP-sandboxed preview iframe and downloadable dist ZIP.",
    inputSchemaSummary: "{ projectId?: string, entryPoint?: string, archiveId?: string }",
    outputSummary: "Build status, duration, output file list, compiler errors, previewUrl, and downloadUrl.",
    requiredPermissions: ["fs:owner-workspace", "exec:esbuild"],
    executionEnv: "isolated-sandbox",
    timeoutMs: 3e4,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: "workspace-scoped",
    evidenceRequired: true,
    inputValidator: z2.object({
      projectId: z2.string().min(1).max(128).optional(),
      entryPoint: z2.string().max(300).optional(),
      archiveId: z2.string().max(128).optional()
    })
  },
  {
    id: "terminal_run",
    name: "Sandboxed Terminal & Package Runner",
    category: "terminal",
    description: "Executes allowlisted CLI commands (node, npm, supabase, python3, pip, git, tsc, tsx, yarn, bun), probes live runtime versions, and runs validated user-space npm/pip installs inside the owner-scoped sandbox (honestly handing off root OS installs to GitHub Actions Cloud Runner).",
    inputSchemaSummary: '{ command?: string, ecosystem?: "npm" | "pip", package?: string, projectId?: string }',
    outputSummary: "Actual exit code, durationMs, stdout, stderr, installed version/path, and Cloud Runner handoff note when root is required.",
    requiredPermissions: ["exec:allowlisted-sandbox"],
    executionEnv: "isolated-sandbox",
    timeoutMs: 9e4,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: "workspace-scoped",
    evidenceRequired: true,
    inputValidator: z2.object({
      command: z2.string().min(1).max(500),
      projectId: z2.string().min(1).max(128).optional()
    })
  },
  {
    id: "github_integration",
    name: "GitHub Repository, Issues, PRs & Cloud Runner",
    category: "github",
    description: "Authenticated 40+ action suite routed via the deployed Supabase Edge Function using GITHUB_PAT from Supabase Secrets (secret files and destructive ops blocked).",
    inputSchemaSummary: "{ action: GitHubEdgeAction, owner?: string, repo?: string, ... }",
    outputSummary: "Live GitHub API results with token redaction and token-stripped Actions log extraction.",
    requiredPermissions: ["github:edge-function-pat"],
    executionEnv: "supabase-edge-function",
    timeoutMs: 25e3,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: "secret-protected",
    evidenceRequired: true,
    inputValidator: z2.object({
      action: z2.string().min(2).max(60),
      owner: z2.string().max(100).optional(),
      repo: z2.string().max(100).optional()
    })
  },
  {
    id: "github_actions_runner",
    name: "GitHub Actions Cloud Runner",
    category: "terminal",
    description: "Bootstraps and triggers workflow_dispatch jobs on GitHub Actions using env-bound inputs (no shell interpolation) and reads sanitized ZIP logs.",
    inputSchemaSummary: "{ owner: string, repo: string, workflowId?: string, branch?: string, inputs?: Record<string,string> }",
    outputSummary: "Workflow dispatch status, run state, and extracted redacted log files.",
    requiredPermissions: ["github:actions-workflow"],
    executionEnv: "github-actions-runner",
    timeoutMs: 3e4,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: "approval-gated",
    evidenceRequired: true,
    inputValidator: z2.object({
      owner: z2.string().min(1).max(100),
      repo: z2.string().min(1).max(100),
      workflowId: z2.string().max(120).optional(),
      branch: z2.string().max(160).optional()
    })
  },
  {
    id: "deploy_inspect",
    name: "Deployment Readiness & Adapter Inspector",
    category: "deployment",
    description: "Inspects workspace or active ZIP for build scripts, Vite/Next configs, Supabase configs, optional Firebase Hosting (firebase.json), Vercel, Netlify, and required env keys (never values).",
    inputSchemaSummary: '{ projectId?: string, archiveId?: string, target?: "workspace" | "current-repo" }',
    outputSummary: "Detected deployment targets, configuration checks, missing env placeholders, and rollback checklist.",
    requiredPermissions: ["fs:read-only"],
    executionEnv: "node-server",
    timeoutMs: 1e4,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: "public-read",
    evidenceRequired: true,
    inputValidator: z2.object({
      projectId: z2.string().min(1).max(128).optional(),
      archiveId: z2.string().max(128).optional(),
      target: z2.enum(["workspace", "current-repo"]).optional()
    })
  },
  {
    id: "secrets_and_backend",
    name: "Secrets Vault, API Probe & Supabase Backend Diagnostics",
    category: "backend",
    description: "Metadata-only secrets storage (AES-256-GCM when SECRET_VAULT_KEY is set, session-memory otherwise), live Edge Function probes, SSRF-safe API testing, and session-PAT Supabase Management ops.",
    inputSchemaSummary: '{ op: "backend_status" | "secrets_list" | "api_probe" | "supabase_*" }',
    outputSummary: "Storage mode notice, masked secret previews, live HTTP statuses, and latencies.",
    requiredPermissions: ["backend:diagnostics", "secret:owner-vault"],
    executionEnv: "node-server",
    timeoutMs: 15e3,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: "secret-protected",
    evidenceRequired: true,
    inputValidator: z2.object({
      op: z2.string().min(2).max(60)
    })
  },
  {
    id: "platform_metrics",
    name: "Runtime Execution Metrics & Reporting",
    category: "reporting",
    description: "Reports real runtime task counters, tool durations, failure/recovery counts, and process uptime without fabricated analytics.",
    inputSchemaSummary: "{}",
    outputSummary: "Live runtime counters distinguished from estimates, uptime, and memory usage.",
    requiredPermissions: ["metrics:read-only"],
    executionEnv: "node-server",
    timeoutMs: 5e3,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: "public-read",
    evidenceRequired: true,
    inputValidator: z2.object({})
  },
  {
    id: "git_clone",
    name: "Public GitHub Clone, Diff & Secret-Free ZIP Export",
    category: "github",
    description: "Clones public GitHub HTTPS repositories (depth 1) into isolated workspaces with architecture/rendering detection, safe editing, real git diff, rollback, and secret-excluding ZIP export.",
    inputSchemaSummary: "{ repoUrl: string, branch?: string }",
    outputSummary: "cloneId, commitSha, renderingStrategy, discoveredRoutes, diffUrl, downloadZipUrl.",
    requiredPermissions: ["outbound:github-https", "fs:temp-clone"],
    executionEnv: "isolated-sandbox",
    timeoutMs: 45e3,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: "workspace-scoped",
    evidenceRequired: true,
    inputValidator: z2.object({ repoUrl: z2.string().min(5).max(300), branch: z2.string().max(160).optional() })
  },
  {
    id: "seo_intelligence",
    name: "Deep Schema, Keyword, Competitor & Strategy Engine",
    category: "seo",
    description: "Validates JSON-LD/Microdata/RDFa required properties, extracts zero-fabrication keywords and cannibalization risks, compares real competitor crawls, and builds prioritized SEO roadmaps.",
    inputSchemaSummary: "{ url: string, competitorUrls?: string[] }",
    outputSummary: "Keywords (null volume until external provider), competitor gaps, and phased strategy backlog.",
    requiredPermissions: ["outbound:public-http"],
    executionEnv: "node-server",
    timeoutMs: 6e4,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: "public-read",
    evidenceRequired: true,
    inputValidator: z2.object({ url: z2.string().min(4).max(500), competitorUrls: z2.array(z2.string()).max(3).optional() })
  },
  {
    id: "seo_implement",
    name: "Autonomous SEO Code Implementer & Verifier",
    category: "code",
    description: "Directly patches HTML head metadata, canonical tags, Open Graph/Twitter Cards, Schema.org WebSite JSON-LD, robots.txt, and sitemap.xml with before/after re-parse verification.",
    inputSchemaSummary: '{ target: "clone" | "workspace", targetId: string, canonicalUrl: string, siteName: string, description: string }',
    outputSummary: "Modified file list and verification statuses (verified, partially_verified, failed, not_tested, external_verification_required).",
    requiredPermissions: ["fs:owner-workspace"],
    executionEnv: "isolated-sandbox",
    timeoutMs: 2e4,
    retryPolicy: { maxAttempts: 1, retryOn: [] },
    securityClass: "workspace-scoped",
    evidenceRequired: true,
    inputValidator: z2.object({ target: z2.enum(["clone", "workspace"]), targetId: z2.string().min(1), canonicalUrl: z2.string().min(6), siteName: z2.string().min(1), description: z2.string().min(5) })
  }
];
function listRegisteredTools(category) {
  const filtered = category ? TOOL_DEFINITIONS.filter((t) => t.category === category) : TOOL_DEFINITIONS;
  return filtered.map(({ inputValidator: _validator, ...pub }) => pub);
}

// server/gitCloneService.ts
import crypto7 from "node:crypto";
import { execFile } from "node:child_process";
import fs5 from "node:fs/promises";
import os3 from "node:os";
import path5 from "node:path";
import { promisify } from "node:util";
import JSZip4 from "jszip";
var execFileAsync = promisify(execFile);
var CLONE_BASE_DIR = path5.join(os3.tmpdir(), "hyper-copilot-clones");
var MAX_CLONES_STORED = 20;
var CLONE_TTL_MS = 2 * 60 * 60 * 1e3;
var MAX_INDEXED_FILES = 600;
var MAX_READ_BYTES = 35e4;
var SKIP_DIRS = /* @__PURE__ */ new Set([".git", "node_modules", ".next", ".nuxt", "dist", "build", "coverage", "__pycache__", ".venv", "venv", ".turbo", ".cache"]);
var CLONE_STORE = /* @__PURE__ */ new Map();
function pruneExpiredClones() {
  const now = Date.now();
  for (const [id, rec] of CLONE_STORE.entries()) {
    if (rec.expiresAt <= now) {
      CLONE_STORE.delete(id);
      fs5.rm(path5.dirname(rec.workDir), { recursive: true, force: true }).catch(() => {
      });
    }
  }
  while (CLONE_STORE.size > MAX_CLONES_STORED) {
    const oldest = CLONE_STORE.keys().next().value;
    if (!oldest) break;
    const rec = CLONE_STORE.get(oldest);
    CLONE_STORE.delete(oldest);
    if (rec) {
      fs5.rm(path5.dirname(rec.workDir), { recursive: true, force: true }).catch(() => {
      });
    }
  }
}
function validatePublicGitHubCloneUrl(rawUrl) {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 300) {
    return { ok: false, error: "Repository URL must be between 1 and 300 characters." };
  }
  if (/[\s`$|;&<>'"\\]/.test(trimmed)) {
    return { ok: false, error: "Repository URL contains disallowed characters." };
  }
  let parsed;
  try {
    parsed = new URL(trimmed.startsWith("github.com/") ? `https://${trimmed}` : trimmed);
  } catch {
    return { ok: false, error: "Invalid repository URL format." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: "Only HTTPS GitHub URLs are permitted for public cloning." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Embedded credentials in clone URLs are forbidden." };
  }
  if (parsed.hostname.toLowerCase() !== "github.com") {
    return { ok: false, error: "Public clone Mode A currently accepts github.com repository URLs only." };
  }
  const parts = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/");
  if (parts.length < 2) {
    return { ok: false, error: "URL must include both owner and repository name (https://github.com/owner/repo)." };
  }
  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/i, "");
  if (!/^[a-zA-Z0-9._-]{1,100}$/.test(owner) || !/^[a-zA-Z0-9._-]{1,100}$/.test(repo)) {
    return { ok: false, error: "Invalid GitHub owner or repository name." };
  }
  if (owner === "." || owner === ".." || repo === "." || repo === "..") {
    return { ok: false, error: "Path traversal segments are not allowed." };
  }
  return {
    ok: true,
    normalizedUrl: `https://github.com/${owner}/${repo}.git`,
    owner,
    repo
  };
}
function validateBranchName(branch) {
  if (!branch || !branch.trim()) return { ok: true };
  const clean = branch.trim();
  if (clean.length > 160 || clean.startsWith("-") || clean.includes("..") || !/^[a-zA-Z0-9._/-]+$/.test(clean)) {
    return { ok: false, error: `Invalid branch name "${clean}".` };
  }
  return { ok: true, branch: clean };
}
function detectFileLanguage(rel) {
  const lower = rel.toLowerCase();
  if (lower.endsWith(".tsx") || lower.endsWith(".ts") || lower.endsWith(".mts")) return "TypeScript";
  if (lower.endsWith(".jsx") || lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return "JavaScript";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "HTML";
  if (lower.endsWith(".css") || lower.endsWith(".scss") || lower.endsWith(".sass")) return "CSS";
  if (lower.endsWith(".vue")) return "Vue";
  if (lower.endsWith(".svelte")) return "Svelte";
  if (lower.endsWith(".astro")) return "Astro";
  if (lower.endsWith(".py")) return "Python";
  if (lower.endsWith(".php")) return "PHP";
  if (lower.endsWith(".sql")) return "SQL";
  if (lower.endsWith(".json")) return "JSON";
  if (lower.endsWith(".md") || lower.endsWith(".mdx")) return "Markdown";
  if (lower.endsWith(".yml") || lower.endsWith(".yaml")) return "YAML";
  return "Other";
}
async function indexDirectory(rootDir, currentDir = "", out = []) {
  if (out.length >= MAX_INDEXED_FILES) return { files: out, truncated: true };
  let entries;
  try {
    entries = await fs5.readdir(path5.join(rootDir, currentDir), { withFileTypes: true });
  } catch {
    return { files: out, truncated: false };
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  let truncated = false;
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const rel = currentDir ? `${currentDir}/${entry.name}` : entry.name;
    if (isSecretFilePath(rel)) continue;
    if (entry.isDirectory()) {
      const sub = await indexDirectory(rootDir, rel, out);
      if (sub.truncated) truncated = true;
    } else if (entry.isFile()) {
      if (out.length >= MAX_INDEXED_FILES) {
        truncated = true;
        break;
      }
      out.push(rel.replace(/\\/g, "/"));
    }
  }
  return { files: out, truncated };
}
async function readSafeText(rootDir, relPath) {
  const clean = sanitizeArchiveEntryPath(relPath);
  if (!clean || isSecretFilePath(clean)) return null;
  const full = path5.resolve(rootDir, clean);
  if (!full.startsWith(path5.resolve(rootDir) + path5.sep)) return null;
  try {
    const stat = await fs5.stat(full);
    if (!stat.isFile() || stat.size > MAX_READ_BYTES) return null;
    return await fs5.readFile(full, "utf8");
  } catch {
    return null;
  }
}
async function analyzeCodebaseArchitecture(rootDir, files, truncated) {
  const pathSet = new Set(files.map((f) => f.toLowerCase()));
  const has = (p) => pathSet.has(p.toLowerCase());
  const langCounts = /* @__PURE__ */ new Map();
  let imageAssetCount = 0;
  for (const f of files) {
    const lang = detectFileLanguage(f);
    langCounts.set(lang, (langCounts.get(lang) ?? 0) + 1);
    if (/\.(png|jpe?g|webp|avif|gif|svg|ico)$/i.test(f)) imageAssetCount += 1;
  }
  let pkg = {};
  const hasPackageJson = has("package.json");
  if (hasPackageJson) {
    const rawPkg = await readSafeText(rootDir, "package.json");
    if (rawPkg) {
      try {
        pkg = JSON.parse(rawPkg);
      } catch {
      }
    }
  }
  const deps = Object.keys(pkg.dependencies || {});
  const devDeps = Object.keys(pkg.devDependencies || {});
  const allDeps = new Set([...deps, ...devDeps].map((d) => d.toLowerCase()));
  const detectedFrameworks = [];
  if (allDeps.has("next")) detectedFrameworks.push("Next.js");
  if (allDeps.has("nuxt")) detectedFrameworks.push("Nuxt");
  if (allDeps.has("astro")) detectedFrameworks.push("Astro");
  if (allDeps.has("react")) detectedFrameworks.push("React");
  if (allDeps.has("vite")) detectedFrameworks.push("Vite");
  if (allDeps.has("vue")) detectedFrameworks.push("Vue");
  if (allDeps.has("@angular/core")) detectedFrameworks.push("Angular");
  if (allDeps.has("svelte")) detectedFrameworks.push("Svelte");
  if (allDeps.has("@sveltejs/kit")) detectedFrameworks.push("SvelteKit");
  if (allDeps.has("express") || allDeps.has("fastify") || allDeps.has("hono")) detectedFrameworks.push("Node.js");
  if (has("requirements.txt") || has("pyproject.toml")) detectedFrameworks.push("Python");
  if (has("composer.json")) detectedFrameworks.push("PHP");
  if (has("artisan")) detectedFrameworks.push("Laravel");
  if (has("wp-config.php") || has("wp-config-sample.php") || files.some((f) => f.includes("wp-content/"))) {
    detectedFrameworks.push("WordPress");
  }
  let primaryFramework = "HTML/CSS/JS";
  if (allDeps.has("next")) primaryFramework = "Next.js";
  else if (allDeps.has("nuxt")) primaryFramework = "Nuxt";
  else if (allDeps.has("astro")) primaryFramework = "Astro";
  else if (allDeps.has("@sveltejs/kit")) primaryFramework = "SvelteKit";
  else if (allDeps.has("react") && allDeps.has("vite")) primaryFramework = "React + Vite";
  else if (allDeps.has("react")) primaryFramework = "React";
  else if (allDeps.has("vue")) primaryFramework = "Vue";
  else if (allDeps.has("@angular/core")) primaryFramework = "Angular";
  else if (allDeps.has("svelte")) primaryFramework = "Svelte";
  else if (detectedFrameworks.includes("Laravel")) primaryFramework = "Laravel";
  else if (detectedFrameworks.includes("WordPress")) primaryFramework = "WordPress";
  else if (detectedFrameworks.includes("Node.js")) primaryFramework = "Node.js";
  else if (detectedFrameworks.includes("Python")) primaryFramework = "Python";
  else if (detectedFrameworks.includes("PHP")) primaryFramework = "PHP";
  const hasAppRouter = files.some((f) => /(^|\/)app\/(.*\/)?page\.(tsx|jsx|ts|js)$/i.test(f));
  const hasPagesRouter = files.some((f) => /(^|\/)pages\/.*\.(tsx|jsx|ts|js)$/i.test(f));
  const hasHtmlFiles = files.filter((f) => /\.html?$/i.test(f));
  let renderingStrategy = "Unknown";
  const renderingNotes = [];
  if (allDeps.has("next")) {
    renderingStrategy = hasAppRouter ? "Server Components" : "SSR";
    renderingNotes.push(
      hasAppRouter ? "Next.js App Router detected (supports Server Components, generateMetadata, SSR, SSG, ISR, sitemap.ts)." : "Next.js Pages Router detected (supports getServerSideProps/getStaticProps and next/head)."
    );
  } else if (allDeps.has("astro")) {
    renderingStrategy = "SSG";
    renderingNotes.push("Astro defaults to static HTML generation with zero-JS islands.");
  } else if (allDeps.has("nuxt") || allDeps.has("@sveltejs/kit")) {
    renderingStrategy = "SSR";
    renderingNotes.push(`${primaryFramework} supports SSR/SSG with framework-native head metadata APIs.`);
  } else if (allDeps.has("react") || allDeps.has("vue") || allDeps.has("@angular/core") || allDeps.has("svelte")) {
    renderingStrategy = "CSR";
    renderingNotes.push("Client-side rendered SPA detected \u2014 search crawlers need complete initial HTML meta tags, sitemap.xml, and prerendering/SSR for content-heavy routes.");
  } else if (detectedFrameworks.includes("PHP") || detectedFrameworks.includes("Laravel") || detectedFrameworks.includes("WordPress")) {
    renderingStrategy = "Server-Rendered PHP/Python";
    renderingNotes.push("Server-rendered templates detected \u2014 SEO metadata and structured data should be emitted server-side.");
  } else if (hasHtmlFiles.length > 0) {
    renderingStrategy = "Static HTML";
    renderingNotes.push("Static HTML pages detected \u2014 metadata, canonical tags, and JSON-LD live directly in HTML <head>.");
  }
  const discoveredRoutes = /* @__PURE__ */ new Set();
  for (const f of files) {
    if (hasAppRouter) {
      const m = /(?:^|\/)app\/(.*\/)?page\.(tsx|jsx|ts|js)$/i.exec(f);
      if (m) discoveredRoutes.add("/" + (m[1] || "").replace(/\/$/, "").replace(/\([^)]+\)\/?/g, ""));
    }
    if (hasPagesRouter) {
      const m = /(?:^|\/)pages\/(.+)\.(tsx|jsx|ts|js)$/i.exec(f);
      if (m && !m[1].startsWith("_") && !m[1].startsWith("api/")) {
        const clean = m[1].replace(/\/index$|^index$/i, "");
        discoveredRoutes.add("/" + clean);
      }
    }
    if (/\.html?$/i.test(f) && !f.startsWith("dist/") && !f.startsWith("build/")) {
      const route = "/" + f.replace(/^public\//i, "").replace(/index\.html?$/i, "").replace(/\.html?$/i, "");
      discoveredRoutes.add(route === "/" ? "/" : route.replace(/\/$/, ""));
    }
  }
  if (discoveredRoutes.size === 0 && (has("index.html") || has("src/App.tsx"))) {
    discoveredRoutes.add("/");
  }
  const htmlEntryFiles = hasHtmlFiles.slice(0, 10);
  let hasTitle = false;
  let hasMetaDescription = false;
  let hasCanonical = false;
  let hasOpenGraph = false;
  let hasStructuredData = false;
  let hasViewport = false;
  let hasLangAttr = false;
  const metaNotes = [];
  for (const hp of htmlEntryFiles.slice(0, 5)) {
    const content = await readSafeText(rootDir, hp);
    if (!content) continue;
    if (/<title>[^<]+<\/title>/i.test(content)) hasTitle = true;
    if (/<meta[^>]+name=["']description["'][^>]*content=["'][^"']+["']/i.test(content)) hasMetaDescription = true;
    if (/<link[^>]+rel=["']canonical["'][^>]*>/i.test(content)) hasCanonical = true;
    if (/property=["']og:title["']/i.test(content)) hasOpenGraph = true;
    if (/application\/ld\+json/i.test(content)) hasStructuredData = true;
    if (/name=["']viewport["']/i.test(content)) hasViewport = true;
    if (/<html[^>]+lang=["'][^"']+["']/i.test(content)) hasLangAttr = true;
  }
  if (htmlEntryFiles.length === 0) {
    metaNotes.push("No static .html files found; metadata may be managed dynamically by framework APIs.");
  }
  const hasDatabase = [];
  if (allDeps.has("@supabase/supabase-js") || files.some((f) => f.startsWith("supabase/"))) hasDatabase.push("Supabase/PostgreSQL");
  if (allDeps.has("firebase") || allDeps.has("firebase-admin") || has("firebase.json")) hasDatabase.push("Firebase");
  if (allDeps.has("prisma") || has("prisma/schema.prisma")) hasDatabase.push("Prisma");
  if (allDeps.has("drizzle-orm")) hasDatabase.push("Drizzle");
  if (allDeps.has("mongoose") || allDeps.has("mongodb")) hasDatabase.push("MongoDB");
  const deploymentConfigs = ["vercel.json", "netlify.toml", "firebase.json", "fly.toml", "Dockerfile", "render.yaml", "wrangler.toml"].filter((c) => has(c));
  const hasRobotsTxt = has("robots.txt") || has("public/robots.txt") || has("app/robots.ts") || has("src/app/robots.ts");
  const hasSitemapXml = has("sitemap.xml") || has("public/sitemap.xml") || has("app/sitemap.ts") || has("src/app/sitemap.ts");
  const seoRecommendations = [];
  if (htmlEntryFiles.length > 0 && !hasTitle) seoRecommendations.push("Add descriptive <title> tag in HTML entry.");
  if (htmlEntryFiles.length > 0 && !hasMetaDescription) seoRecommendations.push('Add unique <meta name="description"> tag.');
  if (htmlEntryFiles.length > 0 && !hasCanonical) seoRecommendations.push('Add <link rel="canonical"> URL.');
  if (htmlEntryFiles.length > 0 && !hasOpenGraph) seoRecommendations.push("Add Open Graph (og:title, og:description, og:image) tags.");
  if (htmlEntryFiles.length > 0 && !hasStructuredData) seoRecommendations.push("Add valid Schema.org JSON-LD structured data.");
  if (!hasRobotsTxt) seoRecommendations.push("Add robots.txt pointing to sitemap.xml.");
  if (!hasSitemapXml) seoRecommendations.push("Add XML sitemap generation listing canonical routes.");
  if (renderingStrategy === "CSR") seoRecommendations.push("Consider prerendering or SSR for key SEO landing pages so non-JS crawlers receive full content.");
  return {
    primaryFramework,
    detectedFrameworks: detectedFrameworks.length > 0 ? detectedFrameworks : ["Static/Custom"],
    languages: Array.from(langCounts.entries()).map(([language, fileCount]) => ({ language, fileCount })).sort((a, b) => b.fileCount - a.fileCount),
    renderingStrategy,
    renderingNotes,
    routingType: hasAppRouter ? "Next.js App Router" : hasPagesRouter ? "Next.js Pages Router" : allDeps.has("react-router-dom") || allDeps.has("react-router") ? "React Router (CSR)" : allDeps.has("vue-router") ? "Vue Router (CSR)" : "File/Static or Custom",
    discoveredRoutes: Array.from(discoveredRoutes).slice(0, 60),
    hasPackageJson,
    hasTypeScript: has("tsconfig.json") || files.some((f) => f.endsWith(".ts") || f.endsWith(".tsx")),
    hasBackend: has("server.ts") || has("server.js") || files.some(
      (f) => f.startsWith("servers/supabase/functions/") || f.startsWith("supabase/functions/") || f.startsWith("api/")
    ),
    hasDatabase,
    hasAuth: allDeps.has("next-auth") || allDeps.has("@supabase/auth-helpers-nextjs") || allDeps.has("@clerk/nextjs") || files.some((f) => /auth/i.test(f)),
    hasFirebaseConfig: has("firebase.json") || has(".firebaserc"),
    hasSupabaseConfig: has("servers/supabase/config.jsonc") || has("supabase/config.toml") || files.some((f) => f.startsWith("servers/supabase/") || f.startsWith("supabase/")),
    hasRobotsTxt,
    hasSitemapXml,
    deploymentConfigs,
    dependencies: deps.slice(0, 60),
    devDependencies: devDeps.slice(0, 40),
    metadataImplementation: {
      htmlEntryFiles,
      hasTitle,
      hasMetaDescription,
      hasCanonical,
      hasOpenGraph,
      hasStructuredData,
      hasViewport,
      hasLangAttr,
      notes: metaNotes
    },
    imageAssetCount,
    seoRecommendations,
    totalIndexedFiles: files.length,
    truncated
  };
}
async function clonePublicGitHubRepo(params) {
  pruneExpiredClones();
  const urlCheck = validatePublicGitHubCloneUrl(params.repoUrl);
  if (!urlCheck.ok) {
    throw new Error(urlCheck.error);
  }
  const branchCheck = validateBranchName(params.branch);
  if (!branchCheck.ok) {
    throw new Error(branchCheck.error);
  }
  const cloneId = `clone_${crypto7.randomBytes(6).toString("hex")}`;
  const containerDir = path5.join(CLONE_BASE_DIR, cloneId);
  const workDir = path5.join(containerDir, "work");
  const originalBackupDir = path5.join(containerDir, "original");
  await fs5.mkdir(containerDir, { recursive: true });
  const args = ["clone", "--depth", "1", "--single-branch"];
  if (branchCheck.branch) {
    args.push("--branch", branchCheck.branch);
  }
  args.push("--", urlCheck.normalizedUrl, workDir);
  try {
    await execFileAsync("git", args, {
      timeout: 45e3,
      maxBuffer: 2 * 1024 * 1024,
      env: {
        PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
        HOME: containerDir,
        GIT_TERMINAL_PROMPT: "0"
      }
    });
  } catch (err) {
    await fs5.rm(containerDir, { recursive: true, force: true }).catch(() => {
    });
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new Error(`Git clone failed for ${urlCheck.owner}/${urlCheck.repo}: ${redactSecretsInText(rawMsg)}`);
  }
  let branch = branchCheck.branch || "main";
  let commitSha = "";
  try {
    const bOut = await execFileAsync("git", ["-C", workDir, "rev-parse", "--abbrev-ref", "HEAD"], { timeout: 5e3 });
    branch = bOut.stdout.trim() || branch;
    const cOut = await execFileAsync("git", ["-C", workDir, "rev-parse", "--short", "HEAD"], { timeout: 5e3 });
    commitSha = cOut.stdout.trim();
  } catch {
  }
  await fs5.cp(workDir, originalBackupDir, {
    recursive: true,
    filter: (src) => !src.includes(`${path5.sep}.git`)
  });
  const { files, truncated } = await indexDirectory(workDir);
  const architecture = await analyzeCodebaseArchitecture(workDir, files, truncated);
  const record = {
    cloneId,
    ownerId: params.ownerId,
    repoUrl: urlCheck.normalizedUrl,
    repoOwner: urlCheck.owner,
    repoName: urlCheck.repo,
    branch,
    commitSha,
    workDir,
    originalBackupDir,
    clonedAt: (/* @__PURE__ */ new Date()).toISOString(),
    expiresAt: Date.now() + CLONE_TTL_MS,
    files,
    truncated,
    architecture,
    modifications: []
  };
  CLONE_STORE.set(cloneId, record);
  return record;
}
function getClonedRepo(cloneId, ownerId) {
  pruneExpiredClones();
  const rec = CLONE_STORE.get(cloneId);
  if (!rec || rec.ownerId !== ownerId) return null;
  return rec;
}
function listClonedReposForOwner(ownerId) {
  pruneExpiredClones();
  return Array.from(CLONE_STORE.values()).filter((r) => r.ownerId === ownerId).map(({ workDir: _w, originalBackupDir: _o, ...pub }) => pub);
}
function toPublicCloneSummary(rec) {
  return {
    cloneId: rec.cloneId,
    repoUrl: rec.repoUrl,
    repoOwner: rec.repoOwner,
    repoName: rec.repoName,
    branch: rec.branch,
    commitSha: rec.commitSha,
    clonedAt: rec.clonedAt,
    fileCount: rec.files.length,
    truncated: rec.truncated,
    sampleFiles: rec.files.slice(0, 80),
    architecture: rec.architecture,
    modifications: rec.modifications,
    downloadZipUrl: `/api/git/${encodeURIComponent(rec.cloneId)}/export`,
    diffUrl: `/api/git/${encodeURIComponent(rec.cloneId)}/diff`
  };
}
async function readClonedFile(cloneId, ownerId, relPath) {
  const rec = getClonedRepo(cloneId, ownerId);
  if (!rec) return { error: "Cloned repository not found or expired." };
  const clean = sanitizeArchiveEntryPath(relPath);
  if (!clean) return { error: "Invalid file path." };
  if (isSecretFilePath(clean)) return { error: "Secret files are blocked from reading." };
  const content = await readSafeText(rec.workDir, clean);
  if (content === null) return { error: `File not found or exceeds max size: ${clean}` };
  return { path: clean, content: redactSecretsInText(content), sizeBytes: Buffer.byteLength(content, "utf8") };
}
async function writeClonedFile(cloneId, ownerId, relPath, content, summary = "Modified via Hyper Copilot") {
  const rec = getClonedRepo(cloneId, ownerId);
  if (!rec) return { ok: false, error: "Cloned repository not found or expired." };
  const clean = sanitizeArchiveEntryPath(relPath);
  if (!clean) return { ok: false, error: "Invalid file path." };
  if (isSecretFilePath(clean)) return { ok: false, error: "Refusing to write to a secret/credential file path." };
  const absPath = path5.resolve(rec.workDir, clean);
  if (!absPath.startsWith(path5.resolve(rec.workDir) + path5.sep)) {
    return { ok: false, error: "Path escapes cloned repository workspace." };
  }
  let existed = false;
  try {
    await fs5.access(absPath);
    existed = true;
  } catch {
    existed = false;
  }
  await fs5.mkdir(path5.dirname(absPath), { recursive: true });
  await fs5.writeFile(absPath, content, "utf8");
  if (!rec.files.includes(clean)) {
    rec.files.push(clean);
    rec.files.sort();
  }
  const action = existed ? "modify" : "create";
  rec.modifications.push({
    path: clean,
    action,
    timestamp: (/* @__PURE__ */ new Date()).toISOString(),
    summary
  });
  return { ok: true, path: clean, action };
}
async function deleteClonedFile(cloneId, ownerId, relPath, summary = "Deleted with authorization") {
  const rec = getClonedRepo(cloneId, ownerId);
  if (!rec) return { ok: false, error: "Cloned repository not found or expired." };
  const clean = sanitizeArchiveEntryPath(relPath);
  if (!clean || isSecretFilePath(clean)) return { ok: false, error: "Invalid or protected file path." };
  const absPath = path5.resolve(rec.workDir, clean);
  if (!absPath.startsWith(path5.resolve(rec.workDir) + path5.sep)) {
    return { ok: false, error: "Path escapes cloned repository workspace." };
  }
  try {
    await fs5.unlink(absPath);
  } catch {
    return { ok: false, error: `File not found: ${clean}` };
  }
  rec.files = rec.files.filter((f) => f !== clean);
  rec.modifications.push({
    path: clean,
    action: "delete",
    timestamp: (/* @__PURE__ */ new Date()).toISOString(),
    summary
  });
  return { ok: true, path: clean };
}
async function restoreClonedRepoToOriginal(cloneId, ownerId) {
  const rec = getClonedRepo(cloneId, ownerId);
  if (!rec) return { ok: false, error: "Cloned repository not found or expired." };
  try {
    await execFileAsync("git", ["-C", rec.workDir, "checkout", "--", "."], { timeout: 1e4 });
    await execFileAsync("git", ["-C", rec.workDir, "clean", "-fd"], { timeout: 1e4 });
    const indexed = await indexDirectory(rec.workDir);
    rec.files = indexed.files;
    rec.truncated = indexed.truncated;
    rec.modifications = [];
    return { ok: true, fileCount: rec.files.length };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Rollback failed." };
  }
}
async function getClonedRepoGitDiff(cloneId, ownerId) {
  const rec = getClonedRepo(cloneId, ownerId);
  if (!rec) return { ok: false, error: "Cloned repository not found or expired." };
  try {
    const statusOut = await execFileAsync("git", ["-C", rec.workDir, "status", "--short"], { timeout: 1e4 });
    const diffOut = await execFileAsync("git", ["-C", rec.workDir, "diff"], {
      timeout: 1e4,
      maxBuffer: 2 * 1024 * 1024
    });
    const statusLines = statusOut.stdout.trim().split("\n").filter(Boolean);
    return {
      ok: true,
      status: statusOut.stdout.trim(),
      diff: redactSecretsInText(diffOut.stdout).slice(0, 6e4),
      filesChanged: statusLines.length
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Failed to compute git diff." };
  }
}
async function exportClonedRepoToZip(cloneId, ownerId, options) {
  const rec = getClonedRepo(cloneId, ownerId);
  if (!rec) return { ok: false, error: "Cloned repository not found or expired." };
  const zip = new JSZip4();
  const excludedSecrets = [];
  let includedCount = 0;
  async function addFolder(currentRel = "") {
    const dir = path5.join(rec.workDir, currentRel);
    const entries = await fs5.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const rel = currentRel ? `${currentRel}/${entry.name}` : entry.name;
      if (isSecretFilePath(rel)) {
        excludedSecrets.push(rel);
        continue;
      }
      if (entry.isDirectory()) {
        await addFolder(rel);
      } else if (entry.isFile()) {
        const buf = await fs5.readFile(path5.join(rec.workDir, rel));
        zip.file(rel, buf);
        includedCount += 1;
      }
    }
  }
  await addFolder();
  if (options?.includeChangeSummary !== false && rec.modifications.length > 0) {
    const diffRes = await getClonedRepoGitDiff(cloneId, ownerId);
    const summaryMd = [
      `# Hyper Copilot \u2014 Change Summary`,
      ``,
      `- **Repository:** ${rec.repoOwner}/${rec.repoName}`,
      `- **Branch:** ${rec.branch} (${rec.commitSha || "HEAD"})`,
      `- **Exported:** ${(/* @__PURE__ */ new Date()).toISOString()}`,
      `- **Modifications:** ${rec.modifications.length}`,
      `- **Excluded secret-like files:** ${excludedSecrets.length}`,
      ``,
      `## Modified Files`,
      ...rec.modifications.map((m) => `- \`${m.action.toUpperCase()}\` \`${m.path}\` \u2014 ${m.summary} (${m.timestamp})`),
      ``,
      ...diffRes.ok && diffRes.diff ? ["## Unified Diff", "```diff", diffRes.diff.slice(0, 2e4), "```"] : []
    ].join("\n");
    zip.file("HYPER_COPILOT_CHANGES.md", summaryMd);
  }
  const buffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  const safeName = `${rec.repoName.replace(/[^a-zA-Z0-9._-]/g, "_")}-optimized.zip`;
  return { ok: true, filename: safeName, buffer, excludedSecrets, includedCount };
}
async function deleteClonedRepo(cloneId, ownerId) {
  const rec = getClonedRepo(cloneId, ownerId);
  if (!rec) return false;
  CLONE_STORE.delete(cloneId);
  await fs5.rm(path5.dirname(rec.workDir), { recursive: true, force: true }).catch(() => {
  });
  return true;
}

// server/seoImplementer.ts
import * as cheerio3 from "cheerio";

// server/seoIntelligence.ts
import * as cheerio2 from "cheerio";
var REQUIRED_SCHEMA_PROPS = {
  Organization: ["name", "url"],
  WebSite: ["name", "url"],
  WebPage: ["name", "url"],
  Article: ["headline", "author", "datePublished"],
  BlogPosting: ["headline", "author", "datePublished"],
  Product: ["name", "offers"],
  BreadcrumbList: ["itemListElement"],
  LocalBusiness: ["name", "address"],
  Service: ["name", "provider"],
  FAQPage: ["mainEntity"]
};
function validateStructuredDataFromHtml(html, url) {
  const $ = cheerio2.load(html);
  const findings = [];
  const typeCounts = /* @__PURE__ */ new Map();
  let jsonLdBlocks = 0;
  $('script[type="application/ld+json"]').each((_i, el) => {
    jsonLdBlocks += 1;
    const raw = $(el).contents().text().trim();
    if (!raw) {
      findings.push({
        format: "json-ld",
        type: "Unknown",
        valid: false,
        missingRequiredProps: [],
        errors: ['Empty <script type="application/ld+json"> block.'],
        warnings: []
      });
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      findings.push({
        format: "json-ld",
        type: "InvalidJSON",
        valid: false,
        missingRequiredProps: [],
        errors: [err instanceof Error ? err.message : "Malformed JSON-LD syntax."],
        warnings: [],
        rawPreview: raw.slice(0, 200)
      });
      return;
    }
    const extractNodes = (obj) => {
      if (Array.isArray(obj)) {
        return obj.flatMap(extractNodes);
      }
      if (obj && typeof obj === "object") {
        const rec = obj;
        if (Array.isArray(rec["@graph"])) {
          return rec["@graph"].flatMap(extractNodes);
        }
        return [rec];
      }
      return [];
    };
    const bodyTextLower = $("body").text().toLowerCase();
    for (const node of extractNodes(parsed)) {
      const rawType = node["@type"];
      const types = Array.isArray(rawType) ? rawType.map(String) : rawType ? [String(rawType)] : ["Unspecified"];
      for (const t of types) {
        typeCounts.set(t, (typeCounts.get(t) ?? 0) + 1);
        const required = REQUIRED_SCHEMA_PROPS[t] || [];
        const missing = required.filter((prop) => {
          const v = node[prop];
          if (v === void 0 || v === null) return true;
          if (typeof v === "string" && v.trim() === "") return true;
          if (Array.isArray(v) && v.length === 0) return true;
          return false;
        });
        const errors = [];
        const warnings = [];
        if (rawType === void 0) {
          errors.push("Missing @type property.");
        }
        if (missing.length > 0) {
          errors.push(`Missing recommended/required properties for ${t}: ${missing.join(", ")}.`);
        }
        if (typeof node.name === "string" && node.name.trim().length > 2) {
          if (bodyTextLower.length > 80 && !bodyTextLower.includes(node.name.trim().toLowerCase().slice(0, 24))) {
            warnings.push(`Schema "name" ("${node.name.slice(0, 60)}") was not clearly matched in visible body text \u2014 verify it matches visible content.`);
          }
        }
        if (t === "FAQPage" && Array.isArray(node.mainEntity) && node.mainEntity.length > 0) {
          const invalidQ = node.mainEntity.filter((q) => !q || typeof q !== "object" || !q.acceptedAnswer);
          if (invalidQ.length > 0) {
            errors.push(`${invalidQ.length} FAQPage question(s) missing acceptedAnswer.`);
          }
        }
        findings.push({
          format: "json-ld",
          type: t,
          valid: errors.length === 0,
          missingRequiredProps: missing,
          errors,
          warnings
        });
      }
    }
  });
  let microdataItems = 0;
  $("[itemscope][itemtype]").each((_i, el) => {
    microdataItems += 1;
    const itemtype = ($(el).attr("itemtype") || "").trim();
    const typeName = itemtype.split("/").pop() || itemtype || "MicrodataItem";
    typeCounts.set(typeName, (typeCounts.get(typeName) ?? 0) + 1);
    const propsCount = $(el).find("[itemprop]").length;
    findings.push({
      format: "microdata",
      type: typeName,
      valid: propsCount > 0,
      missingRequiredProps: propsCount === 0 ? ["itemprop children"] : [],
      errors: propsCount === 0 ? ["Microdata itemscope has no itemprop attributes inside."] : [],
      warnings: []
    });
  });
  let rdfaItems = 0;
  $("[typeof]").each((_i, el) => {
    const t = ($(el).attr("typeof") || "").trim();
    if (!t) return;
    rdfaItems += 1;
    typeCounts.set(t, (typeCounts.get(t) ?? 0) + 1);
    findings.push({
      format: "rdfa",
      type: t,
      valid: true,
      missingRequiredProps: [],
      errors: [],
      warnings: ["RDFa detected; JSON-LD is generally easier to maintain and validate."]
    });
  });
  const duplicateTypes = Array.from(typeCounts.entries()).filter(([, count]) => count > 1).map(([type]) => type);
  return {
    url,
    checkedAt: (/* @__PURE__ */ new Date()).toISOString(),
    jsonLdBlocks,
    microdataItems,
    rdfaItems,
    detectedTypes: Array.from(typeCounts.keys()),
    duplicateTypes,
    findings,
    valid: findings.length > 0 && findings.every((f) => f.valid)
  };
}
var STOPWORDS = /* @__PURE__ */ new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "your",
  "you",
  "are",
  "our",
  "can",
  "will",
  "all",
  "has",
  "have",
  "more",
  "not",
  "but",
  "about",
  "into",
  "out",
  "how",
  "what",
  "when",
  "where",
  "why",
  "who",
  "was",
  "were",
  "been",
  "being",
  "they",
  "their",
  "them",
  "also",
  "than",
  "then",
  "there",
  "here",
  "just",
  "like",
  "use",
  "using",
  "get",
  "new",
  "one",
  "two",
  "page",
  "home",
  "click",
  "read",
  "learn",
  "menu",
  "skip",
  "content",
  "https",
  "http",
  "www",
  "com",
  "org",
  "net"
]);
function classifySearchIntent(term) {
  const lower = term.toLowerCase();
  if (/\b(buy|price|pricing|cost|order|shop|deal|discount|trial|signup|sign up|subscribe|download|free trial|hire|book|quote)\b/.test(lower)) {
    return "transactional";
  }
  if (/\b(best|top|compare|vs|versus|review|reviews|alternative|alternatives|software|platform|tool|tools|service|services|agency)\b/.test(lower)) {
    return "commercial";
  }
  if (/\b(login|sign in|portal|dashboard|contact|docs|documentation|support|status|careers|about)\b/.test(lower)) {
    return "navigational";
  }
  return "informational";
}
function tokenizePhrase(text) {
  return text.toLowerCase().replace(/[^a-z0-9\s-]/g, " ").split(/\s+/).filter((w) => w.length >= 3 && !STOPWORDS.has(w) && !/^\d+$/.test(w));
}
function buildKeywordIntelligence(pages, targetUrl) {
  const termCounts = /* @__PURE__ */ new Map();
  const termUrls = /* @__PURE__ */ new Map();
  const titleHeadTerms = /* @__PURE__ */ new Map();
  for (const page of pages) {
    if (page.error || page.statusCode >= 400) continue;
    const keySources = [
      page.title,
      page.metaDescription,
      ...page.h1,
      ...page.headingOutline.slice(0, 12).map((h) => h.text)
    ].join(" ");
    const tokens = tokenizePhrase(keySources);
    const seenOnPage = /* @__PURE__ */ new Set();
    for (let i = 0; i < tokens.length; i += 1) {
      const uni = tokens[i];
      termCounts.set(uni, (termCounts.get(uni) ?? 0) + 1);
      if (!termUrls.has(uni)) termUrls.set(uni, /* @__PURE__ */ new Set());
      termUrls.get(uni).add(page.finalUrl);
      seenOnPage.add(uni);
      if (i + 1 < tokens.length) {
        const bi = `${tokens[i]} ${tokens[i + 1]}`;
        termCounts.set(bi, (termCounts.get(bi) ?? 0) + 1);
        if (!termUrls.has(bi)) termUrls.set(bi, /* @__PURE__ */ new Set());
        termUrls.get(bi).add(page.finalUrl);
      }
    }
    const headTokens = tokenizePhrase(`${page.title} ${page.h1.join(" ")}`);
    for (let i = 0; i + 1 < headTokens.length; i += 1) {
      const headBi = `${headTokens[i]} ${headTokens[i + 1]}`;
      if (!titleHeadTerms.has(headBi)) titleHeadTerms.set(headBi, /* @__PURE__ */ new Set());
      titleHeadTerms.get(headBi).add(page.finalUrl);
    }
  }
  const sortedTerms = Array.from(termCounts.entries()).filter(([, count]) => count >= 2 || termCounts.size < 20).sort((a, b) => b[1] - a[1] || b[0].split(" ").length - a[0].split(" ").length).slice(0, 50);
  const keywords = sortedTerms.map(([keyword, occurrences]) => {
    const clusterRoot = keyword.split(" ")[0];
    return {
      keyword,
      cluster: clusterRoot,
      intent: classifySearchIntent(keyword),
      occurrences,
      mappedUrls: Array.from(termUrls.get(keyword) ?? []).slice(0, 10),
      monthlySearchVolume: null,
      cpc: null,
      keywordDifficulty: null,
      searchPosition: null,
      dataSource: "extracted-from-crawled-content"
    };
  });
  const clusterMap = /* @__PURE__ */ new Map();
  for (const kw of keywords) {
    clusterMap.set(kw.cluster, [...clusterMap.get(kw.cluster) ?? [], kw]);
  }
  const clusters = Array.from(clusterMap.entries()).map(([cluster, entries]) => ({
    cluster,
    keywordCount: entries.length,
    primaryIntent: entries[0].intent,
    topTerms: entries.slice(0, 5).map((e) => e.keyword)
  })).sort((a, b) => b.keywordCount - a.keywordCount).slice(0, 15);
  const cannibalizationRisks = [];
  for (const [term, urlSet] of titleHeadTerms.entries()) {
    if (urlSet.size > 1) {
      const competingUrls = Array.from(urlSet).slice(0, 6);
      cannibalizationRisks.push({
        term,
        intent: classifySearchIntent(term),
        competingUrls,
        reason: `${competingUrls.length} crawled pages repeat "${term}" in their primary <title>/<h1>.`,
        recommendedAction: "Consolidate overlapping intent into one canonical pillar page or differentiate each page title and target angle."
      });
    }
  }
  const questionSeeds = keywords.filter((k) => k.keyword.split(" ").length >= 2).slice(0, 6).map((k) => `What is the best approach to ${k.keyword}?`);
  return {
    targetUrl,
    generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
    pagesAnalyzed: pages.length,
    keywords,
    clusters,
    cannibalizationRisks: cannibalizationRisks.slice(0, 10),
    questionSeeds,
    externalMetricsStatus: "monthlySearchVolume, cpc, keywordDifficulty, and searchPosition are intentionally null \u2014 connect Google Search Console or an external keyword data provider for verified search metrics."
  };
}
function summarizeSite(url, pages) {
  const valid = pages.filter((p) => !p.error && p.statusCode < 400);
  const count = Math.max(1, valid.length);
  const kw = buildKeywordIntelligence(valid, url);
  const schemaSet = /* @__PURE__ */ new Set();
  for (const p of valid) {
    for (const s of p.structuredDataTypes) schemaSet.add(s);
  }
  return {
    url,
    pagesCrawled: valid.length,
    avgWordCount: Math.round(valid.reduce((s, p) => s + p.wordCount, 0) / count),
    avgResponseTimeMs: Math.round(valid.reduce((s, p) => s + p.responseTimeMs, 0) / count),
    schemaTypes: Array.from(schemaSet),
    hasMetaDescriptions: valid.filter((p) => p.metaDescriptionLength > 0).length,
    hasCanonical: valid.filter((p) => Boolean(p.canonical)).length,
    missingAltImages: valid.reduce((s, p) => s + p.images.filter((i) => !i.hasAlt).length, 0),
    internalLinksCount: valid.reduce((s, p) => s + p.internalLinks.length, 0),
    topKeywords: kw.keywords.slice(0, 25).map((k) => k.keyword)
  };
}
function compareTargetAgainstCompetitors(params) {
  const target = summarizeSite(params.targetUrl, params.targetPages);
  const compSnaps = params.competitors.map((c) => summarizeSite(c.url, c.pages));
  const targetKwSet = new Set(target.topKeywords);
  const gapMap = /* @__PURE__ */ new Map();
  const targetSchemaSet = new Set(target.schemaTypes);
  const schemaGaps = /* @__PURE__ */ new Set();
  const technicalAdvantages = [];
  const technicalGaps = [];
  for (const comp of compSnaps) {
    for (const kw of comp.topKeywords) {
      if (!targetKwSet.has(kw)) {
        gapMap.set(kw, [...gapMap.get(kw) ?? [], comp.url]);
      }
    }
    for (const st of comp.schemaTypes) {
      if (!targetSchemaSet.has(st)) schemaGaps.add(st);
    }
    if (target.avgWordCount < comp.avgWordCount * 0.75 && comp.avgWordCount > 200) {
      technicalGaps.push(`Average content depth (${target.avgWordCount} words) is below ${comp.url} (${comp.avgWordCount} words).`);
    } else if (target.avgWordCount > comp.avgWordCount * 1.25 && target.avgWordCount > 200) {
      technicalAdvantages.push(`Stronger average content depth (${target.avgWordCount} words) than ${comp.url} (${comp.avgWordCount} words).`);
    }
    if (target.avgResponseTimeMs > comp.avgResponseTimeMs + 300) {
      technicalGaps.push(`Slower average HTML response (${target.avgResponseTimeMs}ms) than ${comp.url} (${comp.avgResponseTimeMs}ms).`);
    } else if (target.avgResponseTimeMs + 300 < comp.avgResponseTimeMs) {
      technicalAdvantages.push(`Faster average HTML response (${target.avgResponseTimeMs}ms) than ${comp.url} (${comp.avgResponseTimeMs}ms).`);
    }
  }
  const keywordGaps = Array.from(gapMap.entries()).sort((a, b) => b[1].length - a[1].length).slice(0, 25).map(([keyword, foundOn]) => ({ keyword, foundOn, missingOnTarget: true }));
  return {
    comparedAt: (/* @__PURE__ */ new Date()).toISOString(),
    target,
    competitors: compSnaps,
    keywordGaps,
    schemaGaps: Array.from(schemaGaps),
    technicalAdvantages,
    technicalGaps,
    dataIntegrityNote: "Comparison is derived strictly from real crawled HTML pages. Restricted SERP positions, backlink totals, and traffic estimates are not fabricated."
  };
}
function buildSeoStrategy(params) {
  const { audit, keywords, competitorGap } = params;
  const backlog = [];
  let seq = 1;
  for (const iss of audit.issues.slice(0, 30)) {
    const priority = iss.severity === "critical" ? "Critical" : iss.severity === "high" ? "High" : iss.severity === "medium" ? "Medium" : "Low";
    backlog.push({
      id: `strat-${seq++}`,
      dimension: iss.category === "indexability" ? "Technical SEO & Indexability" : iss.category === "onpage" ? "On-Page Optimization" : iss.category === "image" ? "Image SEO" : iss.category === "content" ? "Content Strategy" : iss.category === "security" ? "Security Hygiene" : "Technical SEO",
      priority,
      title: iss.title,
      rationale: iss.description,
      affectedUrl: iss.affectedUrl,
      implementationHint: iss.recommendedSolution,
      impact: iss.estimatedImpact,
      confidence: "High",
      complexity: iss.difficulty,
      risk: iss.category === "security" ? "Medium" : "Low",
      effort: iss.difficulty === "Easy" ? "Quick Win" : iss.difficulty === "Moderate" ? "Half Day" : "Multi-Day",
      dependencies: [],
      validationCriteria: `Re-crawl ${iss.affectedUrl} and confirm evidence resolves: "${iss.title}".`
    });
  }
  for (const risk of keywords.cannibalizationRisks.slice(0, 5)) {
    backlog.push({
      id: `strat-${seq++}`,
      dimension: "Keyword & Intent Strategy",
      priority: "Medium",
      title: `Resolve keyword overlap for "${risk.term}"`,
      rationale: risk.reason,
      implementationHint: risk.recommendedAction,
      impact: "Medium",
      confidence: "Medium",
      complexity: "Moderate",
      risk: "Low",
      effort: "Half Day",
      dependencies: ["Content review"],
      validationCriteria: "Each competing URL targets a distinct primary search intent in title and H1."
    });
  }
  if (competitorGap && competitorGap.schemaGaps.length > 0) {
    backlog.push({
      id: `strat-${seq++}`,
      dimension: "Structured Data Strategy",
      priority: "Medium",
      title: `Evaluate competitor Schema.org types: ${competitorGap.schemaGaps.join(", ")}`,
      rationale: "Crawled competitors expose Schema.org entity types not yet found on target pages.",
      implementationHint: "Add truthful JSON-LD only where matching visible content exists on the page.",
      impact: "Medium",
      confidence: "Medium",
      complexity: "Easy",
      risk: "Low",
      effort: "Quick Win",
      dependencies: ["Visible content alignment"],
      validationCriteria: "Re-run deep schema validator and verify zero missing required properties."
    });
  }
  if (competitorGap && competitorGap.keywordGaps.length > 0) {
    backlog.push({
      id: `strat-${seq++}`,
      dimension: "Competitor Gap & Topic Clusters",
      priority: "High",
      title: `Close topical gaps (${competitorGap.keywordGaps.slice(0, 5).map((g) => g.keyword).join(", ")})`,
      rationale: `${competitorGap.keywordGaps.length} prominent terms appear on crawled competitors but are absent from target titles/headings.`,
      implementationHint: "Plan pillar pages or genuine FAQ/guide sections aligned with user intent (no keyword stuffing).",
      impact: "High",
      confidence: "Medium",
      complexity: "Moderate",
      risk: "Low",
      effort: "Multi-Day",
      dependencies: ["Editorial review"],
      validationCriteria: "New/updated pages pass crawl check, metadata check, and internal linking audit."
    });
  }
  const order = { Critical: 0, High: 1, Medium: 2, Low: 3 };
  backlog.sort((a, b) => order[a.priority] - order[b.priority]);
  return {
    targetUrl: audit.url,
    generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
    summary: `Generated ${backlog.length} prioritized SEO engineering actions from ${audit.pagesAnalyzed} crawled page(s) (${audit.counts.critical} Critical, ${audit.counts.high} High).`,
    backlog,
    roadmap: {
      phase1Immediate: backlog.filter((b) => b.priority === "Critical" || b.priority === "High"),
      phase2ShortTerm: backlog.filter((b) => b.priority === "Medium"),
      phase3Ongoing: backlog.filter((b) => b.priority === "Low")
    },
    keywordMapPreview: keywords.keywords.slice(0, 20),
    cannibalizationRisks: keywords.cannibalizationRisks,
    monitoringPlan: [
      "Schedule recurring crawl checks for HTTP status codes, robots.txt, and sitemap.xml availability.",
      "Re-run metadata, canonical, and JSON-LD schema validation after every production deployment.",
      "Connect Google Search Console for real clicks, impressions, CTR, and average position tracking."
    ],
    disclaimer: "No ranking increases or first-page positions are guaranteed. Priorities reflect technical hygiene, crawlability, and observed evidence."
  };
}

// server/seoImplementer.ts
function escapeXml(str) {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
function generateRobotsTxt(canonicalBaseUrl) {
  const origin = new URL(canonicalBaseUrl).origin;
  return `User-agent: *
Allow: /

Sitemap: ${origin}/sitemap.xml
`;
}
function generateSitemapXml(canonicalBaseUrl, routes) {
  const origin = new URL(canonicalBaseUrl).origin;
  const today = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
  const uniqueRoutes = Array.from(new Set(routes.length > 0 ? routes : ["/"]));
  const urls = uniqueRoutes.slice(0, 200).map((r) => {
    const cleanPath = r.startsWith("/") ? r : `/${r}`;
    const loc = `${origin}${cleanPath === "/" ? "/" : cleanPath.replace(/\/+$/, "")}`;
    return `  <url>
    <loc>${escapeXml(loc)}</loc>
    <lastmod>${today}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>${cleanPath === "/" ? "1.0" : "0.8"}</priority>
  </url>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join("\n")}
</urlset>
`;
}
function patchHtmlWithSeoDefaults(params) {
  const $ = cheerio3.load(params.html);
  const applied = [];
  if (!$("html").attr("lang")) {
    $("html").attr("lang", params.lang || "en");
    applied.push(`Added lang="${params.lang || "en"}" on <html>`);
  }
  let head = $("head");
  if (head.length === 0) {
    $("html").prepend("<head></head>");
    head = $("head");
  }
  if (!$('meta[name="viewport"]').length) {
    head.append('\n  <meta name="viewport" content="width=device-width, initial-scale=1.0" />');
    applied.push("Added responsive viewport meta tag");
  }
  const currentTitle = $("title").first().text().trim();
  if (!currentTitle) {
    if ($("title").length > 0) {
      $("title").first().text(params.siteName);
    } else {
      head.append(`
  <title>${escapeXml(params.siteName)}</title>`);
    }
    applied.push(`Added <title>: ${params.siteName}`);
  }
  if (!$('meta[name="description"]').attr("content")?.trim()) {
    head.append(`
  <meta name="description" content="${escapeXml(params.description)}" />`);
    applied.push('Added <meta name="description">');
  }
  if (!$('link[rel="canonical"]').attr("href")?.trim()) {
    head.append(`
  <link rel="canonical" href="${escapeXml(params.canonicalUrl)}" />`);
    applied.push(`Added canonical link: ${params.canonicalUrl}`);
  }
  if (!$('meta[property="og:title"]').attr("content")?.trim()) {
    head.append(`
  <meta property="og:title" content="${escapeXml(currentTitle || params.siteName)}" />`);
    head.append(`
  <meta property="og:description" content="${escapeXml(params.description)}" />`);
    head.append(`
  <meta property="og:type" content="website" />`);
    head.append(`
  <meta property="og:url" content="${escapeXml(params.canonicalUrl)}" />`);
    applied.push("Added Open Graph metadata");
  }
  if (!$('meta[name="twitter:card"]').attr("content")?.trim()) {
    head.append('\n  <meta name="twitter:card" content="summary_large_image" />');
    head.append(`
  <meta name="twitter:title" content="${escapeXml(currentTitle || params.siteName)}" />`);
    head.append(`
  <meta name="twitter:description" content="${escapeXml(params.description)}" />`);
    applied.push("Added Twitter Card metadata");
  }
  if (params.includeSchema !== false && !$('script[type="application/ld+json"]').length) {
    const schema = {
      "@context": "https://schema.org",
      "@type": "WebSite",
      name: params.siteName,
      url: new URL(params.canonicalUrl).origin,
      description: params.description
    };
    head.append(`
  <script type="application/ld+json">${JSON.stringify(schema)}</script>`);
    applied.push("Added Schema.org WebSite JSON-LD");
  }
  return {
    updatedHtml: $.html(),
    applied
  };
}
async function applyAutonomousSeoFixes(params) {
  const canonicalParsed = new URL(params.canonicalUrl);
  const htmlPath = params.htmlPath || "index.html";
  const filesModified = [];
  const changes = [];
  const readFn = async (p) => params.target === "clone" ? readClonedFile(params.targetId, params.ownerId, p) : readWorkspaceFile(params.ownerId, params.targetId, p);
  const writeFn = async (p, content, summary) => params.target === "clone" ? writeClonedFile(params.targetId, params.ownerId, p, content, summary) : writeWorkspaceFile(params.ownerId, params.targetId, p, content);
  const htmlRes = await readFn(htmlPath);
  if (!("error" in htmlRes)) {
    const beforePage = extractPageFromHtml({
      html: htmlRes.content,
      url: canonicalParsed.toString(),
      finalUrl: canonicalParsed.toString(),
      statusCode: 200,
      responseTimeMs: 0,
      headers: {}
    });
    const beforeAudit = runSeoAudit([beforePage], canonicalParsed.toString());
    const patched = patchHtmlWithSeoDefaults({
      html: htmlRes.content,
      canonicalUrl: canonicalParsed.toString(),
      siteName: params.siteName,
      description: params.description
    });
    if (patched.applied.length > 0) {
      const writeOut = await writeFn(htmlPath, patched.updatedHtml, `SEO patch: ${patched.applied.join("; ")}`);
      if (writeOut.ok) {
        filesModified.push(htmlPath);
        const afterPage = extractPageFromHtml({
          html: patched.updatedHtml,
          url: canonicalParsed.toString(),
          finalUrl: canonicalParsed.toString(),
          statusCode: 200,
          responseTimeMs: 0,
          headers: {}
        });
        const afterAudit = runSeoAudit([afterPage], canonicalParsed.toString());
        const schemaCheck = validateStructuredDataFromHtml(patched.updatedHtml, canonicalParsed.toString());
        const improved = afterAudit.scores.onPage >= beforeAudit.scores.onPage && schemaCheck.valid;
        changes.push({
          issue: "Incomplete HTML head metadata / structured data",
          correction: patched.applied.join("; "),
          affectedFiles: [htmlPath],
          validationMethod: "Re-parsed HTML with extractPageFromHtml + runSeoAudit + validateStructuredDataFromHtml",
          beforeResult: `On-Page ${beforeAudit.scores.onPage}/100, Title=${Boolean(beforePage.title)}, Desc=${Boolean(beforePage.metaDescription)}, Canonical=${Boolean(beforePage.canonical)}, Schema=${beforePage.structuredDataCount}`,
          afterResult: `On-Page ${afterAudit.scores.onPage}/100, Title=${Boolean(afterPage.title)}, Desc=${Boolean(afterPage.metaDescription)}, Canonical=${Boolean(afterPage.canonical)}, SchemaValid=${schemaCheck.valid}`,
          status: improved ? "verified" : "partially_verified"
        });
      }
    }
  } else {
    changes.push({
      issue: `HTML entry file "${htmlPath}" missing`,
      correction: "Skipped HTML head patching (framework may use SSR metadata API such as Next.js generateMetadata).",
      affectedFiles: [htmlPath],
      validationMethod: "File existence check",
      beforeResult: "Not found",
      afterResult: "Unchanged",
      status: "not_tested"
    });
  }
  if (params.createRobotsAndSitemap !== false) {
    let prefix = "public/";
    if (params.target === "clone") {
      const rec = getClonedRepo(params.targetId, params.ownerId);
      if (rec && !rec.files.some((f) => f.startsWith("public/")) && !rec.architecture.hasPackageJson) {
        prefix = "";
      }
      const routes = params.routes || rec?.architecture.discoveredRoutes || ["/"];
      const robotsContent = generateRobotsTxt(canonicalParsed.toString());
      const sitemapContent = generateSitemapXml(canonicalParsed.toString(), routes);
      const rWrite = await writeFn(`${prefix}robots.txt`, robotsContent, "Generated SEO robots.txt with Sitemap directive");
      const sWrite = await writeFn(`${prefix}sitemap.xml`, sitemapContent, `Generated XML sitemap (${routes.length} routes)`);
      if (rWrite.ok) {
        filesModified.push(`${prefix}robots.txt`);
        changes.push({
          issue: "Missing robots.txt",
          correction: `Created ${prefix}robots.txt pointing to ${canonicalParsed.origin}/sitemap.xml`,
          affectedFiles: [`${prefix}robots.txt`],
          validationMethod: "File write + content verification",
          beforeResult: "Not present",
          afterResult: robotsContent.includes("Sitemap:") ? "Valid robots.txt written" : "Missing sitemap line",
          status: "partially_verified"
        });
      }
      if (sWrite.ok) {
        filesModified.push(`${prefix}sitemap.xml`);
        changes.push({
          issue: "Missing XML sitemap",
          correction: `Created ${prefix}sitemap.xml with ${Math.max(1, routes.length)} canonical route(s)`,
          affectedFiles: [`${prefix}sitemap.xml`],
          validationMethod: "XML structure check (deploy required for live URL verification)",
          beforeResult: "Not present",
          afterResult: sitemapContent.includes("<urlset") ? `Valid XML (${Math.max(1, routes.length)} URLs)` : "Invalid XML",
          status: "external_verification_required"
        });
      }
    } else {
      const robotsContent = generateRobotsTxt(canonicalParsed.toString());
      const sitemapContent = generateSitemapXml(canonicalParsed.toString(), params.routes || ["/"]);
      const rWrite = await writeFn("robots.txt", robotsContent, "Generated SEO robots.txt");
      const sWrite = await writeFn("sitemap.xml", sitemapContent, "Generated XML sitemap");
      if (rWrite.ok) filesModified.push("robots.txt");
      if (sWrite.ok) filesModified.push("sitemap.xml");
      if (rWrite.ok || sWrite.ok) {
        changes.push({
          issue: "Missing robots.txt / sitemap.xml",
          correction: "Created robots.txt and sitemap.xml in workspace",
          affectedFiles: filesModified.slice(-2),
          validationMethod: "File write check (live HTTP verification requires deployment)",
          beforeResult: "Not present",
          afterResult: "Written locally",
          status: "external_verification_required"
        });
      }
    }
  }
  return {
    target: params.target,
    targetId: params.targetId,
    implementedAt: (/* @__PURE__ */ new Date()).toISOString(),
    filesModified,
    changes,
    summary: `Applied ${filesModified.length} file update(s) with ${changes.length} tracked verification item(s). Live HTTP verification is marked external_verification_required until deployed.`
  };
}
function csvCell(v) {
  const s = String(v ?? "");
  if (s.includes(",") || s.includes('"') || s.includes("\n")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}
function exportAuditReport(params) {
  const host = (() => {
    try {
      return new URL(params.audit.url).hostname.replace(/[^a-zA-Z0-9._-]/g, "_");
    } catch {
      return "site";
    }
  })();
  if (params.format === "json") {
    return {
      filename: `seo-audit-${host}.json`,
      mimeType: "application/json; charset=utf-8",
      content: JSON.stringify({ audit: params.audit, strategy: params.strategy ?? null }, null, 2)
    };
  }
  if (params.format === "csv") {
    const header = ["ID", "Severity", "Category", "Title", "AffectedURL", "Evidence", "Recommendation", "Impact", "Difficulty", "Status"].join(",");
    const rows = params.audit.issues.map(
      (i) => [i.id, i.severity, i.category, i.title, i.affectedUrl, i.evidence, i.recommendedSolution, i.estimatedImpact, i.difficulty, i.status].map(csvCell).join(",")
    );
    return {
      filename: `seo-issues-${host}.csv`,
      mimeType: "text/csv; charset=utf-8",
      content: [header, ...rows].join("\n")
    };
  }
  const md = [
    `# Hyper Copilot \u2014 Technical SEO Audit Report`,
    ``,
    `- **Target:** ${params.audit.url}`,
    `- **Audited At:** ${params.audit.auditedAt}`,
    `- **Pages Analyzed:** ${params.audit.pagesAnalyzed}`,
    `- **Heuristic Overall Score:** ${params.audit.scores.overall}/100 *(NOT an official Google score)*`,
    `- **Breakdown:** Technical ${params.audit.scores.technical} \xB7 On-Page ${params.audit.scores.onPage} \xB7 Indexability ${params.audit.scores.indexability} \xB7 Content ${params.audit.scores.content} \xB7 Image ${params.audit.scores.image} \xB7 Security ${params.audit.scores.security}`,
    `- **Issue Counts:** Critical ${params.audit.counts.critical} \xB7 High ${params.audit.counts.high} \xB7 Medium ${params.audit.counts.medium} \xB7 Low ${params.audit.counts.low} \xB7 Info ${params.audit.counts.info}`,
    ``,
    `## Findings`,
    ...params.audit.issues.map(
      (i) => `### [${i.severity.toUpperCase()}] ${i.title}
- **URL:** ${i.affectedUrl}
- **Evidence:** ${i.evidence}
- **Fix:** ${i.recommendedSolution}
`
    ),
    ...params.strategy ? [
      `## Prioritized Strategy Roadmap`,
      `- **Phase 1 (Immediate):** ${params.strategy.roadmap.phase1Immediate.length} item(s)`,
      `- **Phase 2 (Short-Term):** ${params.strategy.roadmap.phase2ShortTerm.length} item(s)`,
      `- **Phase 3 (Ongoing):** ${params.strategy.roadmap.phase3Ongoing.length} item(s)`,
      ``,
      `> ${params.strategy.disclaimer}`
    ] : []
  ].join("\n");
  return {
    filename: `seo-audit-${host}.md`,
    mimeType: "text/markdown; charset=utf-8",
    content: md
  };
}

// server/managementAgents.ts
import crypto8 from "node:crypto";
import fs6 from "node:fs/promises";
import path6 from "node:path";
var SKIP_DIRS2 = /* @__PURE__ */ new Set(["node_modules", ".git", "dist", "build", ".local"]);
async function walkLocalFiles(root, current = "", out = []) {
  if (out.length >= 450) return out;
  let entries;
  try {
    entries = await fs6.readdir(path6.join(root, current), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (SKIP_DIRS2.has(e.name)) continue;
    const rel = current ? `${current}/${e.name}` : e.name;
    if (isSecretFilePath(rel)) continue;
    if (e.isDirectory()) await walkLocalFiles(root, rel, out);
    else if (e.isFile()) out.push(rel.replace(/\\/g, "/"));
  }
  return out;
}
async function resolveFileSource(params) {
  if (params.source === "clone") {
    if (!params.targetId) throw new Error("Provide cloneId for cloned repository inspection.");
    const rec = getClonedRepo(params.targetId, params.ownerId);
    if (!rec) throw new Error("Cloned repository not found or expired.");
    return {
      sourceLabel: `clone:${rec.repoOwner}/${rec.repoName}`,
      listPaths: async () => rec.files,
      readText: async (p) => {
        const res = await readClonedFile(rec.cloneId, params.ownerId, p);
        return "error" in res ? null : res.content;
      }
    };
  }
  if (params.source === "zip-archive") {
    if (!params.targetId) throw new Error("Provide archiveId for ZIP inspection.");
    const arch = getStoredArchive(params.targetId, params.ownerId);
    if (!arch) throw new Error("ZIP archive not found or expired.");
    return {
      sourceLabel: `zip:${arch.name}`,
      listPaths: async () => arch.files.map((f) => f.path),
      readText: async (p) => arch.files.find((f) => f.path.toLowerCase() === p.toLowerCase())?.content ?? null
    };
  }
  if (params.source === "workspace") {
    const pid = params.targetId || "default";
    return {
      sourceLabel: `workspace:${pid}`,
      listPaths: async () => (await listWorkspaceFiles(params.ownerId, pid)).files.map((f) => f.path),
      readText: async (p) => {
        const r = await readWorkspaceFile(params.ownerId, pid, p);
        return "error" in r ? null : r.content;
      }
    };
  }
  const root = process.cwd();
  return {
    sourceLabel: "current-repo",
    listPaths: async () => walkLocalFiles(root),
    readText: async (p) => {
      if (isSecretFilePath(p) || p.includes("..")) return null;
      const full = path6.resolve(root, p);
      if (!full.startsWith(root)) return null;
      try {
        return await fs6.readFile(full, "utf8");
      } catch {
        return null;
      }
    }
  };
}
async function auditFirebaseHostingConfig(params) {
  const src = await resolveFileSource(params);
  const paths = await src.listPaths();
  const pathSet = new Set(paths.map((p) => p.toLowerCase()));
  const hasFirebaseJson = pathSet.has("firebase.json");
  const hasFirebaseRc = pathSet.has(".firebaserc");
  const hasRobotsAndSitemap = (pathSet.has("public/robots.txt") || pathSet.has("robots.txt")) && (pathSet.has("public/sitemap.xml") || pathSet.has("sitemap.xml"));
  const issues = [];
  const recommendations = [];
  let projectId = null;
  let publicDir = null;
  let hasSpaRewrite = false;
  let hasCacheHeaders = false;
  let hasRedirects = false;
  if (hasFirebaseRc) {
    const rawRc = await src.readText(".firebaserc");
    if (rawRc) {
      try {
        const parsed = JSON.parse(rawRc);
        projectId = parsed.projects?.default || null;
      } catch {
        issues.push(".firebaserc contains invalid JSON.");
      }
    }
  } else if (hasFirebaseJson) {
    issues.push("firebase.json exists without .firebaserc default project alias.");
  }
  if (hasFirebaseJson) {
    const rawFb = await src.readText("firebase.json");
    if (rawFb) {
      try {
        const fb = JSON.parse(rawFb);
        if (!fb.hosting) {
          issues.push('firebase.json has no "hosting" configuration block.');
        } else {
          publicDir = fb.hosting.public || null;
          if (!publicDir) issues.push("hosting.public directory is missing.");
          hasSpaRewrite = Boolean(fb.hosting.rewrites?.some((r) => r.destination?.includes("index.html")));
          hasRedirects = Boolean(fb.hosting.redirects && fb.hosting.redirects.length > 0);
          hasCacheHeaders = Boolean(
            fb.hosting.headers?.some((h) => h.headers?.some((kv) => kv.key?.toLowerCase() === "cache-control"))
          );
          if (hasSpaRewrite) {
            recommendations.push("SPA catch-all rewrite returns HTTP 200 for unknown paths \u2014 ensure genuine 404 routes or prerendered pages avoid soft-404 indexing.");
          }
          if (!hasCacheHeaders) {
            issues.push("No Cache-Control headers configured for hashed static assets vs HTML/sitemap.xml.");
            recommendations.push("Set immutable caching for /assets/** and short max-age for HTML, robots.txt, and sitemap.xml.");
          }
          if (!hasRedirects) {
            recommendations.push("Verify www vs apex domain canonical redirect is enforced at DNS or Firebase Hosting custom domain settings.");
          }
        }
      } catch {
        issues.push("firebase.json contains invalid JSON.");
      }
    }
  } else {
    recommendations.push("No firebase.json present. Hyper Copilot uses Supabase as its platform backend; add firebase.json only if deploying a user project to Firebase Hosting.");
  }
  if (!hasRobotsAndSitemap) {
    issues.push("Missing robots.txt or sitemap.xml in public assets directory.");
  }
  const suggestedHostingConfig = {
    hosting: {
      public: publicDir || "dist",
      ignore: ["firebase.json", "**/.*", "**/node_modules/**"],
      headers: [
        {
          source: "**/*.@(js|css|webp|avif|woff2)",
          headers: [{ key: "Cache-Control", value: "public,max-age=31536000,immutable" }]
        },
        {
          source: "/@(robots.txt|sitemap.xml)",
          headers: [{ key: "Cache-Control", value: "public,max-age=3600" }]
        }
      ],
      rewrites: [{ source: "**", destination: "/index.html" }]
    }
  };
  return {
    source: src.sourceLabel,
    checkedAt: (/* @__PURE__ */ new Date()).toISOString(),
    role: "optional-user-hosting-target",
    hasFirebaseJson,
    hasFirebaseRc,
    projectId,
    publicDir,
    hasSpaRewrite,
    hasCacheHeaders,
    hasRedirects,
    hasRobotsAndSitemap,
    issues,
    recommendations,
    suggestedHostingConfig,
    deploymentExecuted: false
  };
}
async function auditSupabaseProjectSource(params) {
  const src = await resolveFileSource(params);
  const paths = await src.listPaths();
  const migrationFiles = paths.filter(
    (p) => (p.startsWith("servers/supabase/migrations/") || p.startsWith("supabase/migrations/")) && p.endsWith(".sql")
  );
  const edgeFunctions = paths.filter(
    (p) => (p.startsWith("servers/supabase/functions/") || p.startsWith("supabase/functions/")) && p.endsWith("/index.ts")
  ).map((p) => {
    const parts = p.split("/");
    return parts[0] === "servers" ? parts[3] : parts[2];
  });
  const tablesSet = /* @__PURE__ */ new Set();
  const rlsSet = /* @__PURE__ */ new Set();
  let policiesCount = 0;
  let indexesCount = 0;
  const seoCols = /* @__PURE__ */ new Set();
  const serviceRoleWarnings = [];
  for (const mig of migrationFiles.slice(0, 30)) {
    const sql = await src.readText(mig);
    if (!sql) continue;
    for (const m of sql.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?([a-zA-Z0-9_"]+)/gi)) {
      tablesSet.add(m[1].replace(/"/g, "").toLowerCase());
    }
    for (const m of sql.matchAll(/ALTER\s+TABLE\s+(?:public\.)?([a-zA-Z0-9_"]+)\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY/gi)) {
      rlsSet.add(m[1].replace(/"/g, "").toLowerCase());
    }
    if (/ENABLE\s+ROW\s+LEVEL\s+SECURITY/i.test(sql)) {
      for (const loop of sql.matchAll(/FOREACH\s+\w+\s+IN\s+ARRAY\s+ARRAY\[([\s\S]*?)\]/gi)) {
        for (const quoted of loop[1].matchAll(/'([a-zA-Z0-9_]+)'/g)) {
          rlsSet.add(quoted[1].toLowerCase());
        }
      }
    }
    policiesCount += (sql.match(/CREATE\s+POLICY\s+/gi) || []).length;
    indexesCount += (sql.match(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+/gi) || []).length;
    for (const col of ["meta_title", "meta_description", "canonical_url", "og_image", "slug", "robots_directive", "structured_data"]) {
      if (new RegExp(`\\b${col}\\b`, "i").test(sql)) seoCols.add(col);
    }
  }
  const clientFiles = paths.filter((p) => p.startsWith("src/") && /\.(ts|tsx|js|jsx)$/i.test(p)).slice(0, 120);
  for (const cf of clientFiles) {
    const code = await src.readText(cf);
    if (!code) continue;
    if (/SERVICE_ROLE_KEY|service_role/i.test(code)) {
      serviceRoleWarnings.push(`${cf} references service_role \u2014 never expose Supabase service-role keys in browser code.`);
    }
  }
  const tablesDetected = Array.from(tablesSet);
  const tablesWithRls = tablesDetected.filter((t) => rlsSet.has(t));
  const tablesMissingRls = tablesDetected.filter((t) => !rlsSet.has(t));
  const recommendations = [];
  if (tablesMissingRls.length > 0) {
    recommendations.push(`Review Row Level Security (RLS) for: ${tablesMissingRls.join(", ")}.`);
  }
  if (serviceRoleWarnings.length > 0) {
    recommendations.push("Move any service-role operations strictly to server-side Supabase Edge Functions.");
  }
  if (seoCols.size === 0 && tablesDetected.length > 0) {
    recommendations.push("For dynamic CMS/SEO pages stored in Supabase, add slug, meta_title, meta_description, canonical_url, and structured_data columns.");
  }
  if (migrationFiles.length === 0) {
    recommendations.push("No supabase/migrations/*.sql files found \u2014 use versioned SQL migrations for schema changes.");
  }
  return {
    source: src.sourceLabel,
    checkedAt: (/* @__PURE__ */ new Date()).toISOString(),
    migrationFiles,
    edgeFunctions: Array.from(new Set(edgeFunctions)),
    tablesDetected,
    tablesWithRls,
    tablesMissingRls,
    policiesCount,
    indexesCount,
    seoMetadataColumnsFound: Array.from(seoCols),
    serviceRoleWarnings,
    recommendations
  };
}
function classifyEnvVar(name) {
  if (/^VITE_/.test(name) || /^NEXT_PUBLIC_/.test(name)) return "frontend-public";
  if (/GEMINI|GOOGLE_AI/.test(name)) return "gemini";
  if (/GITHUB/.test(name)) return "github";
  if (/SUPABASE/.test(name)) return "supabase";
  if (/FIREBASE/.test(name)) return "firebase";
  if (/SECRET|PRIVATE|KEY|TOKEN|PASSWORD|DATABASE_URL/.test(name)) return "backend-private";
  return "other";
}
var LEAK_RULES = [
  { type: "GitHub PAT", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { type: "Supabase PAT", re: /\bsbp_[A-Za-z0-9]{20,}\b/ },
  { type: "Google API Key", re: /\bAIza[0-9A-Za-z\-_]{30,}\b/ },
  { type: "OpenAI/Secret Key", re: /\bsk-[A-Za-z0-9\-_]{24,}\b/ },
  { type: "Private Key Block", re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ }
];
async function auditEnvironmentAndSecrets(params) {
  const src = await resolveFileSource(params);
  const paths = await src.listPaths();
  const hasEnvExample = paths.some((p) => p.toLowerCase() === ".env.example");
  const envExampleSet = /* @__PURE__ */ new Set();
  if (hasEnvExample) {
    const raw = await src.readText(".env.example");
    if (raw) {
      for (const line of raw.split(/\r?\n/)) {
        const m = /^\s*([A-Z][A-Z0-9_]{1,80})\s*=/.exec(line);
        if (m) envExampleSet.add(m[1]);
      }
    }
  }
  const refMap = /* @__PURE__ */ new Map();
  const potentialSecretLeaks = [];
  const scanPaths = paths.filter((p) => /\.(ts|tsx|js|jsx|mjs|cjs|py|php|json|yml|yaml|toml|md)$/i.test(p)).filter((p) => !p.endsWith(".test.ts") && !p.endsWith("package-lock.json")).slice(0, 220);
  for (const rel of scanPaths) {
    const content = await src.readText(rel);
    if (!content) continue;
    for (const re of [
      /process\.env\.([A-Z][A-Z0-9_]{1,63})/g,
      /import\.meta\.env\.([A-Z][A-Z0-9_]{1,63})/g,
      /Deno\.env\.get\(\s*['"]([A-Z][A-Z0-9_]{1,63})['"]\s*\)/g
    ]) {
      for (const m of content.matchAll(re)) {
        const varName = m[1];
        if (!refMap.has(varName)) refMap.set(varName, /* @__PURE__ */ new Set());
        refMap.get(varName).add(rel);
      }
    }
    const lines = content.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx];
      for (const rule of LEAK_RULES) {
        if (rule.re.test(line)) {
          potentialSecretLeaks.push({
            file: rel,
            line: idx + 1,
            patternType: rule.type,
            note: "Potential hardcoded credential pattern detected (value intentionally withheld)."
          });
          break;
        }
      }
    }
  }
  const allVarNames = Array.from(/* @__PURE__ */ new Set([...refMap.keys(), ...envExampleSet])).sort();
  const variables = allVarNames.map((name) => ({
    name,
    category: classifyEnvVar(name),
    referencedIn: Array.from(refMap.get(name) ?? []).slice(0, 8),
    inEnvExample: envExampleSet.has(name),
    presentInServerEnv: Boolean(process.env[name])
  }));
  const missingFromEnvExample = variables.filter((v) => !v.inEnvExample && v.referencedIn.length > 0 && v.name !== "NODE_ENV" && v.name !== "PATH" && v.name !== "HOME").map((v) => v.name);
  const generatedEnvExampleTemplate = variables.map((v) => `${v.name}=`).join("\n");
  return {
    source: src.sourceLabel,
    checkedAt: (/* @__PURE__ */ new Date()).toISOString(),
    hasEnvExample,
    variables,
    missingFromEnvExample,
    potentialSecretLeaks: potentialSecretLeaks.slice(0, 40),
    generatedEnvExampleTemplate,
    securityNotice: "No secret values were read, printed, or stored. Only variable names, presence booleans, and pattern locations are reported."
  };
}
var WORK_ITEMS = /* @__PURE__ */ new Map();
function listProjectWorkItems(ownerId, projectId) {
  return [...WORK_ITEMS.get(`${ownerId}:${projectId}`) ?? []];
}
var CRAWL_HISTORY = /* @__PURE__ */ new Map();
function recordCrawlSnapshot(ownerId, audit) {
  const key = `${ownerId}:${audit.url.toLowerCase()}`;
  const list = CRAWL_HISTORY.get(key) ?? [];
  const snap = {
    id: `snap_${crypto8.randomBytes(4).toString("hex")}`,
    url: audit.url,
    recordedAt: audit.auditedAt,
    overallScore: audit.scores.overall,
    pagesCrawled: audit.pagesAnalyzed,
    issueCount: audit.issues.length,
    criticalCount: audit.counts.critical,
    highCount: audit.counts.high
  };
  list.push(snap);
  CRAWL_HISTORY.set(key, list.slice(-20));
  return snap;
}
function compareLatestCrawlSnapshots(ownerId, url) {
  const list = CRAWL_HISTORY.get(`${ownerId}:${url.toLowerCase()}`) ?? [];
  if (list.length < 2) {
    return {
      url,
      snapshotsCount: list.length,
      latest: list[list.length - 1] ?? null,
      previous: null,
      delta: null,
      note: "Run at least two real crawls on this URL to compute a before/after monitoring delta."
    };
  }
  const latest = list[list.length - 1];
  const previous = list[list.length - 2];
  return {
    url,
    snapshotsCount: list.length,
    latest,
    previous,
    delta: {
      overallScoreDelta: latest.overallScore - previous.overallScore,
      issueCountDelta: latest.issueCount - previous.issueCount,
      criticalCountDelta: latest.criticalCount - previous.criticalCount
    },
    note: "Computed strictly from recorded live crawl snapshots."
  };
}
function getSearchIntegrationsStatus() {
  const gscConfigured = Boolean(process.env.GOOGLE_SEARCH_CONSOLE_CREDENTIALS || process.env.GSC_ACCESS_TOKEN);
  const ga4Configured = Boolean(process.env.GA4_PROPERTY_ID && process.env.GA4_ACCESS_TOKEN);
  return {
    checkedAt: (/* @__PURE__ */ new Date()).toISOString(),
    googleSearchConsole: {
      connected: gscConfigured,
      status: gscConfigured ? "configured" : "requires_external_credentials",
      honestNote: gscConfigured ? "Search Console credentials present in server env." : "Not connected \u2014 clicks, impressions, CTR, and average position are never fabricated. Configure OAuth/GSC credentials to retrieve real Search Console data."
    },
    googleAnalytics4: {
      connected: ga4Configured,
      status: ga4Configured ? "configured" : "requires_external_credentials",
      honestNote: ga4Configured ? "GA4 credentials present in server env." : "Not connected \u2014 organic traffic and conversion metrics are unavailable until GA4 credentials are configured."
    },
    serpDataProvider: {
      connected: false,
      status: "uses-grounded-search-when-available",
      honestNote: "No paid rank-tracker API configured. Competitor & keyword analysis uses live SSRF-safe crawling and optional Gemini Search grounding without inventing positions or search volume."
    }
  };
}

// server/skillRegistry.ts
var SKILL_REGISTRY = [
  {
    id: "github-repository-management",
    name: "GitHub Repository Management",
    description: "Authenticated GitHub repo discovery, inspection, branch/PR/issue/release management via GITHUB_PAT in Supabase Secrets.",
    capabilities: ["list_repos", "inspect_repo", "create_branch", "commit_files", "create_pr", "issues", "releases"],
    inputSchemaSummary: "{ action, owner?, repo?, branch?, ... }",
    outputSchemaSummary: "Live GitHub API response with secret redaction.",
    requiredPermissions: ["github:edge-function-pat"],
    tools: ["github_integration"],
    executionEnv: "supabase-edge-function",
    errorHandling: "Blocks secret files, force-push, and repo deletion; returns HTTP status on failure.",
    verificationRequirements: "Check returned commit SHA, branch name, or PR number.",
    status: "live"
  },
  {
    id: "git-version-control",
    name: "Git and Version Control",
    description: "Mode A public GitHub clone with depth 1, recoverable original backup, real git diff, rollback, and secret-free ZIP export.",
    capabilities: ["clone_public_repo", "branch_select", "git_diff", "rollback", "export_zip"],
    inputSchemaSummary: "{ repoUrl, branch? }",
    outputSchemaSummary: "cloneId, commitSha, architecture report, diff, downloadZipUrl.",
    requiredPermissions: ["outbound:github-https", "fs:temp-clone"],
    tools: ["git_clone", "zip_archive_ops"],
    executionEnv: "isolated-sandbox",
    errorHandling: "Rejects non-HTTPS URLs, embedded credentials, path traversal, and cleans up failed clones.",
    verificationRequirements: "Verify HEAD SHA, file count, and secret-free ZIP contents.",
    status: "live"
  },
  {
    id: "website-discovery",
    name: "Website Discovery",
    description: "DNS (A/AAAA/MX/NS/TXT/CNAME), TLS cert check, HTTP headers, robots.txt, and XML sitemap discovery.",
    capabilities: ["dns_lookup", "tls_inspection", "robots_discovery", "sitemap_discovery"],
    inputSchemaSummary: "{ url }",
    outputSchemaSummary: "DomainDiagnostics record with reachability and latency.",
    requiredPermissions: ["outbound:dns", "outbound:public-http"],
    tools: ["diagnose_domain"],
    executionEnv: "node-server",
    errorHandling: "SSRF-safe validation; timeouts bounded to 10s.",
    verificationRequirements: "Record real HTTP status, DNS records, and TLS expiry.",
    status: "live"
  },
  {
    id: "website-crawling",
    name: "Website Crawling",
    description: "SSRF-safe multi-page crawler respecting robots.txt, rate limits, URL normalization, and bounded depth.",
    capabilities: ["sitemap_crawl", "link_extraction", "redirect_tracking", "image_discovery"],
    inputSchemaSummary: "{ url, maxPages?, maxDepth?, delayMs?, respectRobots? }",
    outputSchemaSummary: "CrawlResult with per-page extracted HTML metadata and errors.",
    requiredPermissions: ["outbound:public-http"],
    tools: ["crawl_website"],
    executionEnv: "node-server",
    errorHandling: "Respects robots.txt; retries with reduced scope on transient timeout.",
    verificationRequirements: "Log actual crawled page count, HTTP status codes, and skipped URLs.",
    status: "live"
  },
  {
    id: "deep-technical-seo",
    name: "Deep Technical SEO",
    description: "Comprehensive audit covering indexability, canonicals, redirects, robots directives, headings, security headers, and heuristic scoring.",
    capabilities: ["indexability_audit", "canonical_audit", "duplicate_detection", "orphan_candidates", "heading_hierarchy"],
    inputSchemaSummary: "{ pages[], targetUrl, robots?, sitemapFound? }",
    outputSchemaSummary: "AuditSummary with labeled heuristic scores and evidence-backed issues.",
    requiredPermissions: ["outbound:public-http"],
    tools: ["crawl_website"],
    executionEnv: "node-server",
    errorHandling: "Explicitly labels scores as heuristic (not Google ranking scores).",
    verificationRequirements: "Every issue carries affectedUrl and raw extracted evidence.",
    status: "live"
  },
  {
    id: "keyword-research",
    name: "Keyword Research",
    description: "Extracts real keyword phrases, clusters, search intent, URL mapping, and cannibalization risks from crawled content (zero fabricated volume).",
    capabilities: ["term_extraction", "intent_classification", "clustering", "url_mapping", "cannibalization_detection"],
    inputSchemaSummary: "{ pages[], targetUrl }",
    outputSchemaSummary: "KeywordIntelligenceReport with null search-volume fields until external provider connected.",
    requiredPermissions: ["none"],
    tools: ["crawl_website", "web_research"],
    executionEnv: "node-server",
    errorHandling: "Refuses to fabricate monthly volume, CPC, difficulty, or ranking positions.",
    verificationRequirements: "Confirm externalMetricsStatus explicitly discloses null metrics.",
    status: "live"
  },
  {
    id: "serp-intelligence",
    name: "SERP Intelligence",
    description: "Analyzes observable public search results via Gemini Search grounding when quota is configured.",
    capabilities: ["grounded_serp_synthesis", "source_citations"],
    inputSchemaSummary: '{ query, mode: "serp" }',
    outputSchemaSummary: "Cited SERP summary with explicit fallback notice if quota unavailable.",
    requiredPermissions: ["ai:supabase-edge-function"],
    tools: ["web_research"],
    executionEnv: "supabase-edge-function",
    errorHandling: "Falls back transparently if Search grounding quota is exhausted.",
    verificationRequirements: "Include only URLs returned by grounding metadata.",
    status: "partial"
  },
  {
    id: "competitor-research",
    name: "Competitor Research",
    description: "Crawls target and competitor domains to identify real keyword gaps, schema gaps, content depth differences, and response-time comparisons.",
    capabilities: ["real_competitor_crawl", "keyword_gap", "schema_gap", "technical_gap"],
    inputSchemaSummary: "{ targetUrl, competitorUrls[] }",
    outputSchemaSummary: "CompetitorGapReport grounded strictly in crawled HTML.",
    requiredPermissions: ["outbound:public-http"],
    tools: ["crawl_website"],
    executionEnv: "node-server",
    errorHandling: "Skips unreachable competitor URLs cleanly without fabricating data.",
    verificationRequirements: "Every comparison metric maps to a crawled page snapshot.",
    status: "live"
  },
  {
    id: "advanced-seo-strategy",
    name: "Advanced SEO Strategy",
    description: "Prioritizes Critical/High/Medium/Low SEO backlog by impact, confidence, complexity, risk, effort, and dependencies.",
    capabilities: ["priority_backlog", "phased_roadmap", "keyword_map", "monitoring_plan"],
    inputSchemaSummary: "{ audit, keywords, competitorGap? }",
    outputSchemaSummary: "SeoStrategyReport with Phase 1/2/3 roadmap and validation criteria.",
    requiredPermissions: ["none"],
    tools: ["crawl_website"],
    executionEnv: "node-server",
    errorHandling: "Disclaims no guaranteed rankings or first-page promises.",
    verificationRequirements: "Every backlog item includes explicit validationCriteria.",
    status: "live"
  },
  {
    id: "on-page-seo",
    name: "On-Page SEO",
    description: "Audits and patches HTML title, meta description, canonical, lang, viewport, Open Graph, and Twitter Card metadata.",
    capabilities: ["metadata_audit", "html_patching", "before_after_check"],
    inputSchemaSummary: "{ target, targetId, canonicalUrl, siteName, description }",
    outputSchemaSummary: "SeoImplementationResult with diff and verification status.",
    requiredPermissions: ["fs:owner-workspace"],
    tools: ["workspace_files", "git_clone"],
    executionEnv: "isolated-sandbox",
    errorHandling: "Skips SSR-only frameworks without static HTML shell and notes not_tested.",
    verificationRequirements: "Re-parses modified HTML and compares before/after audit scores.",
    status: "live"
  },
  {
    id: "content-intelligence",
    name: "Content Intelligence",
    description: "Evaluates content depth, heading outlines, intent alignment, and generates grounded content briefs via Gemini.",
    capabilities: ["word_count_audit", "heading_outline", "content_brief"],
    inputSchemaSummary: "{ query, targetUrl? }",
    outputSchemaSummary: "Structured brief aligned with real search intent.",
    requiredPermissions: ["ai:supabase-edge-function"],
    tools: ["web_research", "crawl_website"],
    executionEnv: "supabase-edge-function",
    errorHandling: "Avoids keyword stuffing, fake reviews, and unsubstantiated claims.",
    verificationRequirements: "Drafts require explicit human review before publication.",
    status: "live"
  },
  {
    id: "structured-data-schema",
    name: "Structured Data and Schema",
    description: "Validates JSON-LD, Microdata, and RDFa required properties, duplicates, and visible content alignment, plus safe WebSite JSON-LD injection.",
    capabilities: ["json_ld_validation", "microdata_detection", "rdfa_detection", "schema_injection"],
    inputSchemaSummary: "{ html, url }",
    outputSchemaSummary: "DeepSchemaReport with missing required properties and warnings.",
    requiredPermissions: ["outbound:public-http"],
    tools: ["crawl_website", "git_clone"],
    executionEnv: "node-server",
    errorHandling: "Never injects misleading or unverified Schema.org claims.",
    verificationRequirements: "Re-validate injected JSON-LD parses cleanly with required fields.",
    status: "live"
  },
  {
    id: "image-seo",
    name: "Image SEO",
    description: "Detects missing alt text, legacy PNG/JPEG formats, and missing explicit width/height attributes; generates accessible alt suggestions.",
    capabilities: ["alt_audit", "format_audit", "dimension_audit", "alt_suggestions"],
    inputSchemaSummary: "{ pages[] }",
    outputSchemaSummary: "Image findings and concise alt-text recommendations.",
    requiredPermissions: ["outbound:public-http"],
    tools: ["crawl_website"],
    executionEnv: "node-server",
    errorHandling: "Flags SVG separately from raster alt requirements.",
    verificationRequirements: "Confirm count of images with alt text before/after.",
    status: "live"
  },
  {
    id: "performance-optimization",
    name: "Performance Optimization",
    description: "Measures real TTFB HTML response latency during crawl and distinguishes unavailable lab/field CWV metrics honestly.",
    capabilities: ["ttfb_measurement", "asset_counts", "static_bundle_check"],
    inputSchemaSummary: "{ url }",
    outputSchemaSummary: "Observed responseTimeMs, script/stylesheet counts, build sizes.",
    requiredPermissions: ["outbound:public-http"],
    tools: ["crawl_website", "static_build"],
    executionEnv: "node-server",
    errorHandling: "Does NOT fabricate LCP, INP, or CLS field data.",
    verificationRequirements: "State single-observation TTFB vs missing CrUX field metrics.",
    status: "partial"
  },
  {
    id: "internal-linking",
    name: "Internal Linking",
    description: "Extracts internal/external links, anchor text, redirect hops, and detects orphan page candidates.",
    capabilities: ["link_extraction", "orphan_candidates", "redirect_notice"],
    inputSchemaSummary: "{ pages[] }",
    outputSchemaSummary: "Link graphs, inbound counts, and orphan candidate URLs.",
    requiredPermissions: ["outbound:public-http"],
    tools: ["crawl_website"],
    executionEnv: "node-server",
    errorHandling: "Normalizes fragments and deduplicates per-page links.",
    verificationRequirements: "List exact orphan candidate URLs observed in crawl.",
    status: "live"
  },
  {
    id: "codebase-management",
    name: "Codebase Management",
    description: "Indexes, detects frameworks/rendering strategy (CSR/SSR/SSG/Server Components), reads, patches, renames, deletes, and diffs source files.",
    capabilities: ["architecture_detection", "route_discovery", "file_crud", "line_range_patch", "zip_export"],
    inputSchemaSummary: "{ source, targetId, path? }",
    outputSchemaSummary: "CodebaseArchitectureReport and unified diffs.",
    requiredPermissions: ["fs:owner-workspace"],
    tools: ["workspace_files", "zip_archive_ops", "git_clone"],
    executionEnv: "isolated-sandbox",
    errorHandling: "Blocks path traversal and secret files.",
    verificationRequirements: "Verify updated line counts and unified diff.",
    status: "live"
  },
  {
    id: "software-engineering",
    name: "Software Engineering",
    description: "Framework-aware engineering modifications across React, Vite, Next.js, Node/Express, TypeScript, HTML, CSS, and SQL.",
    capabilities: ["code_generation", "refactoring", "robots_sitemap_gen", "config_updates"],
    inputSchemaSummary: "{ path, content }",
    outputSchemaSummary: "Applied code changes with download/view actions.",
    requiredPermissions: ["fs:owner-workspace"],
    tools: ["workspace_files", "git_clone", "github_integration"],
    executionEnv: "isolated-sandbox",
    errorHandling: "Preserves backup snapshot or uses Git working branches.",
    verificationRequirements: "Run lint/build checks after edits.",
    status: "live"
  },
  {
    id: "debugging",
    name: "Debugging",
    description: "Static diagnostics, esbuild syntax checks, real sandboxed command execution, and honest stderr reporting.",
    capabilities: ["syntax_debug", "runtime_error_analysis", "terminal_debug"],
    inputSchemaSummary: "{ command?, path? }",
    outputSchemaSummary: "Exact line/column errors, stdout, stderr, and exit codes.",
    requiredPermissions: ["exec:allowlisted-sandbox"],
    tools: ["code_lint", "terminal_run"],
    executionEnv: "isolated-sandbox",
    errorHandling: "Redacts tokens and blocks dangerous shell flags.",
    verificationRequirements: "Confirm zero syntax errors or exit code 0 after fix.",
    status: "live"
  },
  {
    id: "testing-validation",
    name: "Testing and Validation",
    description: "Per-file esbuild linting, static build verification, unit test execution, and before/after SEO validation statuses.",
    capabilities: ["code_lint", "static_build", "unit_tests", "before_after_verification"],
    inputSchemaSummary: "{ path?, entryPoint?, command? }",
    outputSchemaSummary: "Structured pass/fail status (verified, partially_verified, failed, not_tested, external_verification_required).",
    requiredPermissions: ["exec:esbuild", "exec:allowlisted-sandbox"],
    tools: ["code_lint", "static_build", "terminal_run"],
    executionEnv: "isolated-sandbox",
    errorHandling: "Never labels a fix verified solely because source code changed.",
    verificationRequirements: "Re-run parser/build/test and attach actual output.",
    status: "live"
  },
  {
    id: "firebase-management",
    name: "Firebase Management",
    description: "Inspects and optimizes user project firebase.json and .firebaserc for SEO (SPA soft-404 awareness, cache headers, robots/sitemap).",
    capabilities: ["hosting_audit", "spa_rewrite_check", "cache_header_check", "suggested_config"],
    inputSchemaSummary: "{ source, targetId? }",
    outputSchemaSummary: "FirebaseSeoAuditReport (separate from Supabase platform backend).",
    requiredPermissions: ["fs:read-only"],
    tools: ["deploy_inspect"],
    executionEnv: "node-server",
    errorHandling: "Never executes production Firebase deploy without authorization.",
    verificationRequirements: "Validate JSON structure; live hosting requires external deploy.",
    status: "live"
  },
  {
    id: "supabase-management",
    name: "Supabase Management",
    description: "Audits migrations, tables, indexes, RLS coverage, Edge Functions, SEO metadata columns, and live Management API when session PAT provided.",
    capabilities: ["migration_audit", "rls_check", "service_role_scan", "live_projects_functions_secrets"],
    inputSchemaSummary: "{ source, targetId?, projectRef? }",
    outputSchemaSummary: "SupabaseProjectAuditReport and live API results.",
    requiredPermissions: ["fs:read-only", "backend:diagnostics"],
    tools: ["secrets_and_backend"],
    executionEnv: "node-server",
    errorHandling: "Never exposes service-role keys or runs destructive SQL.",
    verificationRequirements: "Confirm RLS enabled count and zero client service_role refs.",
    status: "live"
  },
  {
    id: "secrets-env-management",
    name: "Secrets and Environment Management",
    description: "Discovers env var references across code, diffs against .env.example, scans for secret leaks without printing values, and manages owner vault.",
    capabilities: ["env_ref_scan", "missing_var_detection", "leak_scan", "template_generation", "vault_crud"],
    inputSchemaSummary: "{ source, targetId? }",
    outputSchemaSummary: "EnvAuditReport with names, booleans, and pattern locations only.",
    requiredPermissions: ["secret:owner-vault", "fs:read-only"],
    tools: ["secrets_and_backend"],
    executionEnv: "node-server",
    errorHandling: "Never prints, commits, or exports secret values in ZIPs.",
    verificationRequirements: "Zero raw secret values present in response or export.",
    status: "live"
  },
  {
    id: "project-management",
    name: "Project Management",
    description: "Tracks owner-scoped internal engineering work items, priorities, dependencies, and verification statuses behind the chat-first experience.",
    capabilities: ["task_creation", "priority_tracking", "dependency_tracking"],
    inputSchemaSummary: "{ projectId, title, category, priority }",
    outputSchemaSummary: "ProjectWorkItem records.",
    requiredPermissions: ["workspace:scoped"],
    tools: ["platform_metrics"],
    executionEnv: "node-server",
    errorHandling: "Keeps chat conversational rather than showing dashboard clutter.",
    verificationRequirements: "Track status transitions honestly.",
    status: "live"
  },
  {
    id: "search-ranking-monitoring",
    name: "Search Ranking Monitoring",
    description: "Records live crawl snapshots and computes genuine before/after deltas (overall score, issue count, critical count).",
    capabilities: ["snapshot_recording", "delta_comparison"],
    inputSchemaSummary: "{ url }",
    outputSchemaSummary: "Delta between latest two real crawl snapshots.",
    requiredPermissions: ["outbound:public-http"],
    tools: ["crawl_website", "platform_metrics"],
    executionEnv: "node-server",
    errorHandling: "Reports honestly when fewer than 2 snapshots exist.",
    verificationRequirements: "Never guarantees ranking position or timeframe.",
    status: "partial"
  },
  {
    id: "gsc-integration",
    name: "Google Search Console Integration",
    description: "Status & adapter for Google Search Console clicks, impressions, CTR, and average position when OAuth/credentials are provided.",
    capabilities: ["credential_status_check"],
    inputSchemaSummary: "{}",
    outputSchemaSummary: "Honest connection state (no fabricated Search Console metrics).",
    requiredPermissions: ["oauth:google-search-console"],
    tools: ["secrets_and_backend"],
    executionEnv: "node-server",
    errorHandling: "Explicitly reports requires_external_credentials when disconnected.",
    verificationRequirements: "Requires live OAuth token verified against GSC API.",
    status: "requires_external_credentials"
  },
  {
    id: "analytics-integration",
    name: "Analytics Integration",
    description: "Status & adapter for Google Analytics 4 organic traffic, engagement, and conversion tracking when configured.",
    capabilities: ["credential_status_check"],
    inputSchemaSummary: "{}",
    outputSchemaSummary: "Honest connection state (no fabricated GA4 data).",
    requiredPermissions: ["oauth:google-analytics"],
    tools: ["secrets_and_backend"],
    executionEnv: "node-server",
    errorHandling: "Explicitly reports requires_external_credentials when disconnected.",
    verificationRequirements: "Requires live GA4 property ID and authorized token.",
    status: "requires_external_credentials"
  },
  {
    id: "deployment-management",
    name: "Deployment Management",
    description: "Read-only readiness checks, static builds with CSP-sandboxed live previews, and approval-gated deployment handoff.",
    capabilities: ["deploy_inspect", "static_build", "live_preview", "rollback_checklist"],
    inputSchemaSummary: "{ source, targetId? }",
    outputSchemaSummary: "DeploymentInspectionReport and previewUrl/downloadUrl.",
    requiredPermissions: ["fs:read-only", "exec:esbuild"],
    tools: ["deploy_inspect", "static_build"],
    executionEnv: "isolated-sandbox",
    errorHandling: "Never runs production deployment without explicit human authorization.",
    verificationRequirements: "Confirm health endpoint after authorized live rollout.",
    status: "live"
  },
  {
    id: "report-generation",
    name: "Report Generation",
    description: "Exports evidence-backed SEO audit and strategy reports in Markdown, JSON, and CSV formats.",
    capabilities: ["markdown_export", "json_export", "csv_export"],
    inputSchemaSummary: "{ audit, format, strategy? }",
    outputSchemaSummary: "Downloadable report with MIME type and explicit heuristic labels.",
    requiredPermissions: ["none"],
    tools: ["platform_metrics"],
    executionEnv: "node-server",
    errorHandling: "Never mixes unverified estimates with live crawled metrics unlabeled.",
    verificationRequirements: "Verify valid JSON/CSV escaping and Markdown headers.",
    status: "live"
  }
];
function listSkills(statusFilter) {
  return statusFilter ? SKILL_REGISTRY.filter((s) => s.status === statusFilter) : SKILL_REGISTRY;
}

// server/platformOps.ts
var makeId = (prefix) => `${prefix}_${crypto9.randomBytes(4).toString("hex")}`;
function detectsPlatformOpIntent(prompt) {
  return /\b(workspace|create\s+(?:a\s+)?file|edit\s+file|write\s+file|delete\s+file|rename\s+file|patch\s+lines?|lines?\s+\d+|lint|syntax\s+check|static\s+build|build\s+(?:and|&)?\s*preview|preview\s+(?:the\s+)?(?:app|site|project|build)|terminal|sandbox|shell|run\s+[a-z]|node\s+-v|npm\s+|pip3?\s+|install\s+[a-z0-9@._/-]+|setup\s+supabase|check\s+(?:environment|runtime|python|supabase|installed)|installed\s+(?:tools|cli|runtimes?)|which\s+[a-z0-9_-]+|supabase\s+cli|ls\b|pwd\b|python3?\b|secrets?|vault|api\s+keys?|pats?\b|backend\s+status|edge\s+functions?|supabase\s+(?:projects?|functions?|secrets?|audit|migrations?|rls)|probe\s+https?|test\s+api|endpoints?|github|repos?|pull\s+requests?|prs?\b|commits?|branch(?:es)?|issues?|workflows?|actions?|cloud\s+runner|gists?|releases?|milestones?|labels?|merg(?:e|ing)|review|collaborators?|compare\s+refs?|deploy(?:ment)?\s+(?:readiness|check|inspect|config|status)|firebase(?:\.json|\s+audit|\s+hosting)?|tool\s+registry|list\s+(?:registered\s+)?(?:tools|skills)|all\s+28\s+skills|skill\s+registry|clone\s+https?:\/\/github\.com|audit\s+(?:env|environment|supabase|firebase)|env\s+audit|search\s+console|ga4|analytics\s+status)\b/i.test(
    prompt
  );
}
async function buildPlatformContextForAI(params) {
  const [wsListing, storage] = await Promise.all([
    listWorkspaceFiles(params.ownerId, params.projectId),
    Promise.resolve(getSecretsStorageStatus())
  ]);
  const secretList = listOwnerSecrets(params.ownerId);
  const lines = [
    "## Real Chat-First Platform Capabilities (No Manual UI \u2014 Everything Runs via Chat)",
    `- Active Workspace Files (${wsListing.totalFiles}): ${wsListing.files.length > 0 ? wsListing.files.slice(0, 40).map((f) => `${f.path} (${f.isBinary ? "bin" : `${f.lines}L`})`).join(", ") : "(empty \u2014 create files directly or sync from an uploaded ZIP)"}`,
    `- Secrets Vault Mode: ${storage.storageMode} (${storage.honestNotice})`,
    `- Stored Secret Names (plaintext NEVER exposed): ${secretList.length > 0 ? secretList.map((s) => `${s.name} [${s.scope}, ${s.enabled ? "enabled" : "disabled"}, ${s.maskedPreview}]`).join(", ") : "(none)"}`,
    params.archiveId ? `- Active Uploaded ZIP archiveId: ${params.archiveId}` : "",
    "",
    "### Platform Action Protocol (`json:platform-ops`)",
    "To perform real backend actions requested by the user, emit **EXACTLY ONE** fenced block with language `json:platform-ops`:",
    "```json:platform-ops",
    "{",
    '  "ops": [',
    '    { "op": "workspace_write", "path": "index.html", "content": "..." },',
    '    { "op": "workspace_patch", "path": "src/main.ts", "startLine": 2, "endLine": 4, "replacement": "..." },',
    '    { "op": "workspace_patch", "path": "src/main.ts", "search": "old", "replace": "new", "replaceAll": false },',
    '    { "op": "workspace_rename", "from": "old.ts", "to": "new.ts" },',
    '    { "op": "workspace_delete", "path": "unused.ts" },',
    '    { "op": "workspace_lint", "path": "src/main.ts", "startLine": 1, "endLine": 40 },',
    '    { "op": "workspace_sync_zip", "archiveId": "zip_..." },',
    '    { "op": "static_build", "entryPoint": "optional/entry.ts" },',
    '    { "op": "terminal_run", "command": "node -v" },',
    '    { "op": "terminal_env" },',
    '    { "op": "terminal_install", "ecosystem": "npm", "package": "supabase" },',
    '    { "op": "secret_set", "name": "MY_KEY", "value": "...", "scope": "api" },',
    '    { "op": "secret_delete", "name": "MY_KEY" },',
    '    { "op": "api_probe", "url": "https://example.com", "method": "GET" },',
    '    { "op": "backend_status" },',
    '    { "op": "deploy_inspect", "source": "workspace" },',
    '    { "op": "git_clone", "repoUrl": "https://github.com/owner/repo", "branch": "main" },',
    '    { "op": "seo_implement", "target": "clone", "targetId": "clone_...", "canonicalUrl": "https://example.com/", "siteName": "Site", "description": "Summary" },',
    '    { "op": "firebase_audit", "source": "current-repo" },',
    '    { "op": "supabase_audit", "source": "current-repo" },',
    '    { "op": "env_audit", "source": "current-repo" },',
    '    { "op": "supabase_list_projects" },',
    '    { "op": "supabase_list_functions", "projectRef": "hrdxnbijbsohtsgkxsww" },',
    '    { "op": "supabase_list_secrets", "projectRef": "hrdxnbijbsohtsgkxsww" },',
    '    { "op": "github_status" },',
    '    { "op": "github_list_repos", "limit": 20 },',
    '    { "op": "github_create_repo", "name": "my-repo", "description": "...", "private": true, "autoInit": true },',
    '    { "op": "github_update_repo", "owner": "org", "repo": "name", "description": "...", "topics": ["seo"] },',
    '    { "op": "github_inspect_repo", "owner": "org", "repo": "name" },',
    '    { "op": "github_list_collaborators", "owner": "org", "repo": "name" },',
    '    { "op": "github_read_file", "owner": "org", "repo": "name", "path": "README.md", "branch": "main" },',
    '    { "op": "github_write_file", "owner": "org", "repo": "name", "path": "README.md", "content": "...", "message": "update readme", "branch": "feat/x" },',
    '    { "op": "github_delete_file", "owner": "org", "repo": "name", "path": "old.txt", "message": "remove old.txt", "branch": "feat/x" },',
    '    { "op": "github_batch_commit", "owner": "org", "repo": "name", "branch": "feat/x", "message": "feat: add files", "files": [{ "path": "a.ts", "content": "..." }] },',
    '    { "op": "github_list_branches", "owner": "org", "repo": "name" },',
    '    { "op": "github_create_branch", "owner": "org", "repo": "name", "newBranch": "feat/x", "baseBranch": "main" },',
    '    { "op": "github_list_commits", "owner": "org", "repo": "name", "limit": 10 },',
    '    { "op": "github_get_commit", "owner": "org", "repo": "name", "sha": "abc123" },',
    '    { "op": "github_compare_refs", "owner": "org", "repo": "name", "baseRef": "main", "headRef": "feat/x" },',
    '    { "op": "github_search_code", "query": "term", "owner": "org", "repo": "name" },',
    '    { "op": "github_list_gists" }, { "op": "github_get_gist", "gistId": "..." }, { "op": "github_create_gist", "description": "...", "public": false, "gistFiles": { "note.md": "..." } },',
    '    { "op": "github_list_issues", "owner": "org", "repo": "name", "state": "open" }, { "op": "github_get_issue", "owner": "org", "repo": "name", "issueNumber": 1 },',
    '    { "op": "github_create_issue", "owner": "org", "repo": "name", "title": "...", "body": "...", "labels": ["bug"] },',
    '    { "op": "github_update_issue", "owner": "org", "repo": "name", "issueNumber": 1, "state": "closed" },',
    '    { "op": "github_list_issue_comments", "owner": "org", "repo": "name", "issueNumber": 1 }, { "op": "github_comment_issue", "owner": "org", "repo": "name", "issueNumber": 1, "body": "..." },',
    '    { "op": "github_list_labels", "owner": "org", "repo": "name" }, { "op": "github_create_label", "owner": "org", "repo": "name", "name": "priority", "color": "d93f0b" },',
    '    { "op": "github_list_milestones", "owner": "org", "repo": "name" }, { "op": "github_create_milestone", "owner": "org", "repo": "name", "title": "v1.0" },',
    '    { "op": "github_list_pulls", "owner": "org", "repo": "name", "state": "open" }, { "op": "github_get_pull", "owner": "org", "repo": "name", "pullNumber": 1 }, { "op": "github_list_pull_files", "owner": "org", "repo": "name", "pullNumber": 1 },',
    '    { "op": "github_create_pull_request", "owner": "org", "repo": "name", "title": "...", "newBranch": "feat/x", "baseBranch": "main", "body": "..." },',
    '    { "op": "github_update_pull", "owner": "org", "repo": "name", "pullNumber": 1, "state": "closed" },',
    '    { "op": "github_review_pull", "owner": "org", "repo": "name", "pullNumber": 1, "reviewEvent": "COMMENT", "body": "..." },',
    '    { "op": "github_merge_pull", "owner": "org", "repo": "name", "pullNumber": 1, "mergeMethod": "squash" },',
    '    { "op": "github_list_releases", "owner": "org", "repo": "name" }, { "op": "github_create_release", "owner": "org", "repo": "name", "tagName": "v1.0.0", "title": "v1.0.0", "body": "..." },',
    '    { "op": "github_bootstrap_runner", "owner": "org", "repo": "name" },',
    '    { "op": "github_list_workflows", "owner": "org", "repo": "name" },',
    '    { "op": "github_trigger_workflow", "owner": "org", "repo": "name", "workflowId": "hyper-copilot-runner.yml", "branch": "main", "inputs": { "command": "node -v", "workdir": "." } },',
    '    { "op": "github_list_workflow_runs", "owner": "org", "repo": "name" }, { "op": "github_get_workflow_run", "owner": "org", "repo": "name", "runId": 123 }, { "op": "github_get_workflow_logs", "owner": "org", "repo": "name", "runId": 123 },',
    '    { "op": "github_cancel_workflow_run", "owner": "org", "repo": "name", "runId": 123 }, { "op": "github_rerun_workflow_run", "owner": "org", "repo": "name", "runId": 123 }',
    "  ]",
    "}",
    "```",
    `- GitHub Edge Function URL: ${getGitHubFunctionUrl()} (live; reads GITHUB_PAT strictly from Supabase Secrets; secret files, repo/branch deletion, and force-push remain blocked by policy).`,
    "Honesty Rules: NEVER invent exit codes, build logs, preview URLs, HTTP statuses, GitHub responses, or claim an action succeeded before the backend executes it. If live evidence above already answered a read-only check (e.g. github_status or github_list_repos), summarize that evidence directly instead of emitting duplicate ops. Always write a helpful plain-language summary outside any json:platform-ops block."
  ].filter(Boolean);
  return lines.join("\n");
}
async function runDirectPromptCapabilities(params) {
  const evidenceLines = [];
  const results = [];
  const dynamicActions = [];
  const executedEvents = [];
  const p = params.prompt.trim();
  const lower = p.toLowerCase();
  if (/\b(backend\s+status|edge\s+function\s+status|server\s+status|check\s+backend)\b/i.test(p)) {
    const t0 = Date.now();
    const status = await getRealBackendStatus(params.ownerId);
    const ms = Date.now() - t0;
    const epSummary = status.endpoints.map((e) => `${e.name}: HTTP ${e.statusCode ?? "ERR"} (${e.latencyMs}ms${e.error ? `, ${e.error}` : ""})`).join("; ");
    evidenceLines.push(
      `Real Backend Status (checked ${status.checkedAt}): Node ${status.nodeVersion}, uptime ${status.uptimeSeconds}s, Supabase project ${status.supabaseProjectRef}, vault mode ${status.secretsStorage.storageMode} (${status.secretsStorage.honestNotice}), PAT configured in session: ${status.patConfiguredInSession}, endpoints: ${epSummary}.`
    );
    results.push({
      op: "backend_status",
      ok: status.endpoints.every((e) => e.reachable),
      label: "Backend status checked",
      detail: epSummary
    });
    executedEvents.push({
      tool: "backend_status",
      label: "Checked live backend status",
      status: status.endpoints.every((e) => e.reachable) ? "completed" : "failed",
      detail: epSummary,
      durationMs: ms
    });
  }
  if (/\b(list|show|check|view)\b.*\b(secrets?|vault)\b|\bsecrets?\s+(?:status|mode|list)\b/i.test(p)) {
    const storage = getSecretsStorageStatus();
    const secrets = listOwnerSecrets(params.ownerId);
    const summary = secrets.length > 0 ? secrets.map((s) => `${s.name} (${s.scope}, ${s.storageMode}, ${s.enabled ? "enabled" : "disabled"}, preview ${s.maskedPreview})`).join("; ") : "No secrets currently stored.";
    evidenceLines.push(
      `Real Secrets Manager State: mode=${storage.storageMode}. ${storage.honestNotice} Stored entries (${secrets.length}): ${summary}`
    );
    results.push({
      op: "secrets_list",
      ok: true,
      label: `Secrets (${secrets.length})`,
      detail: `Mode: ${storage.storageMode}`
    });
    executedEvents.push({
      tool: "secrets_manager",
      label: "Checked secrets metadata",
      status: "completed",
      detail: `${secrets.length} secret(s) \xB7 ${storage.storageMode}`,
      durationMs: 1
    });
  }
  const probeMatch = /\b(?:probe|ping|test\s+(?:the\s+)?(?:api|endpoint|url))\s+(https?:\/\/[^\s"'`]+)/i.exec(p);
  if (probeMatch) {
    const url = probeMatch[1].replace(/[.,;:!?)]+$/, "");
    const probe = await probeCustomPublicApi({ url, method: "GET" });
    evidenceLines.push(
      `Real API Probe (GET ${url}): ok=${probe.ok}, statusCode=${probe.statusCode ?? "BLOCKED"}, latencyMs=${probe.latencyMs}, contentType=${probe.contentType || "n/a"}${probe.error ? `, error=${probe.error}` : ""}${probe.bodyPreview ? `
Body preview:
${probe.bodyPreview.slice(0, 1e3)}` : ""}`
    );
    results.push({
      op: "api_probe",
      ok: probe.ok,
      label: `GET ${url}`,
      detail: probe.error || `HTTP ${probe.statusCode} \xB7 ${probe.latencyMs}ms`
    });
    executedEvents.push({
      tool: "api_probe",
      label: `Probed ${url}`,
      status: probe.ok ? "completed" : "failed",
      detail: probe.error || `HTTP ${probe.statusCode} \xB7 ${probe.latencyMs}ms`,
      durationMs: probe.latencyMs
    });
  }
  const smartTerm = await runSmartTerminalPrompt({
    ownerId: params.ownerId,
    projectId: params.projectId,
    prompt: p
  });
  if (smartTerm.matched) {
    evidenceLines.push(smartTerm.evidenceText);
    results.push({
      op: "terminal_run",
      ok: smartTerm.ok,
      label: `$ ${smartTerm.command}`,
      detail: `exit ${smartTerm.exitCode ?? "null"} \xB7 ${smartTerm.durationMs}ms`
    });
    executedEvents.push({
      tool: "terminal_run",
      label: `Ran ${smartTerm.command}`,
      status: smartTerm.ok ? "completed" : "failed",
      detail: `exit ${smartTerm.exitCode ?? "null"} \xB7 ${smartTerm.durationMs}ms`,
      durationMs: smartTerm.durationMs
    });
  }
  if (/\b(static\s+build|build\s+and\s+preview|build\s+&\s*preview|build\s+my\s+(?:project|app|site|zip)|preview\s+(?:my\s+)?(?:project|app|site|build))\b/i.test(lower)) {
    if (params.archiveId) {
      await syncZipArchiveToWorkspace(params.ownerId, params.projectId, params.archiveId);
    }
    const buildRec = await runStaticBuild({ ownerId: params.ownerId, projectId: params.projectId });
    const summary = toPublicBuildSummary(buildRec);
    evidenceLines.push(
      `Real Static Build Result (esbuild): buildId=${summary.buildId}, status=${summary.status}, durationMs=${summary.durationMs}, entryPoint=${summary.entryPoint || "none"}, outputs=${summary.outputs.map((o) => `${o.path} (${o.sizeBytes}B)`).join(", ") || "none"}${summary.errors.length > 0 ? `
Errors:
${summary.errors.map((e) => `- ${e.file || ""}${e.line ? `:${e.line}` : ""} ${e.message}`).join("\n")}` : ""}`
    );
    results.push({
      op: "static_build",
      ok: summary.status === "succeeded",
      label: `Static build (${summary.status})`,
      detail: summary.status === "succeeded" ? `${summary.outputs.length} files \xB7 ${summary.durationMs}ms` : `${summary.errors.length} error(s)`
    });
    executedEvents.push({
      tool: "static_build",
      label: `Static build ${summary.status}`,
      status: summary.status === "succeeded" ? "completed" : "failed",
      detail: summary.status === "succeeded" ? `${(summary.totalSizeBytes / 1024).toFixed(1)} KB \xB7 ${summary.durationMs}ms` : summary.errors[0]?.message || "Build failed",
      durationMs: summary.durationMs
    });
    if (summary.status === "succeeded" && summary.previewUrl && summary.downloadUrl) {
      dynamicActions.push(
        {
          id: makeId("act"),
          kind: "open_preview",
          label: "Open Live Preview",
          url: summary.previewUrl,
          buildId: summary.buildId,
          variant: "primary"
        },
        {
          id: makeId("act"),
          kind: "download",
          label: "Download Build ZIP",
          url: summary.downloadUrl,
          filename: `static-build-${summary.buildId.slice(4, 12)}.zip`,
          variant: "secondary"
        }
      );
    }
  }
  const lintMatch = /\b(?:lint|syntax[\s-]?check)\s+([a-zA-Z0-9_./-]+\.[a-zA-Z0-9]+)\b/i.exec(p);
  if (lintMatch) {
    const filePath = lintMatch[1];
    let content = null;
    if (params.archiveId) {
      const arch = getStoredArchive(params.archiveId, params.ownerId);
      content = arch?.files.find((f) => f.path === filePath)?.content ?? null;
    }
    if (content === null) {
      const ws = await readWorkspaceFile(params.ownerId, params.projectId, filePath);
      if (!("error" in ws)) content = ws.content;
    }
    if (content !== null) {
      const report = await lintCodeContent({ filePath, content });
      evidenceLines.push(
        `Real Code-Lint (${report.loader}) for ${report.path}: ok=${report.ok}, errors=${report.errorCount}, warnings=${report.warningCount}, info=${report.infoCount}${report.issues.length ? `
Issues:
${report.issues.slice(0, 20).map((i) => `- L${i.line}${i.column !== void 0 ? `:${i.column}` : ""} [${i.severity}] (${i.source}) ${i.message}`).join("\n")}` : ""}`
      );
      results.push({
        op: "workspace_lint",
        ok: report.ok,
        label: `Lint ${report.path}`,
        detail: `${report.errorCount} errors \xB7 ${report.warningCount} warnings`
      });
      executedEvents.push({
        tool: "code_lint",
        label: `Linted ${report.path}`,
        status: report.ok ? "completed" : "failed",
        detail: `${report.errorCount} errors \xB7 ${report.warningCount} warnings`,
        durationMs: 1
      });
    } else {
      evidenceLines.push(`Real Code-Lint: Could not find "${filePath}" in workspace or active ZIP archive.`);
    }
  }
  if (/\b(github\s+(?:status|pat|token|connection|auth|account)|check\s+github|test\s+github)\b/i.test(p)) {
    const t0 = Date.now();
    const res = await callGitHubEdgeFunction({ action: "status" });
    const ms = Date.now() - t0;
    if (res.ok && res.data) {
      const detail = `@${res.data.login} (${res.data.publicRepos ?? 0} public, ${res.data.privateRepos ?? 0} private, scopes: ${res.data.scopes?.join(", ") || res.data.tokenType || "fine-grained"})`;
      evidenceLines.push(
        `Real GitHub PAT Status (via Supabase Edge Function, token never exposed): authenticated as @${res.data.login}${res.data.name ? ` (${res.data.name})` : ""}, publicRepos=${res.data.publicRepos ?? 0}, privateRepos=${res.data.privateRepos ?? 0}, tokenType=${res.data.tokenType || "unknown"}, scopes=${res.data.scopes?.join(", ") || "(fine-grained/unspecified)"}, rateLimit=${res.data.rateLimit || "n/a"}. ${res.data.safetyNote || ""}`
      );
      results.push({ op: "github_status", ok: true, label: `GitHub @${res.data.login}`, detail });
      executedEvents.push({ tool: "github_status", label: "Verified GitHub PAT", status: "completed", detail, durationMs: ms });
    } else {
      evidenceLines.push(`Real GitHub PAT Status: FAILED (deployed=${res.deployed}, HTTP ${res.statusCode ?? "ERR"}). ${res.error}`);
      results.push({ op: "github_status", ok: false, label: "GitHub PAT status", detail: res.error || "Unavailable" });
      executedEvents.push({ tool: "github_status", label: "GitHub PAT check failed", status: "failed", detail: res.error || "Unavailable", durationMs: ms });
    }
  }
  if (/\b(list|show|get)\b.*\b(my\s+)?github\s+repos?\b|\blist\s+my\s+repos?\b/i.test(p)) {
    const t0 = Date.now();
    const res = await callGitHubEdgeFunction({
      action: "list_repos",
      limit: 25
    });
    const ms = Date.now() - t0;
    if (res.ok && res.data) {
      const repos = res.data.repos || [];
      const summary = repos.map((r) => `${r.fullName} (${r.private ? "private" : "public"}, ${r.defaultBranch}, ${r.language || "n/a"})`).join("; ");
      evidenceLines.push(`Real GitHub Repositories (${repos.length}): ${summary || "(none)"}`);
      results.push({ op: "github_list_repos", ok: true, label: `GitHub repos (${repos.length})`, detail: "Loaded via Edge Function" });
      executedEvents.push({ tool: "github_list_repos", label: "Listed GitHub repositories", status: "completed", detail: `${repos.length} repo(s)`, durationMs: ms });
    } else {
      evidenceLines.push(`Real GitHub Repositories: FAILED (deployed=${res.deployed}, HTTP ${res.statusCode ?? "ERR"}). ${res.error}`);
      results.push({ op: "github_list_repos", ok: false, label: "GitHub repos", detail: res.error || "Unavailable" });
      executedEvents.push({ tool: "github_list_repos", label: "GitHub repo listing failed", status: "failed", detail: res.error || "Unavailable", durationMs: ms });
    }
  }
  if (/\b(deploy(?:ment)?\s+(?:readiness|check|inspect|config|status)|check\s+firebase\.json|inspect\s+deploy)\b/i.test(p)) {
    const t0 = Date.now();
    try {
      const source = params.archiveId ? "zip-archive" : "current-repo";
      const report = await inspectDeploymentReadiness({
        source,
        ownerId: params.ownerId,
        projectId: params.projectId,
        archiveId: params.archiveId
      });
      const ms = Date.now() - t0;
      const targetSummary = report.targets.filter((t) => t.detected).map((t) => `${t.provider} [${t.role}: ${t.readiness}]`).join("; ");
      evidenceLines.push(
        `Real Deployment Readiness Inspection (${report.source}, framework=${report.framework}, deploymentExecuted=false): targets=[${targetSummary}], missingConfigs=[${report.missingConfigs.join(", ") || "none"}], envExampleKeys=[${report.envExampleKeys.join(", ") || "none"}]. ${report.authorizationNotice}`
      );
      results.push({ op: "deploy_inspect", ok: true, label: `Deploy check (${report.source})`, detail: targetSummary || report.framework });
      executedEvents.push({ tool: "deploy_inspect", label: "Inspected deployment readiness", status: "completed", detail: report.framework, durationMs: ms });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Deployment inspection failed.";
      evidenceLines.push(`Deployment Readiness Inspection Failed: ${msg}`);
      results.push({ op: "deploy_inspect", ok: false, label: "Deploy check", detail: msg });
    }
  }
  if (/\b(tool\s+registry|list\s+(?:registered\s+)?tools|available\s+tools)\b/i.test(p)) {
    const tools = listRegisteredTools();
    evidenceLines.push(
      `Registered Platform Tools (${tools.length}): ${tools.map((t) => `${t.id} (${t.category}, ${t.executionEnv}, ${t.securityClass})`).join("; ")}`
    );
    results.push({ op: "tool_registry", ok: true, label: `Tool registry (${tools.length})`, detail: "Read-only metadata" });
    executedEvents.push({ tool: "tool_registry", label: "Listed registered tools", status: "completed", detail: `${tools.length} tool(s)`, durationMs: 1 });
  }
  if (/\b(skill\s+registry|list\s+(?:all\s+)?skills|28\s+skills)\b/i.test(p)) {
    const skills = listSkills();
    const live = skills.filter((s) => s.status === "live").length;
    const partial = skills.filter((s) => s.status === "partial").length;
    const ext = skills.filter((s) => s.status === "requires_external_credentials").length;
    evidenceLines.push(
      `Skill Registry (${skills.length} total \u2014 ${live} live, ${partial} partial, ${ext} requires_external_credentials): ${skills.map((s) => `${s.id} [${s.status}]`).join("; ")}`
    );
    results.push({ op: "skill_registry", ok: true, label: `Skill registry (${skills.length})`, detail: `${live} live \xB7 ${partial} partial \xB7 ${ext} external` });
  }
  const cloneMatch = /\bclone\s+(https:\/\/github\.com\/[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+(?:\.git)?)/i.exec(p);
  if (cloneMatch) {
    const t0 = Date.now();
    try {
      const rec = await clonePublicGitHubRepo({ ownerId: params.ownerId, repoUrl: cloneMatch[1] });
      const pub = toPublicCloneSummary(rec);
      const ms = Date.now() - t0;
      evidenceLines.push(
        `Real Git Clone Completed (Mode A): cloneId=${pub.cloneId}, repo=${pub.repoOwner}/${pub.repoName}, branch=${pub.branch}, commit=${pub.commitSha}, files=${pub.fileCount}, framework=${pub.architecture.primaryFramework}, rendering=${pub.architecture.renderingStrategy}, routes=${pub.architecture.discoveredRoutes.join(", ") || "/"}, robots=${pub.architecture.hasRobotsTxt}, sitemap=${pub.architecture.hasSitemapXml}, seoRecommendations=${pub.architecture.seoRecommendations.join(" | ") || "none"}. Export ZIP: ${pub.downloadZipUrl}`
      );
      results.push({ op: "git_clone", ok: true, label: `Cloned ${pub.repoOwner}/${pub.repoName}`, detail: `${pub.architecture.primaryFramework} \xB7 ${pub.fileCount} files` });
      executedEvents.push({ tool: "git_clone", label: `Cloned ${pub.repoOwner}/${pub.repoName}`, status: "completed", detail: `${pub.fileCount} files \xB7 ${pub.commitSha}`, durationMs: ms });
      dynamicActions.push({
        id: makeId("act"),
        kind: "download",
        label: "Download Repo ZIP",
        url: pub.downloadZipUrl,
        filename: `${pub.repoName}-optimized.zip`,
        variant: "primary"
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Git clone failed.";
      evidenceLines.push(`Git Clone FAILED: ${msg}`);
      results.push({ op: "git_clone", ok: false, label: "Git clone failed", detail: msg });
    }
  }
  if (/\bfirebase(?:\.json|\s+hosting|\s+audit)\b/i.test(p)) {
    try {
      const source = params.archiveId ? "zip-archive" : "current-repo";
      const rep = await auditFirebaseHostingConfig({ source, ownerId: params.ownerId, targetId: params.archiveId });
      evidenceLines.push(
        `Real Firebase Hosting SEO Audit (${rep.source}): hasFirebaseJson=${rep.hasFirebaseJson}, hasFirebaseRc=${rep.hasFirebaseRc}, projectId=${rep.projectId || "none"}, spaRewrite=${rep.hasSpaRewrite}, cacheHeaders=${rep.hasCacheHeaders}, robotsAndSitemap=${rep.hasRobotsAndSitemap}, issues=[${rep.issues.join(" | ") || "none"}], deploymentExecuted=false.`
      );
      results.push({ op: "firebase_audit", ok: true, label: "Firebase Hosting SEO audit", detail: `${rep.issues.length} issue(s)` });
    } catch (err) {
      results.push({ op: "firebase_audit", ok: false, label: "Firebase audit", detail: err instanceof Error ? err.message : "Failed" });
    }
  }
  if (/\bsupabase\s+(?:audit|migrations?|rls|schema)\b/i.test(p)) {
    try {
      const source = params.archiveId ? "zip-archive" : "current-repo";
      const rep = await auditSupabaseProjectSource({ source, ownerId: params.ownerId, targetId: params.archiveId });
      evidenceLines.push(
        `Real Supabase Project Audit (${rep.source}): migrations=${rep.migrationFiles.length}, edgeFunctions=[${rep.edgeFunctions.join(", ") || "none"}], tables=${rep.tablesDetected.length}, tablesWithRls=${rep.tablesWithRls.length}, tablesMissingRls=[${rep.tablesMissingRls.join(", ") || "none"}], policies=${rep.policiesCount}, indexes=${rep.indexesCount}, seoColumns=[${rep.seoMetadataColumnsFound.join(", ") || "none"}], serviceRoleWarnings=${rep.serviceRoleWarnings.length}.`
      );
      results.push({ op: "supabase_audit", ok: true, label: "Supabase RLS/schema audit", detail: `${rep.tablesWithRls.length}/${rep.tablesDetected.length} RLS` });
    } catch (err) {
      results.push({ op: "supabase_audit", ok: false, label: "Supabase audit", detail: err instanceof Error ? err.message : "Failed" });
    }
  }
  if (/\b(audit\s+(?:env|environment|secrets?)|env\s+audit|missing\s+env)\b/i.test(p)) {
    try {
      const source = params.archiveId ? "zip-archive" : "current-repo";
      const rep = await auditEnvironmentAndSecrets({ source, ownerId: params.ownerId, targetId: params.archiveId });
      evidenceLines.push(
        `Real Environment & Secret Audit (${rep.source}): varsReferenced=${rep.variables.length}, hasEnvExample=${rep.hasEnvExample}, missingFromEnvExample=[${rep.missingFromEnvExample.join(", ") || "none"}], potentialSecretLeaks=${rep.potentialSecretLeaks.length}. ${rep.securityNotice}`
      );
      results.push({ op: "env_audit", ok: true, label: "Env & secret audit", detail: `${rep.variables.length} vars \xB7 ${rep.potentialSecretLeaks.length} alerts` });
    } catch (err) {
      results.push({ op: "env_audit", ok: false, label: "Env audit", detail: err instanceof Error ? err.message : "Failed" });
    }
  }
  if (/\b(search\s+console|ga4|google\s+analytics\s+status|ranking\s+monitor)\b/i.test(p)) {
    const st = getSearchIntegrationsStatus();
    evidenceLines.push(
      `Real Search Integrations Status: GSC connected=${st.googleSearchConsole.connected} (${st.googleSearchConsole.honestNote}) | GA4 connected=${st.googleAnalytics4.connected} (${st.googleAnalytics4.honestNote}) | SERP provider=${st.serpDataProvider.status}`
    );
    results.push({ op: "search_monitoring", ok: true, label: "Search integrations status", detail: `GSC=${st.googleSearchConsole.connected}, GA4=${st.googleAnalytics4.connected}` });
  }
  return { evidenceLines, results, dynamicActions, executedEvents };
}
var platformOpSchema = z3.discriminatedUnion("op", [
  z3.object({ op: z3.literal("workspace_write"), path: z3.string().min(1).max(300), content: z3.string().max(5e5) }),
  z3.object({
    op: z3.literal("workspace_patch"),
    path: z3.string().min(1).max(300),
    startLine: z3.number().int().min(1).optional(),
    endLine: z3.number().int().min(1).optional(),
    replacement: z3.string().max(2e5).optional(),
    search: z3.string().max(2e5).optional(),
    replace: z3.string().max(2e5).optional(),
    replaceAll: z3.boolean().optional()
  }),
  z3.object({ op: z3.literal("workspace_rename"), from: z3.string().min(1).max(300), to: z3.string().min(1).max(300) }),
  z3.object({ op: z3.literal("workspace_delete"), path: z3.string().min(1).max(300) }),
  z3.object({
    op: z3.literal("workspace_lint"),
    path: z3.string().min(1).max(300),
    startLine: z3.number().int().min(1).optional(),
    endLine: z3.number().int().min(1).optional()
  }),
  z3.object({ op: z3.literal("workspace_sync_zip"), archiveId: z3.string().min(1).max(128) }),
  z3.object({ op: z3.literal("static_build"), entryPoint: z3.string().max(300).optional() }),
  z3.object({ op: z3.literal("terminal_run"), command: z3.string().min(1).max(500) }),
  z3.object({ op: z3.literal("terminal_env") }),
  z3.object({
    op: z3.literal("terminal_install"),
    ecosystem: z3.enum(["npm", "pip"]),
    package: z3.string().min(1).max(120)
  }),
  z3.object({
    op: z3.literal("secret_set"),
    name: z3.string().min(2).max(64),
    value: z3.string().min(1).max(8192),
    scope: z3.enum(["workspace", "supabase", "api"]).optional(),
    description: z3.string().max(160).optional()
  }),
  z3.object({ op: z3.literal("secret_delete"), name: z3.string().min(2).max(64) }),
  z3.object({
    op: z3.literal("api_probe"),
    url: z3.string().min(4).max(1e3),
    method: z3.enum(["GET", "HEAD", "POST"]).optional(),
    body: z3.string().max(64e3).optional()
  }),
  z3.object({ op: z3.literal("backend_status") }),
  z3.object({ op: z3.literal("deploy_inspect"), source: z3.enum(["workspace", "zip-archive", "current-repo"]).optional() }),
  z3.object({ op: z3.literal("git_clone"), repoUrl: z3.string().min(5).max(300), branch: z3.string().max(160).optional() }),
  z3.object({ op: z3.literal("git_diff"), cloneId: z3.string().min(4).max(128) }),
  z3.object({
    op: z3.literal("seo_implement"),
    target: z3.enum(["clone", "workspace"]),
    targetId: z3.string().min(1).max(128),
    canonicalUrl: z3.string().min(6).max(500),
    siteName: z3.string().min(1).max(120),
    description: z3.string().min(5).max(320),
    htmlPath: z3.string().max(300).optional()
  }),
  z3.object({ op: z3.literal("firebase_audit"), source: z3.enum(["clone", "workspace", "zip-archive", "current-repo"]).optional(), targetId: z3.string().max(128).optional() }),
  z3.object({ op: z3.literal("supabase_audit"), source: z3.enum(["clone", "workspace", "zip-archive", "current-repo"]).optional(), targetId: z3.string().max(128).optional() }),
  z3.object({ op: z3.literal("env_audit"), source: z3.enum(["clone", "workspace", "zip-archive", "current-repo"]).optional(), targetId: z3.string().max(128).optional() }),
  z3.object({ op: z3.literal("supabase_list_projects") }),
  z3.object({ op: z3.literal("supabase_list_functions"), projectRef: z3.string().min(12).max(32) }),
  z3.object({ op: z3.literal("supabase_list_secrets"), projectRef: z3.string().min(12).max(32) }),
  z3.object({
    op: z3.literal("supabase_set_secret"),
    projectRef: z3.string().min(12).max(32),
    name: z3.string().min(2).max(64),
    value: z3.string().min(1).max(8192)
  }),
  z3.object({
    op: z3.literal("supabase_delete_secret"),
    projectRef: z3.string().min(12).max(32),
    name: z3.string().min(2).max(64)
  }),
  z3.object({ op: z3.literal("github_status") }),
  z3.object({ op: z3.literal("github_list_repos"), limit: z3.number().int().min(1).max(100).optional() }),
  z3.object({ op: z3.literal("github_create_repo"), name: z3.string().min(1).max(100), description: z3.string().max(300).optional(), homepage: z3.string().max(300).optional(), private: z3.boolean().optional(), autoInit: z3.boolean().optional() }),
  z3.object({ op: z3.literal("github_update_repo"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), description: z3.string().max(300).optional(), homepage: z3.string().max(300).optional(), private: z3.boolean().optional(), topics: z3.array(z3.string().max(50)).max(20).optional() }),
  z3.object({ op: z3.literal("github_inspect_repo"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), branch: z3.string().max(160).optional() }),
  z3.object({ op: z3.literal("github_list_collaborators"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), limit: z3.number().int().min(1).max(100).optional() }),
  z3.object({ op: z3.literal("github_read_file"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), path: z3.string().min(1).max(300), branch: z3.string().max(160).optional() }),
  z3.object({ op: z3.literal("github_write_file"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), path: z3.string().min(1).max(300), content: z3.string().max(25e4), message: z3.string().min(1).max(300), branch: z3.string().max(160).optional() }),
  z3.object({ op: z3.literal("github_delete_file"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), path: z3.string().min(1).max(300), message: z3.string().max(300).optional(), branch: z3.string().max(160).optional() }),
  z3.object({ op: z3.literal("github_batch_commit"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), branch: z3.string().max(160).optional(), message: z3.string().min(1).max(300), files: z3.array(z3.object({ path: z3.string().min(1).max(300), content: z3.string().max(25e4) })).min(1).max(40) }),
  z3.object({ op: z3.literal("github_list_branches"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), limit: z3.number().int().min(1).max(100).optional() }),
  z3.object({ op: z3.literal("github_create_branch"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), newBranch: z3.string().min(1).max(160), baseBranch: z3.string().max(160).optional() }),
  z3.object({ op: z3.literal("github_list_commits"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), branch: z3.string().max(160).optional(), limit: z3.number().int().min(1).max(50).optional() }),
  z3.object({ op: z3.literal("github_get_commit"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), sha: z3.string().min(1).max(120) }),
  z3.object({ op: z3.literal("github_compare_refs"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), baseRef: z3.string().min(1).max(160), headRef: z3.string().min(1).max(160) }),
  z3.object({ op: z3.literal("github_search_code"), query: z3.string().min(1).max(200), owner: z3.string().max(100).optional(), repo: z3.string().max(100).optional(), limit: z3.number().int().min(1).max(30).optional() }),
  z3.object({ op: z3.literal("github_list_gists"), limit: z3.number().int().min(1).max(50).optional() }),
  z3.object({ op: z3.literal("github_get_gist"), gistId: z3.string().min(6).max(64) }),
  z3.object({ op: z3.literal("github_create_gist"), description: z3.string().max(200).optional(), public: z3.boolean().optional(), gistFiles: z3.record(z3.string(), z3.string().max(1e5)) }),
  z3.object({ op: z3.literal("github_list_issues"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), state: z3.enum(["open", "closed", "all"]).optional(), limit: z3.number().int().min(1).max(100).optional() }),
  z3.object({ op: z3.literal("github_get_issue"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), issueNumber: z3.number().int().min(1) }),
  z3.object({ op: z3.literal("github_create_issue"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), title: z3.string().min(1).max(250), body: z3.string().max(32e3).optional(), labels: z3.array(z3.string().max(60)).max(10).optional(), assignees: z3.array(z3.string().max(60)).max(10).optional(), milestone: z3.number().int().min(1).optional() }),
  z3.object({ op: z3.literal("github_update_issue"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), issueNumber: z3.number().int().min(1), title: z3.string().max(250).optional(), body: z3.string().max(32e3).optional(), state: z3.enum(["open", "closed"]).optional(), labels: z3.array(z3.string().max(60)).max(10).optional(), assignees: z3.array(z3.string().max(60)).max(10).optional(), milestone: z3.number().int().min(1).optional() }),
  z3.object({ op: z3.literal("github_list_issue_comments"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), issueNumber: z3.number().int().min(1), limit: z3.number().int().min(1).max(100).optional() }),
  z3.object({ op: z3.literal("github_comment_issue"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), issueNumber: z3.number().int().min(1), body: z3.string().min(1).max(32e3) }),
  z3.object({ op: z3.literal("github_list_labels"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), limit: z3.number().int().min(1).max(100).optional() }),
  z3.object({ op: z3.literal("github_create_label"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), name: z3.string().min(1).max(50), color: z3.string().min(6).max(7).optional(), description: z3.string().max(100).optional() }),
  z3.object({ op: z3.literal("github_list_milestones"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), state: z3.enum(["open", "closed", "all"]).optional(), limit: z3.number().int().min(1).max(100).optional() }),
  z3.object({ op: z3.literal("github_create_milestone"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), title: z3.string().min(1).max(150), description: z3.string().max(1e3).optional(), dueOn: z3.string().max(40).optional() }),
  z3.object({ op: z3.literal("github_list_pulls"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), state: z3.enum(["open", "closed", "all"]).optional(), limit: z3.number().int().min(1).max(100).optional() }),
  z3.object({ op: z3.literal("github_get_pull"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), pullNumber: z3.number().int().min(1) }),
  z3.object({ op: z3.literal("github_list_pull_files"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), pullNumber: z3.number().int().min(1) }),
  z3.object({ op: z3.literal("github_create_pull_request"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), title: z3.string().min(1).max(250), newBranch: z3.string().min(1).max(160), baseBranch: z3.string().max(160).optional(), body: z3.string().max(32e3).optional() }),
  z3.object({ op: z3.literal("github_update_pull"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), pullNumber: z3.number().int().min(1), title: z3.string().max(250).optional(), body: z3.string().max(32e3).optional(), state: z3.enum(["open", "closed"]).optional() }),
  z3.object({ op: z3.literal("github_review_pull"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), pullNumber: z3.number().int().min(1), reviewEvent: z3.enum(["COMMENT", "APPROVE", "REQUEST_CHANGES"]).optional(), body: z3.string().max(16e3).optional() }),
  z3.object({ op: z3.literal("github_merge_pull"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), pullNumber: z3.number().int().min(1), mergeMethod: z3.enum(["merge", "squash", "rebase"]).optional(), title: z3.string().max(200).optional() }),
  z3.object({ op: z3.literal("github_list_releases"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), limit: z3.number().int().min(1).max(30).optional() }),
  z3.object({ op: z3.literal("github_create_release"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), tagName: z3.string().min(1).max(80), title: z3.string().max(150).optional(), body: z3.string().max(32e3).optional(), draft: z3.boolean().optional(), prerelease: z3.boolean().optional(), branch: z3.string().max(160).optional() }),
  z3.object({ op: z3.literal("github_bootstrap_runner"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), branch: z3.string().max(160).optional() }),
  z3.object({ op: z3.literal("github_list_workflows"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100) }),
  z3.object({ op: z3.literal("github_trigger_workflow"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), workflowId: z3.string().max(120).optional(), branch: z3.string().max(160).optional(), inputs: z3.record(z3.string(), z3.string().max(2e3)).optional() }),
  z3.object({ op: z3.literal("github_list_workflow_runs"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), limit: z3.number().int().min(1).max(30).optional() }),
  z3.object({ op: z3.literal("github_get_workflow_run"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), runId: z3.number().int().min(1) }),
  z3.object({ op: z3.literal("github_get_workflow_logs"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), runId: z3.number().int().min(1) }),
  z3.object({ op: z3.literal("github_cancel_workflow_run"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), runId: z3.number().int().min(1) }),
  z3.object({ op: z3.literal("github_rerun_workflow_run"), owner: z3.string().min(1).max(100), repo: z3.string().min(1).max(100), runId: z3.number().int().min(1) })
]);
var platformOpsBlockSchema = z3.object({
  ops: z3.array(platformOpSchema).max(25)
});
var PLATFORM_OPS_FENCE_RE = /```(?:json:platform-ops|platform-ops)\s*\n([\s\S]*?)```/i;
async function parseAndExecutePlatformOps(params) {
  const match = PLATFORM_OPS_FENCE_RE.exec(params.rawReply);
  if (!match) {
    return {
      cleanedReply: params.rawReply,
      results: [],
      dynamicActions: [],
      touchedWorkspaceFiles: []
    };
  }
  let cleanedReply = params.rawReply.replace(PLATFORM_OPS_FENCE_RE, "").trim();
  const results = [];
  const dynamicActions = [];
  const touchedFiles = /* @__PURE__ */ new Set();
  const secretsToRedact = [];
  let parsedPayload;
  try {
    const validated = platformOpsBlockSchema.safeParse(JSON.parse(match[1].trim()));
    if (!validated.success) {
      return {
        cleanedReply,
        results: [{ op: "parse", ok: false, label: "Invalid action block", detail: "Schema validation failed; skipped safely." }],
        dynamicActions: [],
        touchedWorkspaceFiles: []
      };
    }
    parsedPayload = validated.data;
  } catch {
    return {
      cleanedReply,
      results: [{ op: "parse", ok: false, label: "Invalid action JSON", detail: "Could not parse json:platform-ops; skipped safely." }],
      dynamicActions: [],
      touchedWorkspaceFiles: []
    };
  }
  for (const op of parsedPayload.ops) {
    if (op.op === "workspace_write") {
      const r = await writeWorkspaceFile(params.ownerId, params.projectId, op.path, op.content);
      if (r.ok) {
        touchedFiles.add(r.path);
        results.push({ op: op.op, ok: true, label: `${r.created ? "Created" : "Updated"} ${r.path}`, detail: `${r.lines} lines`, linesAdded: r.linesAdded, linesRemoved: r.linesRemoved });
      } else {
        results.push({ op: op.op, ok: false, label: `Write ${op.path}`, detail: r.error });
      }
    } else if (op.op === "workspace_patch") {
      const r = await patchWorkspaceFile(params.ownerId, params.projectId, op.path, op);
      if (r.ok) {
        touchedFiles.add(r.path);
        results.push({ op: op.op, ok: true, label: `Patched ${r.path}`, detail: r.mode, linesAdded: r.linesAdded, linesRemoved: r.linesRemoved });
      } else {
        results.push({ op: op.op, ok: false, label: `Patch ${op.path}`, detail: r.error });
      }
    } else if (op.op === "workspace_rename") {
      const r = await renameWorkspaceFile(params.ownerId, params.projectId, op.from, op.to);
      results.push(r.ok ? { op: op.op, ok: true, label: `Renamed ${r.from} \u2192 ${r.to}`, detail: "OK" } : { op: op.op, ok: false, label: `Rename ${op.from}`, detail: r.error });
    } else if (op.op === "workspace_delete") {
      const r = await deleteWorkspaceFile(params.ownerId, params.projectId, op.path);
      results.push(r.ok ? { op: op.op, ok: true, label: `Deleted ${r.path}`, detail: "OK" } : { op: op.op, ok: false, label: `Delete ${op.path}`, detail: r.error });
    } else if (op.op === "workspace_lint") {
      const file = await readWorkspaceFile(params.ownerId, params.projectId, op.path);
      if ("error" in file) {
        results.push({ op: op.op, ok: false, label: `Lint ${op.path}`, detail: file.error });
      } else {
        const rep = await lintCodeContent({ filePath: op.path, content: file.content, startLine: op.startLine, endLine: op.endLine });
        results.push({ op: op.op, ok: rep.ok, label: `Lint ${rep.path}`, detail: `${rep.errorCount} errors, ${rep.warningCount} warnings` });
      }
    } else if (op.op === "workspace_sync_zip") {
      const r = await syncZipArchiveToWorkspace(params.ownerId, params.projectId, op.archiveId);
      results.push(r.ok ? { op: op.op, ok: true, label: `Synced ${r.archiveName}`, detail: `${r.syncedText} text + ${r.syncedBinary} binary` } : { op: op.op, ok: false, label: "Sync ZIP", detail: r.error });
    } else if (op.op === "static_build") {
      const rec = await runStaticBuild({ ownerId: params.ownerId, projectId: params.projectId, entryPoint: op.entryPoint });
      const s = toPublicBuildSummary(rec);
      results.push({
        op: op.op,
        ok: s.status === "succeeded",
        label: `Static build (${s.status})`,
        detail: s.status === "succeeded" ? `${s.outputs.length} files \xB7 ${s.durationMs}ms` : s.errors[0]?.message || "Build failed"
      });
      if (s.status === "succeeded" && s.previewUrl && s.downloadUrl) {
        dynamicActions.push(
          { id: makeId("act"), kind: "open_preview", label: "Open Live Preview", url: s.previewUrl, buildId: s.buildId, variant: "primary" },
          { id: makeId("act"), kind: "download", label: "Download Build ZIP", url: s.downloadUrl, filename: `static-build-${s.buildId.slice(4, 12)}.zip`, variant: "secondary" }
        );
      }
    } else if (op.op === "terminal_run") {
      const r = await runSandboxCommand({ ownerId: params.ownerId, projectId: params.projectId, command: op.command, timeoutMs: 6e4 });
      results.push({
        op: op.op,
        ok: r.exitCode === 0,
        label: `$ ${op.command}`,
        detail: `exit ${r.exitCode ?? "null"} \xB7 ${r.durationMs}ms`
      });
    } else if (op.op === "terminal_env") {
      const env = await probeRuntimeEnvironment(params.ownerId, params.projectId);
      const installed = env.tools.filter((t) => t.installed).map((t) => t.name).join(", ");
      results.push({
        op: op.op,
        ok: true,
        label: "Runtime environment probed",
        detail: `Installed: ${installed || "none"} (root=${env.isRoot})`
      });
    } else if (op.op === "terminal_install") {
      const r = await runPackageInstall({ ownerId: params.ownerId, projectId: params.projectId, ecosystem: op.ecosystem, packageName: op.package, timeoutMs: 9e4 });
      results.push({
        op: op.op,
        ok: r.exitCode === 0,
        label: `${op.ecosystem} install ${op.package}`,
        detail: `exit ${r.exitCode ?? "null"} \xB7 ${r.durationMs}ms`
      });
    } else if (op.op === "secret_set") {
      secretsToRedact.push(op.value);
      const r = upsertOwnerSecret({ ownerId: params.ownerId, name: op.name, value: op.value, scope: op.scope, description: op.description });
      results.push(r.ok ? { op: op.op, ok: true, label: `Saved secret ${r.secret.name}`, detail: `${r.secret.storageMode} \xB7 ${r.secret.maskedPreview}` } : { op: op.op, ok: false, label: `Save secret ${op.name}`, detail: r.error });
    } else if (op.op === "secret_delete") {
      const target = listOwnerSecrets(params.ownerId).find((s) => s.name === op.name.trim().toUpperCase());
      const ok = target ? deleteOwnerSecret(params.ownerId, target.id) : false;
      results.push({ op: op.op, ok, label: `Delete secret ${op.name.toUpperCase()}`, detail: ok ? "Deleted" : "Not found" });
    } else if (op.op === "api_probe") {
      const r = await probeCustomPublicApi({ url: op.url, method: op.method, body: op.body });
      results.push({ op: op.op, ok: r.ok, label: `${r.method} ${r.url}`, detail: r.error || `HTTP ${r.statusCode} \xB7 ${r.latencyMs}ms` });
    } else if (op.op === "backend_status") {
      const s = await getRealBackendStatus(params.ownerId);
      results.push({ op: op.op, ok: s.endpoints.every((e) => e.reachable), label: "Backend status", detail: s.endpoints.map((e) => `${e.name}: ${e.statusCode ?? "ERR"}`).join(", ") });
    } else if (op.op === "deploy_inspect") {
      const r = await inspectDeploymentReadiness({ source: op.source || "workspace", ownerId: params.ownerId, projectId: params.projectId });
      results.push({ op: op.op, ok: true, label: `Deploy check (${r.source})`, detail: `${r.framework} \xB7 ${r.targets.filter((t) => t.detected).length} target(s)` });
    } else if (op.op === "git_clone") {
      try {
        const rec = await clonePublicGitHubRepo({ ownerId: params.ownerId, repoUrl: op.repoUrl, branch: op.branch });
        const pub = toPublicCloneSummary(rec);
        results.push({ op: op.op, ok: true, label: `Cloned ${pub.repoOwner}/${pub.repoName}`, detail: `${pub.architecture.primaryFramework} \xB7 ${pub.fileCount} files` });
        dynamicActions.push({ id: makeId("act"), kind: "download", label: "Download Repo ZIP", url: pub.downloadZipUrl, filename: `${pub.repoName}-optimized.zip`, variant: "primary" });
      } catch (err) {
        results.push({ op: op.op, ok: false, label: "Git clone", detail: err instanceof Error ? err.message : "Failed" });
      }
    } else if (op.op === "git_diff") {
      const r = await getClonedRepoGitDiff(op.cloneId, params.ownerId);
      results.push(r.ok ? { op: op.op, ok: true, label: `Git diff (${r.filesChanged} changed)`, detail: r.status || "Clean" } : { op: op.op, ok: false, label: "Git diff", detail: r.error });
    } else if (op.op === "seo_implement") {
      try {
        const r = await applyAutonomousSeoFixes({
          target: op.target,
          ownerId: params.ownerId,
          targetId: op.targetId,
          canonicalUrl: op.canonicalUrl,
          siteName: op.siteName,
          description: op.description,
          htmlPath: op.htmlPath
        });
        results.push({ op: op.op, ok: true, label: `Applied SEO fixes (${r.filesModified.length} files)`, detail: r.filesModified.join(", ") || "No changes needed" });
        if (op.target === "clone") {
          dynamicActions.push({ id: makeId("act"), kind: "download", label: "Download Optimized ZIP", url: `/api/git/${encodeURIComponent(op.targetId)}/export`, filename: "seo-optimized.zip", variant: "primary" });
        }
      } catch (err) {
        results.push({ op: op.op, ok: false, label: "SEO implement", detail: err instanceof Error ? err.message : "Failed" });
      }
    } else if (op.op === "firebase_audit") {
      try {
        const r = await auditFirebaseHostingConfig({ source: op.source || "current-repo", ownerId: params.ownerId, targetId: op.targetId });
        results.push({ op: op.op, ok: true, label: "Firebase audit", detail: `${r.issues.length} issue(s)` });
      } catch (err) {
        results.push({ op: op.op, ok: false, label: "Firebase audit", detail: err instanceof Error ? err.message : "Failed" });
      }
    } else if (op.op === "supabase_audit") {
      try {
        const r = await auditSupabaseProjectSource({ source: op.source || "current-repo", ownerId: params.ownerId, targetId: op.targetId });
        results.push({ op: op.op, ok: true, label: "Supabase audit", detail: `${r.tablesWithRls.length}/${r.tablesDetected.length} RLS` });
      } catch (err) {
        results.push({ op: op.op, ok: false, label: "Supabase audit", detail: err instanceof Error ? err.message : "Failed" });
      }
    } else if (op.op === "env_audit") {
      try {
        const r = await auditEnvironmentAndSecrets({ source: op.source || "current-repo", ownerId: params.ownerId, targetId: op.targetId });
        results.push({ op: op.op, ok: true, label: "Env audit", detail: `${r.variables.length} vars \xB7 ${r.potentialSecretLeaks.length} alerts` });
      } catch (err) {
        results.push({ op: op.op, ok: false, label: "Env audit", detail: err instanceof Error ? err.message : "Failed" });
      }
    } else if (op.op === "supabase_list_projects") {
      const r = await listSupabaseProjects(params.ownerId);
      results.push(r.ok ? { op: op.op, ok: true, label: "Supabase projects", detail: `${Array.isArray(r.data) ? r.data.length : 0} found` } : { op: op.op, ok: false, label: "Supabase projects", detail: r.error });
    } else if (op.op === "supabase_list_functions") {
      const r = await listSupabaseFunctions(params.ownerId, op.projectRef);
      results.push(r.ok ? { op: op.op, ok: true, label: "Supabase functions", detail: `${Array.isArray(r.data) ? r.data.length : 0} deployed` } : { op: op.op, ok: false, label: "Supabase functions", detail: r.error });
    } else if (op.op === "supabase_list_secrets") {
      const r = await listSupabaseSecrets(params.ownerId, op.projectRef);
      results.push(r.ok ? { op: op.op, ok: true, label: "Supabase secrets", detail: `${Array.isArray(r.data) ? r.data.length : 0} names` } : { op: op.op, ok: false, label: "Supabase secrets", detail: r.error });
    } else if (op.op === "supabase_set_secret") {
      secretsToRedact.push(op.value);
      const r = await setSupabaseSecrets(params.ownerId, op.projectRef, [{ name: op.name, value: op.value }]);
      results.push(r.ok ? { op: op.op, ok: true, label: `Set Supabase ${op.name}`, detail: "Updated" } : { op: op.op, ok: false, label: `Set Supabase ${op.name}`, detail: r.error });
    } else if (op.op === "supabase_delete_secret") {
      const r = await deleteSupabaseSecrets(params.ownerId, op.projectRef, [op.name]);
      results.push(r.ok ? { op: op.op, ok: true, label: `Delete Supabase ${op.name}`, detail: "Deleted" } : { op: op.op, ok: false, label: `Delete Supabase ${op.name}`, detail: r.error });
    } else if (op.op.startsWith("github_")) {
      const action = op.op.replace(/^github_/, "");
      const { op: _opName, ...rest } = op;
      const r = await callGitHubEdgeFunction({ action, ...rest });
      if (r.ok && r.data) {
        if (op.op === "github_status") {
          results.push({ op: op.op, ok: true, label: `GitHub @${String(r.data.login || "")}`, detail: `scopes: ${Array.isArray(r.data.scopes) ? r.data.scopes.join(", ") || "fine-grained" : "n/a"}` });
        } else if (op.op === "github_list_repos") {
          const repos = Array.isArray(r.data.repos) ? r.data.repos : [];
          results.push({ op: op.op, ok: true, label: `GitHub repos (${repos.length})`, detail: repos.slice(0, 8).map((x) => `${x.fullName} (${x.private ? "private" : "public"})`).join(", ") || "none" });
        } else if (op.op === "github_create_repo") {
          results.push({ op: op.op, ok: true, label: `Created repo ${String(r.data.fullName || op.name)}`, detail: `${r.data.private ? "private" : "public"} \xB7 ${String(r.data.htmlUrl || "")}` });
        } else if (op.op === "github_read_file") {
          const content = String(r.data.content || "");
          const baseName = op.path.split("/").pop() || op.path;
          results.push({ op: op.op, ok: true, label: `Read ${op.owner}/${op.repo}:${op.path}`, detail: `${content.length} chars` });
          dynamicActions.push({ id: makeId("act"), kind: "view_code", label: `View ${baseName}`, path: op.path, contentPreview: content.slice(0, 1e5), variant: "secondary" });
        } else if (op.op === "github_write_file") {
          results.push({ op: op.op, ok: true, label: `Committed ${op.path}`, detail: `${String(r.data.commitSha || "")} on ${String(r.data.branch || "default")}` });
        } else if (op.op === "github_delete_file") {
          results.push({ op: op.op, ok: true, label: `Deleted ${op.path}`, detail: `commit ${String(r.data.commitSha || "")}` });
        } else if (op.op === "github_batch_commit") {
          const count = Array.isArray(r.data.filesCommitted) ? r.data.filesCommitted.length : op.files.length;
          results.push({ op: op.op, ok: true, label: `Batch commit (${count} files)`, detail: `${String(r.data.commitSha || "")} on ${String(r.data.branch || "default")}` });
        } else if (op.op === "github_create_branch") {
          results.push({ op: op.op, ok: true, label: `Created branch ${op.newBranch}`, detail: `from ${String(r.data.baseBranch || "default")}` });
        } else if (op.op === "github_bootstrap_runner") {
          results.push({ op: op.op, ok: true, label: "Installed cloud runner workflow", detail: `${String(r.data.workflowPath || "")} \xB7 ${String(r.data.commitSha || "")}` });
        } else if (op.op === "github_trigger_workflow") {
          results.push({ op: op.op, ok: true, label: `Triggered ${String(r.data.workflowId || "workflow")}`, detail: `ref ${String(r.data.ref || "main")}` });
        } else if (op.op === "github_get_workflow_logs") {
          const logs = Array.isArray(r.data.logs) ? r.data.logs : [];
          const combined = logs.map((l) => `=== ${l.file} ===
${l.content}`).join("\n\n");
          results.push({ op: op.op, ok: true, label: `Workflow #${op.runId} logs`, detail: `${logs.length} log file(s)` });
          if (combined) dynamicActions.push({ id: makeId("act"), kind: "view_code", label: `View Run #${op.runId} Logs`, path: `run-${op.runId}.log`, contentPreview: combined.slice(0, 1e5), variant: "primary" });
        } else if (op.op === "github_create_gist") {
          results.push({ op: op.op, ok: true, label: `Created gist ${String(r.data.id || "")}`, detail: String(r.data.htmlUrl || "") });
        } else if (op.op === "github_create_issue") {
          results.push({ op: op.op, ok: true, label: `Created issue #${String(r.data.number || "")}`, detail: op.title });
        } else if (op.op === "github_create_pull_request") {
          results.push({ op: op.op, ok: true, label: `Opened PR #${String(r.data.number || "")}`, detail: op.title });
        } else if (op.op === "github_merge_pull") {
          results.push({ op: op.op, ok: true, label: `Merged PR #${op.pullNumber}`, detail: `${String(r.data.sha || "")}` });
        } else if (op.op === "github_create_release") {
          results.push({ op: op.op, ok: true, label: `Released ${String(r.data.tagName || op.tagName)}`, detail: String(r.data.htmlUrl || "") });
        } else {
          results.push({ op: op.op, ok: true, label: op.op, detail: "Completed via GitHub Edge Function" });
        }
      } else {
        results.push({ op: op.op, ok: false, label: op.op, detail: r.error || "GitHub Edge Function failed." });
      }
    }
  }
  for (const filePath of touchedFiles) {
    const baseName = filePath.split("/").pop() || filePath;
    dynamicActions.push(
      {
        id: makeId("act"),
        kind: "view_code",
        label: `View ${baseName}`,
        path: filePath,
        variant: "secondary"
      },
      {
        id: makeId("act"),
        kind: "download",
        label: baseName,
        url: `/api/workspace/file/download?projectId=${encodeURIComponent(params.projectId)}&path=${encodeURIComponent(filePath)}`,
        filename: baseName,
        variant: "secondary"
      }
    );
  }
  cleanedReply = redactSecretsInText(cleanedReply);
  for (const s of secretsToRedact) {
    if (s.length >= 6) {
      cleanedReply = cleanedReply.split(s).join("[REDACTED_SECRET]");
    }
  }
  const fallbackSummary = results.length > 0 ? results.map((r) => `- **${r.ok ? "OK" : "Failed"}** \xB7 ${r.label}${r.detail ? ` \u2014 ${r.detail}` : ""}`).join("\n") : params.rawReply;
  return {
    cleanedReply: cleanedReply || fallbackSummary,
    results,
    dynamicActions,
    touchedWorkspaceFiles: Array.from(touchedFiles)
  };
}

// server/achievementEngine.ts
function extractFirstGitHubUrl(text) {
  const match = text.match(/https?:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/i);
  if (match) return match[0].replace(/[.,;!?)]+$/, "");
  const shorthand = text.match(/\b(?:repo|repository)\s+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\b/i);
  if (shorthand) return `https://github.com/${shorthand[1]}`;
  return null;
}
function extractFirstWebsiteUrl(text) {
  const match = text.match(/https?:\/\/[^\s"'<>]+/i);
  if (!match) return null;
  const cleaned = match[0].replace(/[.,;!?)]+$/, "");
  if (/^https?:\/\/github\.com\//i.test(cleaned)) return null;
  return cleaned;
}
function extractDomainCandidate(text) {
  const m = text.match(/\b([a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|app|ai|co|xyz|me))\b/i);
  if (!m) return null;
  const domain = m[1].toLowerCase();
  if (domain === "github.com" || domain === "robots.txt" || domain === "sitemap.xml" || domain === "package.json") {
    return null;
  }
  return domain;
}
function extractSafeSandboxCommand(text) {
  const lower = text.toLowerCase();
  if (/\bnode\s+version\b|\bnode\s+-v\b/.test(lower)) return "node -v";
  if (/\bpython\s+version\b|\bpython3?\s+--version\b/.test(lower)) return "python3 --version";
  if (/\b(list|inspect)\s+files?\b|\bsandbox\b|\bls\b/.test(lower)) return "ls";
  return null;
}
function analyzeTaskIntent(prompt, options) {
  const lower = prompt.toLowerCase();
  const extractedGitHubUrl = extractFirstGitHubUrl(prompt);
  const explicitWebUrl = extractFirstWebsiteUrl(prompt);
  const extractedDomain = explicitWebUrl ? null : extractDomainCandidate(prompt);
  const webTarget = explicitWebUrl || (extractedDomain ? `https://${extractedDomain}` : null) || (options?.projectWebsiteUrl && /\b(my site|my website|this site|the website|our site)\b/.test(lower) ? options.projectWebsiteUrl : null);
  const wantsDeployOrDestructive = /\b(deploy\s+to\s+(?:firebase|vercel|production|prod|netlify|cloud)|delete\s+(?:all|database|table|production|files)|drop\s+table|force\s+push|publish\s+to\s+production)\b/i.test(
    prompt
  );
  const hasWebAction = /\b(crawl|audit|seo|scan|inspect|check|analy[sz]e|diagnos|health|performance)\b/.test(lower);
  const hasDiagAction = /\b(dns|tls|ssl|cert|certificate|headers?|robots\.txt|sitemap|diagnos)\b/.test(lower);
  const hasRepoAction = Boolean(extractedGitHubUrl) && /\b(inspect|analy[sz]e|audit|review|check|repo|repository|code|codebase|structure|files|bugs?|errors?)\b/.test(
    lower
  );
  const hasProjectRepoAction = !extractedGitHubUrl && Boolean(options?.projectRepoUrl) && /\b(my repo|our repo|codebase|source code|project files)\b/.test(lower);
  const sandboxCommand = /\b(sandbox|terminal|shell|node\s+version|node\s+-v|python3?\s+--version)\b/.test(lower) ? extractSafeSandboxCommand(prompt) : null;
  const requiresDomainDiagnosis = Boolean(webTarget && (hasDiagAction || hasWebAction && /\b(audit|full|complete)\b/.test(lower)));
  const requiresWebsiteCrawl = Boolean(webTarget && (hasWebAction || explicitWebUrl) && !/^\s*what\s+is\b/.test(lower));
  const requiresRepoInspection = hasRepoAction || hasProjectRepoAction;
  const requiresZipAnalysis = Boolean(options?.hasZipArchive);
  const requiresSandboxCheck = Boolean(sandboxCommand);
  const requiresResearch = Boolean(options?.useSearchGrounding || options?.useMapsGrounding) || /\b(research\s+(?:multiple|competitors|the\s+current|serp|sources|landscape)|compare\s+(?:positioning|competitors|leading)|keyword\s+(?:gaps|research|clusters)|serp\s+landscape)\b/.test(
    lower
  );
  const selectedAgents = [];
  if (requiresDomainDiagnosis) selectedAgents.push("Website Discovery Agent");
  if (requiresWebsiteCrawl) {
    selectedAgents.push("Website Crawler Agent");
    selectedAgents.push("Technical SEO Agent");
  }
  if (requiresRepoInspection || requiresZipAnalysis) selectedAgents.push("Codebase Intelligence Agent");
  if (requiresSandboxCheck) selectedAgents.push("Terminal Execution Agent");
  if (requiresResearch) selectedAgents.push("Web Research Agent");
  if (wantsDeployOrDestructive) selectedAgents.push("Deployment Agent");
  const toolCount = (requiresDomainDiagnosis ? 1 : 0) + (requiresWebsiteCrawl ? 1 : 0) + (requiresRepoInspection ? 1 : 0) + (requiresZipAnalysis ? 1 : 0) + (requiresSandboxCheck ? 1 : 0) + (requiresResearch ? 1 : 0);
  const isMultiStage = toolCount >= 1 || wantsDeployOrDestructive && Boolean(webTarget || extractedGitHubUrl);
  return {
    isMultiStage,
    requiresWebsiteCrawl,
    requiresDomainDiagnosis,
    requiresRepoInspection,
    requiresZipAnalysis,
    requiresSandboxCheck,
    requiresResearch,
    requestsDeploymentOrDestructiveAction: wantsDeployOrDestructive,
    extractedWebsiteUrl: webTarget,
    extractedGitHubUrl: extractedGitHubUrl || (hasProjectRepoAction ? options?.projectRepoUrl || null : null),
    extractedDomain,
    sandboxCommand,
    selectedAgents: selectedAgents.length > 0 ? ["Master Orchestrator Agent", ...selectedAgents] : ["Master Orchestrator Agent"]
  };
}
function detectAchievementFromEvent(event, emittedKeys) {
  if (!event.evidence || typeof event.evidence !== "object") {
    return null;
  }
  let candidate = null;
  switch (event.eventType) {
    case "domain_diagnosed": {
      if (event.status !== "completed" && event.status !== "recovered") return null;
      const domain = String(event.evidence.domain || event.evidence.url || "").trim();
      if (!domain) return null;
      const aCount = Number(event.evidence.aRecords ?? 0);
      const mxCount = Number(event.evidence.mxRecords ?? 0);
      const statusCode = event.evidence.statusCode != null ? String(event.evidence.statusCode) : "n/a";
      const tlsValid = Boolean(event.evidence.tlsAuthorized);
      candidate = {
        dedupeKey: `domain_diagnosed:${domain.toLowerCase()}`,
        category: "website_intelligence",
        title: `Domain & security diagnostics completed for ${domain}`,
        complexity: "normal",
        verificationStatus: "verified",
        supportingEventIds: [event.id],
        evidenceSummary: event.evidence,
        metrics: {
          domain,
          httpStatus: statusCode,
          aRecords: aCount,
          mxRecords: mxCount,
          tlsStatus: tlsValid ? "Valid" : "Unverified"
        }
      };
      break;
    }
    case "crawl_completed": {
      if (event.status !== "completed" && event.status !== "recovered") return null;
      const pagesCrawled = Number(event.evidence.pagesCrawled ?? 0);
      if (pagesCrawled <= 0) return null;
      const targetUrl = String(event.evidence.targetUrl || "").trim();
      const overallScore = Number(event.evidence.overallScore ?? 0);
      const issueCount = Number(event.evidence.issueCount ?? 0);
      const criticalCount = Number(event.evidence.criticalCount ?? 0);
      const highCount = Number(event.evidence.highCount ?? 0);
      candidate = {
        dedupeKey: `crawl_completed:${targetUrl.toLowerCase()}`,
        category: "website_intelligence",
        title: `Technical SEO audit completed (${pagesCrawled} page${pagesCrawled === 1 ? "" : "s"})`,
        complexity: issueCount >= 4 ? "significant" : "normal",
        verificationStatus: "verified",
        supportingEventIds: [event.id],
        evidenceSummary: event.evidence,
        metrics: {
          pagesCrawled,
          heuristicHealthScore: `${overallScore}/100`,
          totalIssues: issueCount,
          criticalIssues: criticalCount,
          highIssues: highCount
        }
      };
      break;
    }
    case "repo_inspected": {
      if (event.status !== "completed" && event.status !== "recovered") return null;
      const repo = String(event.evidence.repo || "").trim();
      const fileCount = Number(event.evidence.fileCount ?? 0);
      if (!repo || fileCount <= 0) return null;
      candidate = {
        dedupeKey: `repo_inspected:${repo.toLowerCase()}`,
        category: "code_engineering",
        title: `Codebase analysis completed for ${repo}`,
        complexity: "complex",
        verificationStatus: "verified",
        supportingEventIds: [event.id],
        evidenceSummary: event.evidence,
        metrics: {
          repository: repo,
          framework: String(event.evidence.framework || "Unknown"),
          filesIndexed: fileCount,
          securityFindings: Number(event.evidence.securityFindingsCount ?? 0),
          seoFindings: Number(event.evidence.seoFindingsCount ?? 0)
        }
      };
      break;
    }
    case "sandbox_executed": {
      if (event.status !== "completed") return null;
      const cmd = String(event.evidence.command || "").trim();
      if (!cmd) return null;
      candidate = {
        dedupeKey: `sandbox_executed:${cmd}`,
        category: "testing",
        title: `Sandbox verification completed (${cmd})`,
        complexity: "small",
        verificationStatus: "verified",
        supportingEventIds: [event.id],
        evidenceSummary: event.evidence,
        metrics: {
          command: cmd,
          exitCode: Number(event.evidence.exitCode ?? 0),
          durationMs: event.durationMs
        }
      };
      break;
    }
    case "research_completed": {
      if (event.status !== "completed" && event.status !== "recovered") return null;
      const query = String(event.evidence.query || "").trim();
      const sourceCount = Number(event.evidence.sourceCount ?? 0);
      if (!query) return null;
      candidate = {
        dedupeKey: `research_completed:${query.toLowerCase().slice(0, 80)}`,
        category: "research",
        title: sourceCount > 0 ? `Research completed with ${sourceCount} verified source${sourceCount === 1 ? "" : "s"}` : "Research analysis completed",
        complexity: sourceCount >= 3 ? "significant" : "normal",
        verificationStatus: sourceCount > 0 ? "verified" : "partial",
        supportingEventIds: [event.id],
        evidenceSummary: event.evidence,
        metrics: {
          query,
          verifiedSources: sourceCount
        }
      };
      break;
    }
    case "recovery_succeeded": {
      const action = String(event.evidence.action || "operation").trim();
      candidate = {
        dedupeKey: `recovery_succeeded:${action.toLowerCase()}`,
        category: "general",
        title: `Recovered from temporary issue during ${action}`,
        complexity: "error",
        verificationStatus: "verified",
        supportingEventIds: [event.id],
        evidenceSummary: event.evidence,
        metrics: {
          recoveredAction: action
        }
      };
      break;
    }
    case "tool_failed": {
      const tool = String(event.evidence.tool || event.actor || "tool").trim();
      const errorMsg = String(event.evidence.error || "Unknown error").trim();
      candidate = {
        dedupeKey: `tool_failed:${tool}:${errorMsg.slice(0, 48)}`,
        category: "general",
        title: `Issue encountered during ${tool}`,
        complexity: "error",
        verificationStatus: "failed",
        supportingEventIds: [event.id],
        evidenceSummary: event.evidence,
        metrics: {
          tool
        }
      };
      break;
    }
    case "approval_gated":
    default:
      return null;
  }
  if (!candidate || emittedKeys.has(candidate.dedupeKey)) {
    return null;
  }
  emittedKeys.add(candidate.dedupeKey);
  return candidate;
}
function getSummaryStyleInstruction(complexity) {
  switch (complexity) {
    case "small":
      return "Write 1\u20132 concise natural sentences summarizing what succeeded.";
    case "normal":
      return "Write 2\u20133 natural sentences highlighting the real findings and why they matter.";
    case "complex":
    case "significant":
      return "Write a short natural paragraph followed by 2\u20134 concise bullet points with actual verified metrics.";
    case "error":
      return "Write 2\u20133 clear, honest sentences explaining what failed or recovered and what remains intact.";
    case "milestone":
      return "Write a structured, concise milestone summary grounded strictly in the provided metrics.";
  }
}
function buildInitialAcknowledgement(intent) {
  const parts = [];
  if (intent.requiresDomainDiagnosis && intent.requiresWebsiteCrawl) {
    parts.push("inspect the domain, DNS/TLS setup, and crawl accessible pages for technical SEO issues");
  } else if (intent.requiresDomainDiagnosis) {
    parts.push("check the domain DNS records, TLS certificate, and HTTP security headers");
  } else if (intent.requiresWebsiteCrawl) {
    parts.push("crawl the accessible pages and run a technical SEO audit");
  }
  if (intent.requiresRepoInspection) {
    parts.push("analyze the repository structure and review key findings");
  }
  if (intent.requiresZipAnalysis) {
    parts.push("read the extracted archive files, analyze the structure, and prepare your summary or debugging findings");
  }
  if (intent.requiresSandboxCheck) {
    parts.push("run a safe sandbox verification check");
  }
  if (intent.requiresResearch) {
    parts.push("gather research findings and verify available sources");
  }
  if (parts.length === 0) {
    return "I\u2019m reviewing your request now and will share verified updates as meaningful results come in.";
  }
  const joined = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
  const deployNote = intent.requestsDeploymentOrDestructiveAction ? " I will pause for your explicit confirmation before any deployment or destructive action." : "";
  return `I\u2019ll ${joined}.${deployNote}`;
}

// server/staticWebsiteBuilder.ts
import fs7 from "node:fs/promises";
import path7 from "node:path";
import * as cheerio4 from "cheerio";
import * as esbuild3 from "esbuild";
import { z as z4 } from "zod";
var WEBSITE_BUILD_PHASE_LABELS = {
  thinking: "Thinking",
  working: "Working",
  crafting: "Crafting",
  coding: "Coding",
  validating: "Validating",
  checking_quality: "Checking Code Quality",
  checking_errors: "Check For Errors",
  checking_preview: "Check Preview",
  delivering: "Deliver Results"
};
var ALLOWED_STATIC_EXTENSIONS = /* @__PURE__ */ new Set([
  ".html",
  ".htm",
  ".css",
  ".js",
  ".mjs",
  ".json",
  ".sh",
  ".md",
  ".txt",
  ".xml",
  ".svg",
  ".csv",
  ".webmanifest"
]);
var DISALLOWED_FRAMEWORK_EXTENSIONS = /* @__PURE__ */ new Set([
  ".tsx",
  ".ts",
  ".jsx",
  ".mts",
  ".cts",
  ".vue",
  ".svelte",
  ".php",
  ".py",
  ".rb",
  ".go",
  ".rs",
  ".java",
  ".cs",
  ".exe",
  ".dll",
  ".sh~"
]);
var MAX_WEBSITE_FILES = 60;
var MAX_SINGLE_FILE_BYTES3 = 25e4;
var MAX_TOTAL_SITE_BYTES = 4e6;
var VENDOR_SKIP_RE2 = /(^|\/)(node_modules|\.git|\.next|dist|build|coverage|__pycache__)(\/|$)/i;
var WebsiteFilesPayloadSchema = z4.object({
  title: z4.string().min(1).max(120).optional(),
  summary: z4.string().max(1e3).optional(),
  files: z4.array(
    z4.object({
      path: z4.string().min(1).max(260),
      content: z4.string().max(MAX_SINGLE_FILE_BYTES3)
    })
  ).min(1).max(MAX_WEBSITE_FILES)
});
function detectsWebsiteBuildIntent(prompt) {
  const lower = prompt.trim().toLowerCase();
  if (!lower) return false;
  if (/^\s*(how (do|can|to)|what is|explain|why does|compare|audit|crawl|diagnose)\b/.test(lower)) {
    if (!/\b(and\s+(build|create|generate|make)|build me|create me|generate me)\b/.test(lower)) {
      return false;
    }
  }
  const hasAction = /\b(build|create|generate|make|design|craft|code|develop|scaffold|put together|produce)\b/.test(
    lower
  );
  const hasWebTarget = /\b(website|web\s*site|web\s*page|webpage|landing\s*page|portfolio(\s+site)?|homepage|home\s*page|static\s+site|static\s+page|multi-?page\s+site|html(\s*,\s*css|\s+and\s+css|\s+site|\s+page|\s+app)?|frontend\s+site|site\s+with\s+html)\b/.test(
    lower
  );
  const hasNamedPage = hasAction && /\b(a|an|my|the|simple|modern|responsive|minimal|clean|full|complete|beautiful|static)\s+(?:[a-z0-9-]+\s+){0,3}(page|site|website|portfolio|storefront|dashboard\s+page|blog|docs\s+site|documentation\s+site|product\s+page|pricing\s+page|agency\s+site|resume\s+site)\b/.test(
    lower
  );
  const isBackendOnly = /\b(supabase\s+migration|edge\s+function|github\s+action|pull\s+request|sql\s+table|api\s+probe)\b/.test(
    lower
  );
  if (isBackendOnly && !hasWebTarget) return false;
  return hasAction && hasWebTarget || hasNamedPage;
}
function validateStaticFilePath(rawPath) {
  const cleanPath = sanitizeArchiveEntryPath(rawPath);
  if (!cleanPath) {
    return { ok: false, reason: "Invalid or unsafe path (traversal or absolute path blocked)." };
  }
  if (VENDOR_SKIP_RE2.test(cleanPath)) {
    return { ok: false, reason: "Vendor/build directories are not allowed in static website source." };
  }
  if (isSensitiveArchivePath(cleanPath)) {
    return { ok: false, reason: "Sensitive/secret filenames (.env, keys, credentials) are blocked." };
  }
  const ext = path7.posix.extname(cleanPath).toLowerCase();
  if (DISALLOWED_FRAMEWORK_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      reason: `Extension "${ext}" is not permitted in static-only mode (use pure HTML, CSS, JS, JSON, SH, MD, SVG, XML, or TXT).`
    };
  }
  if (!ALLOWED_STATIC_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      reason: `Unsupported file extension "${ext || "(none)"}" for pure static website builds.`
    };
  }
  return { ok: true, cleanPath, ext };
}
function parseWebsiteFilesFromAI(rawReply) {
  const blockRe = /```(?:json:website-files|website-files)\s*\n([\s\S]*?)```/i;
  const match = blockRe.exec(rawReply);
  if (!match) {
    return {
      ok: false,
      files: [],
      error: "AI response did not include a ```json:website-files code block.",
      cleanedReply: rawReply.trim()
    };
  }
  const cleanedReply = rawReply.replace(match[0], "").trim();
  let parsedJson;
  try {
    parsedJson = JSON.parse(match[1].trim());
  } catch (err) {
    return {
      ok: false,
      files: [],
      error: `Invalid JSON inside website-files block: ${err instanceof Error ? err.message : "parse error"}`,
      cleanedReply
    };
  }
  const validated = WebsiteFilesPayloadSchema.safeParse(parsedJson);
  if (!validated.success) {
    return {
      ok: false,
      files: [],
      error: `Website files payload validation failed: ${validated.error.issues.map((i) => i.message).slice(0, 3).join("; ")}`,
      cleanedReply
    };
  }
  return {
    ok: true,
    title: validated.data.title,
    summary: validated.data.summary,
    files: validated.data.files,
    cleanedReply
  };
}
async function writeWebsiteProjectFiles(params) {
  const workspaceDir = await ensureWorkspace(params.ownerId, params.projectId);
  const resolvedBase = path7.resolve(workspaceDir);
  if (params.cleanWorkspace) {
    const existing = await fs7.readdir(resolvedBase).catch(() => []);
    for (const entry of existing) {
      const target = path7.resolve(resolvedBase, entry);
      if (target.startsWith(resolvedBase + path7.sep)) {
        await fs7.rm(target, { recursive: true, force: true }).catch(() => {
        });
      }
    }
  }
  const written = [];
  const rejected = [];
  let totalBytes = 0;
  for (const file of params.files.slice(0, MAX_WEBSITE_FILES)) {
    const check = validateStaticFilePath(file.path);
    if (!check.ok) {
      rejected.push({ path: file.path, reason: check.reason });
      continue;
    }
    const contentBuf = Buffer.from(file.content, "utf8");
    if (contentBuf.byteLength > MAX_SINGLE_FILE_BYTES3) {
      rejected.push({
        path: check.cleanPath,
        reason: `Exceeds max single file size (${MAX_SINGLE_FILE_BYTES3} bytes).`
      });
      continue;
    }
    if (totalBytes + contentBuf.byteLength > MAX_TOTAL_SITE_BYTES) {
      rejected.push({
        path: check.cleanPath,
        reason: `Exceeds total static site size cap (${MAX_TOTAL_SITE_BYTES} bytes).`
      });
      continue;
    }
    const absTarget = path7.resolve(resolvedBase, check.cleanPath);
    if (!absTarget.startsWith(resolvedBase + path7.sep)) {
      rejected.push({ path: file.path, reason: "Resolved path escaped workspace boundary." });
      continue;
    }
    await fs7.mkdir(path7.dirname(absTarget), { recursive: true });
    await fs7.writeFile(absTarget, contentBuf);
    totalBytes += contentBuf.byteLength;
    written.push({ path: check.cleanPath, sizeBytes: contentBuf.byteLength });
  }
  return {
    ok: written.length > 0 && rejected.length === 0,
    written,
    rejected,
    totalBytes
  };
}
async function listWorkspaceStaticFiles(rootDir, curDir, out) {
  const entries = await fs7.readdir(curDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const abs = path7.join(curDir, entry.name);
    const rel = path7.relative(rootDir, abs).replace(/\\/g, "/");
    if (VENDOR_SKIP_RE2.test(rel) || isSensitiveArchivePath(rel)) continue;
    if (entry.isDirectory()) {
      await listWorkspaceStaticFiles(rootDir, abs, out);
    } else if (entry.isFile()) {
      const st = await fs7.stat(abs);
      out.push({ rel, sizeBytes: st.size });
    }
  }
}
function isLocalRef(rawRef) {
  const ref = rawRef.trim();
  if (!ref) return false;
  if (/^(https?:|mailto:|tel:|data:|blob:|javascript:|\/\/|#)/i.test(ref)) return false;
  return true;
}
function resolveRelativeSiteRef(fromHtmlRel, rawRef) {
  const stripped = rawRef.split("#")[0].split("?")[0].trim();
  if (!stripped) return null;
  if (stripped.startsWith("/")) {
    return sanitizeArchiveEntryPath(stripped.replace(/^\/+/, ""));
  }
  const dir = path7.posix.dirname(fromHtmlRel);
  const joined = dir === "." ? stripped : path7.posix.join(dir, stripped);
  return sanitizeArchiveEntryPath(joined);
}
async function validateStaticSiteStructure(params) {
  const workspaceDir = await ensureWorkspace(params.ownerId, params.projectId);
  const resolvedBase = path7.resolve(workspaceDir);
  const fileList = [];
  await listWorkspaceStaticFiles(resolvedBase, resolvedBase, fileList);
  fileList.sort((a, b) => a.rel.localeCompare(b.rel));
  const fileSet = new Set(fileList.map((f) => f.rel));
  const folderSet = /* @__PURE__ */ new Set();
  const filesByType = {};
  const pages = [];
  const referencedAssets = /* @__PURE__ */ new Set();
  const brokenReferences = [];
  const issues = [];
  let totalBytes = 0;
  for (const f of fileList) {
    totalBytes += f.sizeBytes;
    const dir = path7.posix.dirname(f.rel);
    if (dir && dir !== ".") {
      const segs = dir.split("/");
      let cur = "";
      for (const s of segs) {
        cur = cur ? `${cur}/${s}` : s;
        folderSet.add(cur);
      }
    }
    const ext = path7.posix.extname(f.rel).toLowerCase() || "(no-ext)";
    filesByType[ext] = (filesByType[ext] || 0) + 1;
    if (ext === ".html" || ext === ".htm") {
      pages.push(f.rel);
    }
  }
  const hasIndexHtml = fileSet.has("index.html");
  if (!hasIndexHtml) {
    issues.push({
      file: "index.html",
      severity: "error",
      category: "structure",
      message: 'Missing required root entry file "index.html".'
    });
  }
  for (const page of pages) {
    const abs = path7.resolve(resolvedBase, page);
    if (!abs.startsWith(resolvedBase + path7.sep)) continue;
    const html = await fs7.readFile(abs, "utf8").catch(() => "");
    if (!html) continue;
    if (!/<!doctype\s+html>/i.test(html)) {
      issues.push({
        file: page,
        line: 1,
        severity: "warning",
        category: "structure",
        message: "Missing <!DOCTYPE html> declaration at top of document."
      });
    }
    const $ = cheerio4.load(html);
    if (!$("html").attr("lang")) {
      issues.push({
        file: page,
        severity: "warning",
        category: "accessibility",
        message: "Missing lang attribute on <html> element."
      });
    }
    if (!$('meta[name="viewport"]').length) {
      issues.push({
        file: page,
        severity: "warning",
        category: "seo",
        message: 'Missing <meta name="viewport"> for responsive display.'
      });
    }
    if (!$("title").text().trim()) {
      issues.push({
        file: page,
        severity: "warning",
        category: "seo",
        message: "Missing or empty <title> tag."
      });
    }
    const refSelectors = [
      { sel: "link[href]", attr: "href" },
      { sel: "script[src]", attr: "src" },
      { sel: "img[src]", attr: "src" },
      { sel: "a[href]", attr: "href" },
      { sel: "source[src]", attr: "src" }
    ];
    for (const { sel, attr } of refSelectors) {
      $(sel).each((_, el) => {
        const raw = $(el).attr(attr) || "";
        if (/^\s*javascript:/i.test(raw)) {
          issues.push({
            file: page,
            severity: "error",
            category: "security",
            message: `Blocked unsafe javascript: URL in ${attr}="${raw.slice(0, 60)}".`
          });
          return;
        }
        if (!isLocalRef(raw)) return;
        const resolved = resolveRelativeSiteRef(page, raw);
        if (!resolved) {
          brokenReferences.push({ file: page, ref: raw, attr });
          issues.push({
            file: page,
            severity: "error",
            category: "structure",
            message: `Invalid local reference "${raw}" in <${el.tagName || "el"} ${attr}>.`
          });
          return;
        }
        if (fileSet.has(resolved)) {
          referencedAssets.add(resolved);
        } else if (attr === "href" && fileSet.has(`${resolved}/index.html`)) {
          referencedAssets.add(`${resolved}/index.html`);
        } else {
          brokenReferences.push({ file: page, ref: raw, attr });
          issues.push({
            file: page,
            severity: "error",
            category: "structure",
            message: `Broken local reference "${raw}" (expected file "${resolved}" not found).`
          });
        }
      });
    }
  }
  const unusedAssets = fileList.map((f) => f.rel).filter((rel) => {
    if (rel === "index.html" || pages.includes(rel)) return false;
    if (/\.(md|txt|sh|xml|webmanifest)$/i.test(rel)) return false;
    return !referencedAssets.has(rel);
  });
  const filteredUnused = [];
  if (unusedAssets.length > 0) {
    const jsTexts = [];
    for (const f of fileList) {
      if (/\.(js|mjs|css)$/i.test(f.rel)) {
        const abs = path7.resolve(resolvedBase, f.rel);
        if (abs.startsWith(resolvedBase + path7.sep)) {
          jsTexts.push(await fs7.readFile(abs, "utf8").catch(() => ""));
        }
      }
    }
    const combinedCode = jsTexts.join("\n");
    for (const asset of unusedAssets) {
      const base = path7.posix.basename(asset);
      if (combinedCode.includes(asset) || combinedCode.includes(base)) continue;
      filteredUnused.push(asset);
    }
  }
  const hasError = issues.some((i) => i.severity === "error");
  return {
    ok: hasIndexHtml && !hasError,
    hasIndexHtml,
    entryFile: hasIndexHtml ? "index.html" : pages[0],
    totalFiles: fileList.length,
    totalBytes,
    folders: Array.from(folderSet).sort(),
    filesByType,
    pages,
    brokenReferences,
    unusedAssets: filteredUnused,
    issues
  };
}
function checkCssBalance(content, file, issues) {
  let depth = 0;
  let inComment = false;
  let quote = null;
  let line = 1;
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    const next = content[i + 1];
    if (ch === "\n") line += 1;
    if (inComment) {
      if (ch === "*" && next === "/") {
        inComment = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      inComment = true;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "{") depth += 1;
    if (ch === "}") {
      depth -= 1;
      if (depth < 0) {
        issues.push({
          file,
          line,
          severity: "error",
          category: "syntax",
          message: 'Unexpected closing brace "}" in CSS.'
        });
        depth = 0;
      }
    }
  }
  if (inComment) {
    issues.push({
      file,
      line,
      severity: "error",
      category: "syntax",
      message: 'Unclosed CSS comment "/* ...".'
    });
  }
  if (quote) {
    issues.push({
      file,
      line,
      severity: "error",
      category: "syntax",
      message: `Unclosed CSS string literal (${quote}).`
    });
  }
  if (depth !== 0) {
    issues.push({
      file,
      line,
      severity: "error",
      category: "syntax",
      message: `Unbalanced CSS braces (${depth} unclosed "{").`
    });
  }
}
async function debugAndLintStaticSite(params) {
  const workspaceDir = await ensureWorkspace(params.ownerId, params.projectId);
  const resolvedBase = path7.resolve(workspaceDir);
  const fileList = [];
  await listWorkspaceStaticFiles(resolvedBase, resolvedBase, fileList);
  fileList.sort((a, b) => a.rel.localeCompare(b.rel));
  const issues = params.structure ? [...params.structure.issues] : [];
  let checkedFiles = 0;
  for (const f of fileList) {
    const abs = path7.resolve(resolvedBase, f.rel);
    if (!abs.startsWith(resolvedBase + path7.sep)) continue;
    const ext = path7.posix.extname(f.rel).toLowerCase();
    if (!ALLOWED_STATIC_EXTENSIONS.has(ext) && ext !== ".svg") {
      issues.push({
        file: f.rel,
        severity: "warning",
        category: "quality",
        message: `Non-standard static extension "${ext || "(none)"}" found in workspace.`
      });
      continue;
    }
    const content = await fs7.readFile(abs, "utf8").catch(() => "");
    checkedFiles += 1;
    if (ext === ".js" || ext === ".mjs") {
      try {
        await esbuild3.transform(content, {
          loader: "js",
          target: "es2020",
          logLevel: "silent"
        });
      } catch (err) {
        const eb = err;
        if (Array.isArray(eb.errors) && eb.errors.length > 0) {
          for (const e of eb.errors.slice(0, 5)) {
            issues.push({
              file: f.rel,
              line: e.location?.line,
              column: e.location?.column,
              severity: "error",
              category: "syntax",
              message: redactSecretsInText(e.text)
            });
          }
        } else {
          issues.push({
            file: f.rel,
            severity: "error",
            category: "syntax",
            message: redactSecretsInText(err instanceof Error ? err.message : "JS syntax error")
          });
        }
      }
      if (/\beval\s*\(|\bnew\s+Function\s*\(/.test(content)) {
        issues.push({
          file: f.rel,
          severity: "warning",
          category: "security",
          message: "Avoid eval() or new Function() in client-side scripts."
        });
      }
      if (/\bdocument\.write\s*\(/.test(content)) {
        issues.push({
          file: f.rel,
          severity: "warning",
          category: "security",
          message: "Avoid document.write(); use DOM methods (createElement/textContent)."
        });
      }
      if (/\.(?:innerHTML|outerHTML)\s*=/.test(content)) {
        issues.push({
          file: f.rel,
          severity: "info",
          category: "security",
          message: "Uses innerHTML/outerHTML \u2014 prefer textContent or createElement when rendering dynamic text."
        });
      }
    } else if (ext === ".json" || ext === ".webmanifest") {
      try {
        JSON.parse(content);
      } catch (err) {
        issues.push({
          file: f.rel,
          severity: "error",
          category: "syntax",
          message: `Invalid JSON: ${err instanceof Error ? err.message : "parse error"}`
        });
      }
    } else if (ext === ".css") {
      checkCssBalance(content, f.rel, issues);
    } else if (ext === ".html" || ext === ".htm") {
      const $ = cheerio4.load(content);
      const imgsMissingAlt = $("img:not([alt])").length;
      if (imgsMissingAlt > 0) {
        issues.push({
          file: f.rel,
          severity: "warning",
          category: "accessibility",
          message: `${imgsMissingAlt} <img> element(s) missing alt attribute.`
        });
      }
      const seenIds = /* @__PURE__ */ new Set();
      const dupIds = /* @__PURE__ */ new Set();
      $("[id]").each((_, el) => {
        const id = ($(el).attr("id") || "").trim();
        if (!id) return;
        if (seenIds.has(id)) dupIds.add(id);
        seenIds.add(id);
      });
      if (dupIds.size > 0) {
        issues.push({
          file: f.rel,
          severity: "warning",
          category: "quality",
          message: `Duplicate HTML id attribute(s): ${Array.from(dupIds).slice(0, 5).join(", ")}.`
        });
      }
      const inlineScripts = $("script:not([src])");
      for (let i = 0; i < inlineScripts.length; i += 1) {
        const node = inlineScripts.eq(i);
        const type = (node.attr("type") || "").toLowerCase();
        if (type && !["text/javascript", "application/javascript", "module"].includes(type)) {
          if (type === "application/ld+json") {
            try {
              JSON.parse(node.text().trim() || "{}");
            } catch (err) {
              issues.push({
                file: f.rel,
                severity: "error",
                category: "syntax",
                message: `Invalid JSON-LD block: ${err instanceof Error ? err.message : "parse error"}`
              });
            }
          }
          continue;
        }
        const js = node.text();
        if (!js.trim()) continue;
        try {
          await esbuild3.transform(js, { loader: "js", target: "es2020", logLevel: "silent" });
        } catch (err) {
          const eb = err;
          issues.push({
            file: f.rel,
            severity: "error",
            category: "syntax",
            message: `Inline <script> syntax error: ${redactSecretsInText(eb.errors?.[0]?.text || (err instanceof Error ? err.message : "syntax error"))}`
          });
        }
      }
    } else if (ext === ".sh") {
      const firstLine = content.split(/\r?\n/)[0] || "";
      if (!firstLine.startsWith("#!")) {
        issues.push({
          file: f.rel,
          line: 1,
          severity: "warning",
          category: "quality",
          message: "Shell script missing shebang (e.g., #!/usr/bin/env bash or #!/bin/sh)."
        });
      }
      if (/\brm\s+-rf\s+\/(\s|$)/.test(content)) {
        issues.push({
          file: f.rel,
          severity: "error",
          category: "security",
          message: "Blocked destructive root deletion pattern in shell script."
        });
      }
    }
  }
  const errorCount = issues.filter((i) => i.severity === "error").length;
  const warningCount = issues.filter((i) => i.severity === "warning").length;
  const infoCount = issues.filter((i) => i.severity === "info").length;
  const rawScore = 100 - errorCount * 18 - warningCount * 5 - infoCount * 1;
  const qualityScore = Math.max(0, Math.min(100, rawScore));
  return {
    ok: errorCount === 0,
    errorCount,
    warningCount,
    infoCount,
    qualityScore,
    qualityScoreLabel: "heuristic static quality score (0-100)",
    checkedFiles,
    issues
  };
}
async function buildAndPackageStaticWebsite(params) {
  const projectTitle = params.title || "Static Website";
  const errors = [];
  let writtenFiles = [];
  let rejectedFiles = [];
  if (params.files && params.files.length > 0) {
    const wr = await writeWebsiteProjectFiles({
      ownerId: params.ownerId,
      projectId: params.projectId,
      files: params.files,
      cleanWorkspace: params.cleanWorkspace
    });
    writtenFiles = wr.written;
    rejectedFiles = wr.rejected;
    for (const rej of rejList(wr.rejected)) errors.push(rej);
  }
  const workspaceDir = await ensureWorkspace(params.ownerId, params.projectId);
  const structure = await validateStaticSiteStructure({
    ownerId: params.ownerId,
    projectId: params.projectId
  });
  const lint = await debugAndLintStaticSite({
    ownerId: params.ownerId,
    projectId: params.projectId,
    structure
  });
  if (!structure.hasIndexHtml) {
    errors.push("Cannot build preview: index.html is missing.");
    return {
      ok: false,
      projectTitle,
      workspaceDir,
      previewVerified: false,
      previewByteSize: 0,
      structure,
      lint,
      writtenFiles,
      rejectedFiles,
      errors
    };
  }
  const buildRec = await runStaticBuild({
    ownerId: params.ownerId,
    projectId: params.projectId,
    pureStatic: true
  });
  if (buildRec.status !== "succeeded") {
    for (const e of buildRec.errors) {
      errors.push(e.message);
    }
    return {
      ok: false,
      projectTitle,
      workspaceDir,
      build: {
        buildId: buildRec.buildId,
        status: buildRec.status,
        durationMs: buildRec.durationMs,
        totalSizeBytes: buildRec.totalSizeBytes,
        outputs: buildRec.outputs
      },
      previewVerified: false,
      previewByteSize: 0,
      structure,
      lint,
      writtenFiles,
      rejectedFiles,
      errors
    };
  }
  const previewCheck = await readPreviewAsset(buildRec.buildId, "index.html");
  const previewVerified = Boolean(previewCheck && previewCheck.buffer.byteLength > 0);
  const zipCheck = await buildDistZipBuffer(buildRec.buildId, params.ownerId);
  return {
    ok: previewVerified && errors.length === 0 && lint.errorCount === 0,
    projectTitle,
    workspaceDir,
    build: {
      buildId: buildRec.buildId,
      status: buildRec.status,
      durationMs: buildRec.durationMs,
      previewUrl: buildRec.previewUrl,
      downloadUrl: buildRec.downloadUrl,
      totalSizeBytes: buildRec.totalSizeBytes,
      outputs: buildRec.outputs,
      zipSizeBytes: zipCheck?.buffer.byteLength
    },
    previewVerified,
    previewByteSize: previewCheck?.buffer.byteLength || 0,
    structure,
    lint,
    writtenFiles,
    rejectedFiles,
    errors
  };
}
function rejList(rejected) {
  return rejected.map((r) => `Rejected "${r.path}": ${r.reason}`);
}
function buildStaticWebsitePromptInstructions(userPrompt) {
  return [
    `User request: ${userPrompt}`,
    "",
    "You are building a REAL, complete, production-quality **PURE STATIC** website (NO React, NO Vite, NO TypeScript, NO JSX, NO Tailwind build step, NO backend server code, NO external bundler required).",
    "Allowed file formats ONLY: .html, .htm, .css, .js, .mjs, .json, .sh, .md, .txt, .xml, .svg, .csv, .webmanifest.",
    "Forbidden: .tsx, .ts, .jsx, .vue, .svelte, .php, .py, .env, keys, or secrets.",
    "",
    "Requirements:",
    '1. Always include a root `index.html` with `<!DOCTYPE html>`, `<html lang="en">`, `<meta charset="UTF-8">`, `<meta name="viewport" content="width=device-width, initial-scale=1.0">`, and a meaningful `<title>`.',
    "2. Organize cleanly into folders (for example: `index.html`, `css/styles.css`, `js/app.js`, `data/content.json`, optional secondary pages like `about.html`, `README.md`, and `scripts/serve.sh` with `#!/bin/sh`).",
    "3. Every local `<link href>`, `<script src>`, `<img src>`, and `<a href>` MUST point to a file you actually include in `files`. Avoid broken links and avoid external unverified image URLs (use inline crisp SVGs or clean CSS gradients/layouts).",
    "4. Write genuine, interactive vanilla JavaScript (navigation, filters, modals, smooth scroll, form validation, theme toggle, data rendering from JSON when appropriate) with zero syntax errors.",
    "5. Use clean semantic HTML, accessible alt text and aria labels, unique element IDs, responsive CSS Grid/Flexbox, cohesive color system, strong typography, and crisp hover/transition polish.",
    "6. Avoid `eval()`, `new Function()`, `document.write()`, and unsafe `javascript:` URLs. Prefer `textContent` / `createElement` over `innerHTML`.",
    "7. Output a concise overview followed by EXACTLY ONE fenced block using the info string `json:website-files` matching this schema:",
    "```json:website-files",
    "{",
    '  "title": "Short Project Title",',
    '  "summary": "Brief description of pages, styles, scripts, and data files.",',
    '  "files": [',
    '    { "path": "index.html", "content": "..." },',
    '    { "path": "css/styles.css", "content": "..." },',
    '    { "path": "js/app.js", "content": "..." },',
    '    { "path": "data/content.json", "content": "{}" },',
    '    { "path": "scripts/serve.sh", "content": "#!/bin/sh\\npython3 -m http.server 8000\\n" },',
    '    { "path": "README.md", "content": "..." }',
    "  ]",
    "}",
    "```"
  ].join("\n");
}
function buildStaticWebsiteRepairPrompt(params) {
  const errorLines = params.issues.filter((i) => i.severity === "error" || i.severity === "warning").slice(0, 20).map((i) => `- [${i.severity.toUpperCase()}] ${i.file}${i.line ? `:${i.line}` : ""}: ${i.message}`).join("\n");
  const fileManifest = params.previousFiles.map((f) => `- ${f.path} (${f.content.length} chars)`).join("\n");
  return [
    `Original request: ${params.originalPrompt}`,
    "",
    "Static validation/lint found the following real issues that need fixing before delivering the website:",
    errorLines,
    "",
    "Current files:",
    fileManifest,
    "",
    "Return the corrected COMPLETE set of files inside a single ```json:website-files block (pure HTML, CSS, JS, JSON, SH, MD only). Fix every error above and keep all working features intact."
  ].join("\n");
}
function formatWebsiteBuildSummaryMarkdown(params) {
  const { result, title, aiIntro, repaired } = params;
  const lines = [];
  if (aiIntro.trim()) {
    lines.push(aiIntro.trim());
    lines.push("");
  } else {
    lines.push(`### ${title}`);
    lines.push("");
  }
  const statusText = result.ok ? "Ready \u2014 static build, preview check, and ZIP package succeeded" : result.build?.status === "succeeded" ? `Built with ${result.lint.errorCount} error(s) \u2014 review findings below` : "Build could not complete cleanly \u2014 review errors below";
  lines.push(`**Build Status:** ${statusText}${repaired ? " (auto-repaired after validation)" : ""}`);
  lines.push(
    `**Files:** ${result.structure.totalFiles} files (${(result.structure.totalBytes / 1024).toFixed(1)} KB)` + (result.structure.folders.length > 0 ? ` \xB7 Folders: \`${result.structure.folders.join("`, `")}\`` : "")
  );
  const typeSummary = Object.entries(result.structure.filesByType).map(([ext, count]) => `${ext} (${count})`).join(", ");
  if (typeSummary) {
    lines.push(`**Formats:** ${typeSummary}`);
  }
  lines.push(
    `**Checks:** Structure ${result.structure.ok ? "passed" : "needs attention"} \xB7 Errors: ${result.lint.errorCount} \xB7 Warnings: ${result.lint.warningCount} \xB7 Quality: ${result.lint.qualityScore}/100 (${result.lint.qualityScoreLabel}) \xB7 Preview: ${result.previewVerified ? `verified (${result.previewByteSize} bytes)` : "not verified"}` + (result.build?.zipSizeBytes ? ` \xB7 ZIP: ${(result.build.zipSizeBytes / 1024).toFixed(1)} KB` : "")
  );
  if (result.writtenFiles.length > 0) {
    lines.push("");
    lines.push("**Generated Structure:**");
    for (const f of result.writtenFiles.slice(0, 25)) {
      lines.push(`- \`${f.path}\` (${(f.sizeBytes / 1024).toFixed(1)} KB)`);
    }
    if (result.writtenFiles.length > 25) {
      lines.push(`- \u2026and ${result.writtenFiles.length - 25} more files`);
    }
  }
  if (result.rejectedFiles.length > 0) {
    lines.push("");
    lines.push("**Skipped / Rejected Files:**");
    for (const rej of result.rejectedFiles.slice(0, 10)) {
      lines.push(`- \`${rej.path}\`: ${rej.reason}`);
    }
  }
  const significantIssues = result.lint.issues.filter(
    (i) => i.severity === "error" || i.severity === "warning"
  );
  if (significantIssues.length > 0) {
    lines.push("");
    lines.push("**Validation & Lint Findings:**");
    for (const iss of significantIssues.slice(0, 12)) {
      lines.push(
        `- **${iss.severity.toUpperCase()}** \`${iss.file}${iss.line ? `:${iss.line}` : ""}\` (${iss.category}): ${iss.message}`
      );
    }
    if (significantIssues.length > 12) {
      lines.push(`- \u2026and ${significantIssues.length - 12} more findings`);
    }
  }
  if (result.errors.length > 0 && significantIssues.length === 0) {
    lines.push("");
    lines.push("**Errors:**");
    for (const e of result.errors.slice(0, 8)) {
      lines.push(`- ${e}`);
    }
  }
  return lines.join("\n");
}

// server/autonomousOrchestrator.ts
var TASK_STORE = /* @__PURE__ */ new Map();
var MAX_STORED_TASKS = 100;
function makeId2(prefix) {
  return `${prefix}-${crypto10.randomBytes(6).toString("hex")}`;
}
function saveTask(task) {
  if (TASK_STORE.size >= MAX_STORED_TASKS && !TASK_STORE.has(task.id)) {
    const oldestKey = TASK_STORE.keys().next().value;
    if (oldestKey) TASK_STORE.delete(oldestKey);
  }
  task.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
  TASK_STORE.set(task.id, task);
}
function getAutonomousTask(taskId, ownerId) {
  const task = TASK_STORE.get(taskId);
  if (!task || task.ownerId !== ownerId) return null;
  return {
    id: task.id,
    projectId: task.projectId,
    conversationId: task.conversationId,
    originalRequest: task.originalRequest,
    status: task.status,
    checkpoints: task.checkpoints,
    events: task.events,
    achievementsCount: task.achievements.length,
    messages: task.messages,
    error: task.error,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    completedAt: task.completedAt
  };
}
function listTasksForMetrics() {
  return Array.from(TASK_STORE.values()).map((t) => ({
    status: t.status,
    createdAt: t.createdAt,
    completedAt: t.completedAt,
    events: t.events.map((e) => ({ status: e.status })),
    achievementsCount: t.achievements.length
  }));
}
function cancelAutonomousTask(taskId, ownerId) {
  const task = TASK_STORE.get(taskId);
  if (!task || task.ownerId !== ownerId) return false;
  if (task.status === "COMPLETED" || task.status === "FAILED" || task.status === "CANCELLED") {
    return false;
  }
  task.abortController.abort();
  task.status = "CANCELLED";
  task.checkpoints.push({
    state: "CANCELLED",
    label: "Cancelled by user",
    timestamp: (/* @__PURE__ */ new Date()).toISOString()
  });
  saveTask(task);
  return true;
}
function checkCancelled(task, emitter) {
  return task.abortController.signal.aborted || emitter.isClosed();
}
function transition(task, status, label, emitter) {
  task.status = status;
  task.checkpoints.push({ state: status, label, timestamp: (/* @__PURE__ */ new Date()).toISOString() });
  saveTask(task);
  emitter.send("task_state", { taskId: task.id, status });
}
function emitMessage(task, msg, emitter) {
  if (task.messages.some((m) => m.id === msg.id)) return;
  task.messages.push(msg);
  saveTask(task);
  emitter.send("message", { message: msg });
}
function recordEvent(task, event, emitter) {
  task.events.push(event);
  saveTask(task);
  emitter.send("internal_event", { event });
}
function emitStatusPhase(emitter, phase, label) {
  const defaultLabel = Object.prototype.hasOwnProperty.call(WEBSITE_BUILD_PHASE_LABELS, phase) ? WEBSITE_BUILD_PHASE_LABELS[phase] : phase;
  emitter.send("status_phase", { phase, label: label || defaultLabel });
}
async function generateAchievementMessage(task, candidate, userPrompt, emitter) {
  if (checkCancelled(task, emitter)) return;
  transition(task, "PROGRESS_RESPONSE_GENERATION", candidate.title, emitter);
  try {
    const edgeAction = candidate.verificationStatus === "failed" ? "explain_error" : "summarize_achievement";
    const res = await callSupabaseChat({
      action: edgeAction,
      prompt: userPrompt,
      tier: "fast",
      achievement: {
        category: candidate.category,
        title: candidate.title,
        complexity: candidate.complexity,
        styleInstruction: getSummaryStyleInstruction(candidate.complexity),
        metrics: candidate.metrics,
        evidence: candidate.evidenceSummary
      }
    });
    if (checkCancelled(task, emitter)) return;
    task.achievements.push(candidate);
    emitMessage(
      task,
      {
        id: makeId2("msg"),
        role: "assistant",
        content: res.reply,
        messageType: candidate.verificationStatus === "failed" ? "error_recovery" : "achievement",
        taskId: task.id,
        createdAt: (/* @__PURE__ */ new Date()).toISOString(),
        modelUsed: res.modelUsed,
        achievementTitle: candidate.title
      },
      emitter
    );
  } catch (err) {
    if (checkCancelled(task, emitter)) return;
    const metricLine = Object.entries(candidate.metrics).map(([k, v]) => `${k}: ${v}`).join(" \xB7 ");
    const detail = err instanceof Error ? err.message : "Summary service temporarily unavailable.";
    emitMessage(
      task,
      {
        id: makeId2("msg"),
        role: "assistant",
        content: `${candidate.title}.${metricLine ? ` (${metricLine})` : ""}

*Note: Detailed phrasing skipped because ${detail}*`,
        messageType: candidate.verificationStatus === "failed" ? "error_recovery" : "achievement",
        taskId: task.id,
        createdAt: (/* @__PURE__ */ new Date()).toISOString(),
        achievementTitle: candidate.title
      },
      emitter
    );
  }
}
async function runAutonomousOrchestration(params) {
  const taskId = params.taskId || makeId2("task");
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const task = {
    id: taskId,
    ownerId: params.ownerId,
    projectId: params.projectId,
    conversationId: params.conversationId,
    originalRequest: params.prompt,
    status: "REQUEST_RECEIVED",
    checkpoints: [{ state: "REQUEST_RECEIVED", label: "Request received", timestamp: nowIso }],
    events: [],
    achievements: [],
    messages: [],
    createdAt: nowIso,
    updatedAt: nowIso,
    abortController: new AbortController()
  };
  saveTask(task);
  params.emitter.send("task_state", { taskId: task.id, status: "REQUEST_RECEIVED" });
  emitStatusPhase(params.emitter, "thinking", "Thinking");
  try {
    transition(task, "REQUEST_ANALYSIS", "Analyzing task intent", params.emitter);
    const attachedArchive = params.archiveId ? getStoredArchive(params.archiveId, params.ownerId) : null;
    const archiveExpired = Boolean(params.archiveId && !attachedArchive);
    if (archiveExpired) {
      emitMessage(
        task,
        {
          id: makeId2("msg"),
          role: "assistant",
          content: "Your previously uploaded ZIP archive has expired or the server restarted since upload. Please re-attach the `.zip` file so I can read, edit, and repack it directly.",
          messageType: "error_recovery",
          taskId: task.id,
          createdAt: (/* @__PURE__ */ new Date()).toISOString()
        },
        params.emitter
      );
      transition(task, "COMPLETED", "Archive expired notice sent", params.emitter);
      task.completedAt = (/* @__PURE__ */ new Date()).toISOString();
      saveTask(task);
      params.emitter.send("done", { taskId: task.id, status: "COMPLETED" });
      return;
    }
    const intent = analyzeTaskIntent(params.prompt, {
      projectWebsiteUrl: params.projectContext?.websiteUrl,
      projectRepoUrl: params.projectContext?.repoUrl,
      useSearchGrounding: params.useSearchGrounding,
      useMapsGrounding: params.useMapsGrounding,
      autonomyLevel: params.projectContext?.autonomyLevel,
      hasZipArchive: Boolean(attachedArchive)
    });
    const wantsWebsiteBuild = !attachedArchive && detectsWebsiteBuildIntent(params.prompt);
    const wantsPlatformOps = !wantsWebsiteBuild && detectsPlatformOpIntent(params.prompt);
    if (wantsWebsiteBuild) {
      if (checkCancelled(task, params.emitter)) return;
      emitStatusPhase(params.emitter, "working", "Working");
      transition(task, "EXECUTION", "Preparing static website build workspace", params.emitter);
      const requestedTier = params.tier === "deep" ? "deep" : params.tier === "fast" ? "fast" : "general";
      emitStatusPhase(params.emitter, "crafting", "Crafting");
      const craftPrompt = buildStaticWebsitePromptInstructions(params.prompt);
      const tCraft = Date.now();
      let aiRes;
      try {
        aiRes = await callSupabaseChat({
          action: "final_report",
          prompt: craftPrompt,
          history: params.history,
          projectContext: params.projectContext,
          toolContext: "Pure static HTML/CSS/vanilla JS multi-file website generation mode. Output strictly ONE ```json:website-files block containing real, complete, error-free static files.",
          tier: requestedTier
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        if (requestedTier !== "fast" && /timed out|502|504|429/i.test(msg)) {
          aiRes = await callSupabaseChat({
            action: "final_report",
            prompt: craftPrompt,
            history: params.history,
            projectContext: params.projectContext,
            toolContext: "Pure static HTML/CSS/vanilla JS multi-file website generation mode. Output strictly ONE ```json:website-files block containing real, complete, error-free static files.",
            tier: "fast"
          });
        } else {
          throw err;
        }
      }
      if (checkCancelled(task, params.emitter)) return;
      recordEvent(
        task,
        {
          id: makeId2("evt"),
          timestamp: (/* @__PURE__ */ new Date()).toISOString(),
          tool: "craft_static_website",
          label: "Crafted static website architecture",
          status: "completed",
          detail: aiRes.modelUsed || requestedTier,
          durationMs: Date.now() - tCraft
        },
        params.emitter
      );
      emitStatusPhase(params.emitter, "coding", "Coding");
      let parsedSite = parseWebsiteFilesFromAI(aiRes.reply);
      if (!parsedSite.ok || parsedSite.files.length === 0) {
        emitStatusPhase(params.emitter, "delivering", "Deliver Results");
        emitMessage(
          task,
          {
            id: makeId2("msg"),
            role: "assistant",
            content: `${parsedSite.cleanedReply || aiRes.reply}

*Note: No downloadable static website ZIP or preview was created because the generated output did not include a valid \`json:website-files\` package (${parsedSite.error || "missing files"}). Ask again with more detail to retry.*`,
            messageType: "error_recovery",
            taskId: task.id,
            createdAt: (/* @__PURE__ */ new Date()).toISOString(),
            modelUsed: aiRes.modelUsed,
            events: task.events.length > 0 ? task.events : void 0
          },
          params.emitter
        );
        transition(task, "COMPLETED", "Static website build note delivered", params.emitter);
        task.completedAt = (/* @__PURE__ */ new Date()).toISOString();
        saveTask(task);
        params.emitter.send("done", { taskId: task.id, status: "COMPLETED" });
        return;
      }
      const siteTitle = parsedSite.title || "Static Website";
      let currentFiles = parsedSite.files;
      let writeRes = await writeWebsiteProjectFiles({
        ownerId: params.ownerId,
        projectId: params.projectId,
        files: currentFiles,
        cleanWorkspace: true
      });
      if (checkCancelled(task, params.emitter)) return;
      recordEvent(
        task,
        {
          id: makeId2("evt"),
          timestamp: (/* @__PURE__ */ new Date()).toISOString(),
          tool: "write_website_files",
          label: `Wrote ${writeRes.written.length} static file(s)`,
          status: writeRes.written.length > 0 ? "completed" : "failed",
          detail: `${(writeRes.totalBytes / 1024).toFixed(1)} KB${writeRes.rejected.length > 0 ? ` \xB7 ${writeRes.rejected.length} rejected` : ""}`,
          durationMs: 1
        },
        params.emitter
      );
      emitStatusPhase(params.emitter, "validating", "Validating");
      let structure = await validateStaticSiteStructure({
        ownerId: params.ownerId,
        projectId: params.projectId
      });
      if (checkCancelled(task, params.emitter)) return;
      emitStatusPhase(params.emitter, "checking_quality", "Checking Code Quality");
      let lint = await debugAndLintStaticSite({
        ownerId: params.ownerId,
        projectId: params.projectId,
        structure
      });
      if (checkCancelled(task, params.emitter)) return;
      emitStatusPhase(params.emitter, "checking_errors", "Check For Errors");
      let repaired = false;
      if (lint.errorCount > 0 || !structure.hasIndexHtml || structure.brokenReferences.length > 0) {
        try {
          const repairRes = await callSupabaseChat({
            action: "final_report",
            prompt: buildStaticWebsiteRepairPrompt({
              originalPrompt: params.prompt,
              previousFiles: currentFiles,
              issues: lint.issues
            }),
            projectContext: params.projectContext,
            toolContext: "Fix the reported static validation/lint errors and return the complete corrected site in ONE ```json:website-files block.",
            tier: "fast"
          });
          if (checkCancelled(task, params.emitter)) return;
          const repairedParsed = parseWebsiteFilesFromAI(repairRes.reply);
          if (repairedParsed.ok && repairedParsed.files.length > 0) {
            const rewrite = await writeWebsiteProjectFiles({
              ownerId: params.ownerId,
              projectId: params.projectId,
              files: repairedParsed.files,
              cleanWorkspace: true
            });
            if (rewrite.written.length > 0) {
              currentFiles = repairedParsed.files;
              writeRes = rewrite;
              structure = await validateStaticSiteStructure({
                ownerId: params.ownerId,
                projectId: params.projectId
              });
              lint = await debugAndLintStaticSite({
                ownerId: params.ownerId,
                projectId: params.projectId,
                structure
              });
              repaired = true;
            }
          }
        } catch {
        }
      }
      if (checkCancelled(task, params.emitter)) return;
      recordEvent(
        task,
        {
          id: makeId2("evt"),
          timestamp: (/* @__PURE__ */ new Date()).toISOString(),
          tool: "validate_and_lint_site",
          label: "Validated structure & code quality",
          status: lint.errorCount === 0 ? "completed" : "failed",
          detail: `${lint.errorCount} error(s) \xB7 ${lint.warningCount} warning(s) \xB7 quality ${lint.qualityScore}/100${repaired ? " (repaired)" : ""}`,
          durationMs: 1
        },
        params.emitter
      );
      emitStatusPhase(params.emitter, "checking_preview", "Check Preview");
      const built = await buildAndPackageStaticWebsite({
        ownerId: params.ownerId,
        projectId: params.projectId,
        title: siteTitle
      });
      built.writtenFiles = writeRes.written;
      built.rejectedFiles = writeRes.rejected;
      if (checkCancelled(task, params.emitter)) return;
      recordEvent(
        task,
        {
          id: makeId2("evt"),
          timestamp: (/* @__PURE__ */ new Date()).toISOString(),
          tool: "build_static_preview",
          label: built.previewVerified ? "Verified live static preview & ZIP" : "Static preview build check",
          status: built.previewVerified ? "completed" : "failed",
          detail: built.build ? `${built.build.outputs.length} output(s) \xB7 preview ${built.previewByteSize} B` : "Build failed",
          durationMs: built.build?.durationMs || 0
        },
        params.emitter
      );
      emitStatusPhase(params.emitter, "delivering", "Deliver Results");
      const slug = siteTitle.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "static-website";
      const dynamicActions2 = [];
      if (built.build?.previewUrl && built.previewVerified) {
        dynamicActions2.push({
          id: makeId2("act"),
          kind: "open_preview",
          label: "Open Live Preview",
          url: built.build.previewUrl,
          buildId: built.build.buildId,
          variant: "primary"
        });
      }
      if (built.build?.downloadUrl) {
        dynamicActions2.push({
          id: makeId2("act"),
          kind: "download",
          label: "Download Website ZIP",
          url: built.build.downloadUrl,
          filename: `${slug}.zip`,
          buildId: built.build.buildId,
          variant: "primary"
        });
      }
      const keyPaths = [];
      const pickFirst = (re) => writeRes.written.find((f) => re.test(f.path))?.path;
      for (const candidate of [
        pickFirst(/^index\.html$/i),
        pickFirst(/\.css$/i),
        pickFirst(/\.m?js$/i),
        pickFirst(/\.json$/i) || pickFirst(/\.sh$/i) || pickFirst(/\.md$/i)
      ]) {
        if (candidate && !keyPaths.includes(candidate)) keyPaths.push(candidate);
      }
      for (const filePath of keyPaths.slice(0, 4)) {
        dynamicActions2.push({
          id: makeId2("act"),
          kind: "view_code",
          label: `View ${filePath}`,
          path: filePath,
          variant: "secondary"
        });
      }
      const finalMarkdown = formatWebsiteBuildSummaryMarkdown({
        title: siteTitle,
        aiIntro: parsedSite.cleanedReply || parsedSite.summary || "",
        result: built,
        repaired
      });
      emitMessage(
        task,
        {
          id: makeId2("msg"),
          role: "assistant",
          content: finalMarkdown,
          messageType: "final_report",
          taskId: task.id,
          createdAt: (/* @__PURE__ */ new Date()).toISOString(),
          modelUsed: aiRes.modelUsed,
          events: task.events.length > 0 ? task.events : void 0,
          dynamicActions: dynamicActions2.length > 0 ? dynamicActions2 : void 0
        },
        params.emitter
      );
      transition(task, "COMPLETED", "Static website build delivered", params.emitter);
      task.completedAt = (/* @__PURE__ */ new Date()).toISOString();
      saveTask(task);
      params.emitter.send("done", { taskId: task.id, status: "COMPLETED" });
      return;
    }
    if (!intent.isMultiStage && !wantsPlatformOps) {
      emitStatusPhase(params.emitter, "writing", "Writing");
      transition(task, "EXECUTION", "Generating conversational reply", params.emitter);
      if (isGeminiConfigured()) {
        const res = await runMasterAgent({
          prompt: params.prompt,
          history: params.history,
          projectContext: params.projectContext,
          tier: params.tier || "general",
          useSearchGrounding: params.useSearchGrounding,
          useMapsGrounding: params.useMapsGrounding,
          location: params.location,
          ownerId: params.ownerId,
          projectId: params.projectId,
          archiveId: attachedArchive?.id
        });
        if (checkCancelled(task, params.emitter)) return;
        for (const e of res.events) recordEvent(task, e, params.emitter);
        emitMessage(
          task,
          {
            id: makeId2("msg"),
            role: "assistant",
            content: res.reply,
            messageType: "normal",
            taskId: task.id,
            createdAt: (/* @__PURE__ */ new Date()).toISOString(),
            modelUsed: res.modelUsed,
            sources: res.sources,
            events: res.events.length ? res.events : void 0
          },
          params.emitter
        );
      } else {
        const zipToolCtx = attachedArchive ? buildArchiveContextForAI(attachedArchive, params.prompt).context : void 0;
        const res = await callSupabaseChat({
          action: "chat",
          prompt: params.prompt,
          history: params.history,
          projectContext: params.projectContext,
          toolContext: zipToolCtx,
          tier: params.tier || "general",
          useSearchGrounding: params.useSearchGrounding,
          useMapsGrounding: params.useMapsGrounding,
          location: params.location
        });
        if (checkCancelled(task, params.emitter)) return;
        emitMessage(
          task,
          {
            id: makeId2("msg"),
            role: "assistant",
            content: res.reply,
            messageType: "normal",
            taskId: task.id,
            createdAt: (/* @__PURE__ */ new Date()).toISOString(),
            modelUsed: res.modelUsed,
            sources: res.sources
          },
          params.emitter
        );
      }
      transition(task, "COMPLETED", "Task completed", params.emitter);
      task.completedAt = (/* @__PURE__ */ new Date()).toISOString();
      saveTask(task);
      params.emitter.send("done", { taskId: task.id, status: "COMPLETED" });
      return;
    }
    transition(task, "TASK_INITIALIZATION", `Selected ${intent.selectedAgents.length} agents`, params.emitter);
    emitMessage(
      task,
      {
        id: makeId2("msg"),
        role: "assistant",
        content: buildInitialAcknowledgement(intent),
        messageType: "initial_ack",
        taskId: task.id,
        createdAt: (/* @__PURE__ */ new Date()).toISOString()
      },
      params.emitter
    );
    const emittedKeys = /* @__PURE__ */ new Set();
    const evidenceSections = [];
    const collectedSources = [];
    if (intent.requiresDomainDiagnosis && intent.extractedWebsiteUrl && !checkCancelled(task, params.emitter)) {
      transition(task, "EXECUTION", "Running domain diagnostics", params.emitter);
      const t0 = Date.now();
      try {
        const diag = await diagnoseDomain(intent.extractedWebsiteUrl);
        const durationMs = Date.now() - t0;
        const evtId = makeId2("evt");
        recordEvent(
          task,
          {
            id: evtId,
            timestamp: (/* @__PURE__ */ new Date()).toISOString(),
            tool: "diagnose_domain",
            label: `Domain diagnostics: ${diag.domain}`,
            status: "completed",
            detail: `HTTP ${diag.statusCode ?? "err"} \xB7 A:${diag.dnsRecords.a.length} MX:${diag.dnsRecords.mx.length} \xB7 TLS ${diag.tlsInfo?.authorized ? "valid" : "unverified"}`,
            durationMs
          },
          params.emitter
        );
        params.emitter.send("artifact", { kind: "domainDiagnostics", data: diag });
        evidenceSections.push(`Domain Diagnostics (${diag.domain}):
${JSON.stringify(diag).slice(0, 7500)}`);
        const ach = detectAchievementFromEvent(
          {
            id: evtId,
            taskId: task.id,
            eventType: "domain_diagnosed",
            actor: "Website Discovery Agent",
            status: "completed",
            evidence: {
              domain: diag.domain,
              url: diag.url,
              statusCode: diag.statusCode,
              reachable: diag.reachable,
              aRecords: diag.dnsRecords.a.length,
              mxRecords: diag.dnsRecords.mx.length,
              nsRecords: diag.dnsRecords.ns.length,
              tlsAuthorized: Boolean(diag.tlsInfo?.authorized),
              tlsDaysRemaining: diag.tlsInfo?.daysRemaining,
              securityHeaders: diag.securityHeaders,
              robotsFound: Boolean(diag.robots?.found),
              sitemapUrl: diag.sitemapUrl
            },
            durationMs,
            createdAt: (/* @__PURE__ */ new Date()).toISOString()
          },
          emittedKeys
        );
        if (ach) {
          transition(task, "ACHIEVEMENT_DETECTED", ach.title, params.emitter);
          await generateAchievementMessage(task, ach, params.prompt, params.emitter);
        }
      } catch (err) {
        const durationMs = Date.now() - t0;
        const message = err instanceof Error ? err.message : "Domain diagnostics failed.";
        const evtId = makeId2("evt");
        recordEvent(
          task,
          {
            id: evtId,
            timestamp: (/* @__PURE__ */ new Date()).toISOString(),
            tool: "diagnose_domain",
            label: `Domain diagnostics failed`,
            status: "failed",
            detail: message,
            durationMs
          },
          params.emitter
        );
        evidenceSections.push(`Domain Diagnostics Failed (${intent.extractedWebsiteUrl}): ${message}`);
        const failAch = detectAchievementFromEvent(
          {
            id: evtId,
            taskId: task.id,
            eventType: "tool_failed",
            actor: "Website Discovery Agent",
            status: "failed",
            evidence: { tool: "domain diagnostics", error: message },
            durationMs,
            createdAt: (/* @__PURE__ */ new Date()).toISOString()
          },
          emittedKeys
        );
        if (failAch) {
          await generateAchievementMessage(task, failAch, params.prompt, params.emitter);
        }
      }
    }
    if (intent.requiresWebsiteCrawl && intent.extractedWebsiteUrl && !checkCancelled(task, params.emitter)) {
      transition(task, "CONTINUED_EXECUTION", "Crawling website for SEO audit", params.emitter);
      const t0 = Date.now();
      let crawlData = null;
      let recoveredFromFailure = false;
      let crawlErrorMsg = "";
      try {
        crawlData = await crawlWebsite({
          url: intent.extractedWebsiteUrl,
          maxPages: 5,
          maxDepth: 2,
          delayMs: 200,
          respectRobots: true
        });
      } catch (firstErr) {
        crawlErrorMsg = firstErr instanceof Error ? firstErr.message : "Website crawl failed.";
        if (/timeout|timed out|abort|reset|503|502|ECONNRESET/i.test(crawlErrorMsg)) {
          transition(task, "ERROR_RECOVERY", "Retrying crawl with reduced scope", params.emitter);
          try {
            crawlData = await crawlWebsite({
              url: intent.extractedWebsiteUrl,
              maxPages: 2,
              maxDepth: 0,
              delayMs: 150,
              respectRobots: true
            });
            recoveredFromFailure = true;
          } catch (retryErr) {
            crawlErrorMsg = retryErr instanceof Error ? retryErr.message : crawlErrorMsg;
          }
        }
      }
      const durationMs = Date.now() - t0;
      const evtId = makeId2("evt");
      if (crawlData) {
        recordEvent(
          task,
          {
            id: evtId,
            timestamp: (/* @__PURE__ */ new Date()).toISOString(),
            tool: "crawl_website",
            label: `Crawled ${crawlData.targetUrl}`,
            status: "completed",
            detail: `${crawlData.pages.length} page(s) \xB7 Health ${crawlData.audit.scores.overall}/100 \xB7 ${crawlData.audit.issues.length} issue(s)${recoveredFromFailure ? " (recovered)" : ""}`,
            durationMs
          },
          params.emitter
        );
        params.emitter.send("artifact", { kind: "crawlSummary", data: crawlData });
        const compactCrawl = {
          targetUrl: crawlData.targetUrl,
          pagesCrawled: crawlData.pages.length,
          robotsFound: crawlData.robots.found,
          sitemapUrl: crawlData.sitemapUrl,
          overallScore: crawlData.audit.scores.overall,
          scores: crawlData.audit.scores,
          issueCount: crawlData.audit.issues.length,
          criticalCount: crawlData.audit.counts.critical || 0,
          highCount: crawlData.audit.counts.high || 0,
          mediumCount: crawlData.audit.counts.medium || 0,
          lowCount: crawlData.audit.counts.low || 0,
          topIssues: crawlData.audit.issues.slice(0, 12).map((i) => ({
            severity: i.severity,
            category: i.category,
            title: i.title,
            affectedUrl: i.affectedUrl
          })),
          pages: crawlData.pages.map((p) => ({
            url: p.finalUrl,
            statusCode: p.statusCode,
            title: p.title,
            metaDescriptionLength: p.metaDescriptionLength,
            h1Count: p.h1.length,
            wordCount: p.wordCount,
            imageCount: p.images.length,
            missingAltCount: p.images.filter((img) => !img.hasAlt).length,
            responseTimeMs: p.responseTimeMs
          })),
          recoveredFromFailure
        };
        evidenceSections.push(`Website Crawl & SEO Audit:
${JSON.stringify(compactCrawl).slice(0, 9500)}`);
        const ach = detectAchievementFromEvent(
          {
            id: evtId,
            taskId: task.id,
            eventType: "crawl_completed",
            actor: "Website Crawler Agent",
            status: recoveredFromFailure ? "recovered" : "completed",
            evidence: compactCrawl,
            durationMs,
            createdAt: (/* @__PURE__ */ new Date()).toISOString()
          },
          emittedKeys
        );
        if (ach) {
          transition(task, "ACHIEVEMENT_DETECTED", ach.title, params.emitter);
          await generateAchievementMessage(task, ach, params.prompt, params.emitter);
        }
      } else {
        recordEvent(
          task,
          {
            id: evtId,
            timestamp: (/* @__PURE__ */ new Date()).toISOString(),
            tool: "crawl_website",
            label: "Website crawl failed",
            status: "failed",
            detail: crawlErrorMsg,
            durationMs
          },
          params.emitter
        );
        evidenceSections.push(`Website Crawl Failed (${intent.extractedWebsiteUrl}): ${crawlErrorMsg}`);
        const failAch = detectAchievementFromEvent(
          {
            id: evtId,
            taskId: task.id,
            eventType: "tool_failed",
            actor: "Website Crawler Agent",
            status: "failed",
            evidence: { tool: "website crawl", error: crawlErrorMsg },
            durationMs,
            createdAt: (/* @__PURE__ */ new Date()).toISOString()
          },
          emittedKeys
        );
        if (failAch) {
          await generateAchievementMessage(task, failAch, params.prompt, params.emitter);
        }
      }
    }
    if (intent.requiresRepoInspection && intent.extractedGitHubUrl && !checkCancelled(task, params.emitter)) {
      transition(task, "CONTINUED_EXECUTION", "Inspecting repository structure", params.emitter);
      const t0 = Date.now();
      try {
        const repoData = await inspectGitHubRepoSmart(intent.extractedGitHubUrl);
        const durationMs = Date.now() - t0;
        const evtId = makeId2("evt");
        recordEvent(
          task,
          {
            id: evtId,
            timestamp: (/* @__PURE__ */ new Date()).toISOString(),
            tool: "inspect_github_repo",
            label: `Inspected ${repoData.owner}/${repoData.repo}`,
            status: "completed",
            detail: `${repoData.detectedFramework} \xB7 ${repoData.files.length} files indexed`,
            durationMs
          },
          params.emitter
        );
        params.emitter.send("artifact", { kind: "repoInspection", data: repoData });
        const compactRepo = {
          repo: `${repoData.owner}/${repoData.repo}`,
          framework: repoData.detectedFramework,
          language: repoData.language,
          stars: repoData.stars,
          fileCount: repoData.files.length,
          seoFindingsCount: repoData.seoFindings.length,
          securityFindingsCount: repoData.securityFindings.length,
          seoFindings: repoData.seoFindings.slice(0, 10),
          securityFindings: repoData.securityFindings.slice(0, 10),
          topFiles: repoData.files.slice(0, 60).map((f) => f.path)
        };
        evidenceSections.push(`GitHub Repository Inspection:
${JSON.stringify(compactRepo).slice(0, 8500)}`);
        const ach = detectAchievementFromEvent(
          {
            id: evtId,
            taskId: task.id,
            eventType: "repo_inspected",
            actor: "Codebase Intelligence Agent",
            status: "completed",
            evidence: compactRepo,
            durationMs,
            createdAt: (/* @__PURE__ */ new Date()).toISOString()
          },
          emittedKeys
        );
        if (ach) {
          transition(task, "ACHIEVEMENT_DETECTED", ach.title, params.emitter);
          await generateAchievementMessage(task, ach, params.prompt, params.emitter);
        }
      } catch (err) {
        const durationMs = Date.now() - t0;
        const message = err instanceof Error ? err.message : "GitHub inspection failed.";
        const evtId = makeId2("evt");
        recordEvent(
          task,
          {
            id: evtId,
            timestamp: (/* @__PURE__ */ new Date()).toISOString(),
            tool: "inspect_github_repo",
            label: "GitHub inspection failed",
            status: "failed",
            detail: message,
            durationMs
          },
          params.emitter
        );
        evidenceSections.push(`GitHub Inspection Failed (${intent.extractedGitHubUrl}): ${message}`);
        const failAch = detectAchievementFromEvent(
          {
            id: evtId,
            taskId: task.id,
            eventType: "tool_failed",
            actor: "Codebase Intelligence Agent",
            status: "failed",
            evidence: { tool: "GitHub repository inspection", error: message },
            durationMs,
            createdAt: (/* @__PURE__ */ new Date()).toISOString()
          },
          emittedKeys
        );
        if (failAch) {
          await generateAchievementMessage(task, failAch, params.prompt, params.emitter);
        }
      }
    }
    if (attachedArchive && !checkCancelled(task, params.emitter)) {
      transition(task, "CONTINUED_EXECUTION", `Reading extracted archive ${attachedArchive.name}`, params.emitter);
      const t0 = Date.now();
      const zipCtx = buildArchiveContextForAI(attachedArchive, params.prompt);
      const durationMs = Date.now() - t0;
      const evtId = makeId2("evt");
      recordEvent(
        task,
        {
          id: evtId,
          timestamp: (/* @__PURE__ */ new Date()).toISOString(),
          tool: "read_zip_archive",
          label: `Read ${attachedArchive.name}`,
          status: "completed",
          detail: `${zipCtx.filesReadCount}/${attachedArchive.extractedCount} files read \xB7 ${attachedArchive.analysis.framework} \xB7 ${attachedArchive.analysis.issues.length} static finding(s)`,
          durationMs
        },
        params.emitter
      );
      evidenceSections.push(zipCtx.context);
      const ach = detectAchievementFromEvent(
        {
          id: evtId,
          taskId: task.id,
          eventType: "repo_inspected",
          actor: "Codebase Intelligence Agent",
          status: "completed",
          evidence: {
            repo: attachedArchive.name,
            framework: attachedArchive.analysis.framework,
            fileCount: zipCtx.filesReadCount,
            totalExtractedFiles: attachedArchive.extractedCount,
            totalLines: attachedArchive.analysis.totalLines,
            healthScore: `${attachedArchive.analysis.healthScore}/100`,
            securityFindingsCount: attachedArchive.analysis.issues.filter((i) => i.category === "security").length,
            seoFindingsCount: attachedArchive.analysis.issues.filter((i) => i.category === "seo").length,
            totalFindingsCount: attachedArchive.analysis.issues.length,
            excludedSecretsCount: attachedArchive.excludedSecrets.length
          },
          durationMs,
          createdAt: (/* @__PURE__ */ new Date()).toISOString()
        },
        emittedKeys
      );
      if (ach) {
        transition(task, "ACHIEVEMENT_DETECTED", ach.title, params.emitter);
        await generateAchievementMessage(task, ach, params.prompt, params.emitter);
      }
    }
    if (intent.requiresSandboxCheck && intent.sandboxCommand && !checkCancelled(task, params.emitter)) {
      if (!params.isAuthenticated) {
        evidenceSections.push("Sandbox Verification: Skipped because sandbox terminal commands require sign-in.");
      } else {
        transition(task, "CONTINUED_EXECUTION", `Running sandbox check: ${intent.sandboxCommand}`, params.emitter);
        const t0 = Date.now();
        try {
          const execRes = await runSandboxCommand({
            ownerId: params.ownerId,
            projectId: params.projectId,
            command: intent.sandboxCommand
          });
          const durationMs = Date.now() - t0;
          const evtId = makeId2("evt");
          recordEvent(
            task,
            {
              id: evtId,
              timestamp: (/* @__PURE__ */ new Date()).toISOString(),
              tool: "run_sandbox_command",
              label: `Sandbox: ${intent.sandboxCommand}`,
              status: execRes.exitCode === 0 ? "completed" : "failed",
              detail: `Exit ${execRes.exitCode ?? "null"} \xB7 ${durationMs}ms`,
              durationMs
            },
            params.emitter
          );
          evidenceSections.push(
            `Sandbox Command (${intent.sandboxCommand}): exitCode=${execRes.exitCode}, stdout=${execRes.stdout.slice(0, 1200)}, stderr=${execRes.stderr.slice(0, 600)}`
          );
          const ach = detectAchievementFromEvent(
            {
              id: evtId,
              taskId: task.id,
              eventType: execRes.exitCode === 0 ? "sandbox_executed" : "tool_failed",
              actor: "Terminal Execution Agent",
              status: execRes.exitCode === 0 ? "completed" : "failed",
              evidence: execRes.exitCode === 0 ? { command: intent.sandboxCommand, exitCode: 0, outputPreview: execRes.stdout.slice(0, 400) } : { tool: `sandbox (${intent.sandboxCommand})`, error: execRes.stderr.slice(0, 400) || `Exited with code ${execRes.exitCode}` },
              durationMs,
              createdAt: (/* @__PURE__ */ new Date()).toISOString()
            },
            emittedKeys
          );
          if (ach) {
            await generateAchievementMessage(task, ach, params.prompt, params.emitter);
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : "Sandbox command failed.";
          evidenceSections.push(`Sandbox Command Failed: ${message}`);
        }
      }
    }
    if (intent.requiresResearch && !checkCancelled(task, params.emitter)) {
      transition(task, "CONTINUED_EXECUTION", "Running research analysis", params.emitter);
      const t0 = Date.now();
      try {
        const res = await callSupabaseChat({
          action: "chat",
          prompt: params.prompt,
          projectContext: params.projectContext,
          tier: params.tier || "general",
          useSearchGrounding: params.useSearchGrounding || !params.useMapsGrounding,
          useMapsGrounding: params.useMapsGrounding,
          location: params.location
        });
        const durationMs = Date.now() - t0;
        if (res.sources.length > 0) collectedSources.push(...res.sources);
        const evtId = makeId2("evt");
        recordEvent(
          task,
          {
            id: evtId,
            timestamp: (/* @__PURE__ */ new Date()).toISOString(),
            tool: "web_research",
            label: res.sources.length > 0 ? `Research (${res.sources.length} sources)` : "Research analysis",
            status: "completed",
            detail: res.fallbackNote ? "Completed without live Search grounding quota" : `${res.sources.length} verified source(s)`,
            durationMs
          },
          params.emitter
        );
        evidenceSections.push(`Research Output (${res.modelUsed}):
${res.reply.slice(0, 6e3)}`);
        const ach = detectAchievementFromEvent(
          {
            id: evtId,
            taskId: task.id,
            eventType: "research_completed",
            actor: "Web Research Agent",
            status: res.fallbackNote ? "recovered" : "completed",
            evidence: {
              query: params.prompt.slice(0, 120),
              sourceCount: res.sources.length,
              fallbackNote: res.fallbackNote || null
            },
            durationMs,
            createdAt: (/* @__PURE__ */ new Date()).toISOString()
          },
          emittedKeys
        );
        if (ach) {
          transition(task, "ACHIEVEMENT_DETECTED", ach.title, params.emitter);
          await generateAchievementMessage(task, ach, params.prompt, params.emitter);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : "Research phase failed.";
        evidenceSections.push(`Research Failed: ${message}`);
      }
    }
    if (intent.requestsDeploymentOrDestructiveAction && !checkCancelled(task, params.emitter)) {
      transition(task, "APPROVAL_REQUIRED", "Awaiting confirmation for deployment or destructive action", params.emitter);
      emitMessage(
        task,
        {
          id: makeId2("msg"),
          role: "assistant",
          content: "I completed the safe inspection work above without running any production deployment or destructive change. Before I proceed further, please confirm that you want to authorize deployment/destructive operations and ensure the target provider credentials are configured.",
          messageType: "approval_request",
          taskId: task.id,
          createdAt: (/* @__PURE__ */ new Date()).toISOString(),
          approvalRequired: {
            action: "Production deployment or destructive operation",
            reason: "Requires explicit human confirmation and configured provider authorization.",
            approved: false
          }
        },
        params.emitter
      );
      evidenceSections.push(
        "Safety Gate: Deployment or destructive action was paused pending explicit human confirmation. No production deployment was performed."
      );
    }
    let platformDirectActions = [];
    const platformChangeRows = [];
    if (wantsPlatformOps && !checkCancelled(task, params.emitter)) {
      const direct = await runDirectPromptCapabilities({
        ownerId: params.ownerId,
        projectId: params.projectId,
        prompt: params.prompt,
        archiveId: attachedArchive?.id
      });
      for (const evt of direct.executedEvents) {
        recordEvent(
          task,
          { id: makeId2("evt"), timestamp: (/* @__PURE__ */ new Date()).toISOString(), ...evt },
          params.emitter
        );
      }
      if (direct.evidenceLines.length > 0) {
        evidenceSections.push(direct.evidenceLines.join("\n\n"));
      }
      for (const r of direct.results) {
        platformChangeRows.push({ op: r.op, ok: r.ok, message: `${r.label} \u2014 ${r.detail}`, linesAdded: r.linesAdded, linesRemoved: r.linesRemoved });
      }
      platformDirectActions.push(...direct.dynamicActions);
      const platformCtx = await buildPlatformContextForAI({
        ownerId: params.ownerId,
        projectId: params.projectId,
        userPrompt: params.prompt,
        archiveId: attachedArchive?.id
      });
      evidenceSections.push(platformCtx);
    }
    if (checkCancelled(task, params.emitter)) return;
    transition(task, "FINALIZATION", "Generating final report", params.emitter);
    const finalPrompt = attachedArchive ? `${params.prompt}

Instructions for the attached ZIP archive (${attachedArchive.name}, archiveId: ${attachedArchive.id}): Base every finding strictly on the extracted files and static analysis provided in tool context. If this is a codebase or source project, summarize the architecture, stack, entry points, and key modules clearly. If the user asks to debug, review, audit, or fix issues, identify exact root causes with file paths/line numbers. If the user asks to edit, modify, create, patch, rename, delete, undo, repack into a ZIP, or give downloadable individual files, emit a single valid \`\`\`json:archive-ops block so the backend executes the changes directly and attaches verified download links. Never invent files or claim you read files listed as omitted.` : wantsPlatformOps ? `${params.prompt}

Instructions: This is a pure Chat-First platform with NO manual management UI. Answer truthfully using ONLY the real backend evidence provided in tool context. Never fabricate exit codes, build logs, preview URLs, HTTP statuses, or secret saves. If the user asked to perform a backend/workspace/file/line-patch/lint/build/terminal/secret/API/Supabase action that has not already executed above, emit a single valid \`\`\`json:platform-ops block.` : params.prompt;
    const requestedFinalTier = params.tier === "deep" ? "deep" : params.tier === "fast" ? "fast" : "general";
    let finalRes;
    try {
      finalRes = await callSupabaseChat({
        action: "final_report",
        prompt: finalPrompt,
        history: params.history,
        projectContext: params.projectContext,
        toolContext: evidenceSections.join("\n\n") || "No external tool evidence was returned.",
        tier: requestedFinalTier
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (requestedFinalTier !== "fast" && /timed out|502|504|429/i.test(msg)) {
        finalRes = await callSupabaseChat({
          action: "final_report",
          prompt: finalPrompt,
          history: params.history,
          projectContext: params.projectContext,
          toolContext: evidenceSections.join("\n\n") || "No external tool evidence was returned.",
          tier: "fast"
        });
      } else {
        throw err;
      }
    }
    if (checkCancelled(task, params.emitter)) return;
    let finalContent = finalRes.reply;
    let archiveDownloads;
    let archiveChanges;
    if (attachedArchive) {
      const opsResult = await parseAndExecuteArchiveOps(
        attachedArchive.id,
        params.ownerId,
        finalRes.reply
      );
      finalContent = opsResult.cleanedReply;
      if (opsResult.appliedChanges.length > 0) {
        archiveChanges = opsResult.appliedChanges;
        const okCount = opsResult.appliedChanges.filter((c) => c.ok).length;
        const failCount = opsResult.appliedChanges.length - okCount;
        recordEvent(
          task,
          {
            id: makeId2("evt"),
            timestamp: (/* @__PURE__ */ new Date()).toISOString(),
            tool: "modify_zip_archive",
            label: `Updated ${attachedArchive.name}`,
            status: failCount > 0 && okCount === 0 ? "failed" : "completed",
            detail: `${okCount} succeeded${failCount > 0 ? ` \xB7 ${failCount} skipped` : ""}`,
            durationMs: 1
          },
          params.emitter
        );
      }
      if (opsResult.downloads.length > 0) {
        archiveDownloads = opsResult.downloads;
      }
      if (opsResult.updatedSummary) {
        params.emitter.send("artifact", {
          kind: "archiveUpdated",
          data: opsResult.updatedSummary
        });
      }
    }
    const dedupedSources = Array.from(
      new Map([...collectedSources, ...finalRes.sources].map((s) => [s.url, s])).values()
    );
    const dynamicActions = [...platformDirectActions];
    if (attachedArchive && archiveDownloads && archiveDownloads.length > 0) {
      for (const dl of archiveDownloads.slice(0, 6)) {
        if (dl.kind === "file" && dl.path) {
          dynamicActions.push({
            id: makeId2("act"),
            kind: "view_code",
            label: `View ${dl.filename}`,
            path: dl.path,
            archiveId: attachedArchive.id,
            variant: "secondary"
          });
        }
      }
    }
    if (wantsPlatformOps) {
      const pOps = await parseAndExecutePlatformOps({
        ownerId: params.ownerId,
        projectId: params.projectId,
        rawReply: finalContent
      });
      finalContent = pOps.cleanedReply;
      for (const r of pOps.results) {
        platformChangeRows.push({
          op: r.op,
          ok: r.ok,
          message: `${r.label} \u2014 ${r.detail}`,
          linesAdded: r.linesAdded,
          linesRemoved: r.linesRemoved
        });
      }
      if (pOps.dynamicActions.length > 0) {
        dynamicActions.push(...pOps.dynamicActions);
      }
    }
    const mergedChanges = [...archiveChanges || [], ...platformChangeRows];
    emitMessage(
      task,
      {
        id: makeId2("msg"),
        role: "assistant",
        content: finalContent,
        messageType: "final_report",
        taskId: task.id,
        createdAt: (/* @__PURE__ */ new Date()).toISOString(),
        modelUsed: finalRes.modelUsed,
        sources: dedupedSources,
        events: task.events.length > 0 ? task.events : void 0,
        archiveDownloads,
        archiveChanges: mergedChanges.length > 0 ? mergedChanges : void 0,
        archiveId: attachedArchive?.id,
        dynamicActions: dynamicActions.length > 0 ? dynamicActions : void 0
      },
      params.emitter
    );
    transition(task, "COMPLETED", "Task completed", params.emitter);
    task.completedAt = (/* @__PURE__ */ new Date()).toISOString();
    saveTask(task);
    params.emitter.send("done", { taskId: task.id, status: "COMPLETED" });
  } catch (err) {
    if (task.abortController.signal.aborted) {
      task.status = "CANCELLED";
      saveTask(task);
      return;
    }
    const message = err instanceof Error ? err.message : "Autonomous task execution failed.";
    task.status = "FAILED";
    task.error = message;
    task.checkpoints.push({ state: "FAILED", label: message, timestamp: (/* @__PURE__ */ new Date()).toISOString() });
    saveTask(task);
    params.emitter.send("error", { taskId: task.id, message });
    params.emitter.send("done", { taskId: task.id, status: "FAILED" });
  }
}

// server/platformStats.ts
function buildRuntimeMetricsSnapshot(tasks) {
  let completed = 0;
  let failed = 0;
  let cancelled = 0;
  let inProgress = 0;
  let totalToolEvents = 0;
  let failedToolEvents = 0;
  let totalAchievements = 0;
  const durations = [];
  for (const t of tasks) {
    if (t.status === "COMPLETED") completed += 1;
    else if (t.status === "FAILED") failed += 1;
    else if (t.status === "CANCELLED") cancelled += 1;
    else inProgress += 1;
    totalToolEvents += t.events.length;
    failedToolEvents += t.events.filter((e) => e.status === "failed").length;
    totalAchievements += t.achievementsCount;
    if (t.completedAt) {
      const ms = new Date(t.completedAt).getTime() - new Date(t.createdAt).getTime();
      if (Number.isFinite(ms) && ms >= 0) {
        durations.push(ms);
      }
    }
  }
  const averageDurationMs = durations.length > 0 ? Math.round(durations.reduce((sum, d) => sum + d, 0) / durations.length) : null;
  const mem = process.memoryUsage();
  return {
    capturedAt: (/* @__PURE__ */ new Date()).toISOString(),
    source: "in-memory-runtime",
    honestNotice: "Counts reflect real executions recorded since the last server restart (max 100 retained tasks in memory). Zero fabricated analytics.",
    process: {
      nodeVersion: process.version,
      uptimeSeconds: Math.floor(process.uptime()),
      rssMb: Math.round(mem.rss / (1024 * 1024) * 10) / 10,
      heapUsedMb: Math.round(mem.heapUsed / (1024 * 1024) * 10) / 10
    },
    tasks: {
      totalRecorded: tasks.length,
      completed,
      failed,
      cancelled,
      inProgress,
      averageDurationMs,
      totalToolEvents,
      failedToolEvents,
      totalAchievements
    }
  };
}

// server/fileProcessor.ts
var CODE_EXTS = /* @__PURE__ */ new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".c",
  ".cpp",
  ".cc",
  ".h",
  ".hpp",
  ".cs",
  ".php",
  ".rb",
  ".sh",
  ".bash",
  ".zsh",
  ".sql",
  ".graphql",
  ".gql",
  ".vue",
  ".svelte",
  ".swift",
  ".dart",
  ".lua",
  ".r"
]);
var DATA_EXTS = /* @__PURE__ */ new Set([".json", ".jsonc", ".csv", ".tsv", ".yaml", ".yml", ".toml", ".xml", ".ini"]);
var MARKUP_EXTS = /* @__PURE__ */ new Set([".html", ".htm", ".css", ".scss", ".sass", ".less", ".svg"]);
var DOC_EXTS = /* @__PURE__ */ new Set([".md", ".mdx", ".txt", ".rst", ".log", ".env.example", ".env.sample"]);
var IMAGE_EXTS = /* @__PURE__ */ new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".avif", ".ico", ".tiff"]);
var BINARY_EXTS = /* @__PURE__ */ new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".bmp",
  ".tiff",
  ".avif",
  ".mp4",
  ".webm",
  ".mov",
  ".avi",
  ".mkv",
  ".mp3",
  ".wav",
  ".ogg",
  ".flac",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".otf",
  ".pdf",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".zip",
  ".gz",
  ".tar",
  ".rar",
  ".7z",
  ".bin",
  ".exe",
  ".dll",
  ".so"
]);
function getExt(name) {
  const lower = name.toLowerCase();
  const base = lower.split("/").pop() || lower;
  if (base.endsWith(".env.example")) return ".env.example";
  if (base.endsWith(".env.sample")) return ".env.sample";
  const dot = base.lastIndexOf(".");
  return dot >= 0 ? base.slice(dot) : "";
}
function detectCategory(filename) {
  const ext = getExt(filename);
  if (ext === ".zip" || ext === ".tar" || ext === ".gz") return "archive";
  if (ext === ".pdf") return "pdf";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (CODE_EXTS.has(ext)) return "code";
  if (DATA_EXTS.has(ext)) return "data";
  if (MARKUP_EXTS.has(ext)) return "markup";
  if (DOC_EXTS.has(ext)) return "document";
  return "file";
}
function sanitizeFilename(raw) {
  const base = String(raw || "upload.bin").replace(/\\/g, "/").split("/").pop() || "upload.bin";
  return base.replace(/[\0<>:"|?*]/g, "").trim().slice(0, 180) || "upload.bin";
}
function getFileEdgeFunctionUrl() {
  const candidate = process.env.SUPABASE_FILE_FUNCTION_URL?.trim() || PUBLIC_CONFIG.SUPABASE_FILE_FUNCTION_URL;
  try {
    const parsed = new URL(candidate);
    const isLocal = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
    if (parsed.protocol !== "https:" && !(isLocal && parsed.protocol === "http:")) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}
async function trySupabaseFileEdgeFunction(input) {
  const url = getFileEdgeFunctionUrl();
  if (!url) return null;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15e3);
  try {
    const headers = { "Content-Type": "application/json" };
    const authToken = process.env.SUPABASE_CHAT_AUTH_TOKEN?.trim();
    if (authToken) headers.Authorization = `Bearer ${authToken}`;
    const res = await fetch(url, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        action: input.action || "auto",
        filename: input.filename,
        mimeType: input.mimeType,
        dataBase64: input.dataBase64,
        textContent: input.textContent,
        persistToStorage: input.persistToStorage ?? true
      })
    });
    if (!res.ok) {
      return null;
    }
    const data = await res.json();
    if (!data || data.ok !== true) return null;
    return data;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
function analyzeSingleText(filename, rawText, category) {
  const redacted = redactSecretsInText(rawText);
  const redactedSecretsCount = (redacted.match(/\[REDACTED_[A-Z_]+\]/g) || []).length;
  const lines = redacted.split(/\r?\n/).length;
  const words = redacted.trim() ? redacted.trim().split(/\s+/).length : 0;
  const ext = getExt(filename);
  const issues = [];
  if (ext === ".json") {
    try {
      JSON.parse(redacted);
    } catch (err) {
      issues.push(`${filename}: Invalid JSON (${err instanceof Error ? err.message : "parse error"})`);
    }
  }
  if (category === "code" || category === "markup") {
    if (/\beval\s*\(|new\s+Function\s*\(/.test(redacted)) {
      issues.push(`${filename}: Uses eval() or new Function()`);
    }
    if (/dangerouslySetInnerHTML|\.innerHTML\s*=|\.outerHTML\s*=|document\.write\s*\(/.test(redacted)) {
      issues.push(`${filename}: Raw HTML sink detected`);
    }
    if (/catch\s*\([^)]*\)\s*\{\s*\}/.test(redacted)) {
      issues.push(`${filename}: Empty catch block swallows errors`);
    }
  }
  let summary = `${lines} line(s) \xB7 ${words} word(s)`;
  let actionExecuted = "summarize";
  if (category === "data") {
    actionExecuted = "parse_data";
    if (ext === ".json") {
      try {
        const parsed = JSON.parse(redacted);
        summary = Array.isArray(parsed) ? `JSON \xB7 ${parsed.length} item(s)` : parsed && typeof parsed === "object" ? `JSON \xB7 ${Object.keys(parsed).length} key(s)` : "Valid JSON";
      } catch {
        summary = "JSON \xB7 Syntax error";
      }
    } else if (ext === ".csv" || ext === ".tsv") {
      const delim = ext === ".tsv" ? "	" : ",";
      const rows = redacted.split(/\r?\n/).filter((r) => r.trim().length > 0);
      const cols = rows[0] ? rows[0].split(delim).length : 0;
      summary = `${ext.slice(1).toUpperCase()} \xB7 ${Math.max(0, rows.length - 1)} row(s) \xB7 ${cols} col(s)`;
    }
  } else if (category === "code" || category === "markup") {
    actionExecuted = "inspect_code";
    summary = `${lines} line(s)${issues.length ? ` \xB7 ${issues.length} issue(s)` : ""}`;
  }
  const aiContext = [
    `Uploaded File: ${filename} (${category}, ${lines} lines)`,
    `Summary: ${summary}`,
    issues.length > 0 ? `Static Findings:
${issues.map((i) => `- ${i}`).join("\n")}` : "",
    redactedSecretsCount > 0 ? `Note: ${redactedSecretsCount} secret token(s) redacted automatically.` : "",
    `Content:
\`\`\`
${redacted.slice(0, 2e4)}
\`\`\``
  ].filter(Boolean).join("\n\n");
  return {
    actionExecuted,
    lines,
    words,
    issues,
    redactedSecretsCount,
    summary,
    contentPreview: redacted.slice(0, 12e3),
    aiContext
  };
}
async function processUploadedFile(input) {
  const filename = sanitizeFilename(input.filename);
  const category = detectCategory(filename);
  if (isSensitiveArchivePath(filename)) {
    throw new Error(`Sensitive file "${filename}" is blocked for security reasons.`);
  }
  const cleanedBase64 = input.dataBase64 ? input.dataBase64.replace(/^data:[^;]+;base64,/, "") : void 0;
  const rawBuffer = cleanedBase64 ? Buffer.from(cleanedBase64, "base64") : input.textContent !== void 0 ? Buffer.from(input.textContent, "utf8") : Buffer.alloc(0);
  if (rawBuffer.byteLength === 0) {
    throw new Error("Uploaded file is empty.");
  }
  if (rawBuffer.byteLength > MAX_ZIP_UPLOAD_BYTES) {
    throw new Error("File must be 15 MB or smaller.");
  }
  const edgeResult = await trySupabaseFileEdgeFunction({
    action: input.action,
    filename,
    mimeType: input.mimeType,
    dataBase64: cleanedBase64,
    textContent: input.textContent,
    persistToStorage: input.persistToStorage
  });
  if (category === "archive" && getExt(filename) === ".zip") {
    const stored = await extractAndStoreZip(rawBuffer, filename, input.ownerId);
    const summary = toArchiveSummary(stored);
    return {
      ok: true,
      backend: edgeResult ? "supabase-edge-function" : "local-processor",
      actionExecuted: "extract_zip",
      category: "archive",
      name: summary.name,
      sizeBytes: rawBuffer.byteLength,
      archiveId: summary.archiveId,
      extractedCount: summary.extractedCount,
      framework: summary.framework,
      isCodebase: summary.isCodebase,
      healthScore: summary.healthScore,
      issueCount: summary.topIssues.length,
      excludedSecretsCount: summary.excludedSecrets.length,
      redactedSecretsCount: edgeResult?.redactedSecretsCount ?? 0,
      topIssues: summary.topIssues.map((i) => `${i.filePath}: ${i.title}`).slice(0, 20),
      summary: `${summary.extractedCount} file(s) \xB7 ${summary.framework}`,
      storage: edgeResult?.storage
    };
  }
  if (edgeResult) {
    return edgeResult;
  }
  const isBinary = category === "image" || category === "pdf" || BINARY_EXTS.has(getExt(filename)) && input.textContent === void 0;
  if (isBinary) {
    const kb = Math.max(1, Math.round(rawBuffer.byteLength / 1024));
    return {
      ok: true,
      backend: "local-processor",
      actionExecuted: "upload_and_analyze",
      category,
      name: filename,
      sizeBytes: rawBuffer.byteLength,
      summary: `${category.toUpperCase()} \xB7 ${kb} KB`,
      aiContext: `Uploaded binary file: ${filename} (${category}, ${kb} KB, MIME: ${input.mimeType || "unknown"}).`,
      storage: { stored: false }
    };
  }
  const text = input.textContent !== void 0 ? input.textContent : rawBuffer.toString("utf8");
  const analyzed = analyzeSingleText(filename, text, category);
  return {
    ok: true,
    backend: "local-processor",
    actionExecuted: analyzed.actionExecuted,
    category,
    name: filename,
    sizeBytes: rawBuffer.byteLength,
    lines: analyzed.lines,
    words: analyzed.words,
    issueCount: analyzed.issues.length,
    topIssues: analyzed.issues.slice(0, 20),
    redactedSecretsCount: analyzed.redactedSecretsCount,
    summary: analyzed.summary,
    contentPreview: analyzed.contentPreview,
    aiContext: analyzed.aiContext,
    storage: { stored: false }
  };
}

// server/oauthCallbacks.ts
import crypto11 from "node:crypto";
import { z as z5 } from "zod";
var OAUTH_PROVIDERS = {
  github: {
    id: "github",
    label: "GitHub",
    callbackPath: PUBLIC_CONFIG.AUTH_CALLBACK_PATHS.github,
    authorizeUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    clientIdEnv: "GITHUB_CLIENT_ID",
    clientSecretEnv: "GITHUB_CLIENT_SECRET",
    scope: "read:user user:email",
    usesPkce: true
  },
  google: {
    id: "google",
    label: "Google",
    callbackPath: PUBLIC_CONFIG.AUTH_CALLBACK_PATHS.google,
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    clientIdEnv: "GOOGLE_CLIENT_ID",
    clientSecretEnv: "GOOGLE_CLIENT_SECRET",
    scope: "openid email profile",
    usesPkce: true
  }
};
var STATE_COOKIE_NAME = "oauth_state_nonce";
var SESSION_COOKIE_NAME = "oauth_session";
var OTP_LENGTH = 8;
var STATE_TTL_MS = 10 * 60 * 1e3;
var MAX_PENDING_STATES = 1e3;
var SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1e3;
var MAX_SESSIONS = 5e3;
var OTP_SEND_COOLDOWN_MS = 30 * 1e3;
var MAX_OTP_COOLDOWN_ENTRIES = 2e3;
var globalStore = globalThis;
var pendingStates = globalStore.__hyperCopilotOAuthPendingStates ??= /* @__PURE__ */ new Map();
var pendingPkceByNonce = globalStore.__hyperCopilotSupabasePkce ??= /* @__PURE__ */ new Map();
var sessions = globalStore.__hyperCopilotOAuthSessions ??= /* @__PURE__ */ new Map();
var otpCooldowns = globalStore.__hyperCopilotOtpCooldowns ??= /* @__PURE__ */ new Map();
var emailSchema = z5.string().trim().email().max(254);
var otpVerifySchema = z5.object({
  email: emailSchema,
  token: z5.string().trim().regex(/^\d{8}$/, "Enter the 8-digit code.")
});
function normalizeBaseUrl(raw) {
  return raw.trim().replace(/\/+$/, "");
}
function isSafeOriginUrl(raw) {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:" && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}
function getAppUrl() {
  const configured = process.env["APP_URL"];
  if (configured && isSafeOriginUrl(configured)) {
    return normalizeBaseUrl(configured);
  }
  return `http://localhost:${Number(process.env["PORT"] || PUBLIC_CONFIG.DEFAULT_PORT)}`;
}
function getPublicRedirectDomain() {
  const configured = process.env["AUTH_REDIRECT_DOMAIN"];
  if (configured && isSafeOriginUrl(configured)) {
    return normalizeBaseUrl(configured);
  }
  return normalizeBaseUrl(PUBLIC_CONFIG.AUTH_REDIRECT_DOMAIN);
}
function getAllowedOrigins() {
  const origins = /* @__PURE__ */ new Set();
  try {
    origins.add(new URL(getAppUrl()).origin);
  } catch {
  }
  try {
    origins.add(new URL(getPublicRedirectDomain()).origin);
  } catch {
  }
  return Array.from(origins);
}
function isAllowedRequestOrigin(originHeader) {
  if (!originHeader) return false;
  return getAllowedOrigins().includes(originHeader);
}
function getRedirectUri(provider, mode = "runtime") {
  const base = mode === "public" ? getPublicRedirectDomain() : getAppUrl();
  return `${base}${OAUTH_PROVIDERS[provider].callbackPath}`;
}
function parseCookieHeader(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawValue = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rawValue);
    } catch {
      cookies[key] = rawValue;
    }
  }
  return cookies;
}
function sha256Hex(value) {
  return crypto11.createHash("sha256").update(value, "utf8").digest("hex");
}
function toBase64Url(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function createPkcePair() {
  const codeVerifier = toBase64Url(crypto11.randomBytes(32));
  const codeChallenge = toBase64Url(crypto11.createHash("sha256").update(codeVerifier).digest());
  return { codeVerifier, codeChallenge };
}
function createOAuthState(provider) {
  const now = Date.now();
  for (const [key, entry] of pendingStates.entries()) {
    if (entry.expiresAt <= now) pendingStates.delete(key);
  }
  while (pendingStates.size >= MAX_PENDING_STATES) {
    const oldestKey = pendingStates.keys().next().value;
    if (!oldestKey) break;
    pendingStates.delete(oldestKey);
  }
  const state = crypto11.randomBytes(32).toString("hex");
  const nonce = crypto11.randomBytes(32).toString("hex");
  const pkce = OAUTH_PROVIDERS[provider].usesPkce ? createPkcePair() : void 0;
  pendingStates.set(state, {
    provider,
    nonceHash: sha256Hex(nonce),
    codeVerifier: pkce?.codeVerifier,
    expiresAt: now + STATE_TTL_MS
  });
  return {
    state,
    nonce,
    codeVerifier: pkce?.codeVerifier,
    codeChallenge: pkce?.codeChallenge
  };
}
function consumeOAuthState(provider, incomingState, cookieNonce) {
  if (!incomingState || !cookieNonce) return { ok: false };
  const entry = pendingStates.get(incomingState);
  if (!entry) return { ok: false };
  pendingStates.delete(incomingState);
  if (entry.provider !== provider) return { ok: false };
  if (entry.expiresAt <= Date.now()) return { ok: false };
  const expectedBuf = Buffer.from(entry.nonceHash, "utf8");
  const actualBuf = Buffer.from(sha256Hex(cookieNonce), "utf8");
  const matched = expectedBuf.length === actualBuf.length && crypto11.timingSafeEqual(expectedBuf, actualBuf);
  if (!matched) return { ok: false };
  return { ok: true, codeVerifier: entry.codeVerifier };
}
function saveOAuthSession(sessionId, provider, accessToken, user) {
  const now = Date.now();
  for (const [key, entry] of sessions.entries()) {
    if (entry.expiresAt <= now) sessions.delete(key);
  }
  while (sessions.size >= MAX_SESSIONS) {
    const oldestKey = sessions.keys().next().value;
    if (!oldestKey) break;
    sessions.delete(oldestKey);
  }
  sessions.set(sessionId, {
    provider,
    accessToken,
    user,
    expiresAt: now + SESSION_TTL_MS
  });
}
function getOAuthSession(sessionId) {
  if (!sessionId) return null;
  const entry = sessions.get(sessionId);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    sessions.delete(sessionId);
    return null;
  }
  return { provider: entry.provider, accessToken: entry.accessToken, user: entry.user };
}
function deleteOAuthSession(sessionId) {
  if (sessionId) sessions.delete(sessionId);
}
function checkOtpSendCooldown(key, now = Date.now()) {
  for (const [k, expiresAt] of otpCooldowns.entries()) {
    if (expiresAt <= now) otpCooldowns.delete(k);
  }
  while (otpCooldowns.size >= MAX_OTP_COOLDOWN_ENTRIES) {
    const oldestKey = otpCooldowns.keys().next().value;
    if (!oldestKey) break;
    otpCooldowns.delete(oldestKey);
  }
  const existing = otpCooldowns.get(key);
  if (existing && existing > now) {
    return { allowed: false, retryAfterSec: Math.ceil((existing - now) / 1e3) };
  }
  otpCooldowns.set(key, now + OTP_SEND_COOLDOWN_MS);
  return { allowed: true, retryAfterSec: 0 };
}
function buildAuthorizationUrl(provider, params) {
  const cfg = OAUTH_PROVIDERS[provider];
  const clientId = process.env[cfg.clientIdEnv]?.trim();
  if (!clientId) {
    return { error: `${cfg.label} sign-in is not configured.` };
  }
  const redirectUri = getRedirectUri(provider, "runtime");
  const search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: cfg.scope,
    state: params.state
  });
  if (cfg.usesPkce && params.codeChallenge) {
    search.set("code_challenge", params.codeChallenge);
    search.set("code_challenge_method", "S256");
  }
  return { url: `${cfg.authorizeUrl}?${search.toString()}`, redirectUri };
}
function buildSupabaseAuthorizeUrl(provider, params) {
  const projectRef = process.env["SUPABASE_PROJECT_REF"]?.trim();
  const baseUrl = normalizeBaseUrl(
    projectRef ? `https://${projectRef}.supabase.co` : PUBLIC_CONFIG.SUPABASE_URL
  );
  const redirectTo = params.redirectTo || getRedirectUri(provider, "runtime");
  const search = new URLSearchParams({
    provider,
    redirect_to: redirectTo,
    code_challenge: params.codeChallenge,
    code_challenge_method: "s256"
  });
  return { url: `${baseUrl}/auth/v1/authorize?${search.toString()}`, redirectTo };
}
function saveSupabasePkceNonce(provider, nonce, codeVerifier) {
  const now = Date.now();
  for (const [k, v] of pendingPkceByNonce.entries()) {
    if (v.expiresAt <= now) pendingPkceByNonce.delete(k);
  }
  while (pendingPkceByNonce.size >= MAX_PENDING_STATES) {
    const oldest = pendingPkceByNonce.keys().next().value;
    if (!oldest) break;
    pendingPkceByNonce.delete(oldest);
  }
  const nonceHash = sha256Hex(nonce);
  pendingPkceByNonce.set(nonceHash, {
    provider,
    nonceHash,
    codeVerifier,
    mode: "supabase_pkce",
    expiresAt: now + STATE_TTL_MS
  });
}
function consumeSupabasePkceNonce(provider, cookieNonce) {
  if (!cookieNonce) return { ok: false };
  const nonceHash = sha256Hex(cookieNonce);
  const entry = pendingPkceByNonce.get(nonceHash);
  if (!entry) return { ok: false };
  pendingPkceByNonce.delete(nonceHash);
  if (entry.provider !== provider || entry.expiresAt <= Date.now() || !entry.codeVerifier) {
    return { ok: false };
  }
  return { ok: true, codeVerifier: entry.codeVerifier };
}
function renderOAuthCallbackHtml(provider, success, errorMessage) {
  const safeError = (errorMessage || "Authentication failed").slice(0, 160);
  const payload = success ? { type: "OAUTH_AUTH_SUCCESS", provider } : { type: "OAUTH_AUTH_ERROR", provider, error: safeError };
  const safeJson = JSON.stringify(payload).replace(/</g, "\\u003c");
  const statusText = success ? `${OAUTH_PROVIDERS[provider].label} authentication successful. This window will close automatically.` : `${OAUTH_PROVIDERS[provider].label} authentication failed. You can close this window and try again.`;
  return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>OAuth Callback</title></head>
  <body>
    <script>
      (function () {
        var msg = ${safeJson};
        if (window.opener) {
          window.opener.postMessage(msg, window.location.origin);
          window.close();
        } else {
          window.location.href = '/';
        }
      })();
    </script>
    <p>${statusText}</p>
  </body>
</html>`;
}
var SESSION_COOKIE_BASE = {
  httpOnly: true,
  secure: true,
  sameSite: "none",
  path: "/"
};
function getStateCookieOptions(provider) {
  return {
    httpOnly: true,
    secure: true,
    sameSite: "none",
    path: OAUTH_PROVIDERS[provider].callbackPath
  };
}
function getSupabaseAuthConfig() {
  const anonKey = process.env["SUPABASE_ANON_KEY"]?.trim();
  if (!anonKey) return null;
  const projectRef = process.env["SUPABASE_PROJECT_REF"]?.trim();
  const baseUrl = projectRef ? `https://${projectRef}.supabase.co` : PUBLIC_CONFIG.SUPABASE_URL;
  return { url: normalizeBaseUrl(baseUrl), anonKey };
}
function getAuthBridgeUrl() {
  return process.env["SUPABASE_AUTH_BRIDGE_URL"]?.trim() || PUBLIC_CONFIG.SUPABASE_AUTH_BRIDGE_URL;
}
async function callAuthBridge(payload, timeoutMs = 15e3) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(getAuthBridgeUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: ctrl.signal
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.status === 404) {
      return {
        ok: false,
        status: 503,
        error: "Auth bridge Edge Function is not deployed yet."
      };
    }
    if (!resp.ok || data.ok === false) {
      return {
        ok: false,
        status: resp.status >= 400 ? resp.status : 400,
        error: typeof data.error === "string" && data.error ? data.error : "Authentication failed."
      };
    }
    return { ok: true, data };
  } catch {
    return { ok: false, status: 503, error: "Could not reach Supabase auth bridge." };
  } finally {
    clearTimeout(timer);
  }
}
async function fetchOAuthProfile(provider, accessToken) {
  try {
    if (provider === "google") {
      const resp2 = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      if (!resp2.ok) return void 0;
      const data2 = await resp2.json();
      if (!data2.sub) return void 0;
      return {
        uid: `google:${data2.sub}`,
        email: data2.email ?? null,
        displayName: data2.name ?? null,
        photoURL: data2.picture ?? null,
        provider: "google"
      };
    }
    const resp = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "hyper-copilot"
      }
    });
    if (!resp.ok) return void 0;
    const data = await resp.json();
    if (!data.id) return void 0;
    return {
      uid: `github:${data.id}`,
      email: data.email ?? null,
      displayName: data.name || data.login || null,
      photoURL: data.avatar_url ?? null,
      provider: "github"
    };
  } catch {
    return void 0;
  }
}
function getAuthCallbacksSummary() {
  const publicDomain = getPublicRedirectDomain();
  const runtimeAppUrl = getAppUrl();
  return {
    publicDomain,
    runtimeAppUrl,
    emailOtpConfigured: Boolean(getSupabaseAuthConfig()),
    otpLength: OTP_LENGTH,
    providers: Object.keys(OAUTH_PROVIDERS).map((id) => {
      const cfg = OAUTH_PROVIDERS[id];
      return {
        provider: id,
        label: cfg.label,
        callbackPath: cfg.callbackPath,
        publicCallbackUrl: `${publicDomain}${cfg.callbackPath}`,
        runtimeCallbackUrl: `${runtimeAppUrl}${cfg.callbackPath}`,
        clientIdConfigured: Boolean(process.env[cfg.clientIdEnv]?.trim()),
        clientSecretConfigured: Boolean(process.env[cfg.clientSecretEnv]?.trim())
      };
    })
  };
}
function handleStartAuth(provider) {
  return async (_req, res) => {
    const { state, nonce, codeVerifier, codeChallenge } = createOAuthState(provider);
    const built = buildAuthorizationUrl(provider, { state, codeChallenge });
    let authUrl;
    let redirectUri;
    if ("error" in built) {
      pendingStates.delete(state);
      const bridged = await callAuthBridge({
        action: "oauth_authorize_url",
        provider,
        state,
        codeChallenge,
        redirectUri: getRedirectUri(provider, "runtime")
      });
      if (bridged.ok && bridged.data.url) {
        pendingStates.set(state, {
          provider,
          nonceHash: sha256Hex(nonce),
          codeVerifier,
          mode: "direct",
          expiresAt: Date.now() + STATE_TTL_MS
        });
        authUrl = bridged.data.url;
        redirectUri = getRedirectUri(provider, "runtime");
      } else {
        if (!codeVerifier || !codeChallenge) {
          res.status(500).json({ error: "PKCE initialization failed." });
          return;
        }
        const supaAuth = buildSupabaseAuthorizeUrl(provider, {
          codeChallenge,
          redirectTo: getRedirectUri(provider, "runtime")
        });
        saveSupabasePkceNonce(provider, nonce, codeVerifier);
        authUrl = supaAuth.url;
        redirectUri = supaAuth.redirectTo;
      }
    } else {
      authUrl = built.url;
      redirectUri = built.redirectUri;
    }
    res.cookie(STATE_COOKIE_NAME, nonce, {
      ...getStateCookieOptions(provider),
      maxAge: STATE_TTL_MS
    });
    res.json({
      provider,
      url: authUrl,
      redirectUri
    });
  };
}
function handleAuthCallback(provider) {
  return async (req, res, next) => {
    const cfg = OAUTH_PROVIDERS[provider];
    const error = typeof req.query["error"] === "string" ? req.query["error"] : void 0;
    const code = typeof req.query["code"] === "string" ? req.query["code"] : void 0;
    const state = typeof req.query["state"] === "string" ? req.query["state"] : void 0;
    const cookies = parseCookieHeader(req.headers.cookie);
    const stateNonce = cookies[STATE_COOKIE_NAME];
    if (provider === "github" && !stateNonce && code && state && /^[a-f0-9]{64}$/.test(state)) {
      next();
      return;
    }
    res.clearCookie(STATE_COOKIE_NAME, getStateCookieOptions(provider));
    const supaPkce = !state ? consumeSupabasePkceNonce(provider, stateNonce) : { ok: false };
    if (supaPkce.ok) {
      if (error || !code) {
        res.status(400).type("html").send(renderOAuthCallbackHtml(provider, false, error || "Authentication cancelled."));
        return;
      }
      const supabaseAuth = getSupabaseAuthConfig();
      let accessToken;
      let profile;
      let exchangeError;
      if (supabaseAuth) {
        try {
          const resp = await fetch(`${supabaseAuth.url}/auth/v1/token?grant_type=pkce`, {
            method: "POST",
            headers: { apikey: supabaseAuth.anonKey, "Content-Type": "application/json" },
            body: JSON.stringify({ auth_code: code, code_verifier: supaPkce.codeVerifier })
          });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok || !data.access_token || !data.user?.id) {
            exchangeError = data.msg || data.error_description || "Supabase PKCE exchange failed.";
          } else {
            accessToken = data.access_token;
            profile = {
              uid: data.user.id,
              email: data.user.email ?? null,
              displayName: data.user.user_metadata?.full_name || data.user.user_metadata?.name || data.user.email?.split("@")[0] || null,
              photoURL: data.user.user_metadata?.avatar_url || data.user.user_metadata?.picture || null,
              provider
            };
          }
        } catch {
          exchangeError = "Supabase PKCE exchange failed.";
        }
      } else {
        const bridged = await callAuthBridge({
          action: "oauth_pkce_exchange",
          code,
          codeVerifier: supaPkce.codeVerifier
        });
        if (!bridged.ok || !bridged.data.accessToken) {
          exchangeError = bridged.ok ? "PKCE exchange failed." : bridged.error;
        } else {
          accessToken = bridged.data.accessToken;
          profile = bridged.data.user;
        }
      }
      if (!accessToken) {
        res.status(supabaseAuth ? 400 : 503).type("html").send(renderOAuthCallbackHtml(provider, false, exchangeError || "Authentication failed."));
        return;
      }
      const sessionId = crypto11.randomBytes(32).toString("hex");
      saveOAuthSession(sessionId, provider, accessToken, profile);
      res.cookie(SESSION_COOKIE_NAME, sessionId, {
        ...SESSION_COOKIE_BASE,
        maxAge: SESSION_TTL_MS
      });
      res.type("html").send(renderOAuthCallbackHtml(provider, true));
      return;
    }
    const consumed = consumeOAuthState(provider, state, stateNonce);
    if (error || !code || !consumed.ok) {
      res.status(400).type("html").send(renderOAuthCallbackHtml(provider, false, error || "Invalid OAuth state"));
      return;
    }
    const clientId = process.env[cfg.clientIdEnv]?.trim();
    const clientSecret = process.env[cfg.clientSecretEnv]?.trim();
    const redirectUri = getRedirectUri(provider, "runtime");
    if (!clientId || !clientSecret) {
      const bridged = await callAuthBridge({
        action: "oauth_exchange",
        provider,
        code,
        redirectUri,
        codeVerifier: consumed.codeVerifier
      });
      if (!bridged.ok || !bridged.data.accessToken) {
        res.status(bridged.ok ? 500 : bridged.status).type("html").send(renderOAuthCallbackHtml(provider, false, bridged.ok ? "Token exchange failed" : bridged.error));
        return;
      }
      const sessionId = crypto11.randomBytes(32).toString("hex");
      saveOAuthSession(sessionId, provider, bridged.data.accessToken, bridged.data.user);
      res.cookie(SESSION_COOKIE_NAME, sessionId, {
        ...SESSION_COOKIE_BASE,
        maxAge: SESSION_TTL_MS
      });
      res.type("html").send(renderOAuthCallbackHtml(provider, true));
      return;
    }
    try {
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri
      });
      if (cfg.usesPkce && consumed.codeVerifier) {
        body.set("code_verifier", consumed.codeVerifier);
      }
      const tokenResp = await fetch(cfg.tokenUrl, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body
      });
      const tokenData = await tokenResp.json();
      if (!tokenResp.ok || !tokenData.access_token) {
        throw new Error(tokenData.error_description || tokenData.error || "Token exchange failed");
      }
      const profile = await fetchOAuthProfile(provider, tokenData.access_token);
      const sessionId = crypto11.randomBytes(32).toString("hex");
      saveOAuthSession(sessionId, provider, tokenData.access_token, profile);
      res.cookie(SESSION_COOKIE_NAME, sessionId, {
        ...SESSION_COOKIE_BASE,
        maxAge: SESSION_TTL_MS
      });
      res.type("html").send(renderOAuthCallbackHtml(provider, true));
    } catch (err) {
      console.error(`${cfg.label} OAuth callback error:`, err instanceof Error ? err.message : "unknown");
      res.status(500).type("html").send(renderOAuthCallbackHtml(provider, false, "Token exchange failed"));
    }
  };
}
function registerOAuthRoutes(app2) {
  app2.get("/api/auth/callbacks", (_req, res) => {
    res.json(getAuthCallbacksSummary());
  });
  app2.post("/api/auth/email/send-otp", async (req, res) => {
    const parsed = emailSchema.safeParse(req.body?.email);
    if (!parsed.success) {
      res.status(400).json({ error: "Enter a valid email address." });
      return;
    }
    const email = parsed.data.toLowerCase();
    const supabaseAuth = getSupabaseAuthConfig();
    const cooldown = checkOtpSendCooldown(`email:${sha256Hex(email)}`);
    if (!cooldown.allowed) {
      res.status(429).json({
        error: `Wait ${cooldown.retryAfterSec}s before requesting another code.`,
        retryAfterSec: cooldown.retryAfterSec
      });
      return;
    }
    if (!supabaseAuth) {
      const bridged = await callAuthBridge({ action: "send_otp", email });
      if (!bridged.ok) {
        res.status(bridged.status).json({ error: bridged.error });
        return;
      }
      res.json({ ok: true, email, otpLength: OTP_LENGTH, cooldownSec: 30 });
      return;
    }
    try {
      const resp = await fetch(`${supabaseAuth.url}/auth/v1/otp`, {
        method: "POST",
        headers: {
          apikey: supabaseAuth.anonKey,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          email,
          create_user: true
        })
      });
      if (!resp.ok) {
        const data = await resp.json().catch(() => ({}));
        res.status(400).json({
          error: data.msg || data.error_description || "Could not send verification code."
        });
        return;
      }
      res.json({ ok: true, email, otpLength: OTP_LENGTH, cooldownSec: 30 });
    } catch {
      res.status(500).json({ error: "Could not send verification code." });
    }
  });
  app2.post("/api/auth/email/verify-otp", async (req, res) => {
    const parsed = otpVerifySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Enter a valid 8-digit code." });
      return;
    }
    const email = parsed.data.email.toLowerCase();
    const supabaseAuth = getSupabaseAuthConfig();
    if (!supabaseAuth) {
      const bridged = await callAuthBridge({
        action: "verify_otp",
        email,
        token: parsed.data.token
      });
      if (!bridged.ok || !bridged.data.accessToken || !bridged.data.user) {
        res.status(bridged.ok ? 400 : bridged.status).json({
          error: bridged.ok ? "Invalid or expired code." : bridged.error
        });
        return;
      }
      const sessionId = crypto11.randomBytes(32).toString("hex");
      saveOAuthSession(sessionId, "email", bridged.data.accessToken, bridged.data.user);
      res.cookie(SESSION_COOKIE_NAME, sessionId, {
        ...SESSION_COOKIE_BASE,
        maxAge: SESSION_TTL_MS
      });
      res.json({ ok: true, user: bridged.data.user });
      return;
    }
    try {
      const resp = await fetch(`${supabaseAuth.url}/auth/v1/verify`, {
        method: "POST",
        headers: {
          apikey: supabaseAuth.anonKey,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          type: "email",
          email,
          token: parsed.data.token
        })
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.access_token || !data.user?.id) {
        res.status(400).json({
          error: data.msg || data.error_description || "Invalid or expired code."
        });
        return;
      }
      const userSummary = {
        uid: data.user.id,
        email: data.user.email || email,
        displayName: data.user.user_metadata?.full_name || data.user.user_metadata?.name || email.split("@")[0] || null,
        photoURL: data.user.user_metadata?.avatar_url ?? null,
        provider: "email"
      };
      const sessionId = crypto11.randomBytes(32).toString("hex");
      saveOAuthSession(sessionId, "email", data.access_token, userSummary);
      res.cookie(SESSION_COOKIE_NAME, sessionId, {
        ...SESSION_COOKIE_BASE,
        maxAge: SESSION_TTL_MS
      });
      res.json({ ok: true, user: userSummary });
    } catch {
      res.status(500).json({ error: "Verification failed." });
    }
  });
  app2.get("/api/auth/github/url", handleStartAuth("github"));
  app2.get("/api/auth/google/url", handleStartAuth("google"));
  app2.get(
    ["/auth/github/callback", "/auth/github/callback/"],
    handleAuthCallback("github")
  );
  app2.get(
    ["/auth/google/callback", "/auth/google/callback/"],
    handleAuthCallback("google")
  );
  app2.get("/api/auth/status", (req, res) => {
    const cookies = parseCookieHeader(req.headers.cookie);
    const session = getOAuthSession(cookies[SESSION_COOKIE_NAME]);
    res.json({
      connected: Boolean(session),
      provider: session?.provider ?? null,
      user: session?.user ?? null
    });
  });
  app2.post("/api/auth/logout", (req, res) => {
    if (!isAllowedRequestOrigin(req.headers.origin)) {
      res.status(403).json({ error: "Forbidden origin" });
      return;
    }
    const cookies = parseCookieHeader(req.headers.cookie);
    deleteOAuthSession(cookies[SESSION_COOKIE_NAME]);
    res.clearCookie(SESSION_COOKIE_NAME, SESSION_COOKIE_BASE);
    res.json({ ok: true });
  });
}

// server.ts
var app = express();
app.set("trust proxy", 1);
var defaultJsonParser = express.json({ limit: "6mb" });
app.use((req, res, next) => {
  if (req.path === "/api/zip/extract" || req.path === "/api/files/process") {
    next();
    return;
  }
  defaultJsonParser(req, res, next);
});
registerOAuthRoutes(app);
var rateBuckets = /* @__PURE__ */ new Map();
function rateLimit(maxPerMin = 40) {
  return (req, res, next) => {
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    const bucket = rateBuckets.get(ip);
    if (!bucket || now > bucket.resetAt) {
      rateBuckets.set(ip, { count: 1, resetAt: now + 6e4 });
      next();
      return;
    }
    if (bucket.count >= maxPerMin) {
      res.status(429).json({ error: "Rate limit exceeded. Please wait a minute and retry." });
      return;
    }
    bucket.count += 1;
    next();
  };
}
app.get("/api/health", (_req, res) => {
  const localGemini = isGeminiConfigured();
  const supabaseChat = isSupabaseChatConfigured();
  res.json({
    ok: true,
    geminiConfigured: localGemini || supabaseChat,
    chatBackend: localGemini ? "server-gemini" : supabaseChat ? "supabase-edge-function" : "unconfigured",
    vaultEncryptionConfigured: isVaultConfigured(),
    executionEnvironment: "isolated-container-sandbox",
    models: {
      fast: MODEL_REGISTRY.fast,
      general: MODEL_REGISTRY.general,
      deep: MODEL_REGISTRY.deep
    },
    nodeVersion: process.version
  });
});
app.get("/api/tools", (req, res) => {
  const category = typeof req.query.category === "string" && req.query.category.trim() ? req.query.category.trim() : void 0;
  res.json({
    tools: listRegisteredTools(category)
  });
});
app.get("/api/metrics", (_req, res) => {
  res.json(buildRuntimeMetricsSnapshot(listTasksForMetrics()));
});
app.post("/api/deploy/inspect", optionalAuth, rateLimit(20), async (req, res) => {
  const schema = z6.object({
    source: z6.enum(["workspace", "zip-archive", "current-repo"]).default("current-repo"),
    projectId: z6.string().min(1).max(128).optional(),
    archiveId: z6.string().min(1).max(128).optional()
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid deployment inspection request." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  try {
    const report = await inspectDeploymentReadiness({
      source: parsed.data.source,
      ownerId,
      projectId: parsed.data.projectId,
      archiveId: parsed.data.archiveId
    });
    res.json(report);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : "Deployment inspection failed." });
  }
});
var urlSchema = z6.object({ url: z6.string().min(3).max(500) });
app.post("/api/domain/diagnose", rateLimit(30), async (req, res) => {
  const parsed = urlSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Please provide a valid domain or URL." });
    return;
  }
  try {
    const data = await diagnoseDomain(parsed.data.url);
    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : "Domain diagnostics failed." });
  }
});
var crawlSchema = z6.object({
  url: z6.string().min(3).max(500),
  maxPages: z6.number().int().min(1).max(20).optional(),
  maxDepth: z6.number().int().min(0).max(3).optional(),
  delayMs: z6.number().int().min(100).max(2e3).optional(),
  respectRobots: z6.boolean().optional()
});
app.post("/api/crawl", rateLimit(15), async (req, res) => {
  const parsed = crawlSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid crawl parameters." });
    return;
  }
  try {
    const result = await crawlWebsite(parsed.data);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : "Website crawl failed." });
  }
});
var chatSchema = z6.object({
  prompt: z6.string().min(1).max(8e3),
  projectId: z6.string().min(1).max(128).optional(),
  history: z6.array(z6.object({ role: z6.enum(["user", "assistant"]), content: z6.string().max(4e3) })).max(16).optional(),
  projectContext: z6.object({
    name: z6.string().max(120).optional(),
    websiteUrl: z6.string().max(500).optional(),
    repoUrl: z6.string().max(500).optional(),
    autonomyLevel: z6.number().int().min(1).max(5).optional(),
    lastHealthScore: z6.number().min(0).max(100).nullable().optional()
  }).optional(),
  tier: z6.enum(["fast", "general", "deep"]).optional(),
  useSearchGrounding: z6.boolean().optional(),
  useMapsGrounding: z6.boolean().optional(),
  location: z6.object({ latitude: z6.number().min(-90).max(90), longitude: z6.number().min(-180).max(180) }).optional(),
  archiveId: z6.string().min(1).max(128).optional()
});
app.post("/api/agent/chat", optionalAuth, rateLimit(25), async (req, res) => {
  const parsed = chatSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid agent prompt payload." });
    return;
  }
  const hasLocalGemini = isGeminiConfigured();
  const hasSupabaseChat = isSupabaseChatConfigured();
  if (!hasLocalGemini && !hasSupabaseChat) {
    res.status(503).json({
      error: "AI chat is not configured on the server."
    });
    return;
  }
  try {
    const result = hasLocalGemini ? await runMasterAgent({
      ...parsed.data,
      tier: parsed.data.tier,
      ownerId: req.user?.uid || "public-preview",
      projectId: parsed.data.projectId || "default"
    }) : await runSupabaseAgentChat({
      ...parsed.data,
      tier: parsed.data.tier,
      ownerId: req.user?.uid || "public-preview"
    });
    res.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Agent request failed.";
    res.status(502).json({ error: message });
  }
});
app.post("/api/agent/stream", optionalAuth, rateLimit(25), async (req, res) => {
  const parsed = chatSchema.extend({
    conversationId: z6.string().min(1).max(128).optional(),
    taskId: z6.string().min(1).max(128).optional()
  }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid autonomous agent payload." });
    return;
  }
  if (!isGeminiConfigured() && !isSupabaseChatConfigured()) {
    res.status(503).json({ error: "AI chat is not configured on the server." });
    return;
  }
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();
  let closed = false;
  res.on("close", () => {
    if (!res.writableEnded) {
      closed = true;
    }
  });
  const emitter = {
    send: (event, data) => {
      if (closed || res.writableEnded) return;
      res.write(`event: ${event}
data: ${JSON.stringify(data)}

`);
    },
    isClosed: () => closed || res.writableEnded
  };
  try {
    await runAutonomousOrchestration({
      ...parsed.data,
      tier: parsed.data.tier,
      ownerId: req.user?.uid || "public-preview",
      isAuthenticated: Boolean(req.user?.uid),
      projectId: parsed.data.projectId || "default",
      conversationId: parsed.data.conversationId || "default",
      taskId: parsed.data.taskId,
      emitter
    });
  } catch (err) {
    emitter.send("error", {
      message: err instanceof Error ? err.message : "Autonomous task failed."
    });
  } finally {
    if (!res.writableEnded) {
      res.end();
    }
  }
});
app.get("/api/agent/tasks/:taskId", optionalAuth, (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const task = getAutonomousTask(String(req.params.taskId || ""), ownerId);
  if (!task) {
    res.status(404).json({ error: "Task not found." });
    return;
  }
  res.json(task);
});
app.post("/api/agent/cancel", optionalAuth, (req, res) => {
  const schema = z6.object({ taskId: z6.string().min(1).max(128) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide a valid taskId." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  const cancelled = cancelAutonomousTask(parsed.data.taskId, ownerId);
  res.json({ cancelled });
});
var researchSchema = z6.object({
  mode: z6.enum(["keywords", "serp", "competitors", "content_outline", "alt_text", "local_seo"]),
  query: z6.string().min(2).max(1200),
  targetUrl: z6.string().max(500).optional(),
  location: z6.object({ latitude: z6.number().min(-90).max(90), longitude: z6.number().min(-180).max(180) }).optional()
});
app.post("/api/research/query", rateLimit(25), async (req, res) => {
  const parsed = researchSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid research request." });
    return;
  }
  const hasLocalGemini = isGeminiConfigured();
  const hasSupabaseChat = isSupabaseChatConfigured();
  if (!hasLocalGemini && !hasSupabaseChat) {
    res.status(503).json({ error: "AI research backend is not configured." });
    return;
  }
  const { mode, query, targetUrl, location } = parsed.data;
  const targetCtx = targetUrl ? `Target website: ${targetUrl}
` : "";
  const prompts = {
    keywords: {
      model: MODEL_REGISTRY.general.id,
      tool: "search",
      sys: 'You are a Keyword Intelligence specialist. NEVER invent search volume, CPC, or keyword difficulty numbers. Label every metric source clearly as "Observed Public SERP" or "Model Estimate". Group keywords by cluster and search intent (Informational, Commercial, Navigational, Transactional). Output clean Markdown tables and bullet points.',
      input: `${targetCtx}Research keyword opportunities, clusters, long-tail terms, search intent, and cannibalization risks for: ${query}`
    },
    serp: {
      model: MODEL_REGISTRY.general.id,
      tool: "search",
      sys: "You are a SERP Intelligence analyst. Analyze publicly observable search results returned by Google Search grounding. Do NOT claim access to private Google ranking systems. Compare visible ranking page titles, content angles, apparent intent, and SERP features.",
      input: `${targetCtx}Analyze the current public search results (SERP landscape) for query: "${query}". Include top observable URLs, title patterns, content format patterns, and opportunities to differentiate.`
    },
    competitors: {
      model: MODEL_REGISTRY.general.id,
      tool: "search",
      sys: "You are a Competitor Intelligence analyst. Use grounded search evidence to identify relevant competing domains, compare positioning, content depth, topic gaps, and technical differentiation opportunities.",
      input: `${targetCtx}Identify and compare key search competitors for: ${query}. Provide evidence-backed content gap opportunities and structural comparisons.`
    },
    content_outline: {
      model: MODEL_REGISTRY.general.id,
      tool: "search",
      sys: "You are a Content Intelligence strategist. Generate actionable SEO content briefs and outlines grounded in search intent. Never claim auto-publication; note that drafts require explicit human review.",
      input: `${targetCtx}Create a comprehensive SEO content brief and heading outline (H1, H2, H3, key questions, internal link ideas, target intent) for: ${query}`
    },
    alt_text: {
      model: MODEL_REGISTRY.fast.id,
      tool: "none",
      sys: "You write concise, accurate, accessible HTML alt text suggestions (under 125 chars each) without keyword stuffing. Return clean Markdown.",
      input: `${targetCtx}Suggest descriptive alt text improvements for these image URLs or contexts:
${query}`
    },
    local_seo: {
      model: MODEL_REGISTRY.general.id,
      tool: "maps",
      sys: "You are a Local SEO analyst using Google Maps grounding. List relevant real local places/competitors returned by Maps, highlight local visibility patterns, and include review/category observations honestly.",
      input: `${targetCtx}Analyze local search presence and nearby competitors for: ${query}`
    }
  };
  const cfg = prompts[mode];
  const tools = [];
  if (cfg.tool === "search") tools.push({ type: "google_search" });
  if (cfg.tool === "maps") {
    tools.push(location ? { type: "google_maps", latitude: location.latitude, longitude: location.longitude } : { type: "google_maps" });
  }
  try {
    if (!hasLocalGemini && hasSupabaseChat) {
      const researchTier = mode === "alt_text" ? "fast" : "general";
      const edgeRes = await callSupabaseChat({
        prompt: cfg.input,
        systemInstruction: cfg.sys,
        tier: researchTier,
        useSearchGrounding: cfg.tool === "search",
        useMapsGrounding: cfg.tool === "maps",
        location
      });
      res.json({
        mode,
        modelUsed: edgeRes.modelUsed,
        retrievedAt: (/* @__PURE__ */ new Date()).toISOString(),
        metricSource: edgeRes.fallbackNote ? "Model Estimate (Grounding Quota Fallback)" : cfg.tool === "maps" ? "Google Maps Grounding" : cfg.tool === "search" ? "Google Search Grounding (Observed Public Web)" : "Model Estimate",
        content: edgeRes.reply,
        sources: edgeRes.sources
      });
      return;
    }
    const ai = getGeminiClient();
    const interaction = await withRetry(
      () => ai.interactions.create({
        model: cfg.model,
        input: cfg.input,
        system_instruction: cfg.sys,
        tools: tools.length ? tools : void 0,
        store: false
      })
    );
    const sources = extractGroundedSources(interaction);
    res.json({
      mode,
      modelUsed: cfg.model,
      retrievedAt: (/* @__PURE__ */ new Date()).toISOString(),
      metricSource: cfg.tool === "maps" ? "Google Maps Grounding" : cfg.tool === "search" ? "Google Search Grounding (Observed Public Web)" : "Model Estimate",
      content: interaction.output_text || "",
      sources
    });
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : "Research query failed." });
  }
});
app.post("/api/github/inspect", rateLimit(25), async (req, res) => {
  const schema = z6.object({ repo: z6.string().min(3).max(300) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide a public GitHub URL or owner/repo." });
    return;
  }
  try {
    const data = await inspectPublicGitHubRepo(parsed.data.repo);
    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : "GitHub inspection failed." });
  }
});
app.post("/api/github/file", rateLimit(40), async (req, res) => {
  const schema = z6.object({
    owner: z6.string().min(1).max(100),
    repo: z6.string().min(1).max(100),
    branch: z6.string().min(1).max(100),
    filePath: z6.string().min(1).max(400)
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid file request." });
    return;
  }
  try {
    const content = await fetchPublicGitHubFile(
      parsed.data.owner,
      parsed.data.repo,
      parsed.data.branch,
      parsed.data.filePath
    );
    res.json({ path: parsed.data.filePath, content });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : "Failed to fetch file." });
  }
});
app.get("/api/github/gateway/status", (_req, res) => {
  res.json(getGitHubGatewayStatus());
});
app.post("/api/github/integration/complete", rateLimit(20), async (req, res) => {
  const schema = z6.object({
    code: z6.string().min(1).max(512),
    state: z6.string().regex(/^[a-f0-9]{64}$/)
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ ok: false, error: "Missing or invalid GitHub authorization code/state." });
    return;
  }
  const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
  let bearerToken = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
  if (!bearerToken) {
    const cookies = parseCookieHeader(req.headers.cookie);
    const session = getOAuthSession(cookies[SESSION_COOKIE_NAME]);
    if (session?.provider === "email" && session.accessToken) {
      bearerToken = session.accessToken;
    }
  }
  if (!bearerToken) {
    res.status(401).json({
      ok: false,
      error: "Sign in with Hyper Copilot first to link a GitHub App installation."
    });
    return;
  }
  const result = await callGitHubCoordinator(
    { action: "complete_oauth", code: parsed.data.code, state: parsed.data.state },
    bearerToken
  );
  if (!result.ok) {
    res.status(result.statusCode && result.statusCode >= 400 ? result.statusCode : 503).json({
      ok: false,
      deployed: result.deployed,
      error: result.error || "Could not link GitHub App installation."
    });
    return;
  }
  res.json(result.data ?? { ok: true });
});
app.post("/api/terminal/run", optionalAuth, rateLimit(30), async (req, res) => {
  const schema = z6.object({
    command: z6.string().min(1).max(500),
    projectId: z6.string().min(1).max(128).default("default"),
    executionId: z6.string().max(64).optional()
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid terminal command payload." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  try {
    const result = await runSandboxCommand({
      ownerId,
      projectId: parsed.data.projectId,
      command: parsed.data.command,
      executionId: parsed.data.executionId
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Execution failed." });
  }
});
app.post("/api/terminal/cancel", optionalAuth, (req, res) => {
  const schema = z6.object({
    executionId: z6.string().min(1).max(64),
    projectId: z6.string().min(1).max(128).default("default")
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid cancellation request." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  const cancelled = cancelSandboxExecution(parsed.data.executionId, ownerId, parsed.data.projectId);
  res.json({ cancelled });
});
app.get("/api/terminal/env", optionalAuth, rateLimit(20), async (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const projectId = typeof req.query.projectId === "string" && req.query.projectId.trim() ? req.query.projectId.trim() : "default";
  try {
    const report = await probeRuntimeEnvironment(ownerId, projectId);
    res.json(report);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Environment probe failed." });
  }
});
app.post("/api/terminal/install", optionalAuth, rateLimit(15), async (req, res) => {
  const schema = z6.object({
    ecosystem: z6.enum(["npm", "pip"]),
    package: z6.string().min(1).max(120),
    projectId: z6.string().min(1).max(128).default("default")
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Provide a valid ecosystem ("npm" | "pip") and package name.' });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  try {
    const result = await runPackageInstall({
      ownerId,
      projectId: parsed.data.projectId,
      ecosystem: parsed.data.ecosystem,
      packageName: parsed.data.package,
      timeoutMs: 9e4
    });
    res.status(result.exitCode === 0 ? 200 : 422).json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Package install failed." });
  }
});
app.get("/api/terminal/python-bridge", (_req, res) => {
  res.setHeader("Content-Type", "text/x-python; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="crawl_agent_bridge.py"');
  res.send(getPythonBridgeScript());
});
app.post("/api/workspace/sync", optionalAuth, rateLimit(30), async (req, res) => {
  const schema = z6.object({
    projectId: z6.string().min(1).max(128).default("default"),
    files: z6.array(z6.object({ path: z6.string().min(1).max(300), content: z6.string().max(3e5) })).max(100)
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid workspace sync payload." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  try {
    const safeFiles = parsed.data.files.filter((f) => !isSecretFilePath(f.path));
    await syncFilesToWorkspace(ownerId, parsed.data.projectId, safeFiles);
    res.json({ synced: safeFiles.length, skippedSecrets: parsed.data.files.length - safeFiles.length });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Workspace sync failed." });
  }
});
app.get("/api/workspace/files", optionalAuth, async (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const projectId = typeof req.query.projectId === "string" && req.query.projectId.trim() ? req.query.projectId.trim() : "default";
  try {
    const listing = await listWorkspaceFiles(ownerId, projectId);
    res.json(listing);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Failed to list workspace files." });
  }
});
app.get("/api/workspace/file", optionalAuth, async (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const projectId = typeof req.query.projectId === "string" && req.query.projectId.trim() ? req.query.projectId.trim() : "default";
  const filePath = typeof req.query.path === "string" ? req.query.path : "";
  if (!filePath) {
    res.status(400).json({ error: "Provide a relative file path." });
    return;
  }
  const result = await readWorkspaceFile(ownerId, projectId, filePath);
  if ("error" in result) {
    res.status(404).json(result);
    return;
  }
  res.json(result);
});
app.post("/api/workspace/file", optionalAuth, rateLimit(50), async (req, res) => {
  const schema = z6.object({
    projectId: z6.string().min(1).max(128).default("default"),
    path: z6.string().min(1).max(300),
    content: z6.string().max(5e5)
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide valid path and file content." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  const result = await writeWorkspaceFile(ownerId, parsed.data.projectId, parsed.data.path, parsed.data.content);
  if (!result.ok) {
    res.status(400).json(result);
    return;
  }
  res.json(result);
});
app.patch("/api/workspace/file", optionalAuth, rateLimit(50), async (req, res) => {
  const schema = z6.object({
    projectId: z6.string().min(1).max(128).default("default"),
    path: z6.string().min(1).max(300),
    startLine: z6.number().int().min(1).optional(),
    endLine: z6.number().int().min(1).optional(),
    replacement: z6.string().max(2e5).optional(),
    search: z6.string().max(2e5).optional(),
    replace: z6.string().max(2e5).optional(),
    replaceAll: z6.boolean().optional()
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid workspace patch payload." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  const result = await patchWorkspaceFile(ownerId, parsed.data.projectId, parsed.data.path, parsed.data);
  if (!result.ok) {
    res.status(400).json(result);
    return;
  }
  res.json(result);
});
app.post("/api/workspace/rename", optionalAuth, rateLimit(40), async (req, res) => {
  const schema = z6.object({
    projectId: z6.string().min(1).max(128).default("default"),
    from: z6.string().min(1).max(300),
    to: z6.string().min(1).max(300)
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide valid from and to paths." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  const result = await renameWorkspaceFile(ownerId, parsed.data.projectId, parsed.data.from, parsed.data.to);
  if (!result.ok) {
    res.status(400).json(result);
    return;
  }
  res.json(result);
});
app.delete("/api/workspace/file", optionalAuth, rateLimit(40), async (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const projectId = typeof req.query.projectId === "string" && req.query.projectId.trim() ? req.query.projectId.trim() : "default";
  const filePath = typeof req.query.path === "string" ? req.query.path : "";
  if (!filePath) {
    res.status(400).json({ error: "Provide a relative file path." });
    return;
  }
  const result = await deleteWorkspaceFile(ownerId, projectId, filePath);
  if (!result.ok) {
    res.status(400).json(result);
    return;
  }
  res.json(result);
});
app.post("/api/workspace/lint", optionalAuth, rateLimit(60), async (req, res) => {
  const schema = z6.object({
    projectId: z6.string().min(1).max(128).default("default"),
    path: z6.string().min(1).max(300),
    content: z6.string().max(5e5).optional(),
    startLine: z6.number().int().min(1).optional(),
    endLine: z6.number().int().min(1).optional()
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide a valid file path to lint." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  let content = parsed.data.content;
  if (content === void 0) {
    const file = await readWorkspaceFile(ownerId, parsed.data.projectId, parsed.data.path);
    if ("error" in file) {
      res.status(404).json(file);
      return;
    }
    content = file.content;
  }
  const report = await lintCodeContent({
    filePath: parsed.data.path,
    content,
    startLine: parsed.data.startLine,
    endLine: parsed.data.endLine
  });
  res.json(report);
});
app.post("/api/workspace/sync-from-zip", optionalAuth, rateLimit(20), async (req, res) => {
  const schema = z6.object({
    projectId: z6.string().min(1).max(128).default("default"),
    archiveId: z6.string().min(1).max(128),
    cleanFirst: z6.boolean().optional()
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide a valid archiveId." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  const result = await syncZipArchiveToWorkspace(ownerId, parsed.data.projectId, parsed.data.archiveId, {
    cleanFirst: parsed.data.cleanFirst
  });
  if (!result.ok) {
    res.status(404).json(result);
    return;
  }
  res.json(result);
});
app.get("/api/workspace/file/download", optionalAuth, async (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const projectId = typeof req.query.projectId === "string" && req.query.projectId.trim() ? req.query.projectId.trim() : "default";
  const filePath = typeof req.query.path === "string" ? req.query.path : "";
  if (!filePath) {
    res.status(400).json({ error: "Provide a relative file path." });
    return;
  }
  const file = await getWorkspaceFileForDownload(ownerId, projectId, filePath);
  if (!file) {
    res.status(404).json({ error: "File not found or blocked." });
    return;
  }
  res.setHeader("Content-Type", file.contentType);
  res.setHeader("Content-Disposition", `attachment; filename="${file.filename.replace(/"/g, "")}"`);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.send(file.buffer);
});
app.get("/api/workspace/export", optionalAuth, rateLimit(20), async (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const projectId = typeof req.query.projectId === "string" && req.query.projectId.trim() ? req.query.projectId.trim() : "default";
  try {
    const packed = await exportWorkspaceToZipBuffer(ownerId, projectId);
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${packed.filename}"`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(packed.buffer);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Workspace export failed." });
  }
});
app.post("/api/build/static", optionalAuth, rateLimit(20), async (req, res) => {
  const schema = z6.object({
    projectId: z6.string().min(1).max(128).default("default"),
    entryPoint: z6.string().max(300).optional(),
    archiveId: z6.string().max(128).optional()
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid build request." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  if (parsed.data.archiveId) {
    const synced = await syncZipArchiveToWorkspace(ownerId, parsed.data.projectId, parsed.data.archiveId);
    if (!synced.ok) {
      res.status(404).json(synced);
      return;
    }
  }
  const record = await runStaticBuild({
    ownerId,
    projectId: parsed.data.projectId,
    entryPoint: parsed.data.entryPoint
  });
  res.status(record.status === "succeeded" ? 200 : 422).json(toPublicBuildSummary(record));
});
app.post("/api/website/validate", optionalAuth, rateLimit(25), async (req, res) => {
  const schema = z6.object({
    projectId: z6.string().min(1).max(128).default("default")
  });
  const parsed = schema.safeParse(req.body || {});
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid website validation request." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  const structure = await validateStaticSiteStructure({
    ownerId,
    projectId: parsed.data.projectId
  });
  const lint = await debugAndLintStaticSite({
    ownerId,
    projectId: parsed.data.projectId,
    structure
  });
  res.json({ ok: structure.ok && lint.ok, structure, lint });
});
app.post("/api/website/build", optionalAuth, rateLimit(15), async (req, res) => {
  const schema = z6.object({
    projectId: z6.string().min(1).max(128).default("default"),
    title: z6.string().min(1).max(120).optional(),
    cleanWorkspace: z6.boolean().optional(),
    files: z6.array(
      z6.object({
        path: z6.string().min(1).max(260),
        content: z6.string().max(25e4)
      })
    ).max(60).optional()
  });
  const parsed = schema.safeParse(req.body || {});
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid static website build request." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  const result = await buildAndPackageStaticWebsite({
    ownerId,
    projectId: parsed.data.projectId,
    title: parsed.data.title,
    files: parsed.data.files,
    cleanWorkspace: parsed.data.cleanWorkspace
  });
  res.status(result.build?.status === "succeeded" ? 200 : 422).json(result);
});
app.get("/api/build/:buildId/status", optionalAuth, (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const rec = getStaticBuild(String(req.params.buildId || ""), ownerId);
  if (!rec) {
    res.status(404).json({ error: "Build not found or expired." });
    return;
  }
  res.json(toPublicBuildSummary(rec));
});
app.get("/api/build/:buildId/download", optionalAuth, rateLimit(20), async (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const packed = await buildDistZipBuffer(String(req.params.buildId || ""), ownerId);
  if (!packed) {
    res.status(404).json({ error: "Static build output not found or expired." });
    return;
  }
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", `attachment; filename="${packed.filename}"`);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.send(packed.buffer);
});
app.get(/^\/api\/preview\/([^/]+)(?:\/(.*))?$/, async (req, res) => {
  const buildId = String(req.params[0] || "");
  const subPath = String(req.params[1] || "index.html");
  const asset = await readPreviewAsset(buildId, subPath);
  if (!asset) {
    res.status(404).send("Preview asset not found or build expired.");
    return;
  }
  res.setHeader("Content-Type", asset.contentType);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.jsdelivr.net https://unpkg.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob: https:; connect-src 'self' https:;"
  );
  res.send(asset.buffer);
});
app.get("/api/secrets", optionalAuth, (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  res.json({
    storage: getSecretsStorageStatus(),
    secrets: listOwnerSecrets(ownerId)
  });
});
app.post("/api/secrets", optionalAuth, rateLimit(30), (req, res) => {
  const schema = z6.object({
    name: z6.string().min(2).max(64),
    value: z6.string().min(1).max(8192),
    scope: z6.enum(["workspace", "supabase", "api"]).optional(),
    description: z6.string().max(160).optional()
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide a valid secret name and non-empty value." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  const result = upsertOwnerSecret({ ownerId, ...parsed.data });
  if (!result.ok) {
    res.status(400).json(result);
    return;
  }
  res.json({
    ...result,
    storage: getSecretsStorageStatus()
  });
});
app.patch("/api/secrets/:id", optionalAuth, rateLimit(30), (req, res) => {
  const schema = z6.object({
    enabled: z6.boolean().optional(),
    description: z6.string().max(160).optional(),
    value: z6.string().min(1).max(8192).optional()
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid secret update payload." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  const result = updateOwnerSecretMeta(ownerId, String(req.params.id || ""), parsed.data);
  if (!result.ok) {
    res.status(404).json(result);
    return;
  }
  res.json(result);
});
app.delete("/api/secrets/:id", optionalAuth, rateLimit(30), (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const deleted = deleteOwnerSecret(ownerId, String(req.params.id || ""));
  if (!deleted) {
    res.status(404).json({ error: "Secret not found." });
    return;
  }
  res.json({ deleted: true });
});
app.get("/api/backend/status", optionalAuth, rateLimit(30), async (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const status = await getRealBackendStatus(ownerId);
  res.json(status);
});
app.post("/api/backend/probe", optionalAuth, rateLimit(25), async (req, res) => {
  const schema = z6.object({
    url: z6.string().min(4).max(1e3),
    method: z6.enum(["GET", "HEAD", "POST"]).optional(),
    headers: z6.record(z6.string(), z6.string()).optional(),
    body: z6.string().max(64e3).optional()
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide a valid public URL." });
    return;
  }
  const result = await probeCustomPublicApi(parsed.data);
  res.status(result.error && result.statusCode === null ? 400 : 200).json(result);
});
app.post("/api/backend/supabase/projects", optionalAuth, rateLimit(20), async (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const pat = typeof req.headers["x-supabase-pat"] === "string" ? req.headers["x-supabase-pat"] : void 0;
  const result = await listSupabaseProjects(ownerId, pat);
  if (!result.ok) {
    res.status(result.status).json({ error: result.error });
    return;
  }
  res.json({ projects: result.data });
});
app.post("/api/backend/supabase/functions", optionalAuth, rateLimit(20), async (req, res) => {
  const schema = z6.object({ projectRef: z6.string().min(12).max(32) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide a valid Supabase projectRef." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  const pat = typeof req.headers["x-supabase-pat"] === "string" ? req.headers["x-supabase-pat"] : void 0;
  const result = await listSupabaseFunctions(ownerId, parsed.data.projectRef, pat);
  if (!result.ok) {
    res.status(result.status).json({ error: result.error });
    return;
  }
  res.json({ functions: result.data });
});
app.post("/api/backend/supabase/secrets", optionalAuth, rateLimit(20), async (req, res) => {
  const schema = z6.object({ projectRef: z6.string().min(12).max(32) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide a valid Supabase projectRef." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  const pat = typeof req.headers["x-supabase-pat"] === "string" ? req.headers["x-supabase-pat"] : void 0;
  const result = await listSupabaseSecrets(ownerId, parsed.data.projectRef, pat);
  if (!result.ok) {
    res.status(result.status).json({ error: result.error });
    return;
  }
  res.json({ secrets: result.data });
});
app.post("/api/backend/supabase/secrets/set", optionalAuth, rateLimit(15), async (req, res) => {
  const schema = z6.object({
    projectRef: z6.string().min(12).max(32),
    secrets: z6.array(z6.object({ name: z6.string().min(2).max(64), value: z6.string().min(1).max(8192) })).min(1).max(20)
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide valid projectRef and secret entries." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  const pat = typeof req.headers["x-supabase-pat"] === "string" ? req.headers["x-supabase-pat"] : void 0;
  const result = await setSupabaseSecrets(ownerId, parsed.data.projectRef, parsed.data.secrets, pat);
  if (!result.ok) {
    res.status(result.status).json({ error: result.error });
    return;
  }
  res.json({ ok: true, updatedCount: parsed.data.secrets.length });
});
app.delete("/api/backend/supabase/secrets", optionalAuth, rateLimit(15), async (req, res) => {
  const schema = z6.object({
    projectRef: z6.string().min(12).max(32),
    names: z6.array(z6.string().min(2).max(64)).min(1).max(20)
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide valid projectRef and secret names." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  const pat = typeof req.headers["x-supabase-pat"] === "string" ? req.headers["x-supabase-pat"] : void 0;
  const result = await deleteSupabaseSecrets(ownerId, parsed.data.projectRef, parsed.data.names, pat);
  if (!result.ok) {
    res.status(result.status).json({ error: result.error });
    return;
  }
  res.json({ ok: true, deletedCount: parsed.data.names.length });
});
app.post("/api/vault/encrypt", requireAuth, (req, res) => {
  const schema = z6.object({ value: z6.string().min(1).max(4096) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide a non-empty secret value." });
    return;
  }
  if (!isVaultConfigured()) {
    res.status(503).json({
      error: "Persistent Secret Vault encryption is disabled because SECRET_VAULT_KEY is not set on the server. Plaintext secrets are never stored."
    });
    return;
  }
  try {
    const envelope = encryptSecret(parsed.data.value);
    res.json(envelope);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Encryption failed." });
  }
});
var zipUploadSchema = z6.object({
  filename: z6.string().min(1).max(180).default("archive.zip"),
  dataBase64: z6.string().min(4).max(Math.ceil(MAX_ZIP_UPLOAD_BYTES * 4 / 3) + 128)
});
app.post(
  "/api/zip/extract",
  express.json({ limit: "22mb" }),
  optionalAuth,
  rateLimit(20),
  async (req, res) => {
    const parsed = zipUploadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Provide a valid ZIP file payload (max 15 MB)." });
      return;
    }
    try {
      const cleanedBase64 = parsed.data.dataBase64.replace(/^data:[^;]+;base64,/, "");
      const buffer = Buffer.from(cleanedBase64, "base64");
      if (buffer.byteLength === 0) {
        res.status(400).json({ error: "Uploaded ZIP data is empty." });
        return;
      }
      const ownerId = req.user?.uid || "public-preview";
      const stored = await extractAndStoreZip(buffer, parsed.data.filename, ownerId);
      res.json(toArchiveSummary(stored));
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not extract the ZIP archive."
      });
    }
  }
);
var fileProcessSchema = z6.object({
  filename: z6.string().min(1).max(180),
  mimeType: z6.string().max(120).optional(),
  action: z6.enum(["auto", "upload_and_analyze", "extract_zip", "inspect_code", "parse_data", "summarize"]).optional(),
  dataBase64: z6.string().max(Math.ceil(MAX_ZIP_UPLOAD_BYTES * 4 / 3) + 256).optional(),
  textContent: z6.string().max(2 * 1024 * 1024).optional(),
  persistToStorage: z6.boolean().optional()
});
app.post(
  "/api/files/process",
  express.json({ limit: "22mb" }),
  optionalAuth,
  rateLimit(30),
  async (req, res) => {
    const parsed = fileProcessSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Provide a valid file upload payload (max 15 MB)." });
      return;
    }
    try {
      const ownerId = req.user?.uid || "public-preview";
      const result = await processUploadedFile({
        ...parsed.data,
        ownerId
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "File upload processing failed."
      });
    }
  }
);
app.get("/api/zip/:archiveId/files", optionalAuth, (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const stored = getStoredArchive(String(req.params.archiveId || ""), ownerId);
  if (!stored) {
    res.status(404).json({ error: "ZIP archive not found or expired." });
    return;
  }
  res.json(toArchiveSummary(stored));
});
app.get("/api/zip/:archiveId/file", optionalAuth, (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const filePath = typeof req.query.path === "string" ? req.query.path : "";
  if (!filePath) {
    res.status(400).json({ error: "Provide a relative file path." });
    return;
  }
  const file = readArchiveFile(String(req.params.archiveId || ""), filePath, ownerId);
  if (!file) {
    res.status(404).json({ error: "File not found in archive." });
    return;
  }
  res.json(file);
});
app.get("/api/zip/:archiveId/file/download", optionalAuth, (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const filePath = typeof req.query.path === "string" ? req.query.path : "";
  if (!filePath) {
    res.status(400).json({ error: "Provide a relative file path." });
    return;
  }
  const file = getArchiveFileForDownload(String(req.params.archiveId || ""), filePath, ownerId);
  if (!file) {
    res.status(404).json({ error: "File not found in archive or blocked for security reasons." });
    return;
  }
  res.setHeader("Content-Type", file.contentType);
  res.setHeader("Content-Disposition", `attachment; filename="${file.filename.replace(/"/g, "")}"`);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.send(file.buffer);
});
app.get("/api/zip/:archiveId/search", optionalAuth, (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const q = typeof req.query.q === "string" ? req.query.q : "";
  const pathFilter = typeof req.query.path === "string" ? req.query.path : void 0;
  const maxResults = req.query.limit ? Number(req.query.limit) : void 0;
  if (!q.trim()) {
    res.status(400).json({ error: "Provide a non-empty search query (q)." });
    return;
  }
  const result = searchArchiveFiles(String(req.params.archiveId || ""), q, ownerId, {
    pathFilter,
    maxResults: Number.isFinite(maxResults) ? maxResults : void 0
  });
  if (!result) {
    res.status(404).json({ error: "ZIP archive not found or expired." });
    return;
  }
  res.json(result);
});
app.post("/api/zip/:archiveId/file", optionalAuth, rateLimit(40), (req, res) => {
  const schema = z6.object({
    path: z6.string().min(1).max(300),
    content: z6.string().max(35e4),
    summary: z6.string().max(200).optional()
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide a valid path and file content." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  const result = writeArchiveFile(
    String(req.params.archiveId || ""),
    parsed.data.path,
    parsed.data.content,
    ownerId,
    parsed.data.summary
  );
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result);
});
app.patch("/api/zip/:archiveId/file", optionalAuth, rateLimit(40), (req, res) => {
  const schema = z6.object({
    path: z6.string().min(1).max(300),
    search: z6.string().min(1).max(12e4),
    replace: z6.string().max(12e4),
    replaceAll: z6.boolean().optional(),
    summary: z6.string().max(200).optional()
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide valid path, search, and replace fields." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  const result = patchArchiveFile(
    String(req.params.archiveId || ""),
    parsed.data.path,
    parsed.data.search,
    parsed.data.replace,
    ownerId,
    { replaceAll: parsed.data.replaceAll, summary: parsed.data.summary }
  );
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result);
});
app.post("/api/zip/:archiveId/rename", optionalAuth, rateLimit(40), (req, res) => {
  const schema = z6.object({
    from: z6.string().min(1).max(300),
    to: z6.string().min(1).max(300)
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide valid from and to file paths." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  const result = renameArchiveFile(
    String(req.params.archiveId || ""),
    parsed.data.from,
    parsed.data.to,
    ownerId
  );
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result);
});
app.delete("/api/zip/:archiveId/file", optionalAuth, rateLimit(40), (req, res) => {
  const filePath = typeof req.query.path === "string" ? req.query.path : "";
  if (!filePath) {
    res.status(400).json({ error: "Provide a relative file path to delete." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  const result = deleteArchiveFile(String(req.params.archiveId || ""), filePath, ownerId);
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result);
});
app.get("/api/zip/:archiveId/diff", optionalAuth, (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const diff = getArchiveDiffReport(String(req.params.archiveId || ""), ownerId);
  if (!diff) {
    res.status(404).json({ error: "ZIP archive not found or expired." });
    return;
  }
  res.json(diff);
});
app.post("/api/zip/:archiveId/undo", optionalAuth, rateLimit(30), (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const result = undoArchiveChange(String(req.params.archiveId || ""), ownerId);
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result);
});
app.get("/api/zip/:archiveId/export", optionalAuth, rateLimit(20), async (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const filename = typeof req.query.filename === "string" ? req.query.filename : void 0;
  const includeChangeManifest = req.query.manifest === "1" || req.query.manifest === "true";
  try {
    const packed = await repackArchiveToZipBuffer(String(req.params.archiveId || ""), ownerId, {
      filename,
      includeChangeManifest
    });
    if (!packed) {
      res.status(404).json({ error: "ZIP archive not found or expired." });
      return;
    }
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${packed.filename.replace(/"/g, "")}"`);
    res.setHeader("X-Archive-Revision", String(packed.revision));
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(packed.buffer);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Failed to repack ZIP archive." });
  }
});
app.delete("/api/zip/:archiveId", optionalAuth, (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const deleted = deleteStoredArchive(String(req.params.archiveId || ""), ownerId);
  res.json({ deleted });
});
app.post("/api/export/zip", async (req, res) => {
  const schema = z6.object({
    projectName: z6.string().min(1).max(120).default("hyper-copilot-export"),
    files: z6.array(z6.object({ path: z6.string().min(1).max(300), content: z6.string().max(4e5) })).max(300),
    reportMarkdown: z6.string().max(2e5).optional()
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid export payload." });
    return;
  }
  try {
    const zip = new JSZip5();
    let skipped = 0;
    for (const f of parsed.data.files) {
      const cleanPath = f.path.replace(/\\/g, "/").replace(/^\/+/, "");
      const segments = cleanPath.split("/").filter(Boolean);
      if (!cleanPath || cleanPath.includes("\0") || segments.some((s) => s === ".." || s === ".") || isSecretFilePath(cleanPath)) {
        skipped += 1;
        continue;
      }
      zip.file(segments.join("/"), f.content);
    }
    if (parsed.data.reportMarkdown) {
      zip.file("HYPER_COPILOT_REPORT.md", parsed.data.reportMarkdown);
    }
    zip.file(
      "EXPORT_MANIFEST.json",
      JSON.stringify(
        {
          projectName: parsed.data.projectName,
          exportedAt: (/* @__PURE__ */ new Date()).toISOString(),
          filesIncluded: parsed.data.files.length - skipped,
          excludedSensitiveFiles: skipped,
          note: "Secrets, .env files, private keys, and credentials are excluded automatically."
        },
        null,
        2
      )
    );
    const buffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    const safeName = parsed.data.projectName.replace(/[^a-zA-Z0-9_-]/g, "-").toLowerCase() || "hyper-copilot-export";
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${safeName}.zip"`);
    res.send(buffer);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "ZIP export failed." });
  }
});
app.get("/api/skills", (req, res) => {
  const status = typeof req.query.status === "string" ? req.query.status : void 0;
  const skills = listSkills(status);
  res.json({ total: skills.length, skills });
});
app.get("/api/git/clones", optionalAuth, (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  res.json({ clones: listClonedReposForOwner(ownerId) });
});
app.post("/api/git/clone", optionalAuth, rateLimit(10), async (req, res) => {
  const schema = z6.object({
    repoUrl: z6.string().min(5).max(300),
    branch: z6.string().max(160).optional()
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide a valid public GitHub repository URL." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  try {
    const rec = await clonePublicGitHubRepo({
      ownerId,
      repoUrl: parsed.data.repoUrl,
      branch: parsed.data.branch
    });
    res.status(201).json(toPublicCloneSummary(rec));
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : "Git clone failed." });
  }
});
app.get("/api/git/:cloneId", optionalAuth, (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const rec = getClonedRepo(String(req.params.cloneId), ownerId);
  if (!rec) {
    res.status(404).json({ error: "Cloned repository not found or expired." });
    return;
  }
  res.json(toPublicCloneSummary(rec));
});
app.get("/api/git/:cloneId/file", optionalAuth, async (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const filePath = typeof req.query.path === "string" ? req.query.path : "";
  const result = await readClonedFile(String(req.params.cloneId), ownerId, filePath);
  if ("error" in result) {
    res.status(404).json({ error: result.error });
    return;
  }
  res.json(result);
});
app.put("/api/git/:cloneId/file", optionalAuth, async (req, res) => {
  const schema = z6.object({
    path: z6.string().min(1).max(300),
    content: z6.string().max(5e5),
    summary: z6.string().max(200).optional()
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid file update payload." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  const result = await writeClonedFile(String(req.params.cloneId), ownerId, parsed.data.path, parsed.data.content, parsed.data.summary);
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result);
});
app.delete("/api/git/:cloneId/file", optionalAuth, async (req, res) => {
  const filePath = typeof req.query.path === "string" ? req.query.path : "";
  const ownerId = req.user?.uid || "public-preview";
  const result = await deleteClonedFile(String(req.params.cloneId), ownerId, filePath);
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result);
});
app.get("/api/git/:cloneId/diff", optionalAuth, async (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const result = await getClonedRepoGitDiff(String(req.params.cloneId), ownerId);
  if (!result.ok) {
    res.status(404).json({ error: result.error });
    return;
  }
  res.json(result);
});
app.post("/api/git/:cloneId/rollback", optionalAuth, async (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const result = await restoreClonedRepoToOriginal(String(req.params.cloneId), ownerId);
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result);
});
app.get("/api/git/:cloneId/export", optionalAuth, async (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const result = await exportClonedRepoToZip(String(req.params.cloneId), ownerId);
  if (!result.ok) {
    res.status(404).json({ error: result.error });
    return;
  }
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", `attachment; filename="${result.filename}"`);
  res.setHeader("X-Excluded-Secrets", String(result.excludedSecrets.length));
  res.send(result.buffer);
});
app.delete("/api/git/:cloneId", optionalAuth, async (req, res) => {
  const ownerId = req.user?.uid || "public-preview";
  const deleted = await deleteClonedRepo(String(req.params.cloneId), ownerId);
  res.json({ deleted });
});
app.post("/api/seo/schema", rateLimit(20), async (req, res) => {
  const schema = z6.object({
    url: z6.string().min(4).max(500).optional(),
    html: z6.string().max(15e5).optional()
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success || !parsed.data.html && !parsed.data.url) {
    res.status(400).json({ error: "Provide raw html or a public url to validate structured data." });
    return;
  }
  try {
    let html = parsed.data.html || "";
    const targetUrl = parsed.data.url || "https://example.local/";
    if (!html && parsed.data.url) {
      const crawled = await crawlWebsite({ url: parsed.data.url, maxPages: 1, maxDepth: 0 });
      const p0 = crawled.pages[0];
      res.json({
        url: crawled.targetUrl,
        detectedTypes: p0?.structuredDataTypes || [],
        count: p0?.structuredDataCount || 0,
        valid: p0?.structuredDataValid || false,
        errors: p0?.structuredDataErrors || [],
        note: "Fetched live page metadata via SSRF-safe crawler. Pass raw HTML for full Microdata/RDFa property validation."
      });
      return;
    }
    res.json(validateStructuredDataFromHtml(html, targetUrl));
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : "Schema validation failed." });
  }
});
app.post("/api/seo/intelligence", optionalAuth, rateLimit(12), async (req, res) => {
  const schema = z6.object({
    url: z6.string().min(4).max(500),
    competitorUrls: z6.array(z6.string().min(4).max(500)).max(3).optional(),
    maxPages: z6.number().int().min(1).max(10).optional()
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide a valid target URL (and up to 3 competitor URLs)." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  try {
    const targetCrawl = await crawlWebsite({
      url: parsed.data.url,
      maxPages: parsed.data.maxPages ?? 4,
      maxDepth: 1,
      delayMs: 200
    });
    const keywords = buildKeywordIntelligence(targetCrawl.pages, targetCrawl.targetUrl);
    const competitors = [];
    for (const cUrl of parsed.data.competitorUrls || []) {
      try {
        const cCrawl = await crawlWebsite({ url: cUrl, maxPages: 3, maxDepth: 1, delayMs: 200 });
        competitors.push({ url: cCrawl.targetUrl, pages: cCrawl.pages });
      } catch {
      }
    }
    const competitorGap = competitors.length > 0 ? compareTargetAgainstCompetitors({ targetUrl: targetCrawl.targetUrl, targetPages: targetCrawl.pages, competitors }) : void 0;
    const strategy = buildSeoStrategy({ audit: targetCrawl.audit, keywords, competitorGap });
    const snapshot = recordCrawlSnapshot(ownerId, targetCrawl.audit);
    res.json({
      crawl: targetCrawl,
      keywords,
      competitorGap: competitorGap ?? null,
      strategy,
      snapshot
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : "SEO intelligence run failed." });
  }
});
app.post("/api/seo/implement", optionalAuth, rateLimit(15), async (req, res) => {
  const schema = z6.object({
    target: z6.enum(["clone", "workspace"]),
    targetId: z6.string().min(1).max(128),
    canonicalUrl: z6.string().min(6).max(500),
    siteName: z6.string().min(1).max(120),
    description: z6.string().min(5).max(320),
    htmlPath: z6.string().max(300).optional(),
    routes: z6.array(z6.string().max(200)).max(200).optional(),
    createRobotsAndSitemap: z6.boolean().optional()
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid SEO implementation payload." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  try {
    const result = await applyAutonomousSeoFixes({
      ...parsed.data,
      ownerId
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : "SEO implementation failed." });
  }
});
app.post("/api/reports/export", rateLimit(20), async (req, res) => {
  const schema = z6.object({
    url: z6.string().min(4).max(500),
    format: z6.enum(["markdown", "json", "csv"]).default("markdown"),
    maxPages: z6.number().int().min(1).max(8).optional()
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide url and format (markdown, json, or csv)." });
    return;
  }
  try {
    const crawl = await crawlWebsite({ url: parsed.data.url, maxPages: parsed.data.maxPages ?? 3, maxDepth: 1 });
    const keywords = buildKeywordIntelligence(crawl.pages, crawl.targetUrl);
    const strategy = buildSeoStrategy({ audit: crawl.audit, keywords });
    const exported = exportAuditReport({ audit: crawl.audit, format: parsed.data.format, strategy });
    res.setHeader("Content-Type", exported.mimeType);
    res.setHeader("Content-Disposition", `attachment; filename="${exported.filename}"`);
    res.send(exported.content);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : "Report export failed." });
  }
});
app.post("/api/firebase/audit", optionalAuth, rateLimit(20), async (req, res) => {
  const schema = z6.object({
    source: z6.enum(["clone", "workspace", "zip-archive", "current-repo"]).default("current-repo"),
    targetId: z6.string().max(128).optional()
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid Firebase audit request." });
    return;
  }
  try {
    const report = await auditFirebaseHostingConfig({
      source: parsed.data.source,
      ownerId: req.user?.uid || "public-preview",
      targetId: parsed.data.targetId
    });
    res.json(report);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : "Firebase audit failed." });
  }
});
app.post("/api/supabase/audit", optionalAuth, rateLimit(20), async (req, res) => {
  const schema = z6.object({
    source: z6.enum(["clone", "workspace", "zip-archive", "current-repo"]).default("current-repo"),
    targetId: z6.string().max(128).optional()
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid Supabase audit request." });
    return;
  }
  try {
    const report = await auditSupabaseProjectSource({
      source: parsed.data.source,
      ownerId: req.user?.uid || "public-preview",
      targetId: parsed.data.targetId
    });
    res.json(report);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : "Supabase audit failed." });
  }
});
app.post("/api/env/audit", optionalAuth, rateLimit(20), async (req, res) => {
  const schema = z6.object({
    source: z6.enum(["clone", "workspace", "zip-archive", "current-repo"]).default("current-repo"),
    targetId: z6.string().max(128).optional()
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid environment audit request." });
    return;
  }
  try {
    const report = await auditEnvironmentAndSecrets({
      source: parsed.data.source,
      ownerId: req.user?.uid || "public-preview",
      targetId: parsed.data.targetId
    });
    res.json(report);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : "Environment audit failed." });
  }
});
app.get("/api/monitoring/status", optionalAuth, (req, res) => {
  const url = typeof req.query.url === "string" ? req.query.url : "";
  const ownerId = req.user?.uid || "public-preview";
  res.json({
    integrations: getSearchIntegrationsStatus(),
    crawlComparison: url ? compareLatestCrawlSnapshots(ownerId, url) : null,
    internalTasksCount: listProjectWorkItems(ownerId, String(req.query.projectId || "default")).length
  });
});
async function startServer() {
  const port = Number(process.env.PORT || PUBLIC_CONFIG.DEFAULT_PORT);
  const isProd = process.env.NODE_ENV === "production" && fs8.existsSync(path8.resolve(process.cwd(), "dist/index.html"));
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path8.resolve(process.cwd(), "dist");
    app.use(express.static(distDir));
    app.get("*", (_req, res) => {
      res.sendFile(path8.join(distDir, "index.html"));
    });
  }
  app.listen(port, "0.0.0.0", () => {
    console.log(`Hyper Copilot server running on http://localhost:${port}`);
  });
}
startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
