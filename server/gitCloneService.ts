import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import JSZip from 'jszip';
import { isSecretFilePath } from './seoAudit.ts';
import { redactSecretsInText, sanitizeArchiveEntryPath } from './zipService.ts';

const execFileAsync = promisify(execFile);

const CLONE_BASE_DIR = path.join(os.tmpdir(), 'hyper-copilot-clones');
const MAX_CLONES_STORED = 20;
const CLONE_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_INDEXED_FILES = 600;
const MAX_READ_BYTES = 350_000;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', '.nuxt', 'dist', 'build', 'coverage', '__pycache__', '.venv', 'venv', '.turbo', '.cache']);

export type RenderingStrategy = 'CSR' | 'SSR' | 'SSG' | 'ISR' | 'Server Components' | 'Static HTML' | 'Server-Rendered PHP/Python' | 'Unknown';

export interface CodebaseArchitectureReport {
  primaryFramework: string;
  detectedFrameworks: string[];
  languages: Array<{ language: string; fileCount: number }>;
  renderingStrategy: RenderingStrategy;
  renderingNotes: string[];
  routingType: string;
  discoveredRoutes: string[];
  hasPackageJson: boolean;
  hasTypeScript: boolean;
  hasBackend: boolean;
  hasDatabase: string[];
  hasAuth: boolean;
  hasFirebaseConfig: boolean;
  hasSupabaseConfig: boolean;
  hasRobotsTxt: boolean;
  hasSitemapXml: boolean;
  deploymentConfigs: string[];
  dependencies: string[];
  devDependencies: string[];
  metadataImplementation: {
    htmlEntryFiles: string[];
    hasTitle: boolean;
    hasMetaDescription: boolean;
    hasCanonical: boolean;
    hasOpenGraph: boolean;
    hasStructuredData: boolean;
    hasViewport: boolean;
    hasLangAttr: boolean;
    notes: string[];
  };
  imageAssetCount: number;
  seoRecommendations: string[];
  totalIndexedFiles: number;
  truncated: boolean;
}

export interface ClonedRepoRecord {
  cloneId: string;
  ownerId: string;
  repoUrl: string;
  repoOwner: string;
  repoName: string;
  branch: string;
  commitSha: string;
  workDir: string;
  originalBackupDir: string;
  clonedAt: string;
  expiresAt: number;
  files: string[];
  truncated: boolean;
  architecture: CodebaseArchitectureReport;
  modifications: Array<{
    path: string;
    action: 'create' | 'modify' | 'delete';
    timestamp: string;
    summary: string;
  }>;
}

const CLONE_STORE = new Map<string, ClonedRepoRecord>();

function pruneExpiredClones(): void {
  const now = Date.now();
  for (const [id, rec] of CLONE_STORE.entries()) {
    if (rec.expiresAt <= now) {
      CLONE_STORE.delete(id);
      fs.rm(path.dirname(rec.workDir), { recursive: true, force: true }).catch(() => {});
    }
  }
  while (CLONE_STORE.size > MAX_CLONES_STORED) {
    const oldest = CLONE_STORE.keys().next().value;
    if (!oldest) break;
    const rec = CLONE_STORE.get(oldest);
    CLONE_STORE.delete(oldest);
    if (rec) {
      fs.rm(path.dirname(rec.workDir), { recursive: true, force: true }).catch(() => {});
    }
  }
}

export interface ValidatedGitHubUrl {
  ok: true;
  normalizedUrl: string;
  owner: string;
  repo: string;
}

/**
 * Strict validation for public GitHub HTTPS clone URLs.
 * Blocks file://, ssh://, git://, credentials in URL, private hosts, and shell metacharacters.
 */
export function validatePublicGitHubCloneUrl(
  rawUrl: string,
): ValidatedGitHubUrl | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 300) {
    return { ok: false, error: 'Repository URL must be between 1 and 300 characters.' };
  }
  if (/[\s`$|;&<>'"\\]/.test(trimmed)) {
    return { ok: false, error: 'Repository URL contains disallowed characters.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed.startsWith('github.com/') ? `https://${trimmed}` : trimmed);
  } catch {
    return { ok: false, error: 'Invalid repository URL format.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only HTTPS GitHub URLs are permitted for public cloning.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Embedded credentials in clone URLs are forbidden.' };
  }
  if (parsed.hostname.toLowerCase() !== 'github.com') {
    return { ok: false, error: 'Public clone Mode A currently accepts github.com repository URLs only.' };
  }
  const parts = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/');
  if (parts.length < 2) {
    return { ok: false, error: 'URL must include both owner and repository name (https://github.com/owner/repo).' };
  }
  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/i, '');
  if (!/^[a-zA-Z0-9._-]{1,100}$/.test(owner) || !/^[a-zA-Z0-9._-]{1,100}$/.test(repo)) {
    return { ok: false, error: 'Invalid GitHub owner or repository name.' };
  }
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    return { ok: false, error: 'Path traversal segments are not allowed.' };
  }
  return {
    ok: true,
    normalizedUrl: `https://github.com/${owner}/${repo}.git`,
    owner,
    repo,
  };
}

export function validateBranchName(branch?: string): { ok: true; branch?: string } | { ok: false; error: string } {
  if (!branch || !branch.trim()) return { ok: true };
  const clean = branch.trim();
  if (clean.length > 160 || clean.startsWith('-') || clean.includes('..') || !/^[a-zA-Z0-9._/-]+$/.test(clean)) {
    return { ok: false, error: `Invalid branch name "${clean}".` };
  }
  return { ok: true, branch: clean };
}

function detectFileLanguage(rel: string): string {
  const lower = rel.toLowerCase();
  if (lower.endsWith('.tsx') || lower.endsWith('.ts') || lower.endsWith('.mts')) return 'TypeScript';
  if (lower.endsWith('.jsx') || lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return 'JavaScript';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'HTML';
  if (lower.endsWith('.css') || lower.endsWith('.scss') || lower.endsWith('.sass')) return 'CSS';
  if (lower.endsWith('.vue')) return 'Vue';
  if (lower.endsWith('.svelte')) return 'Svelte';
  if (lower.endsWith('.astro')) return 'Astro';
  if (lower.endsWith('.py')) return 'Python';
  if (lower.endsWith('.php')) return 'PHP';
  if (lower.endsWith('.sql')) return 'SQL';
  if (lower.endsWith('.json')) return 'JSON';
  if (lower.endsWith('.md') || lower.endsWith('.mdx')) return 'Markdown';
  if (lower.endsWith('.yml') || lower.endsWith('.yaml')) return 'YAML';
  return 'Other';
}

async function indexDirectory(rootDir: string, currentDir = '', out: string[] = []): Promise<{ files: string[]; truncated: boolean }> {
  if (out.length >= MAX_INDEXED_FILES) return { files: out, truncated: true };
  let entries;
  try {
    entries = await fs.readdir(path.join(rootDir, currentDir), { withFileTypes: true });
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
      out.push(rel.replace(/\\/g, '/'));
    }
  }
  return { files: out, truncated };
}

async function readSafeText(rootDir: string, relPath: string): Promise<string | null> {
  const clean = sanitizeArchiveEntryPath(relPath);
  if (!clean || isSecretFilePath(clean)) return null;
  const full = path.resolve(rootDir, clean);
  if (!full.startsWith(path.resolve(rootDir) + path.sep)) return null;
  try {
    const stat = await fs.stat(full);
    if (!stat.isFile() || stat.size > MAX_READ_BYTES) return null;
    return await fs.readFile(full, 'utf8');
  } catch {
    return null;
  }
}

export async function analyzeCodebaseArchitecture(
  rootDir: string,
  files: string[],
  truncated: boolean,
): Promise<CodebaseArchitectureReport> {
  const pathSet = new Set(files.map((f) => f.toLowerCase()));
  const has = (p: string) => pathSet.has(p.toLowerCase());
  const langCounts = new Map<string, number>();
  let imageAssetCount = 0;

  for (const f of files) {
    const lang = detectFileLanguage(f);
    langCounts.set(lang, (langCounts.get(lang) ?? 0) + 1);
    if (/\.(png|jpe?g|webp|avif|gif|svg|ico)$/i.test(f)) imageAssetCount += 1;
  }

  let pkg: {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    scripts?: Record<string, string>;
  } = {};
  const hasPackageJson = has('package.json');
  if (hasPackageJson) {
    const rawPkg = await readSafeText(rootDir, 'package.json');
    if (rawPkg) {
      try {
        pkg = JSON.parse(rawPkg);
      } catch {
        // leave empty if invalid JSON
      }
    }
  }

  const deps = Object.keys(pkg.dependencies || {});
  const devDeps = Object.keys(pkg.devDependencies || {});
  const allDeps = new Set([...deps, ...devDeps].map((d) => d.toLowerCase()));

  const detectedFrameworks: string[] = [];
  if (allDeps.has('next')) detectedFrameworks.push('Next.js');
  if (allDeps.has('nuxt')) detectedFrameworks.push('Nuxt');
  if (allDeps.has('astro')) detectedFrameworks.push('Astro');
  if (allDeps.has('react')) detectedFrameworks.push('React');
  if (allDeps.has('vite')) detectedFrameworks.push('Vite');
  if (allDeps.has('vue')) detectedFrameworks.push('Vue');
  if (allDeps.has('@angular/core')) detectedFrameworks.push('Angular');
  if (allDeps.has('svelte')) detectedFrameworks.push('Svelte');
  if (allDeps.has('@sveltejs/kit')) detectedFrameworks.push('SvelteKit');
  if (allDeps.has('express') || allDeps.has('fastify') || allDeps.has('hono')) detectedFrameworks.push('Node.js');
  if (has('requirements.txt') || has('pyproject.toml')) detectedFrameworks.push('Python');
  if (has('composer.json')) detectedFrameworks.push('PHP');
  if (has('artisan')) detectedFrameworks.push('Laravel');
  if (has('wp-config.php') || has('wp-config-sample.php') || files.some((f) => f.includes('wp-content/'))) {
    detectedFrameworks.push('WordPress');
  }

  let primaryFramework = 'HTML/CSS/JS';
  if (allDeps.has('next')) primaryFramework = 'Next.js';
  else if (allDeps.has('nuxt')) primaryFramework = 'Nuxt';
  else if (allDeps.has('astro')) primaryFramework = 'Astro';
  else if (allDeps.has('@sveltejs/kit')) primaryFramework = 'SvelteKit';
  else if (allDeps.has('react') && allDeps.has('vite')) primaryFramework = 'React + Vite';
  else if (allDeps.has('react')) primaryFramework = 'React';
  else if (allDeps.has('vue')) primaryFramework = 'Vue';
  else if (allDeps.has('@angular/core')) primaryFramework = 'Angular';
  else if (allDeps.has('svelte')) primaryFramework = 'Svelte';
  else if (detectedFrameworks.includes('Laravel')) primaryFramework = 'Laravel';
  else if (detectedFrameworks.includes('WordPress')) primaryFramework = 'WordPress';
  else if (detectedFrameworks.includes('Node.js')) primaryFramework = 'Node.js';
  else if (detectedFrameworks.includes('Python')) primaryFramework = 'Python';
  else if (detectedFrameworks.includes('PHP')) primaryFramework = 'PHP';

  // Rendering strategy detection
  const hasAppRouter = files.some((f) => /(^|\/)app\/(.*\/)?page\.(tsx|jsx|ts|js)$/i.test(f));
  const hasPagesRouter = files.some((f) => /(^|\/)pages\/.*\.(tsx|jsx|ts|js)$/i.test(f));
  const hasHtmlFiles = files.filter((f) => /\.html?$/i.test(f));
  let renderingStrategy: RenderingStrategy = 'Unknown';
  const renderingNotes: string[] = [];

  if (allDeps.has('next')) {
    renderingStrategy = hasAppRouter ? 'Server Components' : 'SSR';
    renderingNotes.push(
      hasAppRouter
        ? 'Next.js App Router detected (supports Server Components, generateMetadata, SSR, SSG, ISR, sitemap.ts).'
        : 'Next.js Pages Router detected (supports getServerSideProps/getStaticProps and next/head).',
    );
  } else if (allDeps.has('astro')) {
    renderingStrategy = 'SSG';
    renderingNotes.push('Astro defaults to static HTML generation with zero-JS islands.');
  } else if (allDeps.has('nuxt') || allDeps.has('@sveltejs/kit')) {
    renderingStrategy = 'SSR';
    renderingNotes.push(`${primaryFramework} supports SSR/SSG with framework-native head metadata APIs.`);
  } else if (allDeps.has('react') || allDeps.has('vue') || allDeps.has('@angular/core') || allDeps.has('svelte')) {
    renderingStrategy = 'CSR';
    renderingNotes.push('Client-side rendered SPA detected — search crawlers need complete initial HTML meta tags, sitemap.xml, and prerendering/SSR for content-heavy routes.');
  } else if (detectedFrameworks.includes('PHP') || detectedFrameworks.includes('Laravel') || detectedFrameworks.includes('WordPress')) {
    renderingStrategy = 'Server-Rendered PHP/Python';
    renderingNotes.push('Server-rendered templates detected — SEO metadata and structured data should be emitted server-side.');
  } else if (hasHtmlFiles.length > 0) {
    renderingStrategy = 'Static HTML';
    renderingNotes.push('Static HTML pages detected — metadata, canonical tags, and JSON-LD live directly in HTML <head>.');
  }

  // Route discovery
  const discoveredRoutes = new Set<string>();
  for (const f of files) {
    if (hasAppRouter) {
      const m = /(?:^|\/)app\/(.*\/)?page\.(tsx|jsx|ts|js)$/i.exec(f);
      if (m) discoveredRoutes.add('/' + (m[1] || '').replace(/\/$/, '').replace(/\([^)]+\)\/?/g, ''));
    }
    if (hasPagesRouter) {
      const m = /(?:^|\/)pages\/(.+)\.(tsx|jsx|ts|js)$/i.exec(f);
      if (m && !m[1].startsWith('_') && !m[1].startsWith('api/')) {
        const clean = m[1].replace(/\/index$|^index$/i, '');
        discoveredRoutes.add('/' + clean);
      }
    }
    if (/\.html?$/i.test(f) && !f.startsWith('dist/') && !f.startsWith('build/')) {
      const route = '/' + f.replace(/^public\//i, '').replace(/index\.html?$/i, '').replace(/\.html?$/i, '');
      discoveredRoutes.add(route === '/' ? '/' : route.replace(/\/$/, ''));
    }
  }
  if (discoveredRoutes.size === 0 && (has('index.html') || has('src/App.tsx'))) {
    discoveredRoutes.add('/');
  }

  // Metadata inspection on HTML entry files
  const htmlEntryFiles = hasHtmlFiles.slice(0, 10);
  let hasTitle = false;
  let hasMetaDescription = false;
  let hasCanonical = false;
  let hasOpenGraph = false;
  let hasStructuredData = false;
  let hasViewport = false;
  let hasLangAttr = false;
  const metaNotes: string[] = [];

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
    metaNotes.push('No static .html files found; metadata may be managed dynamically by framework APIs.');
  }

  const hasDatabase: string[] = [];
  if (allDeps.has('@supabase/supabase-js') || files.some((f) => f.startsWith('supabase/'))) hasDatabase.push('Supabase/PostgreSQL');
  if (allDeps.has('firebase') || allDeps.has('firebase-admin') || has('firebase.json')) hasDatabase.push('Firebase');
  if (allDeps.has('prisma') || has('prisma/schema.prisma')) hasDatabase.push('Prisma');
  if (allDeps.has('drizzle-orm')) hasDatabase.push('Drizzle');
  if (allDeps.has('mongoose') || allDeps.has('mongodb')) hasDatabase.push('MongoDB');

  const deploymentConfigs = ['vercel.json', 'netlify.toml', 'firebase.json', 'fly.toml', 'Dockerfile', 'render.yaml', 'wrangler.toml'].filter((c) => has(c));
  const hasRobotsTxt = has('robots.txt') || has('public/robots.txt') || has('app/robots.ts') || has('src/app/robots.ts');
  const hasSitemapXml = has('sitemap.xml') || has('public/sitemap.xml') || has('app/sitemap.ts') || has('src/app/sitemap.ts');

  const seoRecommendations: string[] = [];
  if (htmlEntryFiles.length > 0 && !hasTitle) seoRecommendations.push('Add descriptive <title> tag in HTML entry.');
  if (htmlEntryFiles.length > 0 && !hasMetaDescription) seoRecommendations.push('Add unique <meta name="description"> tag.');
  if (htmlEntryFiles.length > 0 && !hasCanonical) seoRecommendations.push('Add <link rel="canonical"> URL.');
  if (htmlEntryFiles.length > 0 && !hasOpenGraph) seoRecommendations.push('Add Open Graph (og:title, og:description, og:image) tags.');
  if (htmlEntryFiles.length > 0 && !hasStructuredData) seoRecommendations.push('Add valid Schema.org JSON-LD structured data.');
  if (!hasRobotsTxt) seoRecommendations.push('Add robots.txt pointing to sitemap.xml.');
  if (!hasSitemapXml) seoRecommendations.push('Add XML sitemap generation listing canonical routes.');
  if (renderingStrategy === 'CSR') seoRecommendations.push('Consider prerendering or SSR for key SEO landing pages so non-JS crawlers receive full content.');

  return {
    primaryFramework,
    detectedFrameworks: detectedFrameworks.length > 0 ? detectedFrameworks : ['Static/Custom'],
    languages: Array.from(langCounts.entries())
      .map(([language, fileCount]) => ({ language, fileCount }))
      .sort((a, b) => b.fileCount - a.fileCount),
    renderingStrategy,
    renderingNotes,
    routingType: hasAppRouter ? 'Next.js App Router' : hasPagesRouter ? 'Next.js Pages Router' : allDeps.has('react-router-dom') || allDeps.has('react-router') ? 'React Router (CSR)' : allDeps.has('vue-router') ? 'Vue Router (CSR)' : 'File/Static or Custom',
    discoveredRoutes: Array.from(discoveredRoutes).slice(0, 60),
    hasPackageJson,
    hasTypeScript: has('tsconfig.json') || files.some((f) => f.endsWith('.ts') || f.endsWith('.tsx')),
    hasBackend:
      has('server.ts') ||
      has('server.js') ||
      files.some(
        (f) =>
          f.startsWith('servers/supabase/functions/') ||
          f.startsWith('supabase/functions/') ||
          f.startsWith('api/'),
      ),
    hasDatabase,
    hasAuth: allDeps.has('next-auth') || allDeps.has('@supabase/auth-helpers-nextjs') || allDeps.has('@clerk/nextjs') || files.some((f) => /auth/i.test(f)),
    hasFirebaseConfig: has('firebase.json') || has('.firebaserc'),
    hasSupabaseConfig:
      has('servers/supabase/config.jsonc') ||
      has('supabase/config.toml') ||
      files.some((f) => f.startsWith('servers/supabase/') || f.startsWith('supabase/')),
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
      notes: metaNotes,
    },
    imageAssetCount,
    seoRecommendations,
    totalIndexedFiles: files.length,
    truncated,
  };
}

export async function clonePublicGitHubRepo(params: {
  ownerId: string;
  repoUrl: string;
  branch?: string;
}): Promise<ClonedRepoRecord> {
  pruneExpiredClones();
  const urlCheck = validatePublicGitHubCloneUrl(params.repoUrl);
  if (!urlCheck.ok) {
    throw new Error(urlCheck.error);
  }
  const branchCheck = validateBranchName(params.branch);
  if (!branchCheck.ok) {
    throw new Error(branchCheck.error);
  }

  const cloneId = `clone_${crypto.randomBytes(6).toString('hex')}`;
  const containerDir = path.join(CLONE_BASE_DIR, cloneId);
  const workDir = path.join(containerDir, 'work');
  const originalBackupDir = path.join(containerDir, 'original');
  await fs.mkdir(containerDir, { recursive: true });

  const args = ['clone', '--depth', '1', '--single-branch'];
  if (branchCheck.branch) {
    args.push('--branch', branchCheck.branch);
  }
  args.push('--', urlCheck.normalizedUrl, workDir);

  try {
    await execFileAsync('git', args, {
      timeout: 45_000,
      maxBuffer: 2 * 1024 * 1024,
      env: {
        PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
        HOME: containerDir,
        GIT_TERMINAL_PROMPT: '0',
      },
    });
  } catch (err) {
    await fs.rm(containerDir, { recursive: true, force: true }).catch(() => {});
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new Error(`Git clone failed for ${urlCheck.owner}/${urlCheck.repo}: ${redactSecretsInText(rawMsg)}`);
  }

  // Record actual branch & commit SHA
  let branch = branchCheck.branch || 'main';
  let commitSha = '';
  try {
    const bOut = await execFileAsync('git', ['-C', workDir, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 5_000 });
    branch = bOut.stdout.trim() || branch;
    const cOut = await execFileAsync('git', ['-C', workDir, 'rev-parse', '--short', 'HEAD'], { timeout: 5_000 });
    commitSha = cOut.stdout.trim();
  } catch {
    // non-fatal
  }

  // Preserve recoverable backup snapshot (never exported, never overwritten)
  await fs.cp(workDir, originalBackupDir, {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}.git`),
  });

  const { files, truncated } = await indexDirectory(workDir);
  const architecture = await analyzeCodebaseArchitecture(workDir, files, truncated);

  const record: ClonedRepoRecord = {
    cloneId,
    ownerId: params.ownerId,
    repoUrl: urlCheck.normalizedUrl,
    repoOwner: urlCheck.owner,
    repoName: urlCheck.repo,
    branch,
    commitSha,
    workDir,
    originalBackupDir,
    clonedAt: new Date().toISOString(),
    expiresAt: Date.now() + CLONE_TTL_MS,
    files,
    truncated,
    architecture,
    modifications: [],
  };
  CLONE_STORE.set(cloneId, record);
  return record;
}

export function getClonedRepo(cloneId: string, ownerId: string): ClonedRepoRecord | null {
  pruneExpiredClones();
  const rec = CLONE_STORE.get(cloneId);
  if (!rec || rec.ownerId !== ownerId) return null;
  return rec;
}

export function listClonedReposForOwner(ownerId: string): Array<Omit<ClonedRepoRecord, 'workDir' | 'originalBackupDir'>> {
  pruneExpiredClones();
  return Array.from(CLONE_STORE.values())
    .filter((r) => r.ownerId === ownerId)
    .map(({ workDir: _w, originalBackupDir: _o, ...pub }) => pub);
}

export function toPublicCloneSummary(rec: ClonedRepoRecord) {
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
    diffUrl: `/api/git/${encodeURIComponent(rec.cloneId)}/diff`,
  };
}

export async function readClonedFile(
  cloneId: string,
  ownerId: string,
  relPath: string,
): Promise<{ path: string; content: string; sizeBytes: number } | { error: string }> {
  const rec = getClonedRepo(cloneId, ownerId);
  if (!rec) return { error: 'Cloned repository not found or expired.' };
  const clean = sanitizeArchiveEntryPath(relPath);
  if (!clean) return { error: 'Invalid file path.' };
  if (isSecretFilePath(clean)) return { error: 'Secret files are blocked from reading.' };
  const content = await readSafeText(rec.workDir, clean);
  if (content === null) return { error: `File not found or exceeds max size: ${clean}` };
  return { path: clean, content: redactSecretsInText(content), sizeBytes: Buffer.byteLength(content, 'utf8') };
}

export async function writeClonedFile(
  cloneId: string,
  ownerId: string,
  relPath: string,
  content: string,
  summary = 'Modified via Hyper Copilot',
): Promise<{ ok: true; path: string; action: 'create' | 'modify' } | { ok: false; error: string }> {
  const rec = getClonedRepo(cloneId, ownerId);
  if (!rec) return { ok: false, error: 'Cloned repository not found or expired.' };
  const clean = sanitizeArchiveEntryPath(relPath);
  if (!clean) return { ok: false, error: 'Invalid file path.' };
  if (isSecretFilePath(clean)) return { ok: false, error: 'Refusing to write to a secret/credential file path.' };
  const absPath = path.resolve(rec.workDir, clean);
  if (!absPath.startsWith(path.resolve(rec.workDir) + path.sep)) {
    return { ok: false, error: 'Path escapes cloned repository workspace.' };
  }

  let existed = false;
  try {
    await fs.access(absPath);
    existed = true;
  } catch {
    existed = false;
  }

  await fs.mkdir(path.dirname(absPath), { recursive: true });
  await fs.writeFile(absPath, content, 'utf8');
  if (!rec.files.includes(clean)) {
    rec.files.push(clean);
    rec.files.sort();
  }
  const action = existed ? 'modify' : 'create';
  rec.modifications.push({
    path: clean,
    action,
    timestamp: new Date().toISOString(),
    summary,
  });
  return { ok: true, path: clean, action };
}

export async function deleteClonedFile(
  cloneId: string,
  ownerId: string,
  relPath: string,
  summary = 'Deleted with authorization',
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const rec = getClonedRepo(cloneId, ownerId);
  if (!rec) return { ok: false, error: 'Cloned repository not found or expired.' };
  const clean = sanitizeArchiveEntryPath(relPath);
  if (!clean || isSecretFilePath(clean)) return { ok: false, error: 'Invalid or protected file path.' };
  const absPath = path.resolve(rec.workDir, clean);
  if (!absPath.startsWith(path.resolve(rec.workDir) + path.sep)) {
    return { ok: false, error: 'Path escapes cloned repository workspace.' };
  }
  try {
    await fs.unlink(absPath);
  } catch {
    return { ok: false, error: `File not found: ${clean}` };
  }
  rec.files = rec.files.filter((f) => f !== clean);
  rec.modifications.push({
    path: clean,
    action: 'delete',
    timestamp: new Date().toISOString(),
    summary,
  });
  return { ok: true, path: clean };
}

export async function restoreClonedRepoToOriginal(
  cloneId: string,
  ownerId: string,
): Promise<{ ok: true; fileCount: number } | { ok: false; error: string }> {
  const rec = getClonedRepo(cloneId, ownerId);
  if (!rec) return { ok: false, error: 'Cloned repository not found or expired.' };
  try {
    await execFileAsync('git', ['-C', rec.workDir, 'checkout', '--', '.'], { timeout: 10_000 });
    await execFileAsync('git', ['-C', rec.workDir, 'clean', '-fd'], { timeout: 10_000 });
    const indexed = await indexDirectory(rec.workDir);
    rec.files = indexed.files;
    rec.truncated = indexed.truncated;
    rec.modifications = [];
    return { ok: true, fileCount: rec.files.length };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Rollback failed.' };
  }
}

export async function getClonedRepoGitDiff(
  cloneId: string,
  ownerId: string,
): Promise<{ ok: true; diff: string; status: string; filesChanged: number } | { ok: false; error: string }> {
  const rec = getClonedRepo(cloneId, ownerId);
  if (!rec) return { ok: false, error: 'Cloned repository not found or expired.' };
  try {
    const statusOut = await execFileAsync('git', ['-C', rec.workDir, 'status', '--short'], { timeout: 10_000 });
    const diffOut = await execFileAsync('git', ['-C', rec.workDir, 'diff'], {
      timeout: 10_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const statusLines = statusOut.stdout.trim().split('\n').filter(Boolean);
    return {
      ok: true,
      status: statusOut.stdout.trim(),
      diff: redactSecretsInText(diffOut.stdout).slice(0, 60_000),
      filesChanged: statusLines.length,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Failed to compute git diff.' };
  }
}

/**
 * Packages the modified cloned repository into a clean ZIP archive:
 * - Preserves project structure and modifications
 * - Strictly excludes .git, node_modules, dist/build temp caches, and secret files
 * - Includes HYPER_COPILOT_CHANGES.md summary when modifications were made
 */
export async function exportClonedRepoToZip(
  cloneId: string,
  ownerId: string,
  options?: { includeChangeSummary?: boolean },
): Promise<{ ok: true; filename: string; buffer: Buffer; excludedSecrets: string[]; includedCount: number } | { ok: false; error: string }> {
  const rec = getClonedRepo(cloneId, ownerId);
  if (!rec) return { ok: false, error: 'Cloned repository not found or expired.' };

  const zip = new JSZip();
  const excludedSecrets: string[] = [];
  let includedCount = 0;

  async function addFolder(currentRel = ''): Promise<void> {
    const dir = path.join(rec!.workDir, currentRel);
    const entries = await fs.readdir(dir, { withFileTypes: true });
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
        const buf = await fs.readFile(path.join(rec!.workDir, rel));
        zip.file(rel, buf);
        includedCount += 1;
      }
    }
  }

  await addFolder();

  if (options?.includeChangeSummary !== false && rec.modifications.length > 0) {
    const diffRes = await getClonedRepoGitDiff(cloneId, ownerId);
    const summaryMd = [
      `# Hyper Copilot — Change Summary`,
      ``,
      `- **Repository:** ${rec.repoOwner}/${rec.repoName}`,
      `- **Branch:** ${rec.branch} (${rec.commitSha || 'HEAD'})`,
      `- **Exported:** ${new Date().toISOString()}`,
      `- **Modifications:** ${rec.modifications.length}`,
      `- **Excluded secret-like files:** ${excludedSecrets.length}`,
      ``,
      `## Modified Files`,
      ...rec.modifications.map((m) => `- \`${m.action.toUpperCase()}\` \`${m.path}\` — ${m.summary} (${m.timestamp})`),
      ``,
      ...(diffRes.ok && diffRes.diff ? ['## Unified Diff', '```diff', diffRes.diff.slice(0, 20_000), '```'] : []),
    ].join('\n');
    zip.file('HYPER_COPILOT_CHANGES.md', summaryMd);
  }

  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  const safeName = `${rec.repoName.replace(/[^a-zA-Z0-9._-]/g, '_')}-optimized.zip`;
  return { ok: true, filename: safeName, buffer, excludedSecrets, includedCount };
}

export async function deleteClonedRepo(cloneId: string, ownerId: string): Promise<boolean> {
  const rec = getClonedRepo(cloneId, ownerId);
  if (!rec) return false;
  CLONE_STORE.delete(cloneId);
  await fs.rm(path.dirname(rec.workDir), { recursive: true, force: true }).catch(() => {});
  return true;
}
