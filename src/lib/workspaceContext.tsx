import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import {
  auth,
  db,
  getAuthToken,
  googleProvider,
  handleFirestoreError,
  OperationType,
  testConnection,
} from './firebase';
import { makeId } from './utils';
import type {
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

interface WorkspaceContextValue {
  authReady: boolean;
  user: User | null;
  authError: string | null;
  signInWithGoogle: () => Promise<void>;
  signOutUser: () => Promise<void>;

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
  }) => Promise<void>;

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

const DEFAULT_PROJECT: Project = {
  id: 'workspace_default',
  ownerId: 'local',
  name: 'Primary Website',
  websiteUrl: '',
  description: 'Default workspace — enter any public website URL or import a GitHub repository to begin.',
  autonomyLevel: 2,
  crawlMaxPages: 6,
  crawlMaxDepth: 2,
  crawlDelayMs: 250,
};

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

export const WorkspaceProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);

  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      const saved = localStorage.getItem('ca_theme');
      return saved === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });

  const [activeModule, setActiveModule] = useState<NavModule>('agent');
  const [prefillPrompt, setPrefillPrompt] = useState<string>('');
  const [serverHealth, setServerHealth] = useState<ServerHealth | null>(null);
  const [defaultModelTier, setDefaultModelTier] = useState<ModelTier>('general');

  const [projects, setProjects] = useState<Project[]>([DEFAULT_PROJECT]);
  const [activeProjectId, setActiveProjectId] = useState<string>(DEFAULT_PROJECT.id);

  const [crawlResult, setCrawlResult] = useState<CrawlResult | null>(null);
  const [audit, setAudit] = useState<AuditSummary | null>(null);
  const [domainDiagnostics, setDomainDiagnostics] = useState<DomainDiagnostics | null>(null);
  const [isCrawling, setIsCrawling] = useState(false);
  const [isDiagnosing, setIsDiagnosing] = useState(false);
  const [crawlError, setCrawlError] = useState<string | null>(null);

  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string>('');
  const [isAgentRunning, setIsAgentRunning] = useState(false);
  const agentAbortRef = useRef<AbortController | null>(null);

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
      localStorage.setItem('ca_theme', theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme((t) => (t === 'dark' ? 'light' : 'dark'));
  }, []);

  // Boot checks: Firestore connectivity test + server health
  useEffect(() => {
    testConnection();
    fetch('/api/health')
      .then((r) => r.json())
      .then((data) => setServerHealth(data))
      .catch(() => setServerHealth(null));
  }, []);

  // Load user's projects from Firestore
  const loadUserProjects = useCallback(async (u: User) => {
    try {
      const q = query(
        collection(db, 'projects'),
        where('ownerId', '==', u.uid),
        limit(50),
      );
      const snap = await getDocs(q);
      const list: Project[] = [];
      snap.forEach((d) => {
        const raw = d.data();
        list.push({
          id: d.id,
          ownerId: raw.ownerId,
          name: raw.name,
          websiteUrl: raw.websiteUrl || '',
          description: raw.description || '',
          autonomyLevel: Number(raw.autonomyLevel || 2),
          repoUrl: raw.repoUrl || '',
          lastHealthScore: typeof raw.lastHealthScore === 'number' ? raw.lastHealthScore : undefined,
          lastCrawlAt: raw.lastCrawlAt || undefined,
          crawlMaxPages: Number(raw.crawlMaxPages || 6),
          crawlMaxDepth: Number(raw.crawlMaxDepth || 2),
          crawlDelayMs: Number(raw.crawlDelayMs || 250),
        });
      });

      if (list.length === 0) {
        // Create initial project doc for signed-in user
        const initialId = makeId('proj');
        const initialDoc = {
          ownerId: u.uid,
          name: 'My First Website',
          websiteUrl: '',
          description: 'Starter workspace for SEO audits, research, and codebase engineering.',
          autonomyLevel: 2,
          crawlMaxPages: 6,
          crawlMaxDepth: 2,
          crawlDelayMs: 250,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        };
        await setDoc(doc(db, 'projects', initialId), initialDoc);
        const created: Project = {
          id: initialId,
          ownerId: u.uid,
          name: initialDoc.name,
          websiteUrl: '',
          description: initialDoc.description,
          autonomyLevel: 2,
          crawlMaxPages: 6,
          crawlMaxDepth: 2,
          crawlDelayMs: 250,
        };
        setProjects([created]);
        setActiveProjectId(created.id);
      } else {
        setProjects(list);
        setActiveProjectId(list[0].id);
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'projects');
    }
  }, []);

  // Auth listener
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (u) => {
      setUser(u);
      setAuthReady(true);
      if (u) {
        try {
          await setDoc(
            doc(db, 'users', u.uid),
            {
              uid: u.uid,
              email: u.email || 'user@example.com',
              displayName: u.displayName || 'Hyper Copilot User',
              photoURL: u.photoURL || '',
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            },
            { merge: true },
          );
        } catch {
          // Ignore immutable field mismatch on existing user doc
        }
        try {
          await loadUserProjects(u);
        } catch (err) {
          console.error('Could not load user projects:', err);
        }
      } else {
        setProjects([DEFAULT_PROJECT]);
        setActiveProjectId(DEFAULT_PROJECT.id);
      }
    });
    return unsub;
  }, [loadUserProjects]);

  // Persist helper for project subcollections (no-op when unauthenticated preview)
  const writeProjectRecord = useCallback(
    async (subCol: string, docId: string, title: string, status: string, data: Record<string, unknown>) => {
      if (!user || activeProject.ownerId !== user.uid) return;
      const safeData = JSON.parse(JSON.stringify(data));
      const pathStr = `projects/${activeProject.id}/${subCol}/${docId}`;
      try {
        await setDoc(doc(db, 'projects', activeProject.id, subCol, docId), {
          ownerId: user.uid,
          projectId: activeProject.id,
          kind: subCol,
          title: title.slice(0, 240),
          status: status.slice(0, 64),
          data: safeData,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        console.error(`Firestore write warning at ${pathStr}:`, err);
      }
    },
    [user, activeProject.id, activeProject.ownerId],
  );

  const loadProjectSubcollections = useCallback(async () => {
    if (!user || activeProject.ownerId !== user.uid) return;
    const pid = activeProject.id;
    const loadCol = async (subCol: string, maxDocs = 30) => {
      try {
        const q = query(
          collection(db, 'projects', pid, subCol),
          where('ownerId', '==', user.uid),
          orderBy('createdAt', 'desc'),
          limit(maxDocs),
        );
        const snap = await getDocs(q);
        return snap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
      } catch {
        // Fallback without orderBy if composite index missing
        try {
          const q2 = query(
            collection(db, 'projects', pid, subCol),
            where('ownerId', '==', user.uid),
            limit(maxDocs),
          );
          const snap2 = await getDocs(q2);
          return snap2.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
        } catch {
          return [];
        }
      }
    };

    const [jobDocs, auditDocs, snapDocs, termDocs, eventDocs, convDocs, secretDocs, researchDocs] = await Promise.all([
      loadCol('jobs', 30),
      loadCol('audits', 10),
      loadCol('monitoringSnapshots', 30),
      loadCol('terminalLogs', 30),
      loadCol('agentEvents', 40),
      loadCol('conversations', 20),
      loadCol('encryptedSecrets', 30),
      loadCol('serpSnapshots', 30),
    ]);

    setJobs(
      jobDocs.map((d) => ({
        id: d.id,
        type: d.data?.type || 'audit',
        title: d.title || 'Job',
        status: d.status || 'completed',
        progress: Number(d.data?.progress ?? 100),
        currentStep: d.data?.currentStep || '',
        logs: Array.isArray(d.data?.logs) ? d.data.logs : [],
        error: d.data?.error,
        createdAt: d.data?.createdAt || new Date().toISOString(),
        updatedAt: d.data?.updatedAt || new Date().toISOString(),
      })),
    );

    if (auditDocs.length > 0 && auditDocs[0].data?.audit) {
      setAudit(auditDocs[0].data.audit);
    } else {
      setAudit(null);
    }

    setMonitoringSnapshots(
      snapDocs
        .map((d) => d.data as MonitoringSnapshot)
        .filter((s) => s && typeof s.overall === 'number')
        .sort((a, b) => a.recordedAt.localeCompare(b.recordedAt)),
    );

    setTerminalLogs(
      termDocs
        .map((d) => d.data as TerminalLogEntry)
        .filter((l) => l && typeof l.command === 'string'),
    );

    setAgentEvents(
      eventDocs
        .map((d) => d.data as AgentActivityEvent)
        .filter((e) => e && typeof e.tool === 'string'),
    );

    setConversations(
      convDocs.map((d) => ({
        id: d.id,
        title: d.title || 'Conversation',
        createdAt: d.data?.createdAt || new Date().toISOString(),
        updatedAt: d.data?.updatedAt || new Date().toISOString(),
        messages: Array.isArray(d.data?.messages) ? d.data.messages : [],
      })),
    );

    setSecrets(
      secretDocs.map((d) => ({
        id: d.id,
        name: d.name,
        integration: d.integration,
        maskedPreview: d.maskedPreview,
        enabled: Boolean(d.enabled),
        createdAt: d.createdAt?.toDate?.().toISOString?.() || new Date().toISOString(),
        updatedAt: d.updatedAt?.toDate?.().toISOString?.() || new Date().toISOString(),
      })),
    );

    setResearchHistory(
      researchDocs
        .map((d) => d.data as ResearchSnapshot)
        .filter((r) => r && typeof r.query === 'string'),
    );
  }, [user, activeProject.id, activeProject.ownerId]);

  useEffect(() => {
    loadProjectSubcollections();
  }, [loadProjectSubcollections]);

  const signInWithGoogle = useCallback(async () => {
    setAuthError(null);
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Google sign-in failed.');
    }
  }, []);

  const signOutUser = useCallback(async () => {
    await signOut(auth);
  }, []);

  const createProject = useCallback(
    async (input: { name: string; websiteUrl: string; description?: string; autonomyLevel?: number; repoUrl?: string }) => {
      const id = makeId('proj');
      const nowIso = new Date().toISOString();
      const proj: Project = {
        id,
        ownerId: user?.uid || 'local',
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
      if (user) {
        try {
          await setDoc(doc(db, 'projects', id), {
            ownerId: user.uid,
            name: proj.name,
            websiteUrl: proj.websiteUrl,
            description: proj.description,
            autonomyLevel: proj.autonomyLevel,
            repoUrl: proj.repoUrl,
            crawlMaxPages: proj.crawlMaxPages,
            crawlMaxDepth: proj.crawlMaxDepth,
            crawlDelayMs: proj.crawlDelayMs,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } catch (err) {
          handleFirestoreError(err, OperationType.CREATE, `projects/${id}`);
        }
      }
      setProjects((prev) => [proj, ...prev]);
      setActiveProjectId(id);
      return proj;
    },
    [user],
  );

  const updateProject = useCallback(
    async (id: string, patch: Partial<Project>) => {
      setProjects((prev) => prev.map((p) => (p.id === id ? { ...p, ...patch } : p)));
      if (user && projects.find((p) => p.id === id)?.ownerId === user.uid) {
        const clean: Record<string, unknown> = { updatedAt: serverTimestamp() };
        for (const k of ['name', 'websiteUrl', 'description', 'autonomyLevel', 'repoUrl', 'lastHealthScore', 'lastCrawlAt', 'crawlMaxPages', 'crawlMaxDepth', 'crawlDelayMs'] as const) {
          if (patch[k] !== undefined) clean[k] = patch[k];
        }
        try {
          await updateDoc(doc(db, 'projects', id), clean);
        } catch (err) {
          handleFirestoreError(err, OperationType.UPDATE, `projects/${id}`);
        }
      }
    },
    [user, projects],
  );

  const deleteProject = useCallback(
    async (id: string) => {
      if (user && projects.find((p) => p.id === id)?.ownerId === user.uid) {
        try {
          await deleteDoc(doc(db, 'projects', id));
        } catch (err) {
          handleFirestoreError(err, OperationType.DELETE, `projects/${id}`);
        }
      }
      setProjects((prev) => {
        const next = prev.filter((p) => p.id !== id);
        if (next.length === 0) return [DEFAULT_PROJECT];
        if (activeProjectId === id) setActiveProjectId(next[0].id);
        return next;
      });
    },
    [user, projects, activeProjectId],
  );

  const recordJob = useCallback(
    async (job: JobRecord) => {
      setJobs((prev) => [job, ...prev.filter((j) => j.id !== job.id)].slice(0, 40));
      await writeProjectRecord('jobs', job.id, job.title, job.status, job as unknown as Record<string, unknown>);
    },
    [writeProjectRecord],
  );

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

        // Update project health score & URL
        await updateProject(activeProject.id, {
          websiteUrl: crawl.targetUrl,
          lastHealthScore: crawl.audit.scores.overall,
          lastCrawlAt: crawl.finishedAt,
        });

        const auditId = makeId('audit');
        await writeProjectRecord('audits', auditId, `Audit ${crawl.targetUrl}`, 'completed', {
          audit: {
            ...crawl.audit,
            issues: crawl.audit.issues.slice(0, 40),
          },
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
        await writeProjectRecord('monitoringSnapshots', snap.id, `Snapshot ${snap.overall}/100`, 'completed', snap as unknown as Record<string, unknown>);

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
        await writeProjectRecord('agentEvents', evt.id, evt.label, 'completed', evt as unknown as Record<string, unknown>);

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
    [activeProject, recordJob, updateProject, writeProjectRecord],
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

  const renameConversation = useCallback(
    async (id: string, title: string) => {
      const clean = title.trim().slice(0, 80);
      if (!clean) return;
      const nowIso = new Date().toISOString();
      setConversations((prev) =>
        prev.map((c) => (c.id === id ? { ...c, title: clean, updatedAt: nowIso } : c)),
      );
      if (user && activeProject.ownerId === user.uid) {
        try {
          await updateDoc(doc(db, 'projects', activeProject.id, 'conversations', id), {
            title: clean,
            updatedAt: serverTimestamp(),
          });
        } catch {
          // Local update already applied
        }
      }
    },
    [user, activeProject.id, activeProject.ownerId],
  );

  const deleteConversation = useCallback(
    async (id: string) => {
      setConversations((prev) => {
        const next = prev.filter((c) => c.id !== id);
        if (activeConversation?.id === id) {
          setActiveConversationId(next[0]?.id || '');
        }
        return next;
      });
      if (user && activeProject.ownerId === user.uid) {
        try {
          await deleteDoc(doc(db, 'projects', activeProject.id, 'conversations', id));
        } catch {
          // Local delete already applied
        }
      }
    },
    [activeConversation?.id, user, activeProject.id, activeProject.ownerId],
  );

  const stopAgent = useCallback(() => {
    if (agentAbortRef.current) {
      agentAbortRef.current.abort();
      agentAbortRef.current = null;
    }
    setIsAgentRunning(false);
  }, []);

  const sendAgentMessage = useCallback(
    async (opts: {
      prompt: string;
      tier?: ModelTier;
      useSearchGrounding?: boolean;
      useMapsGrounding?: boolean;
      attachment?: { name: string; content: string };
    }) => {
      let targetConv = activeConversation;
      if (!targetConv) {
        targetConv = newConversation();
      }
      const userMsg: ChatMessage = {
        id: makeId('msg'),
        role: 'user',
        content: opts.prompt,
        createdAt: new Date().toISOString(),
        attachmentName: opts.attachment?.name,
      };
      const updatedTitle =
        targetConv.messages.length === 0
          ? opts.prompt.slice(0, 46)
          : targetConv.title;

      const convId = targetConv.id;
      const priorMessages = targetConv.messages;
      const withUser = [...priorMessages, userMsg];

      setConversations((prev) =>
        prev.map((c) =>
          c.id === convId
            ? { ...c, title: updatedTitle, messages: withUser, updatedAt: new Date().toISOString() }
            : c,
        ),
      );

      setIsAgentRunning(true);
      const controller = new AbortController();
      agentAbortRef.current = controller;

      try {
        const token = await getAuthToken();
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (token) headers.Authorization = `Bearer ${token}`;

        const promptWithAttachment = opts.attachment
          ? `${opts.prompt}\n\nAttached file (${opts.attachment.name}):\n\`\`\`\n${opts.attachment.content.slice(0, 4000)}\n\`\`\``
          : opts.prompt;

        const res = await fetch('/api/agent/chat', {
          method: 'POST',
          headers,
          signal: controller.signal,
          body: JSON.stringify({
            prompt: promptWithAttachment,
            projectId: activeProject.id,
            tier: opts.tier || defaultModelTier,
            useSearchGrounding: opts.useSearchGrounding,
            useMapsGrounding: opts.useMapsGrounding,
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
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Agent request failed.');

        if (data.structuredArtifacts?.crawlSummary) {
          const cSum = data.structuredArtifacts.crawlSummary as CrawlResult;
          setCrawlResult(cSum);
          setAudit(cSum.audit);
        }
        if (data.structuredArtifacts?.domainDiagnostics) {
          setDomainDiagnostics(data.structuredArtifacts.domainDiagnostics as DomainDiagnostics);
        }

        const assistantEvents: AgentActivityEvent[] = Array.isArray(data.events) ? data.events : [];
        if (assistantEvents.length > 0) {
          setAgentEvents((prev) => [...assistantEvents, ...prev].slice(0, 50));
          for (const e of assistantEvents.slice(0, 4)) {
            writeProjectRecord('agentEvents', makeId('evt'), e.label, e.status, e as unknown as Record<string, unknown>);
          }
        }

        const assistantMsg: ChatMessage = {
          id: makeId('msg'),
          role: 'assistant',
          content: data.reply || 'Completed.',
          createdAt: new Date().toISOString(),
          modelUsed: data.modelUsed,
          events: assistantEvents,
          sources: data.sources,
        };
        const finalMessages = [...withUser, assistantMsg];

        setConversations((prev) =>
          prev.map((c) =>
            c.id === convId
              ? { ...c, title: updatedTitle, messages: finalMessages, updatedAt: new Date().toISOString() }
              : c,
          ),
        );

        await writeProjectRecord('conversations', convId, updatedTitle, 'active', {
          createdAt: targetConv.createdAt,
          updatedAt: new Date().toISOString(),
          messages: finalMessages.slice(-16).map((m) => ({
            id: m.id,
            role: m.role,
            content: m.content.slice(0, 4000),
            createdAt: m.createdAt,
            modelUsed: m.modelUsed,
            events: m.events?.slice(0, 6),
            sources: m.sources?.slice(0, 8),
          })),
        });
      } catch (err) {
        if ((err as Error).name === 'AbortError') {
          const cancelledMsg: ChatMessage = {
            id: makeId('msg'),
            role: 'assistant',
            content: '*Generation cancelled by user.*',
            createdAt: new Date().toISOString(),
          };
          setConversations((prev) =>
            prev.map((c) =>
              c.id === convId ? { ...c, messages: [...withUser, cancelledMsg] } : c,
            ),
          );
        } else {
          const errMsg: ChatMessage = {
            id: makeId('msg'),
            role: 'assistant',
            content: `**Error:** ${err instanceof Error ? err.message : 'Agent request failed.'}`,
            createdAt: new Date().toISOString(),
          };
          setConversations((prev) =>
            prev.map((c) =>
              c.id === convId ? { ...c, messages: [...withUser, errMsg] } : c,
            ),
          );
        }
      } finally {
        setIsAgentRunning(false);
        agentAbortRef.current = null;
      }
    },
    [activeConversation, activeProject, defaultModelTier, newConversation, writeProjectRecord],
  );

  const addResearchSnapshot = useCallback(
    async (snap: ResearchSnapshot) => {
      setResearchHistory((prev) => [snap, ...prev].slice(0, 40));
      await writeProjectRecord('serpSnapshots', snap.id, `${snap.mode}: ${snap.query}`, 'completed', snap as unknown as Record<string, unknown>);
    },
    [writeProjectRecord],
  );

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

  const addTerminalLog = useCallback(
    async (log: TerminalLogEntry) => {
      setTerminalLogs((prev) => [log, ...prev].slice(0, 50));
      await writeProjectRecord('terminalLogs', log.id, log.command, log.exitCode === 0 ? 'completed' : 'failed', {
        ...log,
        stdout: log.stdout.slice(0, 6000),
        stderr: log.stderr.slice(0, 4000),
      });
    },
    [writeProjectRecord],
  );

  const refreshSecrets = useCallback(async () => {
    await loadProjectSubcollections();
  }, [loadProjectSubcollections]);

  const saveSecretMeta = useCallback(
    async (meta: {
      name: string;
      integration: string;
      maskedPreview: string;
      ciphertext: string;
      iv: string;
      authTag: string;
    }) => {
      if (!user || activeProject.ownerId !== user.uid) {
        throw new Error('Sign in with Google to save encrypted credentials to your project.');
      }
      const id = makeId('sec');
      await setDoc(doc(db, 'projects', activeProject.id, 'encryptedSecrets', id), {
        ownerId: user.uid,
        projectId: activeProject.id,
        name: meta.name,
        integration: meta.integration,
        maskedPreview: meta.maskedPreview,
        ciphertext: meta.ciphertext,
        iv: meta.iv,
        authTag: meta.authTag,
        enabled: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      const nowIso = new Date().toISOString();
      setSecrets((prev) => [
        {
          id,
          name: meta.name,
          integration: meta.integration,
          maskedPreview: meta.maskedPreview,
          enabled: true,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        ...prev,
      ]);
    },
    [user, activeProject.id, activeProject.ownerId],
  );

  const toggleSecretEnabled = useCallback(
    async (id: string, enabled: boolean) => {
      if (!user || activeProject.ownerId !== user.uid) return;
      await updateDoc(doc(db, 'projects', activeProject.id, 'encryptedSecrets', id), {
        enabled,
        updatedAt: serverTimestamp(),
      });
      setSecrets((prev) => prev.map((s) => (s.id === id ? { ...s, enabled } : s)));
    },
    [user, activeProject.id, activeProject.ownerId],
  );

  const deleteSecret = useCallback(
    async (id: string) => {
      if (!user || activeProject.ownerId !== user.uid) return;
      await deleteDoc(doc(db, 'projects', activeProject.id, 'encryptedSecrets', id));
      setSecrets((prev) => prev.filter((s) => s.id !== id));
    },
    [user, activeProject.id, activeProject.ownerId],
  );

  return (
    <WorkspaceContext.Provider
      value={{
        authReady,
        user,
        authError,
        signInWithGoogle,
        signOutUser,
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
