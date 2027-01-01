import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getClonedRepo, readClonedFile } from './gitCloneService.ts';
import { getStoredArchive } from './zipService.ts';
import { listWorkspaceFiles, readWorkspaceFile } from './workspaceService.ts';
import { isSecretFilePath, type AuditSummary } from './seoAudit.ts';

interface GenericFileSource {
  sourceLabel: string;
  listPaths: () => Promise<string[]>;
  readText: (relPath: string) => Promise<string | null>;
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.local']);

async function walkLocalFiles(root: string, current = '', out: string[] = []): Promise<string[]> {
  if (out.length >= 450) return out;
  let entries;
  try {
    entries = await fs.readdir(path.join(root, current), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue;
    const rel = current ? `${current}/${e.name}` : e.name;
    if (isSecretFilePath(rel)) continue;
    if (e.isDirectory()) await walkLocalFiles(root, rel, out);
    else if (e.isFile()) out.push(rel.replace(/\\/g, '/'));
  }
  return out;
}

async function resolveFileSource(params: {
  source: 'clone' | 'workspace' | 'zip-archive' | 'current-repo';
  ownerId: string;
  targetId?: string;
}): Promise<GenericFileSource> {
  if (params.source === 'clone') {
    if (!params.targetId) throw new Error('Provide cloneId for cloned repository inspection.');
    const rec = getClonedRepo(params.targetId, params.ownerId);
    if (!rec) throw new Error('Cloned repository not found or expired.');
    return {
      sourceLabel: `clone:${rec.repoOwner}/${rec.repoName}`,
      listPaths: async () => rec.files,
      readText: async (p) => {
        const res = await readClonedFile(rec.cloneId, params.ownerId, p);
        return 'error' in res ? null : res.content;
      },
    };
  }
  if (params.source === 'zip-archive') {
    if (!params.targetId) throw new Error('Provide archiveId for ZIP inspection.');
    const arch = getStoredArchive(params.targetId, params.ownerId);
    if (!arch) throw new Error('ZIP archive not found or expired.');
    return {
      sourceLabel: `zip:${arch.name}`,
      listPaths: async () => arch.files.map((f) => f.path),
      readText: async (p) => arch.files.find((f) => f.path.toLowerCase() === p.toLowerCase())?.content ?? null,
    };
  }
  if (params.source === 'workspace') {
    const pid = params.targetId || 'default';
    return {
      sourceLabel: `workspace:${pid}`,
      listPaths: async () => (await listWorkspaceFiles(params.ownerId, pid)).files.map((f) => f.path),
      readText: async (p) => {
        const r = await readWorkspaceFile(params.ownerId, pid, p);
        return 'error' in r ? null : r.content;
      },
    };
  }
  const root = process.cwd();
  return {
    sourceLabel: 'current-repo',
    listPaths: async () => walkLocalFiles(root),
    readText: async (p) => {
      if (isSecretFilePath(p) || p.includes('..')) return null;
      const full = path.resolve(root, p);
      if (!full.startsWith(root)) return null;
      try {
        return await fs.readFile(full, 'utf8');
      } catch {
        return null;
      }
    },
  };
}

// ── 1. Specialized Firebase Hosting SEO Management Agent ──

export interface FirebaseSeoAuditReport {
  source: string;
  checkedAt: string;
  role: 'optional-user-hosting-target';
  hasFirebaseJson: boolean;
  hasFirebaseRc: boolean;
  projectId: string | null;
  publicDir: string | null;
  hasSpaRewrite: boolean;
  hasCacheHeaders: boolean;
  hasRedirects: boolean;
  hasRobotsAndSitemap: boolean;
  issues: string[];
  recommendations: string[];
  suggestedHostingConfig?: Record<string, unknown>;
  deploymentExecuted: false;
}

export async function auditFirebaseHostingConfig(params: {
  source: 'clone' | 'workspace' | 'zip-archive' | 'current-repo';
  ownerId: string;
  targetId?: string;
}): Promise<FirebaseSeoAuditReport> {
  const src = await resolveFileSource(params);
  const paths = await src.listPaths();
  const pathSet = new Set(paths.map((p) => p.toLowerCase()));
  const hasFirebaseJson = pathSet.has('firebase.json');
  const hasFirebaseRc = pathSet.has('.firebaserc');
  const hasRobotsAndSitemap =
    (pathSet.has('public/robots.txt') || pathSet.has('robots.txt')) &&
    (pathSet.has('public/sitemap.xml') || pathSet.has('sitemap.xml'));

  const issues: string[] = [];
  const recommendations: string[] = [];
  let projectId: string | null = null;
  let publicDir: string | null = null;
  let hasSpaRewrite = false;
  let hasCacheHeaders = false;
  let hasRedirects = false;

  if (hasFirebaseRc) {
    const rawRc = await src.readText('.firebaserc');
    if (rawRc) {
      try {
        const parsed = JSON.parse(rawRc) as { projects?: { default?: string } };
        projectId = parsed.projects?.default || null;
      } catch {
        issues.push('.firebaserc contains invalid JSON.');
      }
    }
  } else if (hasFirebaseJson) {
    issues.push('firebase.json exists without .firebaserc default project alias.');
  }

  if (hasFirebaseJson) {
    const rawFb = await src.readText('firebase.json');
    if (rawFb) {
      try {
        const fb = JSON.parse(rawFb) as {
          hosting?: {
            public?: string;
            rewrites?: Array<{ source?: string; destination?: string }>;
            redirects?: Array<{ source?: string; destination?: string; type?: number }>;
            headers?: Array<{ source?: string; headers?: Array<{ key?: string; value?: string }> }>;
          };
        };
        if (!fb.hosting) {
          issues.push('firebase.json has no "hosting" configuration block.');
        } else {
          publicDir = fb.hosting.public || null;
          if (!publicDir) issues.push('hosting.public directory is missing.');
          hasSpaRewrite = Boolean(fb.hosting.rewrites?.some((r) => r.destination?.includes('index.html')));
          hasRedirects = Boolean(fb.hosting.redirects && fb.hosting.redirects.length > 0);
          hasCacheHeaders = Boolean(
            fb.hosting.headers?.some((h) => h.headers?.some((kv) => kv.key?.toLowerCase() === 'cache-control')),
          );
          if (hasSpaRewrite) {
            recommendations.push('SPA catch-all rewrite returns HTTP 200 for unknown paths — ensure genuine 404 routes or prerendered pages avoid soft-404 indexing.');
          }
          if (!hasCacheHeaders) {
            issues.push('No Cache-Control headers configured for hashed static assets vs HTML/sitemap.xml.');
            recommendations.push('Set immutable caching for /assets/** and short max-age for HTML, robots.txt, and sitemap.xml.');
          }
          if (!hasRedirects) {
            recommendations.push('Verify www vs apex domain canonical redirect is enforced at DNS or Firebase Hosting custom domain settings.');
          }
        }
      } catch {
        issues.push('firebase.json contains invalid JSON.');
      }
    }
  } else {
    recommendations.push('No firebase.json present. Hyper Copilot uses Supabase as its platform backend; add firebase.json only if deploying a user project to Firebase Hosting.');
  }

  if (!hasRobotsAndSitemap) {
    issues.push('Missing robots.txt or sitemap.xml in public assets directory.');
  }

  const suggestedHostingConfig = {
    hosting: {
      public: publicDir || 'dist',
      ignore: ['firebase.json', '**/.*', '**/node_modules/**'],
      headers: [
        {
          source: '**/*.@(js|css|webp|avif|woff2)',
          headers: [{ key: 'Cache-Control', value: 'public,max-age=31536000,immutable' }],
        },
        {
          source: '/@(robots.txt|sitemap.xml)',
          headers: [{ key: 'Cache-Control', value: 'public,max-age=3600' }],
        },
      ],
      rewrites: [{ source: '**', destination: '/index.html' }],
    },
  };

  return {
    source: src.sourceLabel,
    checkedAt: new Date().toISOString(),
    role: 'optional-user-hosting-target',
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
    deploymentExecuted: false,
  };
}

// ── 2. Specialized Supabase Schema, RLS & SEO Auditor ──

export interface SupabaseProjectAuditReport {
  source: string;
  checkedAt: string;
  migrationFiles: string[];
  edgeFunctions: string[];
  tablesDetected: string[];
  tablesWithRls: string[];
  tablesMissingRls: string[];
  policiesCount: number;
  indexesCount: number;
  seoMetadataColumnsFound: string[];
  serviceRoleWarnings: string[];
  recommendations: string[];
}

export async function auditSupabaseProjectSource(params: {
  source: 'clone' | 'workspace' | 'zip-archive' | 'current-repo';
  ownerId: string;
  targetId?: string;
}): Promise<SupabaseProjectAuditReport> {
  const src = await resolveFileSource(params);
  const paths = await src.listPaths();
  const migrationFiles = paths.filter(
    (p) => (p.startsWith('servers/supabase/migrations/') || p.startsWith('supabase/migrations/')) && p.endsWith('.sql'),
  );
  const edgeFunctions = paths
    .filter(
      (p) => (p.startsWith('servers/supabase/functions/') || p.startsWith('supabase/functions/')) && p.endsWith('/index.ts'),
    )
    .map((p) => {
      const parts = p.split('/');
      return parts[0] === 'servers' ? parts[3] : parts[2];
    });

  const tablesSet = new Set<string>();
  const rlsSet = new Set<string>();
  let policiesCount = 0;
  let indexesCount = 0;
  const seoCols = new Set<string>();
  const serviceRoleWarnings: string[] = [];

  for (const mig of migrationFiles.slice(0, 30)) {
    const sql = await src.readText(mig);
    if (!sql) continue;

    for (const m of sql.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?([a-zA-Z0-9_"]+)/gi)) {
      tablesSet.add(m[1].replace(/"/g, '').toLowerCase());
    }
    for (const m of sql.matchAll(/ALTER\s+TABLE\s+(?:public\.)?([a-zA-Z0-9_"]+)\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY/gi)) {
      rlsSet.add(m[1].replace(/"/g, '').toLowerCase());
    }
    // Also recognize PL/pgSQL FOREACH ... IN ARRAY ARRAY[...] loops that call ENABLE ROW LEVEL SECURITY
    if (/ENABLE\s+ROW\s+LEVEL\s+SECURITY/i.test(sql)) {
      for (const loop of sql.matchAll(/FOREACH\s+\w+\s+IN\s+ARRAY\s+ARRAY\[([\s\S]*?)\]/gi)) {
        for (const quoted of loop[1].matchAll(/'([a-zA-Z0-9_]+)'/g)) {
          rlsSet.add(quoted[1].toLowerCase());
        }
      }
    }
    policiesCount += (sql.match(/CREATE\s+POLICY\s+/gi) || []).length;
    indexesCount += (sql.match(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+/gi) || []).length;

    for (const col of ['meta_title', 'meta_description', 'canonical_url', 'og_image', 'slug', 'robots_directive', 'structured_data']) {
      if (new RegExp(`\\b${col}\\b`, 'i').test(sql)) seoCols.add(col);
    }
  }

  // Also check client code for accidental service_role exposure
  const clientFiles = paths.filter((p) => p.startsWith('src/') && /\.(ts|tsx|js|jsx)$/i.test(p)).slice(0, 120);
  for (const cf of clientFiles) {
    const code = await src.readText(cf);
    if (!code) continue;
    if (/SERVICE_ROLE_KEY|service_role/i.test(code)) {
      serviceRoleWarnings.push(`${cf} references service_role — never expose Supabase service-role keys in browser code.`);
    }
  }

  const tablesDetected = Array.from(tablesSet);
  const tablesWithRls = tablesDetected.filter((t) => rlsSet.has(t));
  const tablesMissingRls = tablesDetected.filter((t) => !rlsSet.has(t));
  const recommendations: string[] = [];

  if (tablesMissingRls.length > 0) {
    recommendations.push(`Review Row Level Security (RLS) for: ${tablesMissingRls.join(', ')}.`);
  }
  if (serviceRoleWarnings.length > 0) {
    recommendations.push('Move any service-role operations strictly to server-side Supabase Edge Functions.');
  }
  if (seoCols.size === 0 && tablesDetected.length > 0) {
    recommendations.push('For dynamic CMS/SEO pages stored in Supabase, add slug, meta_title, meta_description, canonical_url, and structured_data columns.');
  }
  if (migrationFiles.length === 0) {
    recommendations.push('No supabase/migrations/*.sql files found — use versioned SQL migrations for schema changes.');
  }

  return {
    source: src.sourceLabel,
    checkedAt: new Date().toISOString(),
    migrationFiles,
    edgeFunctions: Array.from(new Set(edgeFunctions)),
    tablesDetected,
    tablesWithRls,
    tablesMissingRls,
    policiesCount,
    indexesCount,
    seoMetadataColumnsFound: Array.from(seoCols),
    serviceRoleWarnings,
    recommendations,
  };
}

// ── 3. Secrets & Environment Variable Reference Auditor (NEVER prints values) ──

export interface EnvVariableFinding {
  name: string;
  category: 'frontend-public' | 'backend-private' | 'supabase' | 'firebase' | 'gemini' | 'github' | 'other';
  referencedIn: string[];
  inEnvExample: boolean;
  presentInServerEnv: boolean;
}

export interface SecretPatternAlert {
  file: string;
  line: number;
  patternType: string;
  note: string;
}

export interface EnvAuditReport {
  source: string;
  checkedAt: string;
  hasEnvExample: boolean;
  variables: EnvVariableFinding[];
  missingFromEnvExample: string[];
  potentialSecretLeaks: SecretPatternAlert[];
  generatedEnvExampleTemplate: string;
  securityNotice: string;
}

function classifyEnvVar(name: string): EnvVariableFinding['category'] {
  if (/^VITE_/.test(name) || /^NEXT_PUBLIC_/.test(name)) return 'frontend-public';
  if (/GEMINI|GOOGLE_AI/.test(name)) return 'gemini';
  if (/GITHUB/.test(name)) return 'github';
  if (/SUPABASE/.test(name)) return 'supabase';
  if (/FIREBASE/.test(name)) return 'firebase';
  if (/SECRET|PRIVATE|KEY|TOKEN|PASSWORD|DATABASE_URL/.test(name)) return 'backend-private';
  return 'other';
}

const LEAK_RULES: Array<{ type: string; re: RegExp }> = [
  { type: 'GitHub PAT', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { type: 'Supabase PAT', re: /\bsbp_[A-Za-z0-9]{20,}\b/ },
  { type: 'Google API Key', re: /\bAIza[0-9A-Za-z\-_]{30,}\b/ },
  { type: 'OpenAI/Secret Key', re: /\bsk-[A-Za-z0-9\-_]{24,}\b/ },
  { type: 'Private Key Block', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
];

export async function auditEnvironmentAndSecrets(params: {
  source: 'clone' | 'workspace' | 'zip-archive' | 'current-repo';
  ownerId: string;
  targetId?: string;
}): Promise<EnvAuditReport> {
  const src = await resolveFileSource(params);
  const paths = await src.listPaths();
  const hasEnvExample = paths.some((p) => p.toLowerCase() === '.env.example');
  const envExampleSet = new Set<string>();

  if (hasEnvExample) {
    const raw = await src.readText('.env.example');
    if (raw) {
      for (const line of raw.split(/\r?\n/)) {
        const m = /^\s*([A-Z][A-Z0-9_]{1,80})\s*=/.exec(line);
        if (m) envExampleSet.add(m[1]);
      }
    }
  }

  const refMap = new Map<string, Set<string>>();
  const potentialSecretLeaks: SecretPatternAlert[] = [];

  const scanPaths = paths
    .filter((p) => /\.(ts|tsx|js|jsx|mjs|cjs|py|php|json|yml|yaml|toml|md)$/i.test(p))
    .filter((p) => !p.endsWith('.test.ts') && !p.endsWith('package-lock.json'))
    .slice(0, 220);

  for (const rel of scanPaths) {
    const content = await src.readText(rel);
    if (!content) continue;

    for (const re of [
      /process\.env\.([A-Z][A-Z0-9_]{1,63})/g,
      /import\.meta\.env\.([A-Z][A-Z0-9_]{1,63})/g,
      /Deno\.env\.get\(\s*['"]([A-Z][A-Z0-9_]{1,63})['"]\s*\)/g,
    ]) {
      for (const m of content.matchAll(re)) {
        const varName = m[1];
        if (!refMap.has(varName)) refMap.set(varName, new Set());
        refMap.get(varName)!.add(rel);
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
            note: 'Potential hardcoded credential pattern detected (value intentionally withheld).',
          });
          break;
        }
      }
    }
  }

  const allVarNames = Array.from(new Set([...refMap.keys(), ...envExampleSet])).sort();
  const variables: EnvVariableFinding[] = allVarNames.map((name) => ({
    name,
    category: classifyEnvVar(name),
    referencedIn: Array.from(refMap.get(name) ?? []).slice(0, 8),
    inEnvExample: envExampleSet.has(name),
    presentInServerEnv: Boolean(process.env[name]),
  }));

  const missingFromEnvExample = variables
    .filter((v) => !v.inEnvExample && v.referencedIn.length > 0 && v.name !== 'NODE_ENV' && v.name !== 'PATH' && v.name !== 'HOME')
    .map((v) => v.name);

  const generatedEnvExampleTemplate = variables
    .map((v) => `${v.name}=`)
    .join('\n');

  return {
    source: src.sourceLabel,
    checkedAt: new Date().toISOString(),
    hasEnvExample,
    variables,
    missingFromEnvExample,
    potentialSecretLeaks: potentialSecretLeaks.slice(0, 40),
    generatedEnvExampleTemplate,
    securityNotice: 'No secret values were read, printed, or stored. Only variable names, presence booleans, and pattern locations are reported.',
  };
}

// ── 4. Internal Project Management Task Tracker (owner-scoped) ──

export interface ProjectWorkItem {
  id: string;
  ownerId: string;
  projectId: string;
  title: string;
  category: 'seo' | 'engineering' | 'firebase' | 'supabase' | 'security' | 'verification';
  priority: 'Critical' | 'High' | 'Medium' | 'Low';
  status: 'pending' | 'in_progress' | 'blocked' | 'verified' | 'failed';
  dependencies: string[];
  notes: string;
  createdAt: string;
  updatedAt: string;
}

const WORK_ITEMS = new Map<string, ProjectWorkItem[]>();

export function addProjectWorkItem(
  ownerId: string,
  projectId: string,
  item: Pick<ProjectWorkItem, 'title' | 'category' | 'priority'> & Partial<Pick<ProjectWorkItem, 'dependencies' | 'notes' | 'status'>>,
): ProjectWorkItem {
  const key = `${ownerId}:${projectId}`;
  const list = WORK_ITEMS.get(key) ?? [];
  const now = new Date().toISOString();
  const record: ProjectWorkItem = {
    id: `task_${crypto.randomBytes(4).toString('hex')}`,
    ownerId,
    projectId,
    title: item.title,
    category: item.category,
    priority: item.priority,
    status: item.status || 'pending',
    dependencies: item.dependencies || [],
    notes: item.notes || '',
    createdAt: now,
    updatedAt: now,
  };
  list.push(record);
  WORK_ITEMS.set(key, list.slice(-100));
  return record;
}

export function listProjectWorkItems(ownerId: string, projectId: string): ProjectWorkItem[] {
  return [...(WORK_ITEMS.get(`${ownerId}:${projectId}`) ?? [])];
}

// ── 5. Honest Search Monitoring, GSC/GA4 Status & Crawl History Comparison ──

export interface CrawlSnapshotRecord {
  id: string;
  url: string;
  recordedAt: string;
  overallScore: number;
  pagesCrawled: number;
  issueCount: number;
  criticalCount: number;
  highCount: number;
}

const CRAWL_HISTORY = new Map<string, CrawlSnapshotRecord[]>();

export function recordCrawlSnapshot(ownerId: string, audit: AuditSummary): CrawlSnapshotRecord {
  const key = `${ownerId}:${audit.url.toLowerCase()}`;
  const list = CRAWL_HISTORY.get(key) ?? [];
  const snap: CrawlSnapshotRecord = {
    id: `snap_${crypto.randomBytes(4).toString('hex')}`,
    url: audit.url,
    recordedAt: audit.auditedAt,
    overallScore: audit.scores.overall,
    pagesCrawled: audit.pagesAnalyzed,
    issueCount: audit.issues.length,
    criticalCount: audit.counts.critical,
    highCount: audit.counts.high,
  };
  list.push(snap);
  CRAWL_HISTORY.set(key, list.slice(-20));
  return snap;
}

export function compareLatestCrawlSnapshots(ownerId: string, url: string) {
  const list = CRAWL_HISTORY.get(`${ownerId}:${url.toLowerCase()}`) ?? [];
  if (list.length < 2) {
    return {
      url,
      snapshotsCount: list.length,
      latest: list[list.length - 1] ?? null,
      previous: null,
      delta: null,
      note: 'Run at least two real crawls on this URL to compute a before/after monitoring delta.',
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
      criticalCountDelta: latest.criticalCount - previous.criticalCount,
    },
    note: 'Computed strictly from recorded live crawl snapshots.',
  };
}

export function getSearchIntegrationsStatus() {
  const gscConfigured = Boolean(process.env.GOOGLE_SEARCH_CONSOLE_CREDENTIALS || process.env.GSC_ACCESS_TOKEN);
  const ga4Configured = Boolean(process.env.GA4_PROPERTY_ID && process.env.GA4_ACCESS_TOKEN);
  return {
    checkedAt: new Date().toISOString(),
    googleSearchConsole: {
      connected: gscConfigured,
      status: gscConfigured ? 'configured' : 'requires_external_credentials',
      honestNote: gscConfigured
        ? 'Search Console credentials present in server env.'
        : 'Not connected — clicks, impressions, CTR, and average position are never fabricated. Configure OAuth/GSC credentials to retrieve real Search Console data.',
    },
    googleAnalytics4: {
      connected: ga4Configured,
      status: ga4Configured ? 'configured' : 'requires_external_credentials',
      honestNote: ga4Configured
        ? 'GA4 credentials present in server env.'
        : 'Not connected — organic traffic and conversion metrics are unavailable until GA4 credentials are configured.',
    },
    serpDataProvider: {
      connected: false,
      status: 'uses-grounded-search-when-available',
      honestNote: 'No paid rank-tracker API configured. Competitor & keyword analysis uses live SSRF-safe crawling and optional Gemini Search grounding without inventing positions or search volume.',
    },
  };
}
