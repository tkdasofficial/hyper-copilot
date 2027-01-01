import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { z } from 'zod';
import { createServer as createViteServer } from 'vite';
import { requireAuth, optionalAuth, type AuthedRequest } from './server/auth.ts';
import { crawlWebsite, diagnoseDomain } from './server/crawler.ts';
import {
  callGitHubCoordinator,
  fetchPublicGitHubFile,
  getGitHubGatewayStatus,
  inspectPublicGitHubRepo,
} from './server/github.ts';
import {
  extractGroundedSources,
  getGeminiClient,
  isGeminiConfigured,
  MODEL_REGISTRY,
  withRetry,
  type ModelTier,
} from './server/modelRegistry.ts';
import { runMasterAgent } from './server/agentOrchestrator.ts';
import {
  callSupabaseChat,
  isSupabaseChatConfigured,
  runSupabaseAgentChat,
} from './server/supabaseChat.ts';
import {
  cancelAutonomousTask,
  getAutonomousTask,
  listTasksForMetrics,
  runAutonomousOrchestration,
} from './server/autonomousOrchestrator.ts';
import { listRegisteredTools, type ToolCategory } from './server/toolRegistry.ts';
import { inspectDeploymentReadiness } from './server/deploymentService.ts';
import { buildRuntimeMetricsSnapshot } from './server/platformStats.ts';
import {
  clonePublicGitHubRepo,
  deleteClonedFile,
  deleteClonedRepo,
  exportClonedRepoToZip,
  getClonedRepo,
  getClonedRepoGitDiff,
  listClonedReposForOwner,
  readClonedFile,
  restoreClonedRepoToOriginal,
  toPublicCloneSummary,
  writeClonedFile,
} from './server/gitCloneService.ts';
import {
  buildKeywordIntelligence,
  buildSeoStrategy,
  compareTargetAgainstCompetitors,
  validateStructuredDataFromHtml,
} from './server/seoIntelligence.ts';
import { applyAutonomousSeoFixes, exportAuditReport } from './server/seoImplementer.ts';
import {
  auditEnvironmentAndSecrets,
  auditFirebaseHostingConfig,
  auditSupabaseProjectSource,
  compareLatestCrawlSnapshots,
  getSearchIntegrationsStatus,
  listProjectWorkItems,
  recordCrawlSnapshot,
} from './server/managementAgents.ts';
import { listSkills, type SkillStatus } from './server/skillRegistry.ts';
import {
  cancelSandboxExecution,
  getPythonBridgeScript,
  runPackageInstall,
  runSandboxCommand,
  syncFilesToWorkspace,
} from './server/sandboxRunner.ts';
import { probeRuntimeEnvironment } from './server/terminalRunner.ts';
import {
  buildAndPackageStaticWebsite,
  debugAndLintStaticSite,
  validateStaticSiteStructure,
} from './server/staticWebsiteBuilder.ts';
import { isSecretFilePath } from './server/seoAudit.ts';
import { encryptSecret, isVaultConfigured } from './server/vault.ts';
import {
  deleteArchiveFile,
  deleteStoredArchive,
  extractAndStoreZip,
  getArchiveDiffReport,
  getArchiveFileForDownload,
  getStoredArchive,
  MAX_ZIP_UPLOAD_BYTES,
  patchArchiveFile,
  readArchiveFile,
  renameArchiveFile,
  repackArchiveToZipBuffer,
  searchArchiveFiles,
  toArchiveSummary,
  undoArchiveChange,
  writeArchiveFile,
} from './server/zipService.ts';
import { processUploadedFile } from './server/fileProcessor.ts';
import {
  deleteWorkspaceFile,
  exportWorkspaceToZipBuffer,
  getWorkspaceFileForDownload,
  lintCodeContent,
  listWorkspaceFiles,
  patchWorkspaceFile,
  readWorkspaceFile,
  renameWorkspaceFile,
  syncZipArchiveToWorkspace,
  writeWorkspaceFile,
} from './server/workspaceService.ts';
import {
  buildDistZipBuffer,
  getStaticBuild,
  readPreviewAsset,
  runStaticBuild,
  toPublicBuildSummary,
} from './server/staticBuildService.ts';
import {
  deleteOwnerSecret,
  deleteSupabaseSecrets,
  getRealBackendStatus,
  getSecretsStorageStatus,
  listOwnerSecrets,
  listSupabaseFunctions,
  listSupabaseProjects,
  listSupabaseSecrets,
  probeCustomPublicApi,
  setSupabaseSecrets,
  updateOwnerSecretMeta,
  upsertOwnerSecret,
} from './server/secretsAndBackendService.ts';
import {
  getOAuthSession,
  parseCookieHeader,
  registerOAuthRoutes,
  SESSION_COOKIE_NAME,
} from './server/oauthCallbacks.ts';
import { PUBLIC_CONFIG } from './servers/supabase/config/index.ts';

const app = express();
app.set('trust proxy', 1);
const defaultJsonParser = express.json({ limit: '6mb' });
app.use((req, res, next) => {
  // Large file/ZIP upload routes mount their own 22mb JSON parser
  if (req.path === '/api/zip/extract' || req.path === '/api/files/process') {
    next();
    return;
  }
  defaultJsonParser(req, res, next);
});

// GitHub & Google OAuth callback redirect routes
registerOAuthRoutes(app);

// Simple per-IP in-memory rate limiter for public research routes
const rateBuckets = new Map<string, { count: number; resetAt: number }>();
function rateLimit(maxPerMin = 40) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const bucket = rateBuckets.get(ip);
    if (!bucket || now > bucket.resetAt) {
      rateBuckets.set(ip, { count: 1, resetAt: now + 60_000 });
      next();
      return;
    }
    if (bucket.count >= maxPerMin) {
      res.status(429).json({ error: 'Rate limit exceeded. Please wait a minute and retry.' });
      return;
    }
    bucket.count += 1;
    next();
  };
}

// Health & capabilities (never returns secrets)
app.get('/api/health', (_req, res) => {
  const localGemini = isGeminiConfigured();
  const supabaseChat = isSupabaseChatConfigured();
  res.json({
    ok: true,
    geminiConfigured: localGemini || supabaseChat,
    chatBackend: localGemini
      ? 'server-gemini'
      : supabaseChat
        ? 'supabase-edge-function'
        : 'unconfigured',
    vaultEncryptionConfigured: isVaultConfigured(),
    executionEnvironment: 'isolated-container-sandbox',
    models: {
      fast: MODEL_REGISTRY.fast,
      general: MODEL_REGISTRY.general,
      deep: MODEL_REGISTRY.deep,
    },
    nodeVersion: process.version,
  });
});

// Modular Tool Registry metadata (read-only)
app.get('/api/tools', (req, res) => {
  const category = typeof req.query.category === 'string' && req.query.category.trim()
    ? (req.query.category.trim() as ToolCategory)
    : undefined;
  res.json({
    tools: listRegisteredTools(category),
  });
});

// Real runtime metrics (in-memory counters since last restart — zero fabricated analytics)
app.get('/api/metrics', (_req, res) => {
  res.json(buildRuntimeMetricsSnapshot(listTasksForMetrics()));
});

// Read-only deployment readiness & provider adapter inspection
app.post('/api/deploy/inspect', optionalAuth, rateLimit(20), async (req: AuthedRequest, res) => {
  const schema = z.object({
    source: z.enum(['workspace', 'zip-archive', 'current-repo']).default('current-repo'),
    projectId: z.string().min(1).max(128).optional(),
    archiveId: z.string().min(1).max(128).optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid deployment inspection request.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  try {
    const report = await inspectDeploymentReadiness({
      source: parsed.data.source,
      ownerId,
      projectId: parsed.data.projectId,
      archiveId: parsed.data.archiveId,
    });
    res.json(report);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Deployment inspection failed.' });
  }
});

// Domain DNS / TLS / Headers / robots / sitemap diagnostics
const urlSchema = z.object({ url: z.string().min(3).max(500) });

app.post('/api/domain/diagnose', rateLimit(30), async (req, res) => {
  const parsed = urlSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Please provide a valid domain or URL.' });
    return;
  }
  try {
    const data = await diagnoseDomain(parsed.data.url);
    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Domain diagnostics failed.' });
  }
});

// Real SSRF-safe website crawl + SEO audit
const crawlSchema = z.object({
  url: z.string().min(3).max(500),
  maxPages: z.number().int().min(1).max(20).optional(),
  maxDepth: z.number().int().min(0).max(3).optional(),
  delayMs: z.number().int().min(100).max(2000).optional(),
  respectRobots: z.boolean().optional(),
});

app.post('/api/crawl', rateLimit(15), async (req, res) => {
  const parsed = crawlSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid crawl parameters.' });
    return;
  }
  try {
    const result = await crawlWebsite(parsed.data);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Website crawl failed.' });
  }
});

// Master Agent Orchestrator Chat
const chatSchema = z.object({
  prompt: z.string().min(1).max(8000),
  projectId: z.string().min(1).max(128).optional(),
  history: z
    .array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(4000) }))
    .max(16)
    .optional(),
  projectContext: z
    .object({
      name: z.string().max(120).optional(),
      websiteUrl: z.string().max(500).optional(),
      repoUrl: z.string().max(500).optional(),
      autonomyLevel: z.number().int().min(1).max(5).optional(),
      lastHealthScore: z.number().min(0).max(100).nullable().optional(),
    })
    .optional(),
  tier: z.enum(['fast', 'general', 'deep']).optional(),
  useSearchGrounding: z.boolean().optional(),
  useMapsGrounding: z.boolean().optional(),
  location: z
    .object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) })
    .optional(),
  archiveId: z.string().min(1).max(128).optional(),
});

app.post('/api/agent/chat', optionalAuth, rateLimit(25), async (req: AuthedRequest, res) => {
  const parsed = chatSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid agent prompt payload.' });
    return;
  }
  const hasLocalGemini = isGeminiConfigured();
  const hasSupabaseChat = isSupabaseChatConfigured();
  if (!hasLocalGemini && !hasSupabaseChat) {
    res.status(503).json({
      error: 'AI chat is not configured on the server.',
    });
    return;
  }
  try {
    const result = hasLocalGemini
      ? await runMasterAgent({
          ...parsed.data,
          tier: parsed.data.tier as ModelTier | undefined,
          ownerId: req.user?.uid || 'public-preview',
          projectId: parsed.data.projectId || 'default',
        })
      : await runSupabaseAgentChat({
          ...parsed.data,
          tier: parsed.data.tier as ModelTier | undefined,
          ownerId: req.user?.uid || 'public-preview',
        });
    res.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Agent request failed.';
    res.status(502).json({ error: message });
  }
});

// Autonomous Achievement-Based Streaming Orchestrator (SSE)
app.post('/api/agent/stream', optionalAuth, rateLimit(25), async (req: AuthedRequest, res) => {
  const parsed = chatSchema.extend({
    conversationId: z.string().min(1).max(128).optional(),
    taskId: z.string().min(1).max(128).optional(),
  }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid autonomous agent payload.' });
    return;
  }
  if (!isGeminiConfigured() && !isSupabaseChatConfigured()) {
    res.status(503).json({ error: 'AI chat is not configured on the server.' });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  let closed = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      closed = true;
    }
  });

  const emitter = {
    send: (event: string, data: unknown) => {
      if (closed || res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    isClosed: () => closed || res.writableEnded,
  };

  try {
    await runAutonomousOrchestration({
      ...parsed.data,
      tier: parsed.data.tier as ModelTier | undefined,
      ownerId: req.user?.uid || 'public-preview',
      isAuthenticated: Boolean(req.user?.uid),
      projectId: parsed.data.projectId || 'default',
      conversationId: parsed.data.conversationId || 'default',
      taskId: parsed.data.taskId,
      emitter,
    });
  } catch (err) {
    emitter.send('error', {
      message: err instanceof Error ? err.message : 'Autonomous task failed.',
    });
  } finally {
    if (!res.writableEnded) {
      res.end();
    }
  }
});

// Durable task status lookup (strictly owner-scoped)
app.get('/api/agent/tasks/:taskId', optionalAuth, (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const task = getAutonomousTask(String(req.params.taskId || ''), ownerId);
  if (!task) {
    res.status(404).json({ error: 'Task not found.' });
    return;
  }
  res.json(task);
});

// Cancel an active autonomous task (strictly owner-scoped)
app.post('/api/agent/cancel', optionalAuth, (req: AuthedRequest, res) => {
  const schema = z.object({ taskId: z.string().min(1).max(128) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Provide a valid taskId.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  const cancelled = cancelAutonomousTask(parsed.data.taskId, ownerId);
  res.json({ cancelled });
});

// Grounded SERP / Keyword / Competitor research using Gemini + Search (or Maps) grounding
const researchSchema = z.object({
  mode: z.enum(['keywords', 'serp', 'competitors', 'content_outline', 'alt_text', 'local_seo']),
  query: z.string().min(2).max(1200),
  targetUrl: z.string().max(500).optional(),
  location: z
    .object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) })
    .optional(),
});

app.post('/api/research/query', rateLimit(25), async (req, res) => {
  const parsed = researchSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid research request.' });
    return;
  }
  const hasLocalGemini = isGeminiConfigured();
  const hasSupabaseChat = isSupabaseChatConfigured();
  if (!hasLocalGemini && !hasSupabaseChat) {
    res.status(503).json({ error: 'AI research backend is not configured.' });
    return;
  }

  const { mode, query, targetUrl, location } = parsed.data;
  const targetCtx = targetUrl ? `Target website: ${targetUrl}\n` : '';

  const prompts: Record<typeof mode, { model: string; sys: string; input: string; tool: 'search' | 'maps' | 'none' }> = {
    keywords: {
      model: MODEL_REGISTRY.general.id,
      tool: 'search',
      sys: 'You are a Keyword Intelligence specialist. NEVER invent search volume, CPC, or keyword difficulty numbers. Label every metric source clearly as "Observed Public SERP" or "Model Estimate". Group keywords by cluster and search intent (Informational, Commercial, Navigational, Transactional). Output clean Markdown tables and bullet points.',
      input: `${targetCtx}Research keyword opportunities, clusters, long-tail terms, search intent, and cannibalization risks for: ${query}`,
    },
    serp: {
      model: MODEL_REGISTRY.general.id,
      tool: 'search',
      sys: 'You are a SERP Intelligence analyst. Analyze publicly observable search results returned by Google Search grounding. Do NOT claim access to private Google ranking systems. Compare visible ranking page titles, content angles, apparent intent, and SERP features.',
      input: `${targetCtx}Analyze the current public search results (SERP landscape) for query: "${query}". Include top observable URLs, title patterns, content format patterns, and opportunities to differentiate.`,
    },
    competitors: {
      model: MODEL_REGISTRY.general.id,
      tool: 'search',
      sys: 'You are a Competitor Intelligence analyst. Use grounded search evidence to identify relevant competing domains, compare positioning, content depth, topic gaps, and technical differentiation opportunities.',
      input: `${targetCtx}Identify and compare key search competitors for: ${query}. Provide evidence-backed content gap opportunities and structural comparisons.`,
    },
    content_outline: {
      model: MODEL_REGISTRY.general.id,
      tool: 'search',
      sys: 'You are a Content Intelligence strategist. Generate actionable SEO content briefs and outlines grounded in search intent. Never claim auto-publication; note that drafts require explicit human review.',
      input: `${targetCtx}Create a comprehensive SEO content brief and heading outline (H1, H2, H3, key questions, internal link ideas, target intent) for: ${query}`,
    },
    alt_text: {
      model: MODEL_REGISTRY.fast.id,
      tool: 'none',
      sys: 'You write concise, accurate, accessible HTML alt text suggestions (under 125 chars each) without keyword stuffing. Return clean Markdown.',
      input: `${targetCtx}Suggest descriptive alt text improvements for these image URLs or contexts:\n${query}`,
    },
    local_seo: {
      model: MODEL_REGISTRY.general.id,
      tool: 'maps',
      sys: 'You are a Local SEO analyst using Google Maps grounding. List relevant real local places/competitors returned by Maps, highlight local visibility patterns, and include review/category observations honestly.',
      input: `${targetCtx}Analyze local search presence and nearby competitors for: ${query}`,
    },
  };

  const cfg = prompts[mode];
  const tools: any[] = [];
  if (cfg.tool === 'search') tools.push({ type: 'google_search' });
  if (cfg.tool === 'maps') {
    tools.push(location ? { type: 'google_maps', latitude: location.latitude, longitude: location.longitude } : { type: 'google_maps' });
  }

  try {
    if (!hasLocalGemini && hasSupabaseChat) {
      const researchTier: ModelTier = mode === 'alt_text' ? 'fast' : 'general';
      const edgeRes = await callSupabaseChat({
        prompt: cfg.input,
        systemInstruction: cfg.sys,
        tier: researchTier,
        useSearchGrounding: cfg.tool === 'search',
        useMapsGrounding: cfg.tool === 'maps',
        location,
      });
      res.json({
        mode,
        modelUsed: edgeRes.modelUsed,
        retrievedAt: new Date().toISOString(),
        metricSource: edgeRes.fallbackNote
          ? 'Model Estimate (Grounding Quota Fallback)'
          : cfg.tool === 'maps'
            ? 'Google Maps Grounding'
            : cfg.tool === 'search'
              ? 'Google Search Grounding (Observed Public Web)'
              : 'Model Estimate',
        content: edgeRes.reply,
        sources: edgeRes.sources,
      });
      return;
    }

    const ai = getGeminiClient();
    const interaction = await withRetry(() =>
      ai.interactions.create({
        model: cfg.model,
        input: cfg.input,
        system_instruction: cfg.sys,
        tools: tools.length ? tools : undefined,
        store: false,
      } as any),
    );
    const sources = extractGroundedSources(interaction);
    res.json({
      mode,
      modelUsed: cfg.model,
      retrievedAt: new Date().toISOString(),
      metricSource: cfg.tool === 'maps' ? 'Google Maps Grounding' : cfg.tool === 'search' ? 'Google Search Grounding (Observed Public Web)' : 'Model Estimate',
      content: interaction.output_text || '',
      sources,
    });
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : 'Research query failed.' });
  }
});

// Public GitHub repository inspection (credential-free)
app.post('/api/github/inspect', rateLimit(25), async (req, res) => {
  const schema = z.object({ repo: z.string().min(3).max(300) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Provide a public GitHub URL or owner/repo.' });
    return;
  }
  try {
    const data = await inspectPublicGitHubRepo(parsed.data.repo);
    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'GitHub inspection failed.' });
  }
});

app.post('/api/github/file', rateLimit(40), async (req, res) => {
  const schema = z.object({
    owner: z.string().min(1).max(100),
    repo: z.string().min(1).max(100),
    branch: z.string().min(1).max(100),
    filePath: z.string().min(1).max(400),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid file request.' });
    return;
  }
  try {
    const content = await fetchPublicGitHubFile(
      parsed.data.owner,
      parsed.data.repo,
      parsed.data.branch,
      parsed.data.filePath,
    );
    res.json({ path: parsed.data.filePath, content });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to fetch file.' });
  }
});

// Read-only honest status for Supabase Coordinator + Cloudflare GitHub Gateway
app.get('/api/github/gateway/status', (_req, res) => {
  res.json(getGitHubGatewayStatus());
});

// Complete separate GitHub App integration callback WITHOUT touching the Hyper Copilot login session
app.post('/api/github/integration/complete', rateLimit(20), async (req, res) => {
  const schema = z.object({
    code: z.string().min(1).max(512),
    state: z.string().regex(/^[a-f0-9]{64}$/),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ ok: false, error: 'Missing or invalid GitHub authorization code/state.' });
    return;
  }

  // Forward the user's existing Supabase Auth JWT only (never replace the session cookie)
  const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
  let bearerToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  if (!bearerToken) {
    const cookies = parseCookieHeader(req.headers.cookie);
    const session = getOAuthSession(cookies[SESSION_COOKIE_NAME]);
    if (session?.provider === 'email' && session.accessToken) {
      bearerToken = session.accessToken;
    }
  }
  if (!bearerToken) {
    res.status(401).json({
      ok: false,
      error: 'Sign in with Hyper Copilot first to link a GitHub App installation.',
    });
    return;
  }

  const result = await callGitHubCoordinator(
    { action: 'complete_oauth', code: parsed.data.code, state: parsed.data.state },
    bearerToken,
  );
  if (!result.ok) {
    res.status(result.statusCode && result.statusCode >= 400 ? result.statusCode : 503).json({
      ok: false,
      deployed: result.deployed,
      error: result.error || 'Could not link GitHub App installation.',
    });
    return;
  }
  res.json(result.data ?? { ok: true });
});

// Sandboxed real terminal execution (owner-scoped, allowlisted, stripped env, rate-limited)
app.post('/api/terminal/run', optionalAuth, rateLimit(30), async (req: AuthedRequest, res) => {
  const schema = z.object({
    command: z.string().min(1).max(500),
    projectId: z.string().min(1).max(128).default('default'),
    executionId: z.string().max(64).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid terminal command payload.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  try {
    const result = await runSandboxCommand({
      ownerId,
      projectId: parsed.data.projectId,
      command: parsed.data.command,
      executionId: parsed.data.executionId,
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Execution failed.' });
  }
});

app.post('/api/terminal/cancel', optionalAuth, (req: AuthedRequest, res) => {
  const schema = z.object({
    executionId: z.string().min(1).max(64),
    projectId: z.string().min(1).max(128).default('default'),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid cancellation request.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  const cancelled = cancelSandboxExecution(parsed.data.executionId, ownerId, parsed.data.projectId);
  res.json({ cancelled });
});

app.get('/api/terminal/env', optionalAuth, rateLimit(20), async (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const projectId = typeof req.query.projectId === 'string' && req.query.projectId.trim() ? req.query.projectId.trim() : 'default';
  try {
    const report = await probeRuntimeEnvironment(ownerId, projectId);
    res.json(report);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Environment probe failed.' });
  }
});

app.post('/api/terminal/install', optionalAuth, rateLimit(15), async (req: AuthedRequest, res) => {
  const schema = z.object({
    ecosystem: z.enum(['npm', 'pip']),
    package: z.string().min(1).max(120),
    projectId: z.string().min(1).max(128).default('default'),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Provide a valid ecosystem ("npm" | "pip") and package name.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  try {
    const result = await runPackageInstall({
      ownerId,
      projectId: parsed.data.projectId,
      ecosystem: parsed.data.ecosystem,
      packageName: parsed.data.package,
      timeoutMs: 90_000,
    });
    res.status(result.exitCode === 0 ? 200 : 422).json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Package install failed.' });
  }
});

app.get('/api/terminal/python-bridge', (_req, res) => {
  res.setHeader('Content-Type', 'text/x-python; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="crawl_agent_bridge.py"');
  res.send(getPythonBridgeScript());
});

// Sync project files to isolated sandbox workspace (owner-scoped)
app.post('/api/workspace/sync', optionalAuth, rateLimit(30), async (req: AuthedRequest, res) => {
  const schema = z.object({
    projectId: z.string().min(1).max(128).default('default'),
    files: z.array(z.object({ path: z.string().min(1).max(300), content: z.string().max(300_000) })).max(100),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid workspace sync payload.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  try {
    const safeFiles = parsed.data.files.filter((f) => !isSecretFilePath(f.path));
    await syncFilesToWorkspace(ownerId, parsed.data.projectId, safeFiles);
    res.json({ synced: safeFiles.length, skippedSecrets: parsed.data.files.length - safeFiles.length });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Workspace sync failed.' });
  }
});

// Real owner-scoped Workspace CRUD, targeted line-range patch, lint, download & ZIP sync
app.get('/api/workspace/files', optionalAuth, async (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const projectId = typeof req.query.projectId === 'string' && req.query.projectId.trim() ? req.query.projectId.trim() : 'default';
  try {
    const listing = await listWorkspaceFiles(ownerId, projectId);
    res.json(listing);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to list workspace files.' });
  }
});

app.get('/api/workspace/file', optionalAuth, async (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const projectId = typeof req.query.projectId === 'string' && req.query.projectId.trim() ? req.query.projectId.trim() : 'default';
  const filePath = typeof req.query.path === 'string' ? req.query.path : '';
  if (!filePath) {
    res.status(400).json({ error: 'Provide a relative file path.' });
    return;
  }
  const result = await readWorkspaceFile(ownerId, projectId, filePath);
  if ('error' in result) {
    res.status(404).json(result);
    return;
  }
  res.json(result);
});

app.post('/api/workspace/file', optionalAuth, rateLimit(50), async (req: AuthedRequest, res) => {
  const schema = z.object({
    projectId: z.string().min(1).max(128).default('default'),
    path: z.string().min(1).max(300),
    content: z.string().max(500_000),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Provide valid path and file content.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  const result = await writeWorkspaceFile(ownerId, parsed.data.projectId, parsed.data.path, parsed.data.content);
  if (!result.ok) {
    res.status(400).json(result);
    return;
  }
  res.json(result);
});

app.patch('/api/workspace/file', optionalAuth, rateLimit(50), async (req: AuthedRequest, res) => {
  const schema = z.object({
    projectId: z.string().min(1).max(128).default('default'),
    path: z.string().min(1).max(300),
    startLine: z.number().int().min(1).optional(),
    endLine: z.number().int().min(1).optional(),
    replacement: z.string().max(200_000).optional(),
    search: z.string().max(200_000).optional(),
    replace: z.string().max(200_000).optional(),
    replaceAll: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid workspace patch payload.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  const result = await patchWorkspaceFile(ownerId, parsed.data.projectId, parsed.data.path, parsed.data);
  if (!result.ok) {
    res.status(400).json(result);
    return;
  }
  res.json(result);
});

app.post('/api/workspace/rename', optionalAuth, rateLimit(40), async (req: AuthedRequest, res) => {
  const schema = z.object({
    projectId: z.string().min(1).max(128).default('default'),
    from: z.string().min(1).max(300),
    to: z.string().min(1).max(300),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Provide valid from and to paths.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  const result = await renameWorkspaceFile(ownerId, parsed.data.projectId, parsed.data.from, parsed.data.to);
  if (!result.ok) {
    res.status(400).json(result);
    return;
  }
  res.json(result);
});

app.delete('/api/workspace/file', optionalAuth, rateLimit(40), async (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const projectId = typeof req.query.projectId === 'string' && req.query.projectId.trim() ? req.query.projectId.trim() : 'default';
  const filePath = typeof req.query.path === 'string' ? req.query.path : '';
  if (!filePath) {
    res.status(400).json({ error: 'Provide a relative file path.' });
    return;
  }
  const result = await deleteWorkspaceFile(ownerId, projectId, filePath);
  if (!result.ok) {
    res.status(400).json(result);
    return;
  }
  res.json(result);
});

app.post('/api/workspace/lint', optionalAuth, rateLimit(60), async (req: AuthedRequest, res) => {
  const schema = z.object({
    projectId: z.string().min(1).max(128).default('default'),
    path: z.string().min(1).max(300),
    content: z.string().max(500_000).optional(),
    startLine: z.number().int().min(1).optional(),
    endLine: z.number().int().min(1).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Provide a valid file path to lint.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  let content = parsed.data.content;
  if (content === undefined) {
    const file = await readWorkspaceFile(ownerId, parsed.data.projectId, parsed.data.path);
    if ('error' in file) {
      res.status(404).json(file);
      return;
    }
    content = file.content;
  }
  const report = await lintCodeContent({
    filePath: parsed.data.path,
    content,
    startLine: parsed.data.startLine,
    endLine: parsed.data.endLine,
  });
  res.json(report);
});

app.post('/api/workspace/sync-from-zip', optionalAuth, rateLimit(20), async (req: AuthedRequest, res) => {
  const schema = z.object({
    projectId: z.string().min(1).max(128).default('default'),
    archiveId: z.string().min(1).max(128),
    cleanFirst: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Provide a valid archiveId.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  const result = await syncZipArchiveToWorkspace(ownerId, parsed.data.projectId, parsed.data.archiveId, {
    cleanFirst: parsed.data.cleanFirst,
  });
  if (!result.ok) {
    res.status(404).json(result);
    return;
  }
  res.json(result);
});

app.get('/api/workspace/file/download', optionalAuth, async (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const projectId = typeof req.query.projectId === 'string' && req.query.projectId.trim() ? req.query.projectId.trim() : 'default';
  const filePath = typeof req.query.path === 'string' ? req.query.path : '';
  if (!filePath) {
    res.status(400).json({ error: 'Provide a relative file path.' });
    return;
  }
  const file = await getWorkspaceFileForDownload(ownerId, projectId, filePath);
  if (!file) {
    res.status(404).json({ error: 'File not found or blocked.' });
    return;
  }
  res.setHeader('Content-Type', file.contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${file.filename.replace(/"/g, '')}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.send(file.buffer);
});

app.get('/api/workspace/export', optionalAuth, rateLimit(20), async (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const projectId = typeof req.query.projectId === 'string' && req.query.projectId.trim() ? req.query.projectId.trim() : 'default';
  try {
    const packed = await exportWorkspaceToZipBuffer(ownerId, projectId);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${packed.filename}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(packed.buffer);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Workspace export failed.' });
  }
});

// Real Static Build (esbuild) & Sandboxed Live Preview routes
app.post('/api/build/static', optionalAuth, rateLimit(20), async (req: AuthedRequest, res) => {
  const schema = z.object({
    projectId: z.string().min(1).max(128).default('default'),
    entryPoint: z.string().max(300).optional(),
    archiveId: z.string().max(128).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid build request.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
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
    entryPoint: parsed.data.entryPoint,
  });
  res.status(record.status === 'succeeded' ? 200 : 422).json(toPublicBuildSummary(record));
});

// Pure Static Multi-File Website Builder (HTML/CSS/JS + JSON/SH/MD/etc.)
app.post('/api/website/validate', optionalAuth, rateLimit(25), async (req: AuthedRequest, res) => {
  const schema = z.object({
    projectId: z.string().min(1).max(128).default('default'),
  });
  const parsed = schema.safeParse(req.body || {});
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid website validation request.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  const structure = await validateStaticSiteStructure({
    ownerId,
    projectId: parsed.data.projectId,
  });
  const lint = await debugAndLintStaticSite({
    ownerId,
    projectId: parsed.data.projectId,
    structure,
  });
  res.json({ ok: structure.ok && lint.ok, structure, lint });
});

app.post('/api/website/build', optionalAuth, rateLimit(15), async (req: AuthedRequest, res) => {
  const schema = z.object({
    projectId: z.string().min(1).max(128).default('default'),
    title: z.string().min(1).max(120).optional(),
    cleanWorkspace: z.boolean().optional(),
    files: z
      .array(
        z.object({
          path: z.string().min(1).max(260),
          content: z.string().max(250_000),
        }),
      )
      .max(60)
      .optional(),
  });
  const parsed = schema.safeParse(req.body || {});
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid static website build request.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  const result = await buildAndPackageStaticWebsite({
    ownerId,
    projectId: parsed.data.projectId,
    title: parsed.data.title,
    files: parsed.data.files,
    cleanWorkspace: parsed.data.cleanWorkspace,
  });
  res.status(result.build?.status === 'succeeded' ? 200 : 422).json(result);
});

app.get('/api/build/:buildId/status', optionalAuth, (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const rec = getStaticBuild(String(req.params.buildId || ''), ownerId);
  if (!rec) {
    res.status(404).json({ error: 'Build not found or expired.' });
    return;
  }
  res.json(toPublicBuildSummary(rec));
});

app.get('/api/build/:buildId/download', optionalAuth, rateLimit(20), async (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const packed = await buildDistZipBuffer(String(req.params.buildId || ''), ownerId);
  if (!packed) {
    res.status(404).json({ error: 'Static build output not found or expired.' });
    return;
  }
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${packed.filename}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.send(packed.buffer);
});

app.get(/^\/api\/preview\/([^/]+)(?:\/(.*))?$/, async (req, res) => {
  const buildId = String(req.params[0] || '');
  const subPath = String(req.params[1] || 'index.html');
  const asset = await readPreviewAsset(buildId, subPath);
  if (!asset) {
    res.status(404).send('Preview asset not found or build expired.');
    return;
  }
  res.setHeader('Content-Type', asset.contentType);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.jsdelivr.net https://unpkg.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob: https:; connect-src 'self' https:;",
  );
  res.send(asset.buffer);
});

// Honest Secrets Manager (never returns plaintext secret values!)
app.get('/api/secrets', optionalAuth, (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  res.json({
    storage: getSecretsStorageStatus(),
    secrets: listOwnerSecrets(ownerId),
  });
});

app.post('/api/secrets', optionalAuth, rateLimit(30), (req: AuthedRequest, res) => {
  const schema = z.object({
    name: z.string().min(2).max(64),
    value: z.string().min(1).max(8192),
    scope: z.enum(['workspace', 'supabase', 'api']).optional(),
    description: z.string().max(160).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Provide a valid secret name and non-empty value.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  const result = upsertOwnerSecret({ ownerId, ...parsed.data });
  if (!result.ok) {
    res.status(400).json(result);
    return;
  }
  res.json({
    ...result,
    storage: getSecretsStorageStatus(),
  });
});

app.patch('/api/secrets/:id', optionalAuth, rateLimit(30), (req: AuthedRequest, res) => {
  const schema = z.object({
    enabled: z.boolean().optional(),
    description: z.string().max(160).optional(),
    value: z.string().min(1).max(8192).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid secret update payload.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  const result = updateOwnerSecretMeta(ownerId, String(req.params.id || ''), parsed.data);
  if (!result.ok) {
    res.status(404).json(result);
    return;
  }
  res.json(result);
});

app.delete('/api/secrets/:id', optionalAuth, rateLimit(30), (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const deleted = deleteOwnerSecret(ownerId, String(req.params.id || ''));
  if (!deleted) {
    res.status(404).json({ error: 'Secret not found.' });
    return;
  }
  res.json({ deleted: true });
});

// Real Backend Status, SSRF-safe API Probe & Supabase PAT Management API bridge
app.get('/api/backend/status', optionalAuth, rateLimit(30), async (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const status = await getRealBackendStatus(ownerId);
  res.json(status);
});

app.post('/api/backend/probe', optionalAuth, rateLimit(25), async (req: AuthedRequest, res) => {
  const schema = z.object({
    url: z.string().min(4).max(1000),
    method: z.enum(['GET', 'HEAD', 'POST']).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.string().max(64_000).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Provide a valid public URL.' });
    return;
  }
  const result = await probeCustomPublicApi(parsed.data);
  res.status(result.error && result.statusCode === null ? 400 : 200).json(result);
});

app.post('/api/backend/supabase/projects', optionalAuth, rateLimit(20), async (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const pat = typeof req.headers['x-supabase-pat'] === 'string' ? req.headers['x-supabase-pat'] : undefined;
  const result = await listSupabaseProjects(ownerId, pat);
  if (!result.ok) {
    res.status(result.status).json({ error: result.error });
    return;
  }
  res.json({ projects: result.data });
});

app.post('/api/backend/supabase/functions', optionalAuth, rateLimit(20), async (req: AuthedRequest, res) => {
  const schema = z.object({ projectRef: z.string().min(12).max(32) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Provide a valid Supabase projectRef.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  const pat = typeof req.headers['x-supabase-pat'] === 'string' ? req.headers['x-supabase-pat'] : undefined;
  const result = await listSupabaseFunctions(ownerId, parsed.data.projectRef, pat);
  if (!result.ok) {
    res.status(result.status).json({ error: result.error });
    return;
  }
  res.json({ functions: result.data });
});

app.post('/api/backend/supabase/secrets', optionalAuth, rateLimit(20), async (req: AuthedRequest, res) => {
  const schema = z.object({ projectRef: z.string().min(12).max(32) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Provide a valid Supabase projectRef.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  const pat = typeof req.headers['x-supabase-pat'] === 'string' ? req.headers['x-supabase-pat'] : undefined;
  const result = await listSupabaseSecrets(ownerId, parsed.data.projectRef, pat);
  if (!result.ok) {
    res.status(result.status).json({ error: result.error });
    return;
  }
  res.json({ secrets: result.data });
});

app.post('/api/backend/supabase/secrets/set', optionalAuth, rateLimit(15), async (req: AuthedRequest, res) => {
  const schema = z.object({
    projectRef: z.string().min(12).max(32),
    secrets: z.array(z.object({ name: z.string().min(2).max(64), value: z.string().min(1).max(8192) })).min(1).max(20),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Provide valid projectRef and secret entries.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  const pat = typeof req.headers['x-supabase-pat'] === 'string' ? req.headers['x-supabase-pat'] : undefined;
  const result = await setSupabaseSecrets(ownerId, parsed.data.projectRef, parsed.data.secrets, pat);
  if (!result.ok) {
    res.status(result.status).json({ error: result.error });
    return;
  }
  res.json({ ok: true, updatedCount: parsed.data.secrets.length });
});

app.delete('/api/backend/supabase/secrets', optionalAuth, rateLimit(15), async (req: AuthedRequest, res) => {
  const schema = z.object({
    projectRef: z.string().min(12).max(32),
    names: z.array(z.string().min(2).max(64)).min(1).max(20),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Provide valid projectRef and secret names.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  const pat = typeof req.headers['x-supabase-pat'] === 'string' ? req.headers['x-supabase-pat'] : undefined;
  const result = await deleteSupabaseSecrets(ownerId, parsed.data.projectRef, parsed.data.names, pat);
  if (!result.ok) {
    res.status(result.status).json({ error: result.error });
    return;
  }
  res.json({ ok: true, deletedCount: parsed.data.names.length });
});

// AES-256-GCM Secret Vault encryption endpoint (never returns plaintext back)
app.post('/api/vault/encrypt', requireAuth, (req: AuthedRequest, res) => {
  const schema = z.object({ value: z.string().min(1).max(4096) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Provide a non-empty secret value.' });
    return;
  }
  if (!isVaultConfigured()) {
    res.status(503).json({
      error: 'Persistent Secret Vault encryption is disabled because SECRET_VAULT_KEY is not set on the server. Plaintext secrets are never stored.',
    });
    return;
  }
  try {
    const envelope = encryptSecret(parsed.data.value);
    res.json(envelope);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Encryption failed.' });
  }
});

// Backend ZIP extraction, safe file reading, and owner-scoped archive management
const zipUploadSchema = z.object({
  filename: z.string().min(1).max(180).default('archive.zip'),
  dataBase64: z.string().min(4).max(Math.ceil((MAX_ZIP_UPLOAD_BYTES * 4) / 3) + 128),
});

app.post(
  '/api/zip/extract',
  express.json({ limit: '22mb' }),
  optionalAuth,
  rateLimit(20),
  async (req: AuthedRequest, res) => {
    const parsed = zipUploadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide a valid ZIP file payload (max 15 MB).' });
      return;
    }
    try {
      const cleanedBase64 = parsed.data.dataBase64.replace(/^data:[^;]+;base64,/, '');
      const buffer = Buffer.from(cleanedBase64, 'base64');
      if (buffer.byteLength === 0) {
        res.status(400).json({ error: 'Uploaded ZIP data is empty.' });
        return;
      }
      const ownerId = req.user?.uid || 'public-preview';
      const stored = await extractAndStoreZip(buffer, parsed.data.filename, ownerId);
      res.json(toArchiveSummary(stored));
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Could not extract the ZIP archive.',
      });
    }
  },
);

// Unified file upload processor (routes to Supabase file-processor Edge Function with local fallback)
const fileProcessSchema = z.object({
  filename: z.string().min(1).max(180),
  mimeType: z.string().max(120).optional(),
  action: z
    .enum(['auto', 'upload_and_analyze', 'extract_zip', 'inspect_code', 'parse_data', 'summarize'])
    .optional(),
  dataBase64: z.string().max(Math.ceil((MAX_ZIP_UPLOAD_BYTES * 4) / 3) + 256).optional(),
  textContent: z.string().max(2 * 1024 * 1024).optional(),
  persistToStorage: z.boolean().optional(),
});

app.post(
  '/api/files/process',
  express.json({ limit: '22mb' }),
  optionalAuth,
  rateLimit(30),
  async (req: AuthedRequest, res) => {
    const parsed = fileProcessSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide a valid file upload payload (max 15 MB).' });
      return;
    }
    try {
      const ownerId = req.user?.uid || 'public-preview';
      const result = await processUploadedFile({
        ...parsed.data,
        ownerId,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'File upload processing failed.',
      });
    }
  },
);

app.get('/api/zip/:archiveId/files', optionalAuth, (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const stored = getStoredArchive(String(req.params.archiveId || ''), ownerId);
  if (!stored) {
    res.status(404).json({ error: 'ZIP archive not found or expired.' });
    return;
  }
  res.json(toArchiveSummary(stored));
});

app.get('/api/zip/:archiveId/file', optionalAuth, (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const filePath = typeof req.query.path === 'string' ? req.query.path : '';
  if (!filePath) {
    res.status(400).json({ error: 'Provide a relative file path.' });
    return;
  }
  const file = readArchiveFile(String(req.params.archiveId || ''), filePath, ownerId);
  if (!file) {
    res.status(404).json({ error: 'File not found in archive.' });
    return;
  }
  res.json(file);
});

app.get('/api/zip/:archiveId/file/download', optionalAuth, (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const filePath = typeof req.query.path === 'string' ? req.query.path : '';
  if (!filePath) {
    res.status(400).json({ error: 'Provide a relative file path.' });
    return;
  }
  const file = getArchiveFileForDownload(String(req.params.archiveId || ''), filePath, ownerId);
  if (!file) {
    res.status(404).json({ error: 'File not found in archive or blocked for security reasons.' });
    return;
  }
  res.setHeader('Content-Type', file.contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${file.filename.replace(/"/g, '')}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.send(file.buffer);
});

app.get('/api/zip/:archiveId/search', optionalAuth, (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const q = typeof req.query.q === 'string' ? req.query.q : '';
  const pathFilter = typeof req.query.path === 'string' ? req.query.path : undefined;
  const maxResults = req.query.limit ? Number(req.query.limit) : undefined;
  if (!q.trim()) {
    res.status(400).json({ error: 'Provide a non-empty search query (q).' });
    return;
  }
  const result = searchArchiveFiles(String(req.params.archiveId || ''), q, ownerId, {
    pathFilter,
    maxResults: Number.isFinite(maxResults) ? maxResults : undefined,
  });
  if (!result) {
    res.status(404).json({ error: 'ZIP archive not found or expired.' });
    return;
  }
  res.json(result);
});

app.post('/api/zip/:archiveId/file', optionalAuth, rateLimit(40), (req: AuthedRequest, res) => {
  const schema = z.object({
    path: z.string().min(1).max(300),
    content: z.string().max(350_000),
    summary: z.string().max(200).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Provide a valid path and file content.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  const result = writeArchiveFile(
    String(req.params.archiveId || ''),
    parsed.data.path,
    parsed.data.content,
    ownerId,
    parsed.data.summary,
  );
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result);
});

app.patch('/api/zip/:archiveId/file', optionalAuth, rateLimit(40), (req: AuthedRequest, res) => {
  const schema = z.object({
    path: z.string().min(1).max(300),
    search: z.string().min(1).max(120_000),
    replace: z.string().max(120_000),
    replaceAll: z.boolean().optional(),
    summary: z.string().max(200).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Provide valid path, search, and replace fields.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  const result = patchArchiveFile(
    String(req.params.archiveId || ''),
    parsed.data.path,
    parsed.data.search,
    parsed.data.replace,
    ownerId,
    { replaceAll: parsed.data.replaceAll, summary: parsed.data.summary },
  );
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result);
});

app.post('/api/zip/:archiveId/rename', optionalAuth, rateLimit(40), (req: AuthedRequest, res) => {
  const schema = z.object({
    from: z.string().min(1).max(300),
    to: z.string().min(1).max(300),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Provide valid from and to file paths.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  const result = renameArchiveFile(
    String(req.params.archiveId || ''),
    parsed.data.from,
    parsed.data.to,
    ownerId,
  );
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result);
});

app.delete('/api/zip/:archiveId/file', optionalAuth, rateLimit(40), (req: AuthedRequest, res) => {
  const filePath = typeof req.query.path === 'string' ? req.query.path : '';
  if (!filePath) {
    res.status(400).json({ error: 'Provide a relative file path to delete.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  const result = deleteArchiveFile(String(req.params.archiveId || ''), filePath, ownerId);
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result);
});

app.get('/api/zip/:archiveId/diff', optionalAuth, (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const diff = getArchiveDiffReport(String(req.params.archiveId || ''), ownerId);
  if (!diff) {
    res.status(404).json({ error: 'ZIP archive not found or expired.' });
    return;
  }
  res.json(diff);
});

app.post('/api/zip/:archiveId/undo', optionalAuth, rateLimit(30), (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const result = undoArchiveChange(String(req.params.archiveId || ''), ownerId);
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result);
});

app.get('/api/zip/:archiveId/export', optionalAuth, rateLimit(20), async (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const filename = typeof req.query.filename === 'string' ? req.query.filename : undefined;
  const includeChangeManifest = req.query.manifest === '1' || req.query.manifest === 'true';
  try {
    const packed = await repackArchiveToZipBuffer(String(req.params.archiveId || ''), ownerId, {
      filename,
      includeChangeManifest,
    });
    if (!packed) {
      res.status(404).json({ error: 'ZIP archive not found or expired.' });
      return;
    }
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${packed.filename.replace(/"/g, '')}"`);
    res.setHeader('X-Archive-Revision', String(packed.revision));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(packed.buffer);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to repack ZIP archive.' });
  }
});

app.delete('/api/zip/:archiveId', optionalAuth, (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const deleted = deleteStoredArchive(String(req.params.archiveId || ''), ownerId);
  res.json({ deleted });
});

// Complete ZIP export (strictly excludes .env, private keys, and secrets)
app.post('/api/export/zip', async (req, res) => {
  const schema = z.object({
    projectName: z.string().min(1).max(120).default('hyper-copilot-export'),
    files: z.array(z.object({ path: z.string().min(1).max(300), content: z.string().max(400_000) })).max(300),
    reportMarkdown: z.string().max(200_000).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid export payload.' });
    return;
  }
  try {
    const zip = new JSZip();
    let skipped = 0;
    for (const f of parsed.data.files) {
      const cleanPath = f.path.replace(/\\/g, '/').replace(/^\/+/, '');
      const segments = cleanPath.split('/').filter(Boolean);
      if (
        !cleanPath ||
        cleanPath.includes('\0') ||
        segments.some((s) => s === '..' || s === '.') ||
        isSecretFilePath(cleanPath)
      ) {
        skipped += 1;
        continue;
      }
      zip.file(segments.join('/'), f.content);
    }
    if (parsed.data.reportMarkdown) {
      zip.file('HYPER_COPILOT_REPORT.md', parsed.data.reportMarkdown);
    }
    zip.file(
      'EXPORT_MANIFEST.json',
      JSON.stringify(
        {
          projectName: parsed.data.projectName,
          exportedAt: new Date().toISOString(),
          filesIncluded: parsed.data.files.length - skipped,
          excludedSensitiveFiles: skipped,
          note: 'Secrets, .env files, private keys, and credentials are excluded automatically.',
        },
        null,
        2,
      ),
    );
    const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const safeName = parsed.data.projectName.replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase() || 'hyper-copilot-export';
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}.zip"`);
    res.send(buffer);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'ZIP export failed.' });
  }
});

// ── 28-Skill Registry (read-only metadata with honest status) ──
app.get('/api/skills', (req, res) => {
  const status = typeof req.query.status === 'string' ? (req.query.status as SkillStatus) : undefined;
  const skills = listSkills(status);
  res.json({ total: skills.length, skills });
});

// ── Mode A: Real Public GitHub Clone, Edit, Diff, Rollback & Secret-Free ZIP Export ──
app.get('/api/git/clones', optionalAuth, (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  res.json({ clones: listClonedReposForOwner(ownerId) });
});

app.post('/api/git/clone', optionalAuth, rateLimit(10), async (req: AuthedRequest, res) => {
  const schema = z.object({
    repoUrl: z.string().min(5).max(300),
    branch: z.string().max(160).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Provide a valid public GitHub repository URL.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  try {
    const rec = await clonePublicGitHubRepo({
      ownerId,
      repoUrl: parsed.data.repoUrl,
      branch: parsed.data.branch,
    });
    res.status(201).json(toPublicCloneSummary(rec));
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Git clone failed.' });
  }
});

app.get('/api/git/:cloneId', optionalAuth, (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const rec = getClonedRepo(String(req.params.cloneId), ownerId);
  if (!rec) {
    res.status(404).json({ error: 'Cloned repository not found or expired.' });
    return;
  }
  res.json(toPublicCloneSummary(rec));
});

app.get('/api/git/:cloneId/file', optionalAuth, async (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const filePath = typeof req.query.path === 'string' ? req.query.path : '';
  const result = await readClonedFile(String(req.params.cloneId), ownerId, filePath);
  if ('error' in result) {
    res.status(404).json({ error: result.error });
    return;
  }
  res.json(result);
});

app.put('/api/git/:cloneId/file', optionalAuth, async (req: AuthedRequest, res) => {
  const schema = z.object({
    path: z.string().min(1).max(300),
    content: z.string().max(500_000),
    summary: z.string().max(200).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid file update payload.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  const result = await writeClonedFile(String(req.params.cloneId), ownerId, parsed.data.path, parsed.data.content, parsed.data.summary);
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result);
});

app.delete('/api/git/:cloneId/file', optionalAuth, async (req: AuthedRequest, res) => {
  const filePath = typeof req.query.path === 'string' ? req.query.path : '';
  const ownerId = req.user?.uid || 'public-preview';
  const result = await deleteClonedFile(String(req.params.cloneId), ownerId, filePath);
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result);
});

app.get('/api/git/:cloneId/diff', optionalAuth, async (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const result = await getClonedRepoGitDiff(String(req.params.cloneId), ownerId);
  if (!result.ok) {
    res.status(404).json({ error: result.error });
    return;
  }
  res.json(result);
});

app.post('/api/git/:cloneId/rollback', optionalAuth, async (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const result = await restoreClonedRepoToOriginal(String(req.params.cloneId), ownerId);
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result);
});

app.get('/api/git/:cloneId/export', optionalAuth, async (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const result = await exportClonedRepoToZip(String(req.params.cloneId), ownerId);
  if (!result.ok) {
    res.status(404).json({ error: result.error });
    return;
  }
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
  res.setHeader('X-Excluded-Secrets', String(result.excludedSecrets.length));
  res.send(result.buffer);
});

app.delete('/api/git/:cloneId', optionalAuth, async (req: AuthedRequest, res) => {
  const ownerId = req.user?.uid || 'public-preview';
  const deleted = await deleteClonedRepo(String(req.params.cloneId), ownerId);
  res.json({ deleted });
});

// ── Deep SEO Intelligence, Schema Validation, Competitor Gap, Strategy & Autonomous Fixes ──
app.post('/api/seo/schema', rateLimit(20), async (req, res) => {
  const schema = z.object({
    url: z.string().min(4).max(500).optional(),
    html: z.string().max(1_500_000).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success || (!parsed.data.html && !parsed.data.url)) {
    res.status(400).json({ error: 'Provide raw html or a public url to validate structured data.' });
    return;
  }
  try {
    let html = parsed.data.html || '';
    const targetUrl = parsed.data.url || 'https://example.local/';
    if (!html && parsed.data.url) {
      const crawled = await crawlWebsite({ url: parsed.data.url, maxPages: 1, maxDepth: 0 });
      const p0 = crawled.pages[0];
      res.json({
        url: crawled.targetUrl,
        detectedTypes: p0?.structuredDataTypes || [],
        count: p0?.structuredDataCount || 0,
        valid: p0?.structuredDataValid || false,
        errors: p0?.structuredDataErrors || [],
        note: 'Fetched live page metadata via SSRF-safe crawler. Pass raw HTML for full Microdata/RDFa property validation.',
      });
      return;
    }
    res.json(validateStructuredDataFromHtml(html, targetUrl));
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Schema validation failed.' });
  }
});

app.post('/api/seo/intelligence', optionalAuth, rateLimit(12), async (req: AuthedRequest, res) => {
  const schema = z.object({
    url: z.string().min(4).max(500),
    competitorUrls: z.array(z.string().min(4).max(500)).max(3).optional(),
    maxPages: z.number().int().min(1).max(10).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Provide a valid target URL (and up to 3 competitor URLs).' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  try {
    const targetCrawl = await crawlWebsite({
      url: parsed.data.url,
      maxPages: parsed.data.maxPages ?? 4,
      maxDepth: 1,
      delayMs: 200,
    });
    const keywords = buildKeywordIntelligence(targetCrawl.pages, targetCrawl.targetUrl);
    const competitors: Array<{ url: string; pages: typeof targetCrawl.pages }> = [];
    for (const cUrl of parsed.data.competitorUrls || []) {
      try {
        const cCrawl = await crawlWebsite({ url: cUrl, maxPages: 3, maxDepth: 1, delayMs: 200 });
        competitors.push({ url: cCrawl.targetUrl, pages: cCrawl.pages });
      } catch {
        // Skip unreachable competitor cleanly without fabricating data
      }
    }
    const competitorGap = competitors.length > 0
      ? compareTargetAgainstCompetitors({ targetUrl: targetCrawl.targetUrl, targetPages: targetCrawl.pages, competitors })
      : undefined;
    const strategy = buildSeoStrategy({ audit: targetCrawl.audit, keywords, competitorGap });
    const snapshot = recordCrawlSnapshot(ownerId, targetCrawl.audit);
    res.json({
      crawl: targetCrawl,
      keywords,
      competitorGap: competitorGap ?? null,
      strategy,
      snapshot,
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'SEO intelligence run failed.' });
  }
});

app.post('/api/seo/implement', optionalAuth, rateLimit(15), async (req: AuthedRequest, res) => {
  const schema = z.object({
    target: z.enum(['clone', 'workspace']),
    targetId: z.string().min(1).max(128),
    canonicalUrl: z.string().min(6).max(500),
    siteName: z.string().min(1).max(120),
    description: z.string().min(5).max(320),
    htmlPath: z.string().max(300).optional(),
    routes: z.array(z.string().max(200)).max(200).optional(),
    createRobotsAndSitemap: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid SEO implementation payload.' });
    return;
  }
  const ownerId = req.user?.uid || 'public-preview';
  try {
    const result = await applyAutonomousSeoFixes({
      ...parsed.data,
      ownerId,
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'SEO implementation failed.' });
  }
});

app.post('/api/reports/export', rateLimit(20), async (req, res) => {
  const schema = z.object({
    url: z.string().min(4).max(500),
    format: z.enum(['markdown', 'json', 'csv']).default('markdown'),
    maxPages: z.number().int().min(1).max(8).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Provide url and format (markdown, json, or csv).' });
    return;
  }
  try {
    const crawl = await crawlWebsite({ url: parsed.data.url, maxPages: parsed.data.maxPages ?? 3, maxDepth: 1 });
    const keywords = buildKeywordIntelligence(crawl.pages, crawl.targetUrl);
    const strategy = buildSeoStrategy({ audit: crawl.audit, keywords });
    const exported = exportAuditReport({ audit: crawl.audit, format: parsed.data.format, strategy });
    res.setHeader('Content-Type', exported.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${exported.filename}"`);
    res.send(exported.content);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Report export failed.' });
  }
});

// ── Specialized Management Agents (Firebase Hosting SEO, Supabase Schema/RLS, Env/Secrets, Monitoring) ──
app.post('/api/firebase/audit', optionalAuth, rateLimit(20), async (req: AuthedRequest, res) => {
  const schema = z.object({
    source: z.enum(['clone', 'workspace', 'zip-archive', 'current-repo']).default('current-repo'),
    targetId: z.string().max(128).optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid Firebase audit request.' });
    return;
  }
  try {
    const report = await auditFirebaseHostingConfig({
      source: parsed.data.source,
      ownerId: req.user?.uid || 'public-preview',
      targetId: parsed.data.targetId,
    });
    res.json(report);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Firebase audit failed.' });
  }
});

app.post('/api/supabase/audit', optionalAuth, rateLimit(20), async (req: AuthedRequest, res) => {
  const schema = z.object({
    source: z.enum(['clone', 'workspace', 'zip-archive', 'current-repo']).default('current-repo'),
    targetId: z.string().max(128).optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid Supabase audit request.' });
    return;
  }
  try {
    const report = await auditSupabaseProjectSource({
      source: parsed.data.source,
      ownerId: req.user?.uid || 'public-preview',
      targetId: parsed.data.targetId,
    });
    res.json(report);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Supabase audit failed.' });
  }
});

app.post('/api/env/audit', optionalAuth, rateLimit(20), async (req: AuthedRequest, res) => {
  const schema = z.object({
    source: z.enum(['clone', 'workspace', 'zip-archive', 'current-repo']).default('current-repo'),
    targetId: z.string().max(128).optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid environment audit request.' });
    return;
  }
  try {
    const report = await auditEnvironmentAndSecrets({
      source: parsed.data.source,
      ownerId: req.user?.uid || 'public-preview',
      targetId: parsed.data.targetId,
    });
    res.json(report);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Environment audit failed.' });
  }
});

app.get('/api/monitoring/status', optionalAuth, (req: AuthedRequest, res) => {
  const url = typeof req.query.url === 'string' ? req.query.url : '';
  const ownerId = req.user?.uid || 'public-preview';
  res.json({
    integrations: getSearchIntegrationsStatus(),
    crawlComparison: url ? compareLatestCrawlSnapshots(ownerId, url) : null,
    internalTasksCount: listProjectWorkItems(ownerId, String(req.query.projectId || 'default')).length,
  });
});

// Mount Vite in dev or serve built dist/ in production
async function startServer() {
  const port = Number(process.env.PORT || PUBLIC_CONFIG.DEFAULT_PORT);
  const isProd = process.env.NODE_ENV === 'production' && fs.existsSync(path.resolve(process.cwd(), 'dist/index.html'));

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`Hyper Copilot server running on http://localhost:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
