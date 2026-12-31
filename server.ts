import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { z } from 'zod';
import { createServer as createViteServer } from 'vite';
import { requireAuth, optionalAuth, type AuthedRequest } from './server/auth.ts';
import { crawlWebsite, diagnoseDomain } from './server/crawler.ts';
import { fetchPublicGitHubFile, inspectPublicGitHubRepo } from './server/github.ts';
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
  runAutonomousOrchestration,
} from './server/autonomousOrchestrator.ts';
import {
  cancelSandboxExecution,
  getPythonBridgeScript,
  runSandboxCommand,
  syncFilesToWorkspace,
} from './server/sandboxRunner.ts';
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
import { PUBLIC_CONFIG } from './supabase/config/index.ts';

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

// Sandboxed real terminal execution (authenticated, allowlisted, stripped env)
app.post('/api/terminal/run', requireAuth, rateLimit(30), async (req: AuthedRequest, res) => {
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
  try {
    const result = await runSandboxCommand({
      ownerId: req.user!.uid,
      projectId: parsed.data.projectId,
      command: parsed.data.command,
      executionId: parsed.data.executionId,
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Execution failed.' });
  }
});

app.post('/api/terminal/cancel', requireAuth, (req: AuthedRequest, res) => {
  const schema = z.object({
    executionId: z.string().min(1).max(64),
    projectId: z.string().min(1).max(128).default('default'),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid cancellation request.' });
    return;
  }
  const cancelled = cancelSandboxExecution(parsed.data.executionId, req.user!.uid, parsed.data.projectId);
  res.json({ cancelled });
});

app.get('/api/terminal/python-bridge', (_req, res) => {
  res.setHeader('Content-Type', 'text/x-python; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="crawl_agent_bridge.py"');
  res.send(getPythonBridgeScript());
});

// Sync project files to isolated sandbox workspace (authenticated)
app.post('/api/workspace/sync', requireAuth, async (req: AuthedRequest, res) => {
  const schema = z.object({
    projectId: z.string().min(1).max(128),
    files: z.array(z.object({ path: z.string().min(1).max(300), content: z.string().max(300_000) })).max(100),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid workspace sync payload.' });
    return;
  }
  try {
    const safeFiles = parsed.data.files.filter((f) => !isSecretFilePath(f.path));
    await syncFilesToWorkspace(req.user!.uid, parsed.data.projectId, safeFiles);
    res.json({ synced: safeFiles.length, skippedSecrets: parsed.data.files.length - safeFiles.length });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Workspace sync failed.' });
  }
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
