import fs from 'node:fs/promises';
import path from 'node:path';
import { getStoredArchive } from './zipService.ts';
import { listWorkspaceFiles, readWorkspaceFile } from './workspaceService.ts';
import { isSecretFilePath } from './seoAudit.ts';

export type DeploymentProvider =
  | 'firebase-hosting'
  | 'vercel'
  | 'netlify'
  | 'supabase-edge-functions'
  | 'node-express'
  | 'static-dist';

export interface DeploymentTargetDetection {
  provider: DeploymentProvider;
  detected: boolean;
  configFile?: string;
  readiness: 'ready-for-dry-run' | 'needs-config' | 'adapter-only';
  notes: string[];
  /** Explicit separation so Supabase backend is never confused with optional Firebase Hosting */
  role: 'platform-backend' | 'optional-hosting-target' | 'app-runtime';
}

export interface DeploymentInspectionReport {
  source: 'workspace' | 'zip-archive' | 'current-repo';
  inspectedAt: string;
  projectName: string | null;
  framework: string;
  hasPackageJson: boolean;
  hasBuildScript: boolean;
  hasStartScript: boolean;
  hasTestScript: boolean;
  hasLintScript: boolean;
  buildScript: string | null;
  startScript: string | null;
  envExampleKeys: string[];
  missingConfigs: string[];
  targets: DeploymentTargetDetection[];
  firebaseHostingDetails?: {
    projectId?: string;
    publicDir?: string;
    hasSpaRewrite: boolean;
    warnings: string[];
  };
  rollbackChecklist: string[];
  deploymentExecuted: false;
  authorizationNotice: string;
}

interface FileAccessor {
  listPaths: () => Promise<string[]>;
  readText: (relPath: string) => Promise<string | null>;
}

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.local']);

async function walkDirPaths(baseDir: string, current = ''): Promise<string[]> {
  const full = path.join(baseDir, current);
  const entries = await fs.readdir(full, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const rel = current ? `${current}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      const nested = await walkDirPaths(baseDir, rel);
      results.push(...nested);
    } else if (entry.isFile() && !isSecretFilePath(rel)) {
      results.push(rel.replace(/\\/g, '/'));
    }
    if (results.length >= 400) break;
  }
  return results;
}

function parseEnvExampleKeys(content: string): string[] {
  const keys: string[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (/^[A-Z][A-Z0-9_]*$/.test(key)) {
      keys.push(key);
    }
  }
  return Array.from(new Set(keys)).slice(0, 60);
}

export async function inspectDeploymentReadiness(params: {
  source: 'workspace' | 'zip-archive' | 'current-repo';
  ownerId: string;
  projectId?: string;
  archiveId?: string;
}): Promise<DeploymentInspectionReport> {
  let accessor: FileAccessor;

  if (params.source === 'zip-archive') {
    if (!params.archiveId) {
      throw new Error('Provide an archiveId when inspecting a ZIP archive.');
    }
    const stored = getStoredArchive(params.archiveId, params.ownerId);
    if (!stored) {
      throw new Error('ZIP archive not found or expired.');
    }
    accessor = {
      listPaths: async () => stored.files.map((f) => f.path),
      readText: async (relPath) =>
        stored.files.find((f) => f.path.toLowerCase() === relPath.toLowerCase())?.content ?? null,
    };
  } else if (params.source === 'workspace') {
    const pid = params.projectId || 'default';
    accessor = {
      listPaths: async () => {
        const listing = await listWorkspaceFiles(params.ownerId, pid);
        return listing.files.map((f) => f.path);
      },
      readText: async (relPath) => {
        const file = await readWorkspaceFile(params.ownerId, pid, relPath);
        return 'error' in file ? null : file.content;
      },
    };
  } else {
    const root = process.cwd();
    accessor = {
      listPaths: async () => walkDirPaths(root),
      readText: async (relPath) => {
        if (isSecretFilePath(relPath) || relPath.includes('..')) return null;
        try {
          const full = path.resolve(root, relPath);
          if (!full.startsWith(root)) return null;
          return await fs.readFile(full, 'utf8');
        } catch {
          return null;
        }
      },
    };
  }

  const paths = await accessor.listPaths();
  const pathSet = new Set(paths.map((p) => p.toLowerCase()));
  const has = (p: string) => pathSet.has(p.toLowerCase());

  let projectName: string | null = null;
  let buildScript: string | null = null;
  let startScript: string | null = null;
  let hasTestScript = false;
  let hasLintScript = false;
  let deps: Record<string, string> = {};
  let devDeps: Record<string, string> = {};

  if (has('package.json')) {
    const pkgRaw = await accessor.readText('package.json');
    if (pkgRaw) {
      try {
        const pkg = JSON.parse(pkgRaw) as {
          name?: string;
          scripts?: Record<string, string>;
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
        };
        projectName = pkg.name || null;
        buildScript = pkg.scripts?.build || null;
        startScript = pkg.scripts?.start || null;
        hasTestScript = Boolean(pkg.scripts?.test);
        hasLintScript = Boolean(pkg.scripts?.lint);
        deps = pkg.dependencies || {};
        devDeps = pkg.devDependencies || {};
      } catch {
        // invalid JSON handled below
      }
    }
  }

  const allDeps = { ...deps, ...devDeps };
  let framework = 'Static / Custom';
  if (allDeps.next) framework = 'Next.js';
  else if (allDeps.nuxt) framework = 'Nuxt';
  else if (allDeps.astro) framework = 'Astro';
  else if (allDeps.vite && allDeps.react) framework = 'React + Vite';
  else if (allDeps.react) framework = 'React';
  else if (allDeps.vue) framework = 'Vue';
  else if (allDeps.svelte) framework = 'Svelte';
  else if (allDeps.express) framework = 'Express / Node.js';

  const envExampleRaw = has('.env.example') ? await accessor.readText('.env.example') : null;
  const envExampleKeys = envExampleRaw ? parseEnvExampleKeys(envExampleRaw) : [];

  const targets: DeploymentTargetDetection[] = [];
  let firebaseHostingDetails: DeploymentInspectionReport['firebaseHostingDetails'];

  // Optional Firebase Hosting adapter inspection (never confused with Supabase backend)
  if (has('firebase.json')) {
    const fbRaw = await accessor.readText('firebase.json');
    const warnings: string[] = [];
    let publicDir: string | undefined;
    let hasSpaRewrite = false;
    let fbProjectId: string | undefined;

    if (has('.firebaserc')) {
      const rcRaw = await accessor.readText('.firebaserc');
      if (rcRaw) {
        try {
          const rc = JSON.parse(rcRaw) as { projects?: { default?: string } };
          fbProjectId = rc.projects?.default;
        } catch {
          warnings.push('.firebaserc could not be parsed as valid JSON.');
        }
      }
    } else {
      warnings.push('Missing .firebaserc default project alias.');
    }

    if (fbRaw) {
      try {
        const fb = JSON.parse(fbRaw) as {
          hosting?: { public?: string; rewrites?: Array<{ source?: string; destination?: string }> };
        };
        if (fb.hosting) {
          publicDir = fb.hosting.public;
          hasSpaRewrite = Boolean(
            fb.hosting.rewrites?.some((r) => r.destination?.includes('index.html')),
          );
          if (!publicDir) warnings.push('firebase.json hosting.public directory is not set.');
          if (!hasSpaRewrite && (allDeps.react || allDeps.vue)) {
            warnings.push('No SPA rewrite to /index.html configured for client-side routing.');
          }
        } else {
          warnings.push('firebase.json exists but has no "hosting" block.');
        }
      } catch {
        warnings.push('firebase.json is invalid JSON.');
      }
    }

    firebaseHostingDetails = {
      projectId: fbProjectId,
      publicDir,
      hasSpaRewrite,
      warnings,
    };

    targets.push({
      provider: 'firebase-hosting',
      detected: true,
      configFile: 'firebase.json',
      readiness: warnings.length === 0 ? 'ready-for-dry-run' : 'needs-config',
      role: 'optional-hosting-target',
      notes: [
        'Detected optional Firebase Hosting config (separate from Hyper Copilot Supabase backend).',
        ...(publicDir ? [`Hosting public dir: ${publicDir}`] : []),
        ...(fbProjectId ? [`Firebase project alias: ${fbProjectId}`] : []),
        ...warnings,
      ],
    });
  } else {
    targets.push({
      provider: 'firebase-hosting',
      detected: false,
      readiness: 'adapter-only',
      role: 'optional-hosting-target',
      notes: ['No firebase.json found. Add firebase.json & .firebaserc only if deploying a user site to Firebase Hosting.'],
    });
  }

  // Supabase Edge Functions (platform backend)
  const supabaseFnFiles = paths.filter(
    (p) => (p.startsWith('servers/supabase/functions/') || p.startsWith('supabase/functions/')) && p.endsWith('/index.ts'),
  );
  targets.push({
    provider: 'supabase-edge-functions',
    detected:
      supabaseFnFiles.length > 0 ||
      has('servers/supabase/config.jsonc') ||
      has('supabase/config.toml'),
    configFile: supabaseFnFiles.length > 0 ? `${supabaseFnFiles.length} Edge Function(s)` : undefined,
    readiness: supabaseFnFiles.length > 0 ? 'ready-for-dry-run' : 'needs-config',
    role: 'platform-backend',
    notes:
      supabaseFnFiles.length > 0
        ? [
            `Detected Edge Functions: ${supabaseFnFiles
              .map((f) => {
                const parts = f.split('/');
                return parts[0] === 'servers' ? parts[3] : parts[2];
              })
              .join(', ')}`,
          ]
        : ['No supabase/functions/*/index.ts files found in inspected source.'],
  });

  // Node/Express runtime
  if (has('server.ts') || has('server.js') || Boolean(startScript)) {
    targets.push({
      provider: 'node-express',
      detected: true,
      configFile: has('server.ts') ? 'server.ts' : has('server.js') ? 'server.js' : 'package.json',
      readiness: buildScript && startScript ? 'ready-for-dry-run' : 'needs-config',
      role: 'app-runtime',
      notes: [
        buildScript ? `Build script: ${buildScript}` : 'Missing build script.',
        startScript ? `Start script: ${startScript}` : 'Missing start script.',
      ],
    });
  }

  // Optional Vercel / Netlify adapters
  if (has('vercel.json')) {
    targets.push({
      provider: 'vercel',
      detected: true,
      configFile: 'vercel.json',
      readiness: 'ready-for-dry-run',
      role: 'optional-hosting-target',
      notes: ['vercel.json detected (requires Vercel CLI/token authorization for live deploy).'],
    });
  }
  if (has('netlify.toml')) {
    targets.push({
      provider: 'netlify',
      detected: true,
      configFile: 'netlify.toml',
      readiness: 'ready-for-dry-run',
      role: 'optional-hosting-target',
      notes: ['netlify.toml detected (requires Netlify CLI/token authorization for live deploy).'],
    });
  }

  // Static HTML / dist build
  if (has('index.html') || has('public/index.html')) {
    targets.push({
      provider: 'static-dist',
      detected: true,
      configFile: has('index.html') ? 'index.html' : 'public/index.html',
      readiness: 'ready-for-dry-run',
      role: 'optional-hosting-target',
      notes: ['Compatible with Hyper Copilot esbuild Static Build & sandboxed live preview.'],
    });
  }

  const missingConfigs: string[] = [];
  if (!has('.gitignore')) missingConfigs.push('.gitignore');
  if (!has('.env.example') && paths.some((p) => p.endsWith('.ts') || p.endsWith('.js'))) {
    missingConfigs.push('.env.example');
  }
  if (has('package.json') && !buildScript) missingConfigs.push('package.json scripts.build');
  if (has('package.json') && !hasTestScript) missingConfigs.push('package.json scripts.test');

  const rollbackChecklist = [
    'Tag or record the current production commit SHA / Supabase Edge Function deployment version before shipping.',
    'Confirm database migrations are additive and reversible before applying schema updates.',
    'Run type-checking, unit tests, and production build before authorizing deployment.',
    'Verify the deployed health endpoint and critical user flow immediately after rollout.',
    'Never deploy directly from unreviewed branches or commit secrets into build artifacts.',
  ];

  return {
    source: params.source,
    inspectedAt: new Date().toISOString(),
    projectName,
    framework,
    hasPackageJson: has('package.json'),
    hasBuildScript: Boolean(buildScript),
    hasStartScript: Boolean(startScript),
    hasTestScript,
    hasLintScript,
    buildScript,
    startScript,
    envExampleKeys,
    missingConfigs,
    targets,
    firebaseHostingDetails,
    rollbackChecklist,
    deploymentExecuted: false,
    authorizationNotice:
      'Inspection only — no production deployment was executed. Live deployments require explicit user authorization and configured target credentials.',
  };
}
