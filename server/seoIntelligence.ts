import * as cheerio from 'cheerio';
import type { AuditSummary, CrawledPageData } from './seoAudit.ts';

// ── 1. Deep Structured Data & Schema Validator (JSON-LD + Microdata + RDFa) ──

const REQUIRED_SCHEMA_PROPS: Record<string, string[]> = {
  Organization: ['name', 'url'],
  WebSite: ['name', 'url'],
  WebPage: ['name', 'url'],
  Article: ['headline', 'author', 'datePublished'],
  BlogPosting: ['headline', 'author', 'datePublished'],
  Product: ['name', 'offers'],
  BreadcrumbList: ['itemListElement'],
  LocalBusiness: ['name', 'address'],
  Service: ['name', 'provider'],
  FAQPage: ['mainEntity'],
};

export interface SchemaValidationFinding {
  format: 'json-ld' | 'microdata' | 'rdfa';
  type: string;
  valid: boolean;
  missingRequiredProps: string[];
  errors: string[];
  warnings: string[];
  rawPreview?: string;
}

export interface DeepSchemaReport {
  url: string;
  checkedAt: string;
  jsonLdBlocks: number;
  microdataItems: number;
  rdfaItems: number;
  detectedTypes: string[];
  duplicateTypes: string[];
  findings: SchemaValidationFinding[];
  valid: boolean;
}

export function validateStructuredDataFromHtml(html: string, url: string): DeepSchemaReport {
  const $ = cheerio.load(html);
  const findings: SchemaValidationFinding[] = [];
  const typeCounts = new Map<string, number>();
  let jsonLdBlocks = 0;

  $('script[type="application/ld+json"]').each((_i, el) => {
    jsonLdBlocks += 1;
    const raw = $(el).contents().text().trim();
    if (!raw) {
      findings.push({
        format: 'json-ld',
        type: 'Unknown',
        valid: false,
        missingRequiredProps: [],
        errors: ['Empty <script type="application/ld+json"> block.'],
        warnings: [],
      });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      findings.push({
        format: 'json-ld',
        type: 'InvalidJSON',
        valid: false,
        missingRequiredProps: [],
        errors: [err instanceof Error ? err.message : 'Malformed JSON-LD syntax.'],
        warnings: [],
        rawPreview: raw.slice(0, 200),
      });
      return;
    }

    const extractNodes = (obj: unknown): Array<Record<string, unknown>> => {
      if (Array.isArray(obj)) {
        return obj.flatMap(extractNodes);
      }
      if (obj && typeof obj === 'object') {
        const rec = obj as Record<string, unknown>;
        if (Array.isArray(rec['@graph'])) {
          return rec['@graph'].flatMap(extractNodes);
        }
        return [rec];
      }
      return [];
    };

    const bodyTextLower = $('body').text().toLowerCase();
    for (const node of extractNodes(parsed)) {
      const rawType = node['@type'];
      const types = Array.isArray(rawType) ? rawType.map(String) : rawType ? [String(rawType)] : ['Unspecified'];
      for (const t of types) {
        typeCounts.set(t, (typeCounts.get(t) ?? 0) + 1);
        const required = REQUIRED_SCHEMA_PROPS[t] || [];
        const missing = required.filter((prop) => {
          const v = node[prop];
          if (v === undefined || v === null) return true;
          if (typeof v === 'string' && v.trim() === '') return true;
          if (Array.isArray(v) && v.length === 0) return true;
          return false;
        });

        const errors: string[] = [];
        const warnings: string[] = [];
        if (rawType === undefined) {
          errors.push('Missing @type property.');
        }
        if (missing.length > 0) {
          errors.push(`Missing recommended/required properties for ${t}: ${missing.join(', ')}.`);
        }
        if (typeof node.name === 'string' && node.name.trim().length > 2) {
          if (bodyTextLower.length > 80 && !bodyTextLower.includes(node.name.trim().toLowerCase().slice(0, 24))) {
            warnings.push(`Schema "name" ("${node.name.slice(0, 60)}") was not clearly matched in visible body text — verify it matches visible content.`);
          }
        }
        if (t === 'FAQPage' && Array.isArray(node.mainEntity) && node.mainEntity.length > 0) {
          const invalidQ = node.mainEntity.filter((q) => !q || typeof q !== 'object' || !(q as Record<string, unknown>).acceptedAnswer);
          if (invalidQ.length > 0) {
            errors.push(`${invalidQ.length} FAQPage question(s) missing acceptedAnswer.`);
          }
        }

        findings.push({
          format: 'json-ld',
          type: t,
          valid: errors.length === 0,
          missingRequiredProps: missing,
          errors,
          warnings,
        });
      }
    }
  });

  // Microdata detection
  let microdataItems = 0;
  $('[itemscope][itemtype]').each((_i, el) => {
    microdataItems += 1;
    const itemtype = ($(el).attr('itemtype') || '').trim();
    const typeName = itemtype.split('/').pop() || itemtype || 'MicrodataItem';
    typeCounts.set(typeName, (typeCounts.get(typeName) ?? 0) + 1);
    const propsCount = $(el).find('[itemprop]').length;
    findings.push({
      format: 'microdata',
      type: typeName,
      valid: propsCount > 0,
      missingRequiredProps: propsCount === 0 ? ['itemprop children'] : [],
      errors: propsCount === 0 ? ['Microdata itemscope has no itemprop attributes inside.'] : [],
      warnings: [],
    });
  });

  // RDFa detection
  let rdfaItems = 0;
  $('[typeof]').each((_i, el) => {
    const t = ($(el).attr('typeof') || '').trim();
    if (!t) return;
    rdfaItems += 1;
    typeCounts.set(t, (typeCounts.get(t) ?? 0) + 1);
    findings.push({
      format: 'rdfa',
      type: t,
      valid: true,
      missingRequiredProps: [],
      errors: [],
      warnings: ['RDFa detected; JSON-LD is generally easier to maintain and validate.'],
    });
  });

  const duplicateTypes = Array.from(typeCounts.entries())
    .filter(([, count]) => count > 1)
    .map(([type]) => type);

  return {
    url,
    checkedAt: new Date().toISOString(),
    jsonLdBlocks,
    microdataItems,
    rdfaItems,
    detectedTypes: Array.from(typeCounts.keys()),
    duplicateTypes,
    findings,
    valid: findings.length > 0 && findings.every((f) => f.valid),
  };
}

// ── 2. Zero-Fabrication Keyword Intelligence & Cannibalization Engine ──

export type SearchIntent = 'informational' | 'commercial' | 'transactional' | 'navigational';

export interface KeywordEntry {
  keyword: string;
  cluster: string;
  intent: SearchIntent;
  occurrences: number;
  mappedUrls: string[];
  /** Always null unless a real keyword provider / Search Console is connected */
  monthlySearchVolume: number | null;
  cpc: number | null;
  keywordDifficulty: number | null;
  searchPosition: number | null;
  dataSource: 'extracted-from-crawled-content';
}

export interface CannibalizationRisk {
  term: string;
  intent: SearchIntent;
  competingUrls: string[];
  reason: string;
  recommendedAction: string;
}

export interface KeywordIntelligenceReport {
  targetUrl: string;
  generatedAt: string;
  pagesAnalyzed: number;
  keywords: KeywordEntry[];
  clusters: Array<{ cluster: string; keywordCount: number; primaryIntent: SearchIntent; topTerms: string[] }>;
  cannibalizationRisks: CannibalizationRisk[];
  questionSeeds: string[];
  externalMetricsStatus: string;
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'your', 'you', 'are', 'our', 'can', 'will', 'all', 'has',
  'have', 'more', 'not', 'but', 'about', 'into', 'out', 'how', 'what', 'when', 'where', 'why', 'who', 'was',
  'were', 'been', 'being', 'they', 'their', 'them', 'also', 'than', 'then', 'there', 'here', 'just', 'like',
  'use', 'using', 'get', 'new', 'one', 'two', 'page', 'home', 'click', 'read', 'learn', 'menu', 'skip', 'content',
  'https', 'http', 'www', 'com', 'org', 'net',
]);

export function classifySearchIntent(term: string): SearchIntent {
  const lower = term.toLowerCase();
  if (/\b(buy|price|pricing|cost|order|shop|deal|discount|trial|signup|sign up|subscribe|download|free trial|hire|book|quote)\b/.test(lower)) {
    return 'transactional';
  }
  if (/\b(best|top|compare|vs|versus|review|reviews|alternative|alternatives|software|platform|tool|tools|service|services|agency)\b/.test(lower)) {
    return 'commercial';
  }
  if (/\b(login|sign in|portal|dashboard|contact|docs|documentation|support|status|careers|about)\b/.test(lower)) {
    return 'navigational';
  }
  return 'informational';
}

function tokenizePhrase(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w) && !/^\d+$/.test(w));
}

export function buildKeywordIntelligence(pages: CrawledPageData[], targetUrl: string): KeywordIntelligenceReport {
  const termCounts = new Map<string, number>();
  const termUrls = new Map<string, Set<string>>();
  const titleHeadTerms = new Map<string, Set<string>>();

  for (const page of pages) {
    if (page.error || page.statusCode >= 400) continue;
    const keySources = [
      page.title,
      page.metaDescription,
      ...page.h1,
      ...page.headingOutline.slice(0, 12).map((h) => h.text),
    ].join(' ');

    const tokens = tokenizePhrase(keySources);
    const seenOnPage = new Set<string>();

    // Unigrams & bigrams extracted strictly from real page headings/titles/meta
    for (let i = 0; i < tokens.length; i += 1) {
      const uni = tokens[i];
      termCounts.set(uni, (termCounts.get(uni) ?? 0) + 1);
      if (!termUrls.has(uni)) termUrls.set(uni, new Set());
      termUrls.get(uni)!.add(page.finalUrl);
      seenOnPage.add(uni);

      if (i + 1 < tokens.length) {
        const bi = `${tokens[i]} ${tokens[i + 1]}`;
        termCounts.set(bi, (termCounts.get(bi) ?? 0) + 1);
        if (!termUrls.has(bi)) termUrls.set(bi, new Set());
        termUrls.get(bi)!.add(page.finalUrl);
      }
    }

    // Track primary title/H1 phrases for cannibalization detection
    const headTokens = tokenizePhrase(`${page.title} ${page.h1.join(' ')}`);
    for (let i = 0; i + 1 < headTokens.length; i += 1) {
      const headBi = `${headTokens[i]} ${headTokens[i + 1]}`;
      if (!titleHeadTerms.has(headBi)) titleHeadTerms.set(headBi, new Set());
      titleHeadTerms.get(headBi)!.add(page.finalUrl);
    }
  }

  const sortedTerms = Array.from(termCounts.entries())
    .filter(([, count]) => count >= 2 || termCounts.size < 20)
    .sort((a, b) => b[1] - a[1] || b[0].split(' ').length - a[0].split(' ').length)
    .slice(0, 50);

  const keywords: KeywordEntry[] = sortedTerms.map(([keyword, occurrences]) => {
    const clusterRoot = keyword.split(' ')[0];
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
      dataSource: 'extracted-from-crawled-content',
    };
  });

  const clusterMap = new Map<string, KeywordEntry[]>();
  for (const kw of keywords) {
    clusterMap.set(kw.cluster, [...(clusterMap.get(kw.cluster) ?? []), kw]);
  }
  const clusters = Array.from(clusterMap.entries())
    .map(([cluster, entries]) => ({
      cluster,
      keywordCount: entries.length,
      primaryIntent: entries[0].intent,
      topTerms: entries.slice(0, 5).map((e) => e.keyword),
    }))
    .sort((a, b) => b.keywordCount - a.keywordCount)
    .slice(0, 15);

  const cannibalizationRisks: CannibalizationRisk[] = [];
  for (const [term, urlSet] of titleHeadTerms.entries()) {
    if (urlSet.size > 1) {
      const competingUrls = Array.from(urlSet).slice(0, 6);
      cannibalizationRisks.push({
        term,
        intent: classifySearchIntent(term),
        competingUrls,
        reason: `${competingUrls.length} crawled pages repeat "${term}" in their primary <title>/<h1>.`,
        recommendedAction: 'Consolidate overlapping intent into one canonical pillar page or differentiate each page title and target angle.',
      });
    }
  }

  const questionSeeds = keywords
    .filter((k) => k.keyword.split(' ').length >= 2)
    .slice(0, 6)
    .map((k) => `What is the best approach to ${k.keyword}?`);

  return {
    targetUrl,
    generatedAt: new Date().toISOString(),
    pagesAnalyzed: pages.length,
    keywords,
    clusters,
    cannibalizationRisks: cannibalizationRisks.slice(0, 10),
    questionSeeds,
    externalMetricsStatus:
      'monthlySearchVolume, cpc, keywordDifficulty, and searchPosition are intentionally null — connect Google Search Console or an external keyword data provider for verified search metrics.',
  };
}

// ── 3. Competitor Comparison & Gap Analyzer (Real Crawled Data Only) ──

export interface CompetitorSnapshot {
  url: string;
  pagesCrawled: number;
  avgWordCount: number;
  avgResponseTimeMs: number;
  schemaTypes: string[];
  hasMetaDescriptions: number;
  hasCanonical: number;
  missingAltImages: number;
  internalLinksCount: number;
  topKeywords: string[];
}

export interface CompetitorGapReport {
  comparedAt: string;
  target: CompetitorSnapshot;
  competitors: CompetitorSnapshot[];
  keywordGaps: Array<{ keyword: string; foundOn: string[]; missingOnTarget: true }>;
  schemaGaps: string[];
  technicalAdvantages: string[];
  technicalGaps: string[];
  dataIntegrityNote: string;
}

function summarizeSite(url: string, pages: CrawledPageData[]): CompetitorSnapshot {
  const valid = pages.filter((p) => !p.error && p.statusCode < 400);
  const count = Math.max(1, valid.length);
  const kw = buildKeywordIntelligence(valid, url);
  const schemaSet = new Set<string>();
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
    topKeywords: kw.keywords.slice(0, 25).map((k) => k.keyword),
  };
}

export function compareTargetAgainstCompetitors(params: {
  targetUrl: string;
  targetPages: CrawledPageData[];
  competitors: Array<{ url: string; pages: CrawledPageData[] }>;
}): CompetitorGapReport {
  const target = summarizeSite(params.targetUrl, params.targetPages);
  const compSnaps = params.competitors.map((c) => summarizeSite(c.url, c.pages));

  const targetKwSet = new Set(target.topKeywords);
  const gapMap = new Map<string, string[]>();
  const targetSchemaSet = new Set(target.schemaTypes);
  const schemaGaps = new Set<string>();
  const technicalAdvantages: string[] = [];
  const technicalGaps: string[] = [];

  for (const comp of compSnaps) {
    for (const kw of comp.topKeywords) {
      if (!targetKwSet.has(kw)) {
        gapMap.set(kw, [...(gapMap.get(kw) ?? []), comp.url]);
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

  const keywordGaps = Array.from(gapMap.entries())
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, 25)
    .map(([keyword, foundOn]) => ({ keyword, foundOn, missingOnTarget: true as const }));

  return {
    comparedAt: new Date().toISOString(),
    target,
    competitors: compSnaps,
    keywordGaps,
    schemaGaps: Array.from(schemaGaps),
    technicalAdvantages,
    technicalGaps,
    dataIntegrityNote:
      'Comparison is derived strictly from real crawled HTML pages. Restricted SERP positions, backlink totals, and traffic estimates are not fabricated.',
  };
}

// ── 4. Prioritized SEO Strategy Engine ──

export type StrategyPriority = 'Critical' | 'High' | 'Medium' | 'Low';

export interface StrategyActionItem {
  id: string;
  dimension: string;
  priority: StrategyPriority;
  title: string;
  rationale: string;
  affectedUrl?: string;
  implementationHint: string;
  impact: 'High' | 'Medium' | 'Low';
  confidence: 'High' | 'Medium' | 'Low';
  complexity: 'Easy' | 'Moderate' | 'Complex';
  risk: 'Low' | 'Medium' | 'High';
  effort: 'Quick Win' | 'Half Day' | 'Multi-Day';
  dependencies: string[];
  validationCriteria: string;
}

export interface SeoStrategyReport {
  targetUrl: string;
  generatedAt: string;
  summary: string;
  backlog: StrategyActionItem[];
  roadmap: {
    phase1Immediate: StrategyActionItem[];
    phase2ShortTerm: StrategyActionItem[];
    phase3Ongoing: StrategyActionItem[];
  };
  keywordMapPreview: KeywordEntry[];
  cannibalizationRisks: CannibalizationRisk[];
  monitoringPlan: string[];
  disclaimer: string;
}

export function buildSeoStrategy(params: {
  audit: AuditSummary;
  keywords: KeywordIntelligenceReport;
  competitorGap?: CompetitorGapReport;
}): SeoStrategyReport {
  const { audit, keywords, competitorGap } = params;
  const backlog: StrategyActionItem[] = [];
  let seq = 1;

  for (const iss of audit.issues.slice(0, 30)) {
    const priority: StrategyPriority =
      iss.severity === 'critical'
        ? 'Critical'
        : iss.severity === 'high'
          ? 'High'
          : iss.severity === 'medium'
            ? 'Medium'
            : 'Low';
    backlog.push({
      id: `strat-${seq++}`,
      dimension: iss.category === 'indexability' ? 'Technical SEO & Indexability' : iss.category === 'onpage' ? 'On-Page Optimization' : iss.category === 'image' ? 'Image SEO' : iss.category === 'content' ? 'Content Strategy' : iss.category === 'security' ? 'Security Hygiene' : 'Technical SEO',
      priority,
      title: iss.title,
      rationale: iss.description,
      affectedUrl: iss.affectedUrl,
      implementationHint: iss.recommendedSolution,
      impact: iss.estimatedImpact,
      confidence: 'High',
      complexity: iss.difficulty,
      risk: iss.category === 'security' ? 'Medium' : 'Low',
      effort: iss.difficulty === 'Easy' ? 'Quick Win' : iss.difficulty === 'Moderate' ? 'Half Day' : 'Multi-Day',
      dependencies: [],
      validationCriteria: `Re-crawl ${iss.affectedUrl} and confirm evidence resolves: "${iss.title}".`,
    });
  }

  for (const risk of keywords.cannibalizationRisks.slice(0, 5)) {
    backlog.push({
      id: `strat-${seq++}`,
      dimension: 'Keyword & Intent Strategy',
      priority: 'Medium',
      title: `Resolve keyword overlap for "${risk.term}"`,
      rationale: risk.reason,
      implementationHint: risk.recommendedAction,
      impact: 'Medium',
      confidence: 'Medium',
      complexity: 'Moderate',
      risk: 'Low',
      effort: 'Half Day',
      dependencies: ['Content review'],
      validationCriteria: 'Each competing URL targets a distinct primary search intent in title and H1.',
    });
  }

  if (competitorGap && competitorGap.schemaGaps.length > 0) {
    backlog.push({
      id: `strat-${seq++}`,
      dimension: 'Structured Data Strategy',
      priority: 'Medium',
      title: `Evaluate competitor Schema.org types: ${competitorGap.schemaGaps.join(', ')}`,
      rationale: 'Crawled competitors expose Schema.org entity types not yet found on target pages.',
      implementationHint: 'Add truthful JSON-LD only where matching visible content exists on the page.',
      impact: 'Medium',
      confidence: 'Medium',
      complexity: 'Easy',
      risk: 'Low',
      effort: 'Quick Win',
      dependencies: ['Visible content alignment'],
      validationCriteria: 'Re-run deep schema validator and verify zero missing required properties.',
    });
  }

  if (competitorGap && competitorGap.keywordGaps.length > 0) {
    backlog.push({
      id: `strat-${seq++}`,
      dimension: 'Competitor Gap & Topic Clusters',
      priority: 'High',
      title: `Close topical gaps (${competitorGap.keywordGaps.slice(0, 5).map((g) => g.keyword).join(', ')})`,
      rationale: `${competitorGap.keywordGaps.length} prominent terms appear on crawled competitors but are absent from target titles/headings.`,
      implementationHint: 'Plan pillar pages or genuine FAQ/guide sections aligned with user intent (no keyword stuffing).',
      impact: 'High',
      confidence: 'Medium',
      complexity: 'Moderate',
      risk: 'Low',
      effort: 'Multi-Day',
      dependencies: ['Editorial review'],
      validationCriteria: 'New/updated pages pass crawl check, metadata check, and internal linking audit.',
    });
  }

  const order: Record<StrategyPriority, number> = { Critical: 0, High: 1, Medium: 2, Low: 3 };
  backlog.sort((a, b) => order[a.priority] - order[b.priority]);

  return {
    targetUrl: audit.url,
    generatedAt: new Date().toISOString(),
    summary: `Generated ${backlog.length} prioritized SEO engineering actions from ${audit.pagesAnalyzed} crawled page(s) (${audit.counts.critical} Critical, ${audit.counts.high} High).`,
    backlog,
    roadmap: {
      phase1Immediate: backlog.filter((b) => b.priority === 'Critical' || b.priority === 'High'),
      phase2ShortTerm: backlog.filter((b) => b.priority === 'Medium'),
      phase3Ongoing: backlog.filter((b) => b.priority === 'Low'),
    },
    keywordMapPreview: keywords.keywords.slice(0, 20),
    cannibalizationRisks: keywords.cannibalizationRisks,
    monitoringPlan: [
      'Schedule recurring crawl checks for HTTP status codes, robots.txt, and sitemap.xml availability.',
      'Re-run metadata, canonical, and JSON-LD schema validation after every production deployment.',
      'Connect Google Search Console for real clicks, impressions, CTR, and average position tracking.',
    ],
    disclaimer:
      'No ranking increases or first-page positions are guaranteed. Priorities reflect technical hygiene, crawlability, and observed evidence.',
  };
}
