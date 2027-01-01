import { crawlWebsite, diagnoseDomain } from './crawler.ts';
import { inspectPublicGitHubRepo } from './github.ts';
import type { AgentActivityEvent, AgentRunResult } from './agentOrchestrator.ts';
import type { GroundedSource, ModelTier } from './modelRegistry.ts';
import { PUBLIC_CONFIG } from '../servers/supabase/config/index.ts';
import {
  buildArchiveContextForAI,
  getStoredArchive,
  parseAndExecuteArchiveOps,
} from './zipService.ts';

const REQUEST_TIMEOUT_MS = 50_000;

export function getSupabaseChatFunctionUrl(): string | null {
  const configured = process.env.SUPABASE_CHAT_FUNCTION_URL?.trim();
  const candidate = configured || PUBLIC_CONFIG.SUPABASE_CHAT_FUNCTION_URL;
  try {
    const parsed = new URL(candidate);
    const isLocal =
      parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if (parsed.protocol !== 'https:' && !(isLocal && parsed.protocol === 'http:')) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function isSupabaseChatConfigured(): boolean {
  return Boolean(getSupabaseChatFunctionUrl());
}

export type SupabaseEdgeAction =
  | 'chat'
  | 'summarize_achievement'
  | 'final_report'
  | 'explain_error';

export interface SupabaseChatRequest {
  action?: SupabaseEdgeAction;
  prompt: string;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  systemInstruction?: string;
  projectContext?: {
    name?: string;
    websiteUrl?: string;
    repoUrl?: string;
    autonomyLevel?: number;
    lastHealthScore?: number | null;
  };
  toolContext?: string;
  achievement?: {
    category: string;
    title: string;
    complexity: string;
    styleInstruction: string;
    metrics: Record<string, string | number>;
    evidence: Record<string, unknown>;
  };
  tier?: ModelTier;
  useSearchGrounding?: boolean;
  useMapsGrounding?: boolean;
  location?: { latitude: number; longitude: number };
}

export interface SupabaseChatResponse {
  reply: string;
  modelUsed: string;
  tier: ModelTier;
  sources: GroundedSource[];
  fallbackNote?: string;
}

export async function callSupabaseChat(
  payload: SupabaseChatRequest,
): Promise<SupabaseChatResponse> {
  const endpoint = getSupabaseChatFunctionUrl();
  if (!endpoint) {
    throw new Error('Supabase chat Edge Function URL is not configured or invalid.');
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const optionalToken = process.env.SUPABASE_CHAT_AUTH_TOKEN?.trim();
  if (optionalToken) {
    headers['Authorization'] = `Bearer ${optionalToken}`;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const text = await res.text();
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(text);
    } catch {
      data = {};
    }

    if (!res.ok) {
      const message =
        (typeof data.error === 'string' && data.error) ||
        `Supabase chat function returned HTTP ${res.status}.`;
      throw new Error(message);
    }

    const reply = typeof data.reply === 'string' ? data.reply : '';
    const modelUsed = typeof data.modelUsed === 'string' ? data.modelUsed : 'gemini-helium';
    const tierRaw = data.tier;
    const tier: ModelTier =
      tierRaw === 'fast' || tierRaw === 'general' || tierRaw === 'deep'
        ? tierRaw
        : payload.tier || 'general';
    const sources = Array.isArray(data.sources) ? (data.sources as GroundedSource[]) : [];
    const fallbackNote = typeof data.fallbackNote === 'string' ? data.fallbackNote : undefined;

    return { reply, modelUsed, tier, sources, fallbackNote };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('AI chat request timed out. Please retry.');
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

function extractFirstGitHubRepoUrl(text: string): string | null {
  const match = text.match(/https?:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/i);
  if (!match) return null;
  return match[0].replace(/[.,;!?)]+$/, '');
}

function extractFirstPublicUrl(text: string): string | null {
  const match = text.match(/https?:\/\/[^\s"'<>]+/i);
  if (!match) return null;
  const cleaned = match[0].replace(/[.,;!?)]+$/, '');
  if (/^https?:\/\/github\.com\//i.test(cleaned)) return null;
  return cleaned;
}

export async function runSupabaseAgentChat(params: {
  prompt: string;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  projectContext?: {
    name?: string;
    websiteUrl?: string;
    repoUrl?: string;
    autonomyLevel?: number;
    lastHealthScore?: number | null;
  };
  tier?: ModelTier;
  useSearchGrounding?: boolean;
  useMapsGrounding?: boolean;
  location?: { latitude: number; longitude: number };
  archiveId?: string;
  ownerId?: string;
}): Promise<AgentRunResult> {
  const events: AgentActivityEvent[] = [];
  const structuredArtifacts: AgentRunResult['structuredArtifacts'] = {};
  const toolSections: string[] = [];

  if (params.archiveId && params.ownerId) {
    const archive = getStoredArchive(params.archiveId, params.ownerId);
    if (archive) {
      const t0 = Date.now();
      const zipCtx = buildArchiveContextForAI(archive, params.prompt);
      toolSections.push(zipCtx.context);
      events.push({
        id: `evt-zip-${Date.now()}`,
        timestamp: new Date().toISOString(),
        tool: 'read_zip_archive',
        label: `Read ${archive.name}`,
        status: 'completed',
        detail: `${zipCtx.filesReadCount}/${archive.extractedCount} files read · ${archive.analysis.framework}`,
        durationMs: Date.now() - t0,
      });
    }
  }

  const lowerPrompt = params.prompt.toLowerCase();
  const repoUrl = extractFirstGitHubRepoUrl(params.prompt);
  const websiteUrl = extractFirstPublicUrl(params.prompt);

  // Gather real live GitHub repo inspection when a GitHub URL is referenced
  if (repoUrl && /\b(inspect|analyze|audit|review|check|repo|code|structure|files)\b/.test(lowerPrompt)) {
    const t0 = Date.now();
    try {
      const repoData = await inspectPublicGitHubRepo(repoUrl);
      structuredArtifacts.repoInspection = repoData;
      events.push({
        id: `evt-repo-${Date.now()}`,
        timestamp: new Date().toISOString(),
        tool: 'inspect_github_repo',
        label: `Inspecting GitHub ${repoUrl}`,
        status: 'completed',
        detail: `${repoData.detectedFramework} · ${repoData.files.length} files indexed`,
        durationMs: Date.now() - t0,
      });
      toolSections.push(
        `GitHub Repository Inspection (${repoUrl}):\n${JSON.stringify({
          ...repoData,
          files: repoData.files.slice(0, 80),
        }).slice(0, 10_000)}`,
      );
    } catch (err) {
      events.push({
        id: `evt-repo-${Date.now()}`,
        timestamp: new Date().toISOString(),
        tool: 'inspect_github_repo',
        label: `Inspecting GitHub ${repoUrl}`,
        status: 'failed',
        detail: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - t0,
      });
    }
  }

  // Gather real domain diagnostics or crawl audit when a public website URL is explicitly asked to be checked
  const wantsDiagnose = /\b(dns|tls|ssl|cert|certificate|headers?|robots|sitemap|diagnos)\b/.test(lowerPrompt);
  const wantsCrawl = /\b(crawl|audit|seo|scan|inspect|check|analyz)\b/.test(lowerPrompt);

  if (websiteUrl && wantsDiagnose) {
    const t0 = Date.now();
    try {
      const diag = await diagnoseDomain(websiteUrl);
      structuredArtifacts.domainDiagnostics = diag;
      events.push({
        id: `evt-diag-${Date.now()}`,
        timestamp: new Date().toISOString(),
        tool: 'diagnose_domain',
        label: `Diagnosing domain ${websiteUrl}`,
        status: 'completed',
        detail: `HTTP ${diag.statusCode ?? 'err'} · A:${diag.dnsRecords.a.length} MX:${diag.dnsRecords.mx.length} · TLS ${diag.tlsInfo?.authorized ? 'valid' : 'unverified'}`,
        durationMs: Date.now() - t0,
      });
      toolSections.push(`Domain Diagnostics (${websiteUrl}):\n${JSON.stringify(diag).slice(0, 8_000)}`);
    } catch (err) {
      events.push({
        id: `evt-diag-${Date.now()}`,
        timestamp: new Date().toISOString(),
        tool: 'diagnose_domain',
        label: `Diagnosing domain ${websiteUrl}`,
        status: 'failed',
        detail: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - t0,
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
        respectRobots: true,
      });
      structuredArtifacts.crawlSummary = crawl;
      events.push({
        id: `evt-crawl-${Date.now()}`,
        timestamp: new Date().toISOString(),
        tool: 'crawl_website',
        label: `Crawling ${websiteUrl}`,
        status: 'completed',
        detail: `${crawl.pages.length} page(s) crawled · Health ${crawl.audit.scores.overall}/100 · ${crawl.audit.issues.length} issue(s)`,
        durationMs: Date.now() - t0,
      });
      toolSections.push(
        `Website Crawl & SEO Audit (${websiteUrl}):\n${JSON.stringify({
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
            responseTimeMs: p.responseTimeMs,
          })),
        }).slice(0, 10_000)}`,
      );
    } catch (err) {
      events.push({
        id: `evt-crawl-${Date.now()}`,
        timestamp: new Date().toISOString(),
        tool: 'crawl_website',
        label: `Crawling ${websiteUrl}`,
        status: 'failed',
        detail: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - t0,
      });
    }
  }

  let chatRes;
  const requestedTier = params.tier || 'general';
  try {
    chatRes = await callSupabaseChat({
      prompt: params.prompt,
      history: params.history,
      projectContext: params.projectContext,
      toolContext: toolSections.length > 0 ? toolSections.join('\n\n') : undefined,
      tier: requestedTier,
      useSearchGrounding: params.useSearchGrounding,
      useMapsGrounding: params.useMapsGrounding,
      location: params.location,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (requestedTier !== 'fast' && /timed out|502|504|429/i.test(msg)) {
      chatRes = await callSupabaseChat({
        prompt: params.prompt,
        history: params.history,
        projectContext: params.projectContext,
        toolContext: toolSections.length > 0 ? toolSections.join('\n\n') : undefined,
        tier: 'fast',
        useSearchGrounding: params.useSearchGrounding,
        useMapsGrounding: params.useMapsGrounding,
        location: params.location,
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
      chatRes.reply,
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
    structuredArtifacts,
  };
}
