import crypto from 'node:crypto';
import { crawlWebsite, diagnoseDomain } from './crawler.ts';
import { inspectGitHubRepoSmart } from './github.ts';
import { runSandboxCommand } from './sandboxRunner.ts';
import { isGeminiConfigured, type GroundedSource, type ModelTier } from './modelRegistry.ts';
import { runMasterAgent, type AgentActivityEvent } from './agentOrchestrator.ts';
import { callSupabaseChat } from './supabaseChat.ts';
import {
  buildArchiveContextForAI,
  getStoredArchive,
  parseAndExecuteArchiveOps,
  type ArchiveDownloadArtifact,
  type ArchiveOpResult,
} from './zipService.ts';
import {
  buildPlatformContextForAI,
  detectsPlatformOpIntent,
  parseAndExecutePlatformOps,
  runDirectPromptCapabilities,
} from './platformOps.ts';
import {
  analyzeTaskIntent,
  buildInitialAcknowledgement,
  detectAchievementFromEvent,
  getSummaryStyleInstruction,
  type AchievementCandidate,
  type ExecutionEventRecord,
  type OrchestrationState,
} from './achievementEngine.ts';
import {
  WEBSITE_BUILD_PHASE_LABELS,
  buildAndPackageStaticWebsite,
  buildStaticWebsitePromptInstructions,
  buildStaticWebsiteRepairPrompt,
  debugAndLintStaticSite,
  detectsWebsiteBuildIntent,
  formatWebsiteBuildSummaryMarkdown,
  parseWebsiteFilesFromAI,
  validateStaticSiteStructure,
  writeWebsiteProjectFiles,
  type WebsiteBuildPhase,
} from './staticWebsiteBuilder.ts';

export type ChatMessageType =
  | 'normal'
  | 'initial_ack'
  | 'achievement'
  | 'error_recovery'
  | 'approval_request'
  | 'final_report';

export interface StreamedMessagePayload {
  id: string;
  role: 'assistant';
  content: string;
  messageType: ChatMessageType;
  taskId: string;
  createdAt: string;
  modelUsed?: string;
  sources?: GroundedSource[];
  events?: AgentActivityEvent[];
  achievementTitle?: string;
  approvalRequired?: {
    action: string;
    reason: string;
    approved?: boolean;
  };
  archiveDownloads?: ArchiveDownloadArtifact[];
  archiveChanges?: ArchiveOpResult[];
  archiveId?: string;
  dynamicActions?: Array<{
    id: string;
    kind: 'download' | 'view_code' | 'open_preview';
    label: string;
    url?: string;
    filename?: string;
    path?: string;
    archiveId?: string;
    buildId?: string;
    variant?: 'primary' | 'secondary';
  }>;
}

export interface StreamEmitter {
  send: (event: string, data: unknown) => void;
  isClosed: () => boolean;
}

export interface DurableTaskRecord {
  id: string;
  ownerId: string;
  projectId: string;
  conversationId: string;
  originalRequest: string;
  status: OrchestrationState;
  checkpoints: Array<{ state: OrchestrationState; label: string; timestamp: string }>;
  events: AgentActivityEvent[];
  achievements: AchievementCandidate[];
  messages: StreamedMessagePayload[];
  error?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  abortController: AbortController;
}

// Durable in-memory task registry (capped to latest 100 tasks to stay lean)
const TASK_STORE = new Map<string, DurableTaskRecord>();
const MAX_STORED_TASKS = 100;

function makeId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(6).toString('hex')}`;
}

function saveTask(task: DurableTaskRecord): void {
  if (TASK_STORE.size >= MAX_STORED_TASKS && !TASK_STORE.has(task.id)) {
    const oldestKey = TASK_STORE.keys().next().value;
    if (oldestKey) TASK_STORE.delete(oldestKey);
  }
  task.updatedAt = new Date().toISOString();
  TASK_STORE.set(task.id, task);
}

export function getAutonomousTask(taskId: string, ownerId: string) {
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
    completedAt: task.completedAt,
  };
}

export function listTasksForMetrics() {
  return Array.from(TASK_STORE.values()).map((t) => ({
    status: t.status,
    createdAt: t.createdAt,
    completedAt: t.completedAt,
    events: t.events.map((e) => ({ status: e.status })),
    achievementsCount: t.achievements.length,
  }));
}

export function cancelAutonomousTask(taskId: string, ownerId: string): boolean {
  const task = TASK_STORE.get(taskId);
  if (!task || task.ownerId !== ownerId) return false;
  if (task.status === 'COMPLETED' || task.status === 'FAILED' || task.status === 'CANCELLED') {
    return false;
  }
  task.abortController.abort();
  task.status = 'CANCELLED';
  task.checkpoints.push({
    state: 'CANCELLED',
    label: 'Cancelled by user',
    timestamp: new Date().toISOString(),
  });
  saveTask(task);
  return true;
}

function checkCancelled(task: DurableTaskRecord, emitter: StreamEmitter): boolean {
  return task.abortController.signal.aborted || emitter.isClosed();
}

function transition(task: DurableTaskRecord, status: OrchestrationState, label: string, emitter: StreamEmitter) {
  task.status = status;
  task.checkpoints.push({ state: status, label, timestamp: new Date().toISOString() });
  saveTask(task);
  emitter.send('task_state', { taskId: task.id, status });
}

function emitMessage(task: DurableTaskRecord, msg: StreamedMessagePayload, emitter: StreamEmitter) {
  if (task.messages.some((m) => m.id === msg.id)) return;
  task.messages.push(msg);
  saveTask(task);
  emitter.send('message', { message: msg });
}

function recordEvent(task: DurableTaskRecord, event: AgentActivityEvent, emitter: StreamEmitter) {
  task.events.push(event);
  saveTask(task);
  emitter.send('internal_event', { event });
}

function emitStatusPhase(emitter: StreamEmitter, phase: WebsiteBuildPhase | 'crawling' | 'analyzing' | 'researching' | 'inspecting' | 'writing', label?: string) {
  const defaultLabel =
    Object.prototype.hasOwnProperty.call(WEBSITE_BUILD_PHASE_LABELS, phase)
      ? WEBSITE_BUILD_PHASE_LABELS[phase as WebsiteBuildPhase]
      : phase;
  emitter.send('status_phase', { phase, label: label || defaultLabel });
}

async function generateAchievementMessage(
  task: DurableTaskRecord,
  candidate: AchievementCandidate,
  userPrompt: string,
  emitter: StreamEmitter,
): Promise<void> {
  if (checkCancelled(task, emitter)) return;
  transition(task, 'PROGRESS_RESPONSE_GENERATION', candidate.title, emitter);

  try {
    const edgeAction = candidate.verificationStatus === 'failed' ? 'explain_error' : 'summarize_achievement';
    const res = await callSupabaseChat({
      action: edgeAction,
      prompt: userPrompt,
      tier: 'fast',
      achievement: {
        category: candidate.category,
        title: candidate.title,
        complexity: candidate.complexity,
        styleInstruction: getSummaryStyleInstruction(candidate.complexity),
        metrics: candidate.metrics,
        evidence: candidate.evidenceSummary,
      },
    });

    if (checkCancelled(task, emitter)) return;
    task.achievements.push(candidate);
    emitMessage(
      task,
      {
        id: makeId('msg'),
        role: 'assistant',
        content: res.reply,
        messageType: candidate.verificationStatus === 'failed' ? 'error_recovery' : 'achievement',
        taskId: task.id,
        createdAt: new Date().toISOString(),
        modelUsed: res.modelUsed,
        achievementTitle: candidate.title,
      },
      emitter,
    );
  } catch (err) {
    // Only emit real factual fallback if Gemini summary generation itself failed temporarily
    if (checkCancelled(task, emitter)) return;
    const metricLine = Object.entries(candidate.metrics)
      .map(([k, v]) => `${k}: ${v}`)
      .join(' · ');
    const detail = err instanceof Error ? err.message : 'Summary service temporarily unavailable.';
    emitMessage(
      task,
      {
        id: makeId('msg'),
        role: 'assistant',
        content: `${candidate.title}.${metricLine ? ` (${metricLine})` : ''}\n\n*Note: Detailed phrasing skipped because ${detail}*`,
        messageType: candidate.verificationStatus === 'failed' ? 'error_recovery' : 'achievement',
        taskId: task.id,
        createdAt: new Date().toISOString(),
        achievementTitle: candidate.title,
      },
      emitter,
    );
  }
}

export async function runAutonomousOrchestration(params: {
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
  ownerId: string;
  isAuthenticated: boolean;
  projectId: string;
  conversationId: string;
  taskId?: string;
  archiveId?: string;
  emitter: StreamEmitter;
}): Promise<void> {
  const taskId = params.taskId || makeId('task');
  const nowIso = new Date().toISOString();
  const task: DurableTaskRecord = {
    id: taskId,
    ownerId: params.ownerId,
    projectId: params.projectId,
    conversationId: params.conversationId,
    originalRequest: params.prompt,
    status: 'REQUEST_RECEIVED',
    checkpoints: [{ state: 'REQUEST_RECEIVED', label: 'Request received', timestamp: nowIso }],
    events: [],
    achievements: [],
    messages: [],
    createdAt: nowIso,
    updatedAt: nowIso,
    abortController: new AbortController(),
  };
  saveTask(task);
  params.emitter.send('task_state', { taskId: task.id, status: 'REQUEST_RECEIVED' });
  // Always emit root "Thinking" status first so user sees what Hyper Copilot is understanding before working logs
  emitStatusPhase(params.emitter, 'thinking', 'Thinking');

  try {
    transition(task, 'REQUEST_ANALYSIS', 'Analyzing task intent', params.emitter);
    const attachedArchive = params.archiveId
      ? getStoredArchive(params.archiveId, params.ownerId)
      : null;
    const archiveExpired = Boolean(params.archiveId && !attachedArchive);
    if (archiveExpired) {
      emitMessage(
        task,
        {
          id: makeId('msg'),
          role: 'assistant',
          content:
            'Your previously uploaded ZIP archive has expired or the server restarted since upload. Please re-attach the `.zip` file so I can read, edit, and repack it directly.',
          messageType: 'error_recovery',
          taskId: task.id,
          createdAt: new Date().toISOString(),
        },
        params.emitter,
      );
      transition(task, 'COMPLETED', 'Archive expired notice sent', params.emitter);
      task.completedAt = new Date().toISOString();
      saveTask(task);
      params.emitter.send('done', { taskId: task.id, status: 'COMPLETED' });
      return;
    }
    const intent = analyzeTaskIntent(params.prompt, {
      projectWebsiteUrl: params.projectContext?.websiteUrl,
      projectRepoUrl: params.projectContext?.repoUrl,
      useSearchGrounding: params.useSearchGrounding,
      useMapsGrounding: params.useMapsGrounding,
      autonomyLevel: params.projectContext?.autonomyLevel,
      hasZipArchive: Boolean(attachedArchive),
    });

    const wantsWebsiteBuild = !attachedArchive && detectsWebsiteBuildIntent(params.prompt);
    const wantsPlatformOps = !wantsWebsiteBuild && detectsPlatformOpIntent(params.prompt);

    // ── Pure Static Multi-File Website Build Path (9-stage animated live status) ──
    if (wantsWebsiteBuild) {
      if (checkCancelled(task, params.emitter)) return;
      emitStatusPhase(params.emitter, 'working', 'Working');
      transition(task, 'EXECUTION', 'Preparing static website build workspace', params.emitter);

      const requestedTier: ModelTier =
        params.tier === 'deep' ? 'deep' : params.tier === 'fast' ? 'fast' : 'general';

      emitStatusPhase(params.emitter, 'crafting', 'Crafting');
      const craftPrompt = buildStaticWebsitePromptInstructions(params.prompt);
      const tCraft = Date.now();
      let aiRes;
      try {
        aiRes = await callSupabaseChat({
          action: 'final_report',
          prompt: craftPrompt,
          history: params.history,
          projectContext: params.projectContext,
          toolContext:
            'Pure static HTML/CSS/vanilla JS multi-file website generation mode. Output strictly ONE ```json:website-files block containing real, complete, error-free static files.',
          tier: requestedTier,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (requestedTier !== 'fast' && /timed out|502|504|429/i.test(msg)) {
          aiRes = await callSupabaseChat({
            action: 'final_report',
            prompt: craftPrompt,
            history: params.history,
            projectContext: params.projectContext,
            toolContext:
              'Pure static HTML/CSS/vanilla JS multi-file website generation mode. Output strictly ONE ```json:website-files block containing real, complete, error-free static files.',
            tier: 'fast',
          });
        } else {
          throw err;
        }
      }
      if (checkCancelled(task, params.emitter)) return;

      recordEvent(
        task,
        {
          id: makeId('evt'),
          timestamp: new Date().toISOString(),
          tool: 'craft_static_website',
          label: 'Crafted static website architecture',
          status: 'completed',
          detail: aiRes.modelUsed || requestedTier,
          durationMs: Date.now() - tCraft,
        },
        params.emitter,
      );

      emitStatusPhase(params.emitter, 'coding', 'Coding');
      let parsedSite = parseWebsiteFilesFromAI(aiRes.reply);
      if (!parsedSite.ok || parsedSite.files.length === 0) {
        // Honest response if AI did not produce a valid multi-file payload
        emitStatusPhase(params.emitter, 'delivering', 'Deliver Results');
        emitMessage(
          task,
          {
            id: makeId('msg'),
            role: 'assistant',
            content:
              `${parsedSite.cleanedReply || aiRes.reply}\n\n*Note: No downloadable static website ZIP or preview was created because the generated output did not include a valid \`json:website-files\` package (${parsedSite.error || 'missing files'}). Ask again with more detail to retry.*`,
            messageType: 'error_recovery',
            taskId: task.id,
            createdAt: new Date().toISOString(),
            modelUsed: aiRes.modelUsed,
            events: task.events.length > 0 ? task.events : undefined,
          },
          params.emitter,
        );
        transition(task, 'COMPLETED', 'Static website build note delivered', params.emitter);
        task.completedAt = new Date().toISOString();
        saveTask(task);
        params.emitter.send('done', { taskId: task.id, status: 'COMPLETED' });
        return;
      }

      const siteTitle = parsedSite.title || 'Static Website';
      let currentFiles = parsedSite.files;
      let writeRes = await writeWebsiteProjectFiles({
        ownerId: params.ownerId,
        projectId: params.projectId,
        files: currentFiles,
        cleanWorkspace: true,
      });
      if (checkCancelled(task, params.emitter)) return;

      recordEvent(
        task,
        {
          id: makeId('evt'),
          timestamp: new Date().toISOString(),
          tool: 'write_website_files',
          label: `Wrote ${writeRes.written.length} static file(s)`,
          status: writeRes.written.length > 0 ? 'completed' : 'failed',
          detail: `${(writeRes.totalBytes / 1024).toFixed(1)} KB${writeRes.rejected.length > 0 ? ` · ${writeRes.rejected.length} rejected` : ''}`,
          durationMs: 1,
        },
        params.emitter,
      );

      // Step 5: Validating structure & links
      emitStatusPhase(params.emitter, 'validating', 'Validating');
      let structure = await validateStaticSiteStructure({
        ownerId: params.ownerId,
        projectId: params.projectId,
      });
      if (checkCancelled(task, params.emitter)) return;

      // Step 6: Checking Code Quality (accessibility, SEO, security rules, static hygiene)
      emitStatusPhase(params.emitter, 'checking_quality', 'Checking Code Quality');
      let lint = await debugAndLintStaticSite({
        ownerId: params.ownerId,
        projectId: params.projectId,
        structure,
      });
      if (checkCancelled(task, params.emitter)) return;

      // Step 7: Check For Errors (attempt ONE genuine AI repair pass if errors exist)
      emitStatusPhase(params.emitter, 'checking_errors', 'Check For Errors');
      let repaired = false;
      if (lint.errorCount > 0 || !structure.hasIndexHtml || structure.brokenReferences.length > 0) {
        try {
          const repairRes = await callSupabaseChat({
            action: 'final_report',
            prompt: buildStaticWebsiteRepairPrompt({
              originalPrompt: params.prompt,
              previousFiles: currentFiles,
              issues: lint.issues,
            }),
            projectContext: params.projectContext,
            toolContext:
              'Fix the reported static validation/lint errors and return the complete corrected site in ONE ```json:website-files block.',
            tier: 'fast',
          });
          if (checkCancelled(task, params.emitter)) return;
          const repairedParsed = parseWebsiteFilesFromAI(repairRes.reply);
          if (repairedParsed.ok && repairedParsed.files.length > 0) {
            const rewrite = await writeWebsiteProjectFiles({
              ownerId: params.ownerId,
              projectId: params.projectId,
              files: repairedParsed.files,
              cleanWorkspace: true,
            });
            if (rewrite.written.length > 0) {
              currentFiles = repairedParsed.files;
              writeRes = rewrite;
              structure = await validateStaticSiteStructure({
                ownerId: params.ownerId,
                projectId: params.projectId,
              });
              lint = await debugAndLintStaticSite({
                ownerId: params.ownerId,
                projectId: params.projectId,
                structure,
              });
              repaired = true;
            }
          }
        } catch {
          // Keep original validation/lint findings honestly if repair pass fails
        }
      }
      if (checkCancelled(task, params.emitter)) return;

      recordEvent(
        task,
        {
          id: makeId('evt'),
          timestamp: new Date().toISOString(),
          tool: 'validate_and_lint_site',
          label: 'Validated structure & code quality',
          status: lint.errorCount === 0 ? 'completed' : 'failed',
          detail: `${lint.errorCount} error(s) · ${lint.warningCount} warning(s) · quality ${lint.qualityScore}/100${repaired ? ' (repaired)' : ''}`,
          durationMs: 1,
        },
        params.emitter,
      );

      // Step 8: Check Preview (real static build + preview asset verification + ZIP check)
      emitStatusPhase(params.emitter, 'checking_preview', 'Check Preview');
      const built = await buildAndPackageStaticWebsite({
        ownerId: params.ownerId,
        projectId: params.projectId,
        title: siteTitle,
      });
      // Carry forward the write results from step 4/7
      built.writtenFiles = writeRes.written;
      built.rejectedFiles = writeRes.rejected;
      if (checkCancelled(task, params.emitter)) return;

      recordEvent(
        task,
        {
          id: makeId('evt'),
          timestamp: new Date().toISOString(),
          tool: 'build_static_preview',
          label: built.previewVerified ? 'Verified live static preview & ZIP' : 'Static preview build check',
          status: built.previewVerified ? 'completed' : 'failed',
          detail: built.build
            ? `${built.build.outputs.length} output(s) · preview ${built.previewByteSize} B`
            : 'Build failed',
          durationMs: built.build?.durationMs || 0,
        },
        params.emitter,
      );

      // Step 9: Deliver Results (summary + live preview button + ZIP download button + code viewers)
      emitStatusPhase(params.emitter, 'delivering', 'Deliver Results');
      const slug = siteTitle
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) || 'static-website';

      const dynamicActions: NonNullable<StreamedMessagePayload['dynamicActions']> = [];
      if (built.build?.previewUrl && built.previewVerified) {
        dynamicActions.push({
          id: makeId('act'),
          kind: 'open_preview',
          label: 'Open Live Preview',
          url: built.build.previewUrl,
          buildId: built.build.buildId,
          variant: 'primary',
        });
      }
      if (built.build?.downloadUrl) {
        dynamicActions.push({
          id: makeId('act'),
          kind: 'download',
          label: 'Download Website ZIP',
          url: built.build.downloadUrl,
          filename: `${slug}.zip`,
          buildId: built.build.buildId,
          variant: 'primary',
        });
      }

      const keyPaths: string[] = [];
      const pickFirst = (re: RegExp) => writeRes.written.find((f) => re.test(f.path))?.path;
      for (const candidate of [
        pickFirst(/^index\.html$/i),
        pickFirst(/\.css$/i),
        pickFirst(/\.m?js$/i),
        pickFirst(/\.json$/i) || pickFirst(/\.sh$/i) || pickFirst(/\.md$/i),
      ]) {
        if (candidate && !keyPaths.includes(candidate)) keyPaths.push(candidate);
      }
      for (const filePath of keyPaths.slice(0, 4)) {
        dynamicActions.push({
          id: makeId('act'),
          kind: 'view_code',
          label: `View ${filePath}`,
          path: filePath,
          variant: 'secondary',
        });
      }

      const finalMarkdown = formatWebsiteBuildSummaryMarkdown({
        title: siteTitle,
        aiIntro: parsedSite.cleanedReply || parsedSite.summary || '',
        result: built,
        repaired,
      });

      emitMessage(
        task,
        {
          id: makeId('msg'),
          role: 'assistant',
          content: finalMarkdown,
          messageType: 'final_report',
          taskId: task.id,
          createdAt: new Date().toISOString(),
          modelUsed: aiRes.modelUsed,
          events: task.events.length > 0 ? task.events : undefined,
          dynamicActions: dynamicActions.length > 0 ? dynamicActions : undefined,
        },
        params.emitter,
      );

      transition(task, 'COMPLETED', 'Static website build delivered', params.emitter);
      task.completedAt = new Date().toISOString();
      saveTask(task);
      params.emitter.send('done', { taskId: task.id, status: 'COMPLETED' });
      return;
    }

    // ── Simple Question Path: zero artificial progress messages! ──
    if (!intent.isMultiStage && !wantsPlatformOps) {
      emitStatusPhase(params.emitter, 'writing', 'Writing');
      transition(task, 'EXECUTION', 'Generating conversational reply', params.emitter);
      if (isGeminiConfigured()) {
        const res = await runMasterAgent({
          prompt: params.prompt,
          history: params.history,
          projectContext: params.projectContext,
          tier: params.tier || 'general',
          useSearchGrounding: params.useSearchGrounding,
          useMapsGrounding: params.useMapsGrounding,
          location: params.location,
          ownerId: params.ownerId,
          projectId: params.projectId,
          archiveId: attachedArchive?.id,
        });
        if (checkCancelled(task, params.emitter)) return;
        for (const e of res.events) recordEvent(task, e, params.emitter);
        emitMessage(
          task,
          {
            id: makeId('msg'),
            role: 'assistant',
            content: res.reply,
            messageType: 'normal',
            taskId: task.id,
            createdAt: new Date().toISOString(),
            modelUsed: res.modelUsed,
            sources: res.sources,
            events: res.events.length ? res.events : undefined,
          },
          params.emitter,
        );
      } else {
        const zipToolCtx = attachedArchive
          ? buildArchiveContextForAI(attachedArchive, params.prompt).context
          : undefined;
        const res = await callSupabaseChat({
          action: 'chat',
          prompt: params.prompt,
          history: params.history,
          projectContext: params.projectContext,
          toolContext: zipToolCtx,
          tier: params.tier || 'general',
          useSearchGrounding: params.useSearchGrounding,
          useMapsGrounding: params.useMapsGrounding,
          location: params.location,
        });
        if (checkCancelled(task, params.emitter)) return;
        emitMessage(
          task,
          {
            id: makeId('msg'),
            role: 'assistant',
            content: res.reply,
            messageType: 'normal',
            taskId: task.id,
            createdAt: new Date().toISOString(),
            modelUsed: res.modelUsed,
            sources: res.sources,
          },
          params.emitter,
        );
      }
      transition(task, 'COMPLETED', 'Task completed', params.emitter);
      task.completedAt = new Date().toISOString();
      saveTask(task);
      params.emitter.send('done', { taskId: task.id, status: 'COMPLETED' });
      return;
    }

    // ── Multi-Stage Autonomous Task Path ──
    transition(task, 'TASK_INITIALIZATION', `Selected ${intent.selectedAgents.length} agents`, params.emitter);
    emitMessage(
      task,
      {
        id: makeId('msg'),
        role: 'assistant',
        content: buildInitialAcknowledgement(intent),
        messageType: 'initial_ack',
        taskId: task.id,
        createdAt: new Date().toISOString(),
      },
      params.emitter,
    );

    const emittedKeys = new Set<string>();
    const evidenceSections: string[] = [];
    const collectedSources: GroundedSource[] = [];

    // 1. Domain DNS / TLS / Headers Diagnostics
    if (intent.requiresDomainDiagnosis && intent.extractedWebsiteUrl && !checkCancelled(task, params.emitter)) {
      transition(task, 'EXECUTION', 'Running domain diagnostics', params.emitter);
      const t0 = Date.now();
      try {
        const diag = await diagnoseDomain(intent.extractedWebsiteUrl);
        const durationMs = Date.now() - t0;
        const evtId = makeId('evt');
        recordEvent(
          task,
          {
            id: evtId,
            timestamp: new Date().toISOString(),
            tool: 'diagnose_domain',
            label: `Domain diagnostics: ${diag.domain}`,
            status: 'completed',
            detail: `HTTP ${diag.statusCode ?? 'err'} · A:${diag.dnsRecords.a.length} MX:${diag.dnsRecords.mx.length} · TLS ${diag.tlsInfo?.authorized ? 'valid' : 'unverified'}`,
            durationMs,
          },
          params.emitter,
        );
        params.emitter.send('artifact', { kind: 'domainDiagnostics', data: diag });
        evidenceSections.push(`Domain Diagnostics (${diag.domain}):\n${JSON.stringify(diag).slice(0, 7500)}`);

        const ach = detectAchievementFromEvent(
          {
            id: evtId,
            taskId: task.id,
            eventType: 'domain_diagnosed',
            actor: 'Website Discovery Agent',
            status: 'completed',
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
              sitemapUrl: diag.sitemapUrl,
            },
            durationMs,
            createdAt: new Date().toISOString(),
          },
          emittedKeys,
        );
        if (ach) {
          transition(task, 'ACHIEVEMENT_DETECTED', ach.title, params.emitter);
          await generateAchievementMessage(task, ach, params.prompt, params.emitter);
        }
      } catch (err) {
        const durationMs = Date.now() - t0;
        const message = err instanceof Error ? err.message : 'Domain diagnostics failed.';
        const evtId = makeId('evt');
        recordEvent(
          task,
          {
            id: evtId,
            timestamp: new Date().toISOString(),
            tool: 'diagnose_domain',
            label: `Domain diagnostics failed`,
            status: 'failed',
            detail: message,
            durationMs,
          },
          params.emitter,
        );
        evidenceSections.push(`Domain Diagnostics Failed (${intent.extractedWebsiteUrl}): ${message}`);
        const failAch = detectAchievementFromEvent(
          {
            id: evtId,
            taskId: task.id,
            eventType: 'tool_failed',
            actor: 'Website Discovery Agent',
            status: 'failed',
            evidence: { tool: 'domain diagnostics', error: message },
            durationMs,
            createdAt: new Date().toISOString(),
          },
          emittedKeys,
        );
        if (failAch) {
          await generateAchievementMessage(task, failAch, params.prompt, params.emitter);
        }
      }
    }

    // 2. Website Crawl & Technical SEO Audit (with bounded self-recovery on timeout/transient failure)
    if (intent.requiresWebsiteCrawl && intent.extractedWebsiteUrl && !checkCancelled(task, params.emitter)) {
      transition(task, 'CONTINUED_EXECUTION', 'Crawling website for SEO audit', params.emitter);
      const t0 = Date.now();
      let crawlData: Awaited<ReturnType<typeof crawlWebsite>> | null = null;
      let recoveredFromFailure = false;
      let crawlErrorMsg = '';

      try {
        crawlData = await crawlWebsite({
          url: intent.extractedWebsiteUrl,
          maxPages: 5,
          maxDepth: 2,
          delayMs: 200,
          respectRobots: true,
        });
      } catch (firstErr) {
        crawlErrorMsg = firstErr instanceof Error ? firstErr.message : 'Website crawl failed.';
        if (/timeout|timed out|abort|reset|503|502|ECONNRESET/i.test(crawlErrorMsg)) {
          transition(task, 'ERROR_RECOVERY', 'Retrying crawl with reduced scope', params.emitter);
          try {
            crawlData = await crawlWebsite({
              url: intent.extractedWebsiteUrl,
              maxPages: 2,
              maxDepth: 0,
              delayMs: 150,
              respectRobots: true,
            });
            recoveredFromFailure = true;
          } catch (retryErr) {
            crawlErrorMsg = retryErr instanceof Error ? retryErr.message : crawlErrorMsg;
          }
        }
      }

      const durationMs = Date.now() - t0;
      const evtId = makeId('evt');

      if (crawlData) {
        recordEvent(
          task,
          {
            id: evtId,
            timestamp: new Date().toISOString(),
            tool: 'crawl_website',
            label: `Crawled ${crawlData.targetUrl}`,
            status: 'completed',
            detail: `${crawlData.pages.length} page(s) · Health ${crawlData.audit.scores.overall}/100 · ${crawlData.audit.issues.length} issue(s)${recoveredFromFailure ? ' (recovered)' : ''}`,
            durationMs,
          },
          params.emitter,
        );
        params.emitter.send('artifact', { kind: 'crawlSummary', data: crawlData });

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
            affectedUrl: i.affectedUrl,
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
            responseTimeMs: p.responseTimeMs,
          })),
          recoveredFromFailure,
        };
        evidenceSections.push(`Website Crawl & SEO Audit:\n${JSON.stringify(compactCrawl).slice(0, 9500)}`);

        const ach = detectAchievementFromEvent(
          {
            id: evtId,
            taskId: task.id,
            eventType: 'crawl_completed',
            actor: 'Website Crawler Agent',
            status: recoveredFromFailure ? 'recovered' : 'completed',
            evidence: compactCrawl,
            durationMs,
            createdAt: new Date().toISOString(),
          },
          emittedKeys,
        );
        if (ach) {
          transition(task, 'ACHIEVEMENT_DETECTED', ach.title, params.emitter);
          await generateAchievementMessage(task, ach, params.prompt, params.emitter);
        }
      } else {
        recordEvent(
          task,
          {
            id: evtId,
            timestamp: new Date().toISOString(),
            tool: 'crawl_website',
            label: 'Website crawl failed',
            status: 'failed',
            detail: crawlErrorMsg,
            durationMs,
          },
          params.emitter,
        );
        evidenceSections.push(`Website Crawl Failed (${intent.extractedWebsiteUrl}): ${crawlErrorMsg}`);
        const failAch = detectAchievementFromEvent(
          {
            id: evtId,
            taskId: task.id,
            eventType: 'tool_failed',
            actor: 'Website Crawler Agent',
            status: 'failed',
            evidence: { tool: 'website crawl', error: crawlErrorMsg },
            durationMs,
            createdAt: new Date().toISOString(),
          },
          emittedKeys,
        );
        if (failAch) {
          await generateAchievementMessage(task, failAch, params.prompt, params.emitter);
        }
      }
    }

    // 3. Public GitHub Repository Inspection
    if (intent.requiresRepoInspection && intent.extractedGitHubUrl && !checkCancelled(task, params.emitter)) {
      transition(task, 'CONTINUED_EXECUTION', 'Inspecting repository structure', params.emitter);
      const t0 = Date.now();
      try {
        const repoData = await inspectGitHubRepoSmart(intent.extractedGitHubUrl);
        const durationMs = Date.now() - t0;
        const evtId = makeId('evt');
        recordEvent(
          task,
          {
            id: evtId,
            timestamp: new Date().toISOString(),
            tool: 'inspect_github_repo',
            label: `Inspected ${repoData.owner}/${repoData.repo}`,
            status: 'completed',
            detail: `${repoData.detectedFramework} · ${repoData.files.length} files indexed`,
            durationMs,
          },
          params.emitter,
        );
        params.emitter.send('artifact', { kind: 'repoInspection', data: repoData });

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
          topFiles: repoData.files.slice(0, 60).map((f) => f.path),
        };
        evidenceSections.push(`GitHub Repository Inspection:\n${JSON.stringify(compactRepo).slice(0, 8500)}`);

        const ach = detectAchievementFromEvent(
          {
            id: evtId,
            taskId: task.id,
            eventType: 'repo_inspected',
            actor: 'Codebase Intelligence Agent',
            status: 'completed',
            evidence: compactRepo,
            durationMs,
            createdAt: new Date().toISOString(),
          },
          emittedKeys,
        );
        if (ach) {
          transition(task, 'ACHIEVEMENT_DETECTED', ach.title, params.emitter);
          await generateAchievementMessage(task, ach, params.prompt, params.emitter);
        }
      } catch (err) {
        const durationMs = Date.now() - t0;
        const message = err instanceof Error ? err.message : 'GitHub inspection failed.';
        const evtId = makeId('evt');
        recordEvent(
          task,
          {
            id: evtId,
            timestamp: new Date().toISOString(),
            tool: 'inspect_github_repo',
            label: 'GitHub inspection failed',
            status: 'failed',
            detail: message,
            durationMs,
          },
          params.emitter,
        );
        evidenceSections.push(`GitHub Inspection Failed (${intent.extractedGitHubUrl}): ${message}`);
        const failAch = detectAchievementFromEvent(
          {
            id: evtId,
            taskId: task.id,
            eventType: 'tool_failed',
            actor: 'Codebase Intelligence Agent',
            status: 'failed',
            evidence: { tool: 'GitHub repository inspection', error: message },
            durationMs,
            createdAt: new Date().toISOString(),
          },
          emittedKeys,
        );
        if (failAch) {
          await generateAchievementMessage(task, failAch, params.prompt, params.emitter);
        }
      }
    }

    // 3b. Uploaded ZIP Archive Deep File Reading, Analysis & Debugging
    if (attachedArchive && !checkCancelled(task, params.emitter)) {
      transition(task, 'CONTINUED_EXECUTION', `Reading extracted archive ${attachedArchive.name}`, params.emitter);
      const t0 = Date.now();
      const zipCtx = buildArchiveContextForAI(attachedArchive, params.prompt);
      const durationMs = Date.now() - t0;
      const evtId = makeId('evt');
      recordEvent(
        task,
        {
          id: evtId,
          timestamp: new Date().toISOString(),
          tool: 'read_zip_archive',
          label: `Read ${attachedArchive.name}`,
          status: 'completed',
          detail: `${zipCtx.filesReadCount}/${attachedArchive.extractedCount} files read · ${attachedArchive.analysis.framework} · ${attachedArchive.analysis.issues.length} static finding(s)`,
          durationMs,
        },
        params.emitter,
      );
      evidenceSections.push(zipCtx.context);

      const ach = detectAchievementFromEvent(
        {
          id: evtId,
          taskId: task.id,
          eventType: 'repo_inspected',
          actor: 'Codebase Intelligence Agent',
          status: 'completed',
          evidence: {
            repo: attachedArchive.name,
            framework: attachedArchive.analysis.framework,
            fileCount: zipCtx.filesReadCount,
            totalExtractedFiles: attachedArchive.extractedCount,
            totalLines: attachedArchive.analysis.totalLines,
            healthScore: `${attachedArchive.analysis.healthScore}/100`,
            securityFindingsCount: attachedArchive.analysis.issues.filter((i) => i.category === 'security').length,
            seoFindingsCount: attachedArchive.analysis.issues.filter((i) => i.category === 'seo').length,
            totalFindingsCount: attachedArchive.analysis.issues.length,
            excludedSecretsCount: attachedArchive.excludedSecrets.length,
          },
          durationMs,
          createdAt: new Date().toISOString(),
        },
        emittedKeys,
      );
      if (ach) {
        transition(task, 'ACHIEVEMENT_DETECTED', ach.title, params.emitter);
        await generateAchievementMessage(task, ach, params.prompt, params.emitter);
      }
    }

    // 4. Safe Sandbox Command Verification (only when authenticated)
    if (intent.requiresSandboxCheck && intent.sandboxCommand && !checkCancelled(task, params.emitter)) {
      if (!params.isAuthenticated) {
        evidenceSections.push('Sandbox Verification: Skipped because sandbox terminal commands require sign-in.');
      } else {
        transition(task, 'CONTINUED_EXECUTION', `Running sandbox check: ${intent.sandboxCommand}`, params.emitter);
        const t0 = Date.now();
        try {
          const execRes = await runSandboxCommand({
            ownerId: params.ownerId,
            projectId: params.projectId,
            command: intent.sandboxCommand,
          });
          const durationMs = Date.now() - t0;
          const evtId = makeId('evt');
          recordEvent(
            task,
            {
              id: evtId,
              timestamp: new Date().toISOString(),
              tool: 'run_sandbox_command',
              label: `Sandbox: ${intent.sandboxCommand}`,
              status: execRes.exitCode === 0 ? 'completed' : 'failed',
              detail: `Exit ${execRes.exitCode ?? 'null'} · ${durationMs}ms`,
              durationMs,
            },
            params.emitter,
          );
          evidenceSections.push(
            `Sandbox Command (${intent.sandboxCommand}): exitCode=${execRes.exitCode}, stdout=${execRes.stdout.slice(0, 1200)}, stderr=${execRes.stderr.slice(0, 600)}`,
          );
          const ach = detectAchievementFromEvent(
            {
              id: evtId,
              taskId: task.id,
              eventType: execRes.exitCode === 0 ? 'sandbox_executed' : 'tool_failed',
              actor: 'Terminal Execution Agent',
              status: execRes.exitCode === 0 ? 'completed' : 'failed',
              evidence:
                execRes.exitCode === 0
                  ? { command: intent.sandboxCommand, exitCode: 0, outputPreview: execRes.stdout.slice(0, 400) }
                  : { tool: `sandbox (${intent.sandboxCommand})`, error: execRes.stderr.slice(0, 400) || `Exited with code ${execRes.exitCode}` },
              durationMs,
              createdAt: new Date().toISOString(),
            },
            emittedKeys,
          );
          if (ach) {
            await generateAchievementMessage(task, ach, params.prompt, params.emitter);
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Sandbox command failed.';
          evidenceSections.push(`Sandbox Command Failed: ${message}`);
        }
      }
    }

    // 5. Web / Maps Research Phase (only when explicitly requested)
    if (intent.requiresResearch && !checkCancelled(task, params.emitter)) {
      transition(task, 'CONTINUED_EXECUTION', 'Running research analysis', params.emitter);
      const t0 = Date.now();
      try {
        const res = await callSupabaseChat({
          action: 'chat',
          prompt: params.prompt,
          projectContext: params.projectContext,
          tier: params.tier || 'general',
          useSearchGrounding: params.useSearchGrounding || !params.useMapsGrounding,
          useMapsGrounding: params.useMapsGrounding,
          location: params.location,
        });
        const durationMs = Date.now() - t0;
        if (res.sources.length > 0) collectedSources.push(...res.sources);
        const evtId = makeId('evt');
        recordEvent(
          task,
          {
            id: evtId,
            timestamp: new Date().toISOString(),
            tool: 'web_research',
            label: res.sources.length > 0 ? `Research (${res.sources.length} sources)` : 'Research analysis',
            status: 'completed',
            detail: res.fallbackNote ? 'Completed without live Search grounding quota' : `${res.sources.length} verified source(s)`,
            durationMs,
          },
          params.emitter,
        );
        evidenceSections.push(`Research Output (${res.modelUsed}):\n${res.reply.slice(0, 6000)}`);
        const ach = detectAchievementFromEvent(
          {
            id: evtId,
            taskId: task.id,
            eventType: 'research_completed',
            actor: 'Web Research Agent',
            status: res.fallbackNote ? 'recovered' : 'completed',
            evidence: {
              query: params.prompt.slice(0, 120),
              sourceCount: res.sources.length,
              fallbackNote: res.fallbackNote || null,
            },
            durationMs,
            createdAt: new Date().toISOString(),
          },
          emittedKeys,
        );
        if (ach) {
          transition(task, 'ACHIEVEMENT_DETECTED', ach.title, params.emitter);
          await generateAchievementMessage(task, ach, params.prompt, params.emitter);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Research phase failed.';
        evidenceSections.push(`Research Failed: ${message}`);
      }
    }

    // 6. Safety Approval Gate for Deployment / Destructive Actions
    if (intent.requestsDeploymentOrDestructiveAction && !checkCancelled(task, params.emitter)) {
      transition(task, 'APPROVAL_REQUIRED', 'Awaiting confirmation for deployment or destructive action', params.emitter);
      emitMessage(
        task,
        {
          id: makeId('msg'),
          role: 'assistant',
          content:
            'I completed the safe inspection work above without running any production deployment or destructive change. Before I proceed further, please confirm that you want to authorize deployment/destructive operations and ensure the target provider credentials are configured.',
          messageType: 'approval_request',
          taskId: task.id,
          createdAt: new Date().toISOString(),
          approvalRequired: {
            action: 'Production deployment or destructive operation',
            reason: 'Requires explicit human confirmation and configured provider authorization.',
            approved: false,
          },
        },
        params.emitter,
      );
      evidenceSections.push(
        'Safety Gate: Deployment or destructive action was paused pending explicit human confirmation. No production deployment was performed.',
      );
    }

    // 6.5 Real Chat-First Platform Operations (workspace CRUD, line-range patch, lint, static build/preview, terminal, secrets, backend/API/PAT)
    let platformDirectActions: NonNullable<StreamedMessagePayload['dynamicActions']> = [];
    const platformChangeRows: ArchiveOpResult[] = [];
    if (wantsPlatformOps && !checkCancelled(task, params.emitter)) {
      const direct = await runDirectPromptCapabilities({
        ownerId: params.ownerId,
        projectId: params.projectId,
        prompt: params.prompt,
        archiveId: attachedArchive?.id,
      });
      for (const evt of direct.executedEvents) {
        recordEvent(
          task,
          { id: makeId('evt'), timestamp: new Date().toISOString(), ...evt },
          params.emitter,
        );
      }
      if (direct.evidenceLines.length > 0) {
        evidenceSections.push(direct.evidenceLines.join('\n\n'));
      }
      for (const r of direct.results) {
        platformChangeRows.push({ op: r.op, ok: r.ok, message: `${r.label} — ${r.detail}`, linesAdded: r.linesAdded, linesRemoved: r.linesRemoved });
      }
      platformDirectActions.push(...direct.dynamicActions);

      const platformCtx = await buildPlatformContextForAI({
        ownerId: params.ownerId,
        projectId: params.projectId,
        userPrompt: params.prompt,
        archiveId: attachedArchive?.id,
      });
      evidenceSections.push(platformCtx);
    }

    // 7. Final Comprehensive Report
    if (checkCancelled(task, params.emitter)) return;
    transition(task, 'FINALIZATION', 'Generating final report', params.emitter);

    const finalPrompt = attachedArchive
      ? `${params.prompt}\n\nInstructions for the attached ZIP archive (${attachedArchive.name}, archiveId: ${attachedArchive.id}): Base every finding strictly on the extracted files and static analysis provided in tool context. If this is a codebase or source project, summarize the architecture, stack, entry points, and key modules clearly. If the user asks to debug, review, audit, or fix issues, identify exact root causes with file paths/line numbers. If the user asks to edit, modify, create, patch, rename, delete, undo, repack into a ZIP, or give downloadable individual files, emit a single valid \`\`\`json:archive-ops block so the backend executes the changes directly and attaches verified download links. Never invent files or claim you read files listed as omitted.`
      : wantsPlatformOps
        ? `${params.prompt}\n\nInstructions: This is a pure Chat-First platform with NO manual management UI. Answer truthfully using ONLY the real backend evidence provided in tool context. Never fabricate exit codes, build logs, preview URLs, HTTP statuses, or secret saves. If the user asked to perform a backend/workspace/file/line-patch/lint/build/terminal/secret/API/Supabase action that has not already executed above, emit a single valid \`\`\`json:platform-ops block.`
        : params.prompt;

    const requestedFinalTier: ModelTier = params.tier === 'deep' ? 'deep' : params.tier === 'fast' ? 'fast' : 'general';
    let finalRes;
    try {
      finalRes = await callSupabaseChat({
        action: 'final_report',
        prompt: finalPrompt,
        history: params.history,
        projectContext: params.projectContext,
        toolContext: evidenceSections.join('\n\n') || 'No external tool evidence was returned.',
        tier: requestedFinalTier,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (requestedFinalTier !== 'fast' && /timed out|502|504|429/i.test(msg)) {
        finalRes = await callSupabaseChat({
          action: 'final_report',
          prompt: finalPrompt,
          history: params.history,
          projectContext: params.projectContext,
          toolContext: evidenceSections.join('\n\n') || 'No external tool evidence was returned.',
          tier: 'fast',
        });
      } else {
        throw err;
      }
    }

    if (checkCancelled(task, params.emitter)) return;

    let finalContent = finalRes.reply;
    let archiveDownloads: ArchiveDownloadArtifact[] | undefined;
    let archiveChanges: ArchiveOpResult[] | undefined;

    if (attachedArchive) {
      const opsResult = await parseAndExecuteArchiveOps(
        attachedArchive.id,
        params.ownerId,
        finalRes.reply,
      );
      finalContent = opsResult.cleanedReply;
      if (opsResult.appliedChanges.length > 0) {
        archiveChanges = opsResult.appliedChanges;
        const okCount = opsResult.appliedChanges.filter((c) => c.ok).length;
        const failCount = opsResult.appliedChanges.length - okCount;
        recordEvent(
          task,
          {
            id: makeId('evt'),
            timestamp: new Date().toISOString(),
            tool: 'modify_zip_archive',
            label: `Updated ${attachedArchive.name}`,
            status: failCount > 0 && okCount === 0 ? 'failed' : 'completed',
            detail: `${okCount} succeeded${failCount > 0 ? ` · ${failCount} skipped` : ''}`,
            durationMs: 1,
          },
          params.emitter,
        );
      }
      if (opsResult.downloads.length > 0) {
        archiveDownloads = opsResult.downloads;
      }
      if (opsResult.updatedSummary) {
        params.emitter.send('artifact', {
          kind: 'archiveUpdated',
          data: opsResult.updatedSummary,
        });
      }
    }

    const dedupedSources = Array.from(
      new Map([...collectedSources, ...finalRes.sources].map((s) => [s.url, s])).values(),
    );

    const dynamicActions: NonNullable<StreamedMessagePayload['dynamicActions']> = [...platformDirectActions];
    if (attachedArchive && archiveDownloads && archiveDownloads.length > 0) {
      for (const dl of archiveDownloads.slice(0, 6)) {
        if (dl.kind === 'file' && dl.path) {
          dynamicActions.push({
            id: makeId('act'),
            kind: 'view_code',
            label: `View ${dl.filename}`,
            path: dl.path,
            archiveId: attachedArchive.id,
            variant: 'secondary',
          });
        }
      }
    }

    if (wantsPlatformOps) {
      const pOps = await parseAndExecutePlatformOps({
        ownerId: params.ownerId,
        projectId: params.projectId,
        rawReply: finalContent,
      });
      finalContent = pOps.cleanedReply;
      for (const r of pOps.results) {
        platformChangeRows.push({
          op: r.op,
          ok: r.ok,
          message: `${r.label} — ${r.detail}`,
          linesAdded: r.linesAdded,
          linesRemoved: r.linesRemoved,
        });
      }
      if (pOps.dynamicActions.length > 0) {
        dynamicActions.push(...pOps.dynamicActions);
      }
    }

    const mergedChanges = [...(archiveChanges || []), ...platformChangeRows];

    emitMessage(
      task,
      {
        id: makeId('msg'),
        role: 'assistant',
        content: finalContent,
        messageType: 'final_report',
        taskId: task.id,
        createdAt: new Date().toISOString(),
        modelUsed: finalRes.modelUsed,
        sources: dedupedSources,
        events: task.events.length > 0 ? task.events : undefined,
        archiveDownloads,
        archiveChanges: mergedChanges.length > 0 ? mergedChanges : undefined,
        archiveId: attachedArchive?.id,
        dynamicActions: dynamicActions.length > 0 ? dynamicActions : undefined,
      },
      params.emitter,
    );

    transition(task, 'COMPLETED', 'Task completed', params.emitter);
    task.completedAt = new Date().toISOString();
    saveTask(task);
    params.emitter.send('done', { taskId: task.id, status: 'COMPLETED' });
  } catch (err) {
    if (task.abortController.signal.aborted) {
      task.status = 'CANCELLED';
      saveTask(task);
      return;
    }
    const message = err instanceof Error ? err.message : 'Autonomous task execution failed.';
    task.status = 'FAILED';
    task.error = message;
    task.checkpoints.push({ state: 'FAILED', label: message, timestamp: new Date().toISOString() });
    saveTask(task);
    params.emitter.send('error', { taskId: task.id, message });
    params.emitter.send('done', { taskId: task.id, status: 'FAILED' });
  }
}
