// server.ts
import "dotenv/config";
import express from "express";
import fs2 from "node:fs";
import path2 from "node:path";
import JSZip2 from "jszip";
import { z as z2 } from "zod";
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

// server/modelRegistry.ts
import { GoogleGenAI } from "@google/genai";

// supabase/config/index.ts
var PUBLIC_CONFIG = {
  APP_NAME: "Hyper Copilot",
  APP_SLUG: "hyper-copilot",
  DEFAULT_PORT: 3e3,
  // Public Supabase project identifiers and Edge Function endpoints
  SUPABASE_PROJECT_REF: "hrdxnbijbsohtsgkxsww",
  SUPABASE_URL: "https://hrdxnbijbsohtsgkxsww.supabase.co",
  SUPABASE_CHAT_FUNCTION_URL: "https://hrdxnbijbsohtsgkxsww.supabase.co/functions/v1/chat",
  SUPABASE_FILE_FUNCTION_URL: "https://hrdxnbijbsohtsgkxsww.supabase.co/functions/v1/file-processor",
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
  GEMINI_MODEL_FAST,
  GEMINI_MODEL_GENERAL,
  GEMINI_MODEL_DEEP
} = PUBLIC_CONFIG;

// server/modelRegistry.ts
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
  "npm",
  "npx",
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
  "git"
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
  "reboot"
]);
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
      error: `Command '${executable}' is blocked by the sandbox safety policy.`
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
  const joinedArgs = args.join(" ").toLowerCase();
  if (joinedArgs.includes("process.env") || joinedArgs.includes("os.environ") || joinedArgs.includes("gemini_api_key") || joinedArgs.includes("secret_vault_key")) {
    return {
      ok: false,
      error: "Inspecting environment variables or secrets is blocked in the sandbox."
    };
  }
  return { ok: true, executable, args };
}
function buildStrippedSandboxEnv(workspaceDir) {
  return {
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    HOME: workspaceDir,
    TMPDIR: workspaceDir,
    LANG: "en_US.UTF-8",
    NO_COLOR: "1",
    CI: "1"
  };
}
function redactSensitiveOutput(text) {
  return text.replace(/AIza[0-9A-Za-z\-_]{20,}/g, "[REDACTED_API_KEY]").replace(/ghp_[0-9A-Za-z]{20,}/g, "[REDACTED_GITHUB_TOKEN]").replace(/sk-[0-9A-Za-z\-_]{20,}/g, "[REDACTED_SECRET_KEY]");
}

// server/sandboxRunner.ts
var SANDBOX_ROOT = path.join(os.tmpdir(), "hyper-copilot-sandboxes");
var MAX_OUTPUT_BYTES = 64 * 1024;
var DEFAULT_TIMEOUT_MS = 15e3;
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
  const timeoutMs = Math.min(3e4, Math.max(1e3, params.timeoutMs ?? DEFAULT_TIMEOUT_MS));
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
      env: buildStrippedSandboxEnv(workspaceDir),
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
    const sizeBytes = "bytes" in fileEntry && typeof fileEntry.bytes === "number" ? fileEntry.bytes : fileEntry.sizeBytes;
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
import crypto3 from "node:crypto";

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

// server/autonomousOrchestrator.ts
var TASK_STORE = /* @__PURE__ */ new Map();
var MAX_STORED_TASKS = 100;
function makeId(prefix) {
  return `${prefix}-${crypto3.randomBytes(6).toString("hex")}`;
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
        id: makeId("msg"),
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
        id: makeId("msg"),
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
  const taskId = params.taskId || makeId("task");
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
  try {
    transition(task, "REQUEST_ANALYSIS", "Analyzing task intent", params.emitter);
    const attachedArchive = params.archiveId ? getStoredArchive(params.archiveId, params.ownerId) : null;
    const archiveExpired = Boolean(params.archiveId && !attachedArchive);
    if (archiveExpired) {
      emitMessage(
        task,
        {
          id: makeId("msg"),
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
    if (!intent.isMultiStage) {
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
            id: makeId("msg"),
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
            id: makeId("msg"),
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
        id: makeId("msg"),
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
        const evtId = makeId("evt");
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
        const evtId = makeId("evt");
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
      const evtId = makeId("evt");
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
        const repoData = await inspectPublicGitHubRepo(intent.extractedGitHubUrl);
        const durationMs = Date.now() - t0;
        const evtId = makeId("evt");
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
        const evtId = makeId("evt");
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
      const evtId = makeId("evt");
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
          const evtId = makeId("evt");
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
        const evtId = makeId("evt");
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
          id: makeId("msg"),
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
    if (checkCancelled(task, params.emitter)) return;
    transition(task, "FINALIZATION", "Generating final report", params.emitter);
    const finalPrompt = attachedArchive ? `${params.prompt}

Instructions for the attached ZIP archive (${attachedArchive.name}, archiveId: ${attachedArchive.id}): Base every finding strictly on the extracted files and static analysis provided in tool context. If this is a codebase or source project, summarize the architecture, stack, entry points, and key modules clearly. If the user asks to debug, review, audit, or fix issues, identify exact root causes with file paths/line numbers. If the user asks to edit, modify, create, patch, rename, delete, undo, repack into a ZIP, or give downloadable individual files, emit a single valid \`\`\`json:archive-ops block so the backend executes the changes directly and attaches verified download links. Never invent files or claim you read files listed as omitted.` : params.prompt;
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
            id: makeId("evt"),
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
    emitMessage(
      task,
      {
        id: makeId("msg"),
        role: "assistant",
        content: finalContent,
        messageType: "final_report",
        taskId: task.id,
        createdAt: (/* @__PURE__ */ new Date()).toISOString(),
        modelUsed: finalRes.modelUsed,
        sources: dedupedSources,
        events: task.events.length > 0 ? task.events : void 0,
        archiveDownloads,
        archiveChanges,
        archiveId: attachedArchive?.id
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

// server/vault.ts
import crypto4 from "node:crypto";
var SALT = "crawl-agent-vault-v1";
function getDerivedKey() {
  const raw = process.env.SECRET_VAULT_KEY;
  if (!raw || raw.trim().length < 16) {
    return null;
  }
  return crypto4.scryptSync(raw.trim(), SALT, 32);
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
  const iv = crypto4.randomBytes(12);
  const cipher = crypto4.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    ciphertext: encrypted.toString("base64"),
    iv: iv.toString("base64"),
    authTag: authTag.toString("base64"),
    maskedPreview: maskSecretValue(plaintext)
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
var urlSchema = z2.object({ url: z2.string().min(3).max(500) });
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
var crawlSchema = z2.object({
  url: z2.string().min(3).max(500),
  maxPages: z2.number().int().min(1).max(20).optional(),
  maxDepth: z2.number().int().min(0).max(3).optional(),
  delayMs: z2.number().int().min(100).max(2e3).optional(),
  respectRobots: z2.boolean().optional()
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
var chatSchema = z2.object({
  prompt: z2.string().min(1).max(8e3),
  projectId: z2.string().min(1).max(128).optional(),
  history: z2.array(z2.object({ role: z2.enum(["user", "assistant"]), content: z2.string().max(4e3) })).max(16).optional(),
  projectContext: z2.object({
    name: z2.string().max(120).optional(),
    websiteUrl: z2.string().max(500).optional(),
    repoUrl: z2.string().max(500).optional(),
    autonomyLevel: z2.number().int().min(1).max(5).optional(),
    lastHealthScore: z2.number().min(0).max(100).nullable().optional()
  }).optional(),
  tier: z2.enum(["fast", "general", "deep"]).optional(),
  useSearchGrounding: z2.boolean().optional(),
  useMapsGrounding: z2.boolean().optional(),
  location: z2.object({ latitude: z2.number().min(-90).max(90), longitude: z2.number().min(-180).max(180) }).optional(),
  archiveId: z2.string().min(1).max(128).optional()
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
    conversationId: z2.string().min(1).max(128).optional(),
    taskId: z2.string().min(1).max(128).optional()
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
  req.on("close", () => {
    closed = true;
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
  const schema = z2.object({ taskId: z2.string().min(1).max(128) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide a valid taskId." });
    return;
  }
  const ownerId = req.user?.uid || "public-preview";
  const cancelled = cancelAutonomousTask(parsed.data.taskId, ownerId);
  res.json({ cancelled });
});
var researchSchema = z2.object({
  mode: z2.enum(["keywords", "serp", "competitors", "content_outline", "alt_text", "local_seo"]),
  query: z2.string().min(2).max(1200),
  targetUrl: z2.string().max(500).optional(),
  location: z2.object({ latitude: z2.number().min(-90).max(90), longitude: z2.number().min(-180).max(180) }).optional()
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
  const schema = z2.object({ repo: z2.string().min(3).max(300) });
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
  const schema = z2.object({
    owner: z2.string().min(1).max(100),
    repo: z2.string().min(1).max(100),
    branch: z2.string().min(1).max(100),
    filePath: z2.string().min(1).max(400)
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
app.post("/api/terminal/run", requireAuth, rateLimit(30), async (req, res) => {
  const schema = z2.object({
    command: z2.string().min(1).max(500),
    projectId: z2.string().min(1).max(128).default("default"),
    executionId: z2.string().max(64).optional()
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid terminal command payload." });
    return;
  }
  try {
    const result = await runSandboxCommand({
      ownerId: req.user.uid,
      projectId: parsed.data.projectId,
      command: parsed.data.command,
      executionId: parsed.data.executionId
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Execution failed." });
  }
});
app.post("/api/terminal/cancel", requireAuth, (req, res) => {
  const schema = z2.object({
    executionId: z2.string().min(1).max(64),
    projectId: z2.string().min(1).max(128).default("default")
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid cancellation request." });
    return;
  }
  const cancelled = cancelSandboxExecution(parsed.data.executionId, req.user.uid, parsed.data.projectId);
  res.json({ cancelled });
});
app.get("/api/terminal/python-bridge", (_req, res) => {
  res.setHeader("Content-Type", "text/x-python; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="crawl_agent_bridge.py"');
  res.send(getPythonBridgeScript());
});
app.post("/api/workspace/sync", requireAuth, async (req, res) => {
  const schema = z2.object({
    projectId: z2.string().min(1).max(128),
    files: z2.array(z2.object({ path: z2.string().min(1).max(300), content: z2.string().max(3e5) })).max(100)
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid workspace sync payload." });
    return;
  }
  try {
    const safeFiles = parsed.data.files.filter((f) => !isSecretFilePath(f.path));
    await syncFilesToWorkspace(req.user.uid, parsed.data.projectId, safeFiles);
    res.json({ synced: safeFiles.length, skippedSecrets: parsed.data.files.length - safeFiles.length });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Workspace sync failed." });
  }
});
app.post("/api/vault/encrypt", requireAuth, (req, res) => {
  const schema = z2.object({ value: z2.string().min(1).max(4096) });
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
var zipUploadSchema = z2.object({
  filename: z2.string().min(1).max(180).default("archive.zip"),
  dataBase64: z2.string().min(4).max(Math.ceil(MAX_ZIP_UPLOAD_BYTES * 4 / 3) + 128)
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
var fileProcessSchema = z2.object({
  filename: z2.string().min(1).max(180),
  mimeType: z2.string().max(120).optional(),
  action: z2.enum(["auto", "upload_and_analyze", "extract_zip", "inspect_code", "parse_data", "summarize"]).optional(),
  dataBase64: z2.string().max(Math.ceil(MAX_ZIP_UPLOAD_BYTES * 4 / 3) + 256).optional(),
  textContent: z2.string().max(2 * 1024 * 1024).optional(),
  persistToStorage: z2.boolean().optional()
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
  const schema = z2.object({
    path: z2.string().min(1).max(300),
    content: z2.string().max(35e4),
    summary: z2.string().max(200).optional()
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
  const schema = z2.object({
    path: z2.string().min(1).max(300),
    search: z2.string().min(1).max(12e4),
    replace: z2.string().max(12e4),
    replaceAll: z2.boolean().optional(),
    summary: z2.string().max(200).optional()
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
  const schema = z2.object({
    from: z2.string().min(1).max(300),
    to: z2.string().min(1).max(300)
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
  const schema = z2.object({
    projectName: z2.string().min(1).max(120).default("hyper-copilot-export"),
    files: z2.array(z2.object({ path: z2.string().min(1).max(300), content: z2.string().max(4e5) })).max(300),
    reportMarkdown: z2.string().max(2e5).optional()
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid export payload." });
    return;
  }
  try {
    const zip = new JSZip2();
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
async function startServer() {
  const port = Number(process.env.PORT || PUBLIC_CONFIG.DEFAULT_PORT);
  const isProd = process.env.NODE_ENV === "production" && fs2.existsSync(path2.resolve(process.cwd(), "dist/index.html"));
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path2.resolve(process.cwd(), "dist");
    app.use(express.static(distDir));
    app.get("*", (_req, res) => {
      res.sendFile(path2.join(distDir, "index.html"));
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
