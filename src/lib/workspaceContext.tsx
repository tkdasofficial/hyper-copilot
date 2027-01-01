import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { makeId } from './utils';
import type {
  ActiveZipMeta,
  AgentActivityEvent,
  AuditSummary,
  ChatMessage,
  Conversation,
  CrawlResult,
  DomainDiagnostics,
  JobRecord,
  ModelTier,
  MonitoringSnapshot,
  NavModule,
  Project,
  RepoMetadata,
  ResearchSnapshot,
  SecretMetadata,
  SeoIssue,
  ServerHealth,
  TerminalLogEntry,
  WorkspaceFile,
} from '../types';

export interface WorkspaceUser {
  uid: string;
  email?: string | null;
  displayName?: string | null;
  photoURL?: string | null;
}

interface WorkspaceContextValue {
  authReady: boolean;
  user: WorkspaceUser | null;
  authError: string | null;
  signInWithGoogle: () => Promise<void>;
  signOutUser: () => Promise<void>;
  refreshAuthSession: () => Promise<boolean>;

  theme: 'dark' | 'light';
  toggleTheme: () => void;

  activeModule: NavModule;
  setActiveModule: (mod: NavModule) => void;

  serverHealth: ServerHealth | null;
  defaultModelTier: ModelTier;
  setDefaultModelTier: (tier: ModelTier) => void;

  projects: Project[];
  activeProject: Project;
  setActiveProjectId: (id: string) => void;
  createProject: (input: { name: string; websiteUrl: string; description?: string; autonomyLevel?: number; repoUrl?: string }) => Promise<Project>;
  updateProject: (id: string, patch: Partial<Project>) => Promise<void>;
  deleteProject: (id: string) => Promise<void>;

  // Live project state
  crawlResult: CrawlResult | null;
  audit: AuditSummary | null;
  domainDiagnostics: DomainDiagnostics | null;
  isCrawling: boolean;
  isDiagnosing: boolean;
  crawlError: string | null;
  runCrawl: (url?: string, opts?: { maxPages?: number; maxDepth?: number; delayMs?: number }) => Promise<CrawlResult | null>;
  runDomainCheck: (url?: string) => Promise<DomainDiagnostics | null>;
  updateIssueStatus: (issueId: string, status: SeoIssue['status']) => Promise<void>;

  // Conversations
  conversations: Conversation[];
  activeConversation: Conversation | null;
  setActiveConversationId: (id: string) => void;
  newConversation: () => Conversation;
  renameConversation: (id: string, title: string) => Promise<void>;
  deleteConversation: (id: string) => Promise<void>;
  prefillPrompt: string;
  setPrefillPrompt: (prompt: string) => void;
  isAgentRunning: boolean;
  stopAgent: () => void;
  sendAgentMessage: (opts: {
    prompt: string;
    tier?: ModelTier;
    useSearchGrounding?: boolean;
    useMapsGrounding?: boolean;
    attachment?: { name: string; content: string };
    attachmentName?: string;
    attachmentSubtitle?: string;
    archiveId?: string;
    archiveMeta?: ActiveZipMeta;
    onConversationReady?: (conversationId: string) => void;
    onPhaseChange?: (phase: string) => void;
  }) => Promise<void>;
  setConversationArchive: (conversationId: string, archiveMeta: ActiveZipMeta | null) => void;

  // Jobs & Events
  jobs: JobRecord[];
  agentEvents: AgentActivityEvent[];
  monitoringSnapshots: MonitoringSnapshot[];
  researchHistory: ResearchSnapshot[];
  addResearchSnapshot: (snap: ResearchSnapshot) => Promise<void>;

  // Codebase & Editor
  repoMetadata: RepoMetadata | null;
  setRepoMetadata: (meta: RepoMetadata | null) => void;
  workspaceFiles: WorkspaceFile[];
  setWorkspaceFiles: React.Dispatch<React.SetStateAction<WorkspaceFile[]>>;
  updateWorkspaceFile: (filePath: string, newContent: string) => void;
  restoreWorkspaceFile: (filePath: string) => void;

  // Terminal
  terminalLogs: TerminalLogEntry[];
  addTerminalLog: (log: TerminalLogEntry) => Promise<void>;

  // Secrets metadata (never plaintext!)
  secrets: SecretMetadata[];
  refreshSecrets: () => Promise<void>;
  saveSecretMeta: (meta: { name: string; integration: string; maskedPreview: string; ciphertext: string; iv: string; authTag: string }) => Promise<void>;
  toggleSecretEnabled: (id: string, enabled: boolean) => Promise<void>;
  deleteSecret: (id: string) => Promise<void>;
}

const STORAGE_KEYS = {
  theme: 'ca_theme',
  projects: 'hc_projects_v1',
  conversations: 'hc_conversations_v1',
} as const;

const DEFAULT_PROJECT: Project = {
  id: 'workspace_default',
  ownerId: 'local',
  name: 'Primary Website',
  websiteUrl: '',
  description: 'Default local workspace — attach a ZIP archive, enter any public website URL, or start chatting.',
  autonomyLevel: 2,
  crawlMaxPages: 6,
  crawlMaxDepth: 2,
  crawlDelayMs: 250,
};

function readLocalJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeLocalJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore storage quota errors
  }
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

export const WorkspaceProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<WorkspaceUser | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);

  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.theme);
      return saved === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });

  const [activeModule, setActiveModule] = useState<NavModule>('agent');
  const [prefillPrompt, setPrefillPrompt] = useState<string>('');
  const [serverHealth, setServerHealth] = useState<ServerHealth | null>(null);
  const [defaultModelTier, setDefaultModelTier] = useState<ModelTier>('general');

  const [projects, setProjects] = useState<Project[]>(() => {
    const saved = readLocalJson<Project[]>(STORAGE_KEYS.projects, []);
    return Array.isArray(saved) && saved.length > 0 ? saved : [DEFAULT_PROJECT];
  });
  const [activeProjectId, setActiveProjectId] = useState<string>(() => {
    const saved = readLocalJson<Project[]>(STORAGE_KEYS.projects, []);
    return Array.isArray(saved) && saved.length > 0 ? saved[0].id : DEFAULT_PROJECT.id;
  });

  const [crawlResult, setCrawlResult] = useState<CrawlResult | null>(null);
  const [audit, setAudit] = useState<AuditSummary | null>(null);
  const [domainDiagnostics, setDomainDiagnostics] = useState<DomainDiagnostics | null>(null);
  const [isCrawling, setIsCrawling] = useState(false);
  const [isDiagnosing, setIsDiagnosing] = useState(false);
  const [crawlError, setCrawlError] = useState<string | null>(null);

  const [conversations, setConversations] = useState<Conversation[]>(() => {
    const saved = readLocalJson<Conversation[]>(STORAGE_KEYS.conversations, []);
    return Array.isArray(saved) ? saved : [];
  });
  const [activeConversationId, setActiveConversationId] = useState<string>(() => {
    const saved = readLocalJson<Conversation[]>(STORAGE_KEYS.conversations, []);
    return Array.isArray(saved) && saved.length > 0 ? saved[0].id : '';
  });
  const [isAgentRunning, setIsAgentRunning] = useState(false);
  const agentAbortRef = useRef<AbortController | null>(null);
  const activeTaskIdRef = useRef<string | null>(null);

  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [agentEvents, setAgentEvents] = useState<AgentActivityEvent[]>([]);
  const [monitoringSnapshots, setMonitoringSnapshots] = useState<MonitoringSnapshot[]>([]);
  const [researchHistory, setResearchHistory] = useState<ResearchSnapshot[]>([]);

  const [repoMetadata, setRepoMetadata] = useState<RepoMetadata | null>(null);
  const [workspaceFiles, setWorkspaceFiles] = useState<WorkspaceFile[]>([]);
  const [terminalLogs, setTerminalLogs] = useState<TerminalLogEntry[]>([]);
  const [secrets, setSecrets] = useState<SecretMetadata[]>([]);

  const activeProject = projects.find((p) => p.id === activeProjectId) || projects[0] || DEFAULT_PROJECT;
  const activeConversation = conversations.find((c) => c.id === activeConversationId) || conversations[0] || null;

  // Apply theme class to document root
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#0b0c0e' : '#ffffff');
    const favicon = document.getElementById('dynamic-favicon') as HTMLLinkElement | null;
    if (favicon) {
      favicon.type = 'image/svg+xml';
      favicon.href = theme === 'dark' ? '/icon-dark.svg' : '/icon-light.svg';
    }
    try {
      localStorage.setItem(STORAGE_KEYS.theme, theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  // Persist local workspace projects and conversations
  useEffect(() => {
    writeLocalJson(STORAGE_KEYS.projects, projects.slice(0, 20));
  }, [projects]);

  useEffect(() => {
    const compact = conversations.slice(0, 30).map((c) => ({
      ...c,
      messages: c.messages.slice(-40).map((m) => ({
        ...m,
        content: m.content.slice(0, 12000),
      })),
    }));
    writeLocalJson(STORAGE_KEYS.conversations, compact);
  }, [conversations]);

  const toggleTheme = useCallback(() => {
    setTheme((t) => (t === 'dark' ? 'light' : 'dark'));
  }, []);

  const refreshAuthSession = useCallback(async (): Promise<boolean> => {
    try {
      const resp = await fetch('/api/auth/status', { credentials: 'include' });
      if (!resp.ok) {
        setUser(null);
        return false;
      }
      const data = (await resp.json()) as {
        connected?: boolean;
        user?: WorkspaceUser | null;
      };
      if (data.connected && data.user) {
        setUser(data.user);
        setAuthError(null);
        return true;
      }
      setUser(null);
      return false;
    } catch {
      return false;
    } finally {
      setAuthReady(true);
    }
  }, []);

  // Boot check: server health & auth session
  useEffect(() => {
    fetch('/api/health')
      .then((r) => r.json())
      .then((data) => setServerHealth(data))
      .catch(() => setServerHealth(null));
    void refreshAuthSession();
  }, [refreshAuthSession]);

  const signInWithGoogle = useCallback(async () => {
    window.history.pushState({}, '', '/auth');
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, []);

  const signOutUser = useCallback(async () => {
    setAuthError(null);
    try {
      await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' });
    } catch {
      // clear local state regardless
    }
    setUser(null);
  }, []);

  const createProject = useCallback(
    async (input: { name: string; websiteUrl: string; description?: string; autonomyLevel?: number; repoUrl?: string }) => {
      const id = makeId('proj');
      const nowIso = new Date().toISOString();
      const proj: Project = {
        id,
        ownerId: 'local',
        name: input.name.trim(),
        websiteUrl: input.websiteUrl.trim(),
        description: input.description?.trim() || '',
        autonomyLevel: input.autonomyLevel ?? 2,
        repoUrl: input.repoUrl?.trim() || '',
        crawlMaxPages: 6,
        crawlMaxDepth: 2,
        crawlDelayMs: 250,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      setProjects((prev) => [proj, ...prev]);
      setActiveProjectId(id);
      return proj;
    },
    [],
  );

  const updateProject = useCallback(async (id: string, patch: Partial<Project>) => {
    setProjects((prev) =>
      prev.map((p) => (p.id === id ? { ...p, ...patch, updatedAt: new Date().toISOString() } : p)),
    );
  }, []);

  const deleteProject = useCallback(
    async (id: string) => {
      setProjects((prev) => {
        const next = prev.filter((p) => p.id !== id);
        if (next.length === 0) return [DEFAULT_PROJECT];
        if (activeProjectId === id) setActiveProjectId(next[0].id);
        return next;
      });
    },
    [activeProjectId],
  );

  const recordJob = useCallback(async (job: JobRecord) => {
    setJobs((prev) => [job, ...prev.filter((j) => j.id !== job.id)].slice(0, 40));
  }, []);

  const runDomainCheck = useCallback(
    async (url?: string) => {
      const target = (url ?? activeProject.websiteUrl).trim();
      if (!target) {
        setCrawlError('Enter a public website URL first.');
        return null;
      }
      setIsDiagnosing(true);
      setCrawlError(null);
      try {
        const res = await fetch('/api/domain/diagnose', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: target }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Domain diagnostics failed.');
        setDomainDiagnostics(data);
        return data as DomainDiagnostics;
      } catch (err) {
        setCrawlError(err instanceof Error ? err.message : 'Domain diagnostics failed.');
        return null;
      } finally {
        setIsDiagnosing(false);
      }
    },
    [activeProject.websiteUrl],
  );

  const runCrawl = useCallback(
    async (url?: string, opts?: { maxPages?: number; maxDepth?: number; delayMs?: number }) => {
      const target = (url ?? activeProject.websiteUrl).trim();
      if (!target) {
        setCrawlError('Enter a public website URL to crawl and audit.');
        return null;
      }
      setIsCrawling(true);
      setCrawlError(null);
      const jobId = makeId('job');
      const nowIso = new Date().toISOString();
      await recordJob({
        id: jobId,
        type: 'crawl',
        title: `Crawl & SEO Audit: ${target}`,
        status: 'running',
        progress: 20,
        currentStep: 'Fetching robots.txt, sitemap.xml, and public HTML pages',
        logs: [`[${nowIso}] Started crawl for ${target}`],
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      try {
        const res = await fetch('/api/crawl', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: target,
            maxPages: opts?.maxPages ?? activeProject.crawlMaxPages,
            maxDepth: opts?.maxDepth ?? activeProject.crawlMaxDepth,
            delayMs: opts?.delayMs ?? activeProject.crawlDelayMs,
            respectRobots: true,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Crawl failed.');
        const crawl = data as CrawlResult;
        setCrawlResult(crawl);
        setAudit(crawl.audit);

        await updateProject(activeProject.id, {
          websiteUrl: crawl.targetUrl,
          lastHealthScore: crawl.audit.scores.overall,
          lastCrawlAt: crawl.finishedAt,
        });

        const snap: MonitoringSnapshot = {
          id: makeId('snap'),
          recordedAt: crawl.finishedAt,
          overall: crawl.audit.scores.overall,
          technical: crawl.audit.scores.technical,
          onPage: crawl.audit.scores.onPage,
          content: crawl.audit.scores.content,
          image: crawl.audit.scores.image,
          security: crawl.audit.scores.security,
          indexability: crawl.audit.scores.indexability,
          pagesAnalyzed: crawl.audit.pagesAnalyzed,
          issueCount: crawl.audit.issues.length,
        };
        setMonitoringSnapshots((prev) => [...prev, snap].slice(-30));

        const doneIso = new Date().toISOString();
        await recordJob({
          id: jobId,
          type: 'crawl',
          title: `Crawl & SEO Audit: ${crawl.targetUrl}`,
          status: 'completed',
          progress: 100,
          currentStep: `Completed (${crawl.pages.length} ${crawl.pages.length === 1 ? 'page' : 'pages'}, score ${crawl.audit.scores.overall}/100)`,
          logs: [
            `[${nowIso}] Started crawl for ${target}`,
            `[${doneIso}] Crawled ${crawl.pages.length} ${crawl.pages.length === 1 ? 'page' : 'pages'}, found ${crawl.audit.issues.length} ${crawl.audit.issues.length === 1 ? 'issue' : 'issues'}`,
          ],
          createdAt: nowIso,
          updatedAt: doneIso,
        });

        const evt: AgentActivityEvent = {
          id: makeId('evt'),
          timestamp: doneIso,
          tool: 'crawl_website',
          label: `Crawled ${crawl.targetUrl}`,
          status: 'completed',
          detail: `${crawl.pages.length} pages · Health ${crawl.audit.scores.overall}/100 · ${crawl.audit.issues.length} issues`,
          durationMs: new Date(crawl.finishedAt).getTime() - new Date(crawl.startedAt).getTime(),
        };
        setAgentEvents((prev) => [evt, ...prev].slice(0, 50));

        return crawl;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Website crawl failed.';
        setCrawlError(msg);
        await recordJob({
          id: jobId,
          type: 'crawl',
          title: `Crawl & SEO Audit: ${target}`,
          status: 'failed',
          progress: 100,
          currentStep: 'Crawl failed',
          logs: [`[${nowIso}] Error: ${msg}`],
          error: msg,
          createdAt: nowIso,
          updatedAt: new Date().toISOString(),
        });
        return null;
      } finally {
        setIsCrawling(false);
      }
    },
    [activeProject, recordJob, updateProject],
  );

  const updateIssueStatus = useCallback(async (issueId: string, status: SeoIssue['status']) => {
    setAudit((prev) =>
      prev
        ? {
            ...prev,
            issues: prev.issues.map((i) => (i.id === issueId ? { ...i, status } : i)),
          }
        : prev,
    );
  }, []);

  const newConversation = useCallback(() => {
    const conv: Conversation = {
      id: makeId('conv'),
      title: 'New chat',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      messages: [],
    };
    setConversations((prev) => [conv, ...prev]);
    setActiveConversationId(conv.id);
    return conv;
  }, []);

  const renameConversation = useCallback(async (id: string, title: string) => {
    const clean = title.trim().slice(0, 80);
    if (!clean) return;
    const nowIso = new Date().toISOString();
    setConversations((prev) =>
      prev.map((c) => (c.id === id ? { ...c, title: clean, updatedAt: nowIso } : c)),
    );
  }, []);

  const deleteConversation = useCallback(
    async (id: string) => {
      setConversations((prev) => {
        const next = prev.filter((c) => c.id !== id);
        if (activeConversation?.id === id) {
          setActiveConversationId(next[0]?.id || '');
        }
        return next;
      });
    },
    [activeConversation?.id],
  );

  const stopAgent = useCallback(() => {
    const taskId = activeTaskIdRef.current;
    if (taskId) {
      fetch('/api/agent/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId }),
      }).catch(() => {});
      activeTaskIdRef.current = null;
    }
    if (agentAbortRef.current) {
      agentAbortRef.current.abort();
      agentAbortRef.current = null;
    }
    setIsAgentRunning(false);
  }, []);

  const setConversationArchive = useCallback(
    (conversationId: string, archiveMeta: ActiveZipMeta | null) => {
      setConversations((prev) =>
        prev.map((c) =>
          c.id === conversationId
            ? { ...c, archiveMeta, updatedAt: new Date().toISOString() }
            : c,
        ),
      );
    },
    [],
  );

  const sendAgentMessage = useCallback(
    async (opts: {
      prompt: string;
      tier?: ModelTier;
      useSearchGrounding?: boolean;
      useMapsGrounding?: boolean;
      attachment?: { name: string; content: string };
      attachmentName?: string;
      attachmentSubtitle?: string;
      archiveId?: string;
      archiveMeta?: ActiveZipMeta;
      onConversationReady?: (conversationId: string) => void;
      onPhaseChange?: (phase: string) => void;
    }) => {
      let targetConv = activeConversation;
      if (!targetConv) {
        targetConv = newConversation();
      }
      const resolvedAttachmentName = opts.attachmentName || opts.attachment?.name;
      const userMsg: ChatMessage = {
        id: makeId('msg'),
        role: 'user',
        content: opts.prompt,
        createdAt: new Date().toISOString(),
        attachmentName: resolvedAttachmentName,
        attachmentSubtitle: opts.attachmentSubtitle,
      };
      const updatedTitle =
        targetConv.messages.length === 0
          ? opts.prompt.slice(0, 46)
          : targetConv.title;

      const convId = targetConv.id;
      const nextArchiveMeta =
        opts.archiveMeta !== undefined ? opts.archiveMeta : targetConv.archiveMeta;
      const effectiveArchiveId = opts.archiveId || nextArchiveMeta?.archiveId;
      opts.onConversationReady?.(convId);
      const priorMessages = targetConv.messages;
      let workingMessages: ChatMessage[] = [...priorMessages, userMsg];
      const seenMessageIds = new Set(workingMessages.map((m) => m.id));

      setConversations((prev) =>
        prev.map((c) =>
          c.id === convId
            ? {
                ...c,
                title: updatedTitle,
                messages: workingMessages,
                archiveMeta: nextArchiveMeta,
                updatedAt: new Date().toISOString(),
              }
            : c,
        ),
      );

      setIsAgentRunning(true);
      const controller = new AbortController();
      agentAbortRef.current = controller;
      activeTaskIdRef.current = null;

      const appendAssistantMessage = (msg: ChatMessage) => {
        if (seenMessageIds.has(msg.id)) return;
        seenMessageIds.add(msg.id);
        workingMessages = [...workingMessages, msg];
        const snapshot = workingMessages;
        setConversations((prev) =>
          prev.map((c) =>
            c.id === convId
              ? { ...c, title: updatedTitle, messages: snapshot, updatedAt: new Date().toISOString() }
              : c,
          ),
        );
      };

      try {
        const attachBudget = Math.max(500, 7600 - opts.prompt.length);
        const promptWithAttachment = opts.attachment
          ? `${opts.prompt}\n\nAttached file (${opts.attachment.name}):\n\`\`\`\n${opts.attachment.content.slice(0, attachBudget)}\n\`\`\``
          : opts.prompt;

        const res = await fetch('/api/agent/stream', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            prompt: promptWithAttachment,
            projectId: activeProject.id,
            conversationId: convId,
            tier: opts.tier || defaultModelTier,
            useSearchGrounding: opts.useSearchGrounding,
            useMapsGrounding: opts.useMapsGrounding,
            archiveId: effectiveArchiveId,
            history: priorMessages.slice(-8).map((m) => ({ role: m.role, content: m.content })),
            projectContext: {
              name: activeProject.name,
              websiteUrl: activeProject.websiteUrl,
              repoUrl: activeProject.repoUrl,
              autonomyLevel: activeProject.autonomyLevel,
              lastHealthScore: activeProject.lastHealthScore ?? null,
            },
          }),
        });

        if (!res.ok) {
          let errText = 'Agent request failed.';
          try {
            const errJson = await res.json();
            if (errJson?.error) errText = String(errJson.error);
          } catch {
            // keep default message
          }
          throw new Error(errText);
        }

        if (!res.body) {
          throw new Error('Streaming response body unavailable.');
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let receivedAnyMessage = false;

        const processBlock = (block: string) => {
          const lines = block.split('\n');
          let eventName = 'message';
          const dataLines: string[] = [];
          for (const line of lines) {
            if (line.startsWith('event:')) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trim());
            }
          }
          if (dataLines.length === 0) return;
          let payload: Record<string, unknown>;
          try {
            payload = JSON.parse(dataLines.join('\n'));
          } catch {
            return;
          }

          if (eventName === 'task_state') {
            if (typeof payload.taskId === 'string') {
              activeTaskIdRef.current = payload.taskId;
            }
          } else if (eventName === 'status_phase' && typeof payload.phase === 'string') {
            opts.onPhaseChange?.(payload.phase);
          } else if (eventName === 'message' && payload.message && typeof payload.message === 'object') {
            const msg = payload.message as ChatMessage;
            receivedAnyMessage = true;
            appendAssistantMessage(msg);
          } else if (eventName === 'artifact') {
            if (payload.kind === 'crawlSummary' && payload.data) {
              const cSum = payload.data as CrawlResult;
              setCrawlResult(cSum);
              setAudit(cSum.audit);
            } else if (payload.kind === 'domainDiagnostics' && payload.data) {
              setDomainDiagnostics(payload.data as DomainDiagnostics);
            } else if (payload.kind === 'archiveUpdated' && payload.data) {
              const d = payload.data as Record<string, unknown>;
              const updatedMeta: ActiveZipMeta = {
                archiveId: String(d.archiveId || ''),
                name: String(d.name || 'archive.zip'),
                extractedCount: Number(d.extractedCount || 0),
                binaryCount: Number(d.binaryCount || 0),
                revision: Number(d.revision || 1),
                changeCount: Number(d.changeCount || 0),
                canUndo: Boolean(d.canUndo),
                framework: String(d.framework || 'Archive'),
                isCodebase: Boolean(d.isCodebase),
                healthScore: Number(d.healthScore ?? 100),
                issueCount: Array.isArray(d.topIssues) ? d.topIssues.length : 0,
                excludedSecretsCount: Array.isArray(d.excludedSecrets) ? d.excludedSecrets.length : 0,
              };
              setConversations((prev) =>
                prev.map((c) =>
                  c.id === convId
                    ? { ...c, archiveMeta: updatedMeta, updatedAt: new Date().toISOString() }
                    : c,
                ),
              );
            }
          } else if (eventName === 'internal_event' && payload.event) {
            const evt = payload.event as AgentActivityEvent;
            setAgentEvents((prev) => [evt, ...prev].slice(0, 50));
          } else if (eventName === 'error') {
            const message = typeof payload.message === 'string' ? payload.message : 'Agent request failed.';
            receivedAnyMessage = true;
            appendAssistantMessage({
              id: makeId('msg'),
              role: 'assistant',
              content: `**Error:** ${message}`,
              messageType: 'error_recovery',
              createdAt: new Date().toISOString(),
            });
          }
        };

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const parts = buffer.split('\n\n');
          buffer = parts.pop() || '';
          for (const part of parts) {
            if (part.trim()) processBlock(part);
          }
        }
        if (buffer.trim()) {
          processBlock(buffer);
        }

        if (!receivedAnyMessage) {
          throw new Error('The server closed the stream before returning a response.');
        }
      } catch (err) {
        if ((err as Error).name === 'AbortError') {
          appendAssistantMessage({
            id: makeId('msg'),
            role: 'assistant',
            content: '*Task cancelled by user.*',
            messageType: 'normal',
            createdAt: new Date().toISOString(),
          });
        } else {
          appendAssistantMessage({
            id: makeId('msg'),
            role: 'assistant',
            content: `**Error:** ${err instanceof Error ? err.message : 'Agent request failed.'}`,
            messageType: 'error_recovery',
            createdAt: new Date().toISOString(),
          });
        }
      } finally {
        activeTaskIdRef.current = null;
        setIsAgentRunning(false);
        agentAbortRef.current = null;
      }
    },
    [activeConversation, activeProject, defaultModelTier, newConversation],
  );

  const addResearchSnapshot = useCallback(async (snap: ResearchSnapshot) => {
    setResearchHistory((prev) => [snap, ...prev].slice(0, 40));
  }, []);

  const updateWorkspaceFile = useCallback((filePath: string, newContent: string) => {
    setWorkspaceFiles((prev) =>
      prev.map((f) =>
        f.path === filePath
          ? { ...f, content: newContent, modified: newContent !== f.originalContent }
          : f,
      ),
    );
  }, []);

  const restoreWorkspaceFile = useCallback((filePath: string) => {
    setWorkspaceFiles((prev) =>
      prev.map((f) =>
        f.path === filePath ? { ...f, content: f.originalContent, modified: false } : f,
      ),
    );
  }, []);

  const addTerminalLog = useCallback(async (log: TerminalLogEntry) => {
    setTerminalLogs((prev) => [log, ...prev].slice(0, 50));
  }, []);

  const refreshSecrets = useCallback(async () => {
    // Cloud vault removed alongside Firebase
  }, []);

  const saveSecretMeta = useCallback(
    async (_meta: {
      name: string;
      integration: string;
      maskedPreview: string;
      ciphertext: string;
      iv: string;
      authTag: string;
    }) => {
      throw new Error('Cloud credential storage is not configured in this local workspace.');
    },
    [],
  );

  const toggleSecretEnabled = useCallback(async (id: string, enabled: boolean) => {
    setSecrets((prev) => prev.map((s) => (s.id === id ? { ...s, enabled } : s)));
  }, []);

  const deleteSecret = useCallback(async (id: string) => {
    setSecrets((prev) => prev.filter((s) => s.id !== id));
  }, []);

  return (
    <WorkspaceContext.Provider
      value={{
        authReady,
        user,
        authError,
        signInWithGoogle,
        signOutUser,
        refreshAuthSession,
        theme,
        toggleTheme,
        activeModule,
        setActiveModule,
        serverHealth,
        defaultModelTier,
        setDefaultModelTier,
        projects,
        activeProject,
        setActiveProjectId,
        createProject,
        updateProject,
        deleteProject,
        crawlResult,
        audit,
        domainDiagnostics,
        isCrawling,
        isDiagnosing,
        crawlError,
        runCrawl,
        runDomainCheck,
        updateIssueStatus,
        conversations,
        activeConversation,
        setActiveConversationId,
        newConversation,
        renameConversation,
        deleteConversation,
        prefillPrompt,
        setPrefillPrompt,
        isAgentRunning,
        stopAgent,
        sendAgentMessage,
        setConversationArchive,
        jobs,
        agentEvents,
        monitoringSnapshots,
        researchHistory,
        addResearchSnapshot,
        repoMetadata,
        setRepoMetadata,
        workspaceFiles,
        setWorkspaceFiles,
        updateWorkspaceFile,
        restoreWorkspaceFile,
        terminalLogs,
        addTerminalLog,
        secrets,
        refreshSecrets,
        saveSecretMeta,
        toggleSecretEnabled,
        deleteSecret,
      }}
    >
      {children}
    </WorkspaceContext.Provider>
  );
};

export function useWorkspace() {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) throw new Error('useWorkspace must be used within WorkspaceProvider');
  return ctx;
}
