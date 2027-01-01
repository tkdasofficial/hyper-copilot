import fs from 'node:fs/promises';
import path from 'node:path';
import * as cheerio from 'cheerio';
import * as esbuild from 'esbuild';
import { z } from 'zod';
import { ensureWorkspace } from './sandboxRunner.ts';
import {
  buildDistZipBuffer,
  readPreviewAsset,
  runStaticBuild,
  type StaticBuildRecord,
} from './staticBuildService.ts';
import {
  isSensitiveArchivePath,
  redactSecretsInText,
  sanitizeArchiveEntryPath,
} from './zipService.ts';

export type WebsiteBuildPhase =
  | 'thinking'
  | 'working'
  | 'crafting'
  | 'coding'
  | 'validating'
  | 'checking_quality'
  | 'checking_errors'
  | 'checking_preview'
  | 'delivering';

export const WEBSITE_BUILD_PHASE_LABELS: Record<WebsiteBuildPhase, string> = {
  thinking: 'Thinking',
  working: 'Working',
  crafting: 'Crafting',
  coding: 'Coding',
  validating: 'Validating',
  checking_quality: 'Checking Code Quality',
  checking_errors: 'Check For Errors',
  checking_preview: 'Check Preview',
  delivering: 'Deliver Results',
};

export const WEBSITE_BUILD_PHASE_ORDER: WebsiteBuildPhase[] = [
  'thinking',
  'working',
  'crafting',
  'coding',
  'validating',
  'checking_quality',
  'checking_errors',
  'checking_preview',
  'delivering',
];

const ALLOWED_STATIC_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.css',
  '.js',
  '.mjs',
  '.json',
  '.sh',
  '.md',
  '.txt',
  '.xml',
  '.svg',
  '.csv',
  '.webmanifest',
]);

const DISALLOWED_FRAMEWORK_EXTENSIONS = new Set([
  '.tsx',
  '.ts',
  '.jsx',
  '.mts',
  '.cts',
  '.vue',
  '.svelte',
  '.php',
  '.py',
  '.rb',
  '.go',
  '.rs',
  '.java',
  '.cs',
  '.exe',
  '.dll',
  '.sh~',
]);

const MAX_WEBSITE_FILES = 60;
const MAX_SINGLE_FILE_BYTES = 250_000;
const MAX_TOTAL_SITE_BYTES = 4_000_000;
const VENDOR_SKIP_RE =
  /(^|\/)(node_modules|\.git|\.next|dist|build|coverage|__pycache__)(\/|$)/i;

export interface StaticSiteFileInput {
  path: string;
  content: string;
}

export interface SiteIssue {
  file: string;
  line?: number;
  column?: number;
  severity: 'error' | 'warning' | 'info';
  category: 'structure' | 'syntax' | 'quality' | 'accessibility' | 'seo' | 'security';
  message: string;
}

export interface SiteStructureReport {
  ok: boolean;
  hasIndexHtml: boolean;
  entryFile?: string;
  totalFiles: number;
  totalBytes: number;
  folders: string[];
  filesByType: Record<string, number>;
  pages: string[];
  brokenReferences: Array<{ file: string; ref: string; attr: string }>;
  unusedAssets: string[];
  issues: SiteIssue[];
}

export interface SiteLintReport {
  ok: boolean;
  errorCount: number;
  warningCount: number;
  infoCount: number;
  qualityScore: number; // heuristic 0-100
  qualityScoreLabel: string;
  checkedFiles: number;
  issues: SiteIssue[];
}

export interface WebsiteWriteResult {
  ok: boolean;
  written: Array<{ path: string; sizeBytes: number }>;
  rejected: Array<{ path: string; reason: string }>;
  totalBytes: number;
}

export interface BuiltStaticWebsiteResult {
  ok: boolean;
  projectTitle: string;
  workspaceDir: string;
  build?: {
    buildId: string;
    status: StaticBuildRecord['status'];
    durationMs: number;
    previewUrl?: string;
    downloadUrl?: string;
    totalSizeBytes: number;
    outputs: Array<{ path: string; sizeBytes: number }>;
    zipSizeBytes?: number;
  };
  previewVerified: boolean;
  previewByteSize: number;
  structure: SiteStructureReport;
  lint: SiteLintReport;
  writtenFiles: Array<{ path: string; sizeBytes: number }>;
  rejectedFiles: Array<{ path: string; reason: string }>;
  errors: string[];
}

const WebsiteFilesPayloadSchema = z.object({
  title: z.string().min(1).max(120).optional(),
  summary: z.string().max(1000).optional(),
  files: z
    .array(
      z.object({
        path: z.string().min(1).max(260),
        content: z.string().max(MAX_SINGLE_FILE_BYTES),
      }),
    )
    .min(1)
    .max(MAX_WEBSITE_FILES),
});

export function detectsWebsiteBuildIntent(prompt: string): boolean {
  const lower = prompt.trim().toLowerCase();
  if (!lower) return false;
  // Avoid hijacking pure questions ("how to build a website") or non-web tasks
  if (/^\s*(how (do|can|to)|what is|explain|why does|compare|audit|crawl|diagnose)\b/.test(lower)) {
    if (!/\b(and\s+(build|create|generate|make)|build me|create me|generate me)\b/.test(lower)) {
      return false;
    }
  }
  const hasAction =
    /\b(build|create|generate|make|design|craft|code|develop|scaffold|put together|produce)\b/.test(
      lower,
    );
  const hasWebTarget =
    /\b(website|web\s*site|web\s*page|webpage|landing\s*page|portfolio(\s+site)?|homepage|home\s*page|static\s+site|static\s+page|multi-?page\s+site|html(\s*,\s*css|\s+and\s+css|\s+site|\s+page|\s+app)?|frontend\s+site|site\s+with\s+html)\b/.test(
      lower,
    );
  // Also catch explicit requests like "create a restaurant/saas/blog/pricing page"
  const hasNamedPage =
    hasAction &&
    /\b(a|an|my|the|simple|modern|responsive|minimal|clean|full|complete|beautiful|static)\s+(?:[a-z0-9-]+\s+){0,3}(page|site|website|portfolio|storefront|dashboard\s+page|blog|docs\s+site|documentation\s+site|product\s+page|pricing\s+page|agency\s+site|resume\s+site)\b/.test(
      lower,
    );

  // Do not capture explicit ZIP/GitHub/backend/React-only requests unless static HTML is requested
  const isBackendOnly =
    /\b(supabase\s+migration|edge\s+function|github\s+action|pull\s+request|sql\s+table|api\s+probe)\b/.test(
      lower,
    );
  if (isBackendOnly && !hasWebTarget) return false;

  return (hasAction && hasWebTarget) || hasNamedPage;
}

export function validateStaticFilePath(rawPath: string): {
  ok: true;
  cleanPath: string;
  ext: string;
} | {
  ok: false;
  reason: string;
} {
  const cleanPath = sanitizeArchiveEntryPath(rawPath);
  if (!cleanPath) {
    return { ok: false, reason: 'Invalid or unsafe path (traversal or absolute path blocked).' };
  }
  if (VENDOR_SKIP_RE.test(cleanPath)) {
    return { ok: false, reason: 'Vendor/build directories are not allowed in static website source.' };
  }
  if (isSensitiveArchivePath(cleanPath)) {
    return { ok: false, reason: 'Sensitive/secret filenames (.env, keys, credentials) are blocked.' };
  }
  const ext = path.posix.extname(cleanPath).toLowerCase();
  if (DISALLOWED_FRAMEWORK_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      reason: `Extension "${ext}" is not permitted in static-only mode (use pure HTML, CSS, JS, JSON, SH, MD, SVG, XML, or TXT).`,
    };
  }
  if (!ALLOWED_STATIC_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      reason: `Unsupported file extension "${ext || '(none)'}" for pure static website builds.`,
    };
  }
  return { ok: true, cleanPath, ext };
}

export function parseWebsiteFilesFromAI(rawReply: string): {
  ok: boolean;
  title?: string;
  summary?: string;
  files: StaticSiteFileInput[];
  error?: string;
  cleanedReply: string;
} {
  const blockRe = /```(?:json:website-files|website-files)\s*\n([\s\S]*?)```/i;
  const match = blockRe.exec(rawReply);
  if (!match) {
    return {
      ok: false,
      files: [],
      error: 'AI response did not include a ```json:website-files code block.',
      cleanedReply: rawReply.trim(),
    };
  }
  const cleanedReply = rawReply.replace(match[0], '').trim();
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(match[1].trim());
  } catch (err) {
    return {
      ok: false,
      files: [],
      error: `Invalid JSON inside website-files block: ${err instanceof Error ? err.message : 'parse error'}`,
      cleanedReply,
    };
  }

  const validated = WebsiteFilesPayloadSchema.safeParse(parsedJson);
  if (!validated.success) {
    return {
      ok: false,
      files: [],
      error: `Website files payload validation failed: ${validated.error.issues.map((i) => i.message).slice(0, 3).join('; ')}`,
      cleanedReply,
    };
  }

  return {
    ok: true,
    title: validated.data.title,
    summary: validated.data.summary,
    files: validated.data.files,
    cleanedReply,
  };
}

export async function writeWebsiteProjectFiles(params: {
  ownerId: string;
  projectId: string;
  files: StaticSiteFileInput[];
  cleanWorkspace?: boolean;
}): Promise<WebsiteWriteResult> {
  const workspaceDir = await ensureWorkspace(params.ownerId, params.projectId);
  const resolvedBase = path.resolve(workspaceDir);

  if (params.cleanWorkspace) {
    const existing = await fs.readdir(resolvedBase).catch(() => []);
    for (const entry of existing) {
      const target = path.resolve(resolvedBase, entry);
      if (target.startsWith(resolvedBase + path.sep)) {
        await fs.rm(target, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  const written: WebsiteWriteResult['written'] = [];
  const rejected: WebsiteWriteResult['rejected'] = [];
  let totalBytes = 0;

  for (const file of params.files.slice(0, MAX_WEBSITE_FILES)) {
    const check = validateStaticFilePath(file.path);
    if (!check.ok) {
      rejected.push({ path: file.path, reason: check.reason });
      continue;
    }
    const contentBuf = Buffer.from(file.content, 'utf8');
    if (contentBuf.byteLength > MAX_SINGLE_FILE_BYTES) {
      rejected.push({
        path: check.cleanPath,
        reason: `Exceeds max single file size (${MAX_SINGLE_FILE_BYTES} bytes).`,
      });
      continue;
    }
    if (totalBytes + contentBuf.byteLength > MAX_TOTAL_SITE_BYTES) {
      rejected.push({
        path: check.cleanPath,
        reason: `Exceeds total static site size cap (${MAX_TOTAL_SITE_BYTES} bytes).`,
      });
      continue;
    }
    const absTarget = path.resolve(resolvedBase, check.cleanPath);
    if (!absTarget.startsWith(resolvedBase + path.sep)) {
      rejected.push({ path: file.path, reason: 'Resolved path escaped workspace boundary.' });
      continue;
    }
    await fs.mkdir(path.dirname(absTarget), { recursive: true });
    await fs.writeFile(absTarget, contentBuf);
    totalBytes += contentBuf.byteLength;
    written.push({ path: check.cleanPath, sizeBytes: contentBuf.byteLength });
  }

  return {
    ok: written.length > 0 && rejected.length === 0,
    written,
    rejected,
    totalBytes,
  };
}

async function listWorkspaceStaticFiles(
  rootDir: string,
  curDir: string,
  out: Array<{ rel: string; sizeBytes: number }>,
): Promise<void> {
  const entries = await fs.readdir(curDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const abs = path.join(curDir, entry.name);
    const rel = path.relative(rootDir, abs).replace(/\\/g, '/');
    if (VENDOR_SKIP_RE.test(rel) || isSensitiveArchivePath(rel)) continue;
    if (entry.isDirectory()) {
      await listWorkspaceStaticFiles(rootDir, abs, out);
    } else if (entry.isFile()) {
      const st = await fs.stat(abs);
      out.push({ rel, sizeBytes: st.size });
    }
  }
}

function isLocalRef(rawRef: string): boolean {
  const ref = rawRef.trim();
  if (!ref) return false;
  if (/^(https?:|mailto:|tel:|data:|blob:|javascript:|\/\/|#)/i.test(ref)) return false;
  return true;
}

function resolveRelativeSiteRef(fromHtmlRel: string, rawRef: string): string | null {
  const stripped = rawRef.split('#')[0].split('?')[0].trim();
  if (!stripped) return null;
  if (stripped.startsWith('/')) {
    return sanitizeArchiveEntryPath(stripped.replace(/^\/+/, ''));
  }
  const dir = path.posix.dirname(fromHtmlRel);
  const joined = dir === '.' ? stripped : path.posix.join(dir, stripped);
  return sanitizeArchiveEntryPath(joined);
}

export async function validateStaticSiteStructure(params: {
  ownerId: string;
  projectId: string;
}): Promise<SiteStructureReport> {
  const workspaceDir = await ensureWorkspace(params.ownerId, params.projectId);
  const resolvedBase = path.resolve(workspaceDir);
  const fileList: Array<{ rel: string; sizeBytes: number }> = [];
  await listWorkspaceStaticFiles(resolvedBase, resolvedBase, fileList);
  fileList.sort((a, b) => a.rel.localeCompare(b.rel));

  const fileSet = new Set(fileList.map((f) => f.rel));
  const folderSet = new Set<string>();
  const filesByType: Record<string, number> = {};
  const pages: string[] = [];
  const referencedAssets = new Set<string>();
  const brokenReferences: SiteStructureReport['brokenReferences'] = [];
  const issues: SiteIssue[] = [];
  let totalBytes = 0;

  for (const f of fileList) {
    totalBytes += f.sizeBytes;
    const dir = path.posix.dirname(f.rel);
    if (dir && dir !== '.') {
      const segs = dir.split('/');
      let cur = '';
      for (const s of segs) {
        cur = cur ? `${cur}/${s}` : s;
        folderSet.add(cur);
      }
    }
    const ext = path.posix.extname(f.rel).toLowerCase() || '(no-ext)';
    filesByType[ext] = (filesByType[ext] || 0) + 1;
    if (ext === '.html' || ext === '.htm') {
      pages.push(f.rel);
    }
  }

  const hasIndexHtml = fileSet.has('index.html');
  if (!hasIndexHtml) {
    issues.push({
      file: 'index.html',
      severity: 'error',
      category: 'structure',
      message: 'Missing required root entry file "index.html".',
    });
  }

  for (const page of pages) {
    const abs = path.resolve(resolvedBase, page);
    if (!abs.startsWith(resolvedBase + path.sep)) continue;
    const html = await fs.readFile(abs, 'utf8').catch(() => '');
    if (!html) continue;

    if (!/<!doctype\s+html>/i.test(html)) {
      issues.push({
        file: page,
        line: 1,
        severity: 'warning',
        category: 'structure',
        message: 'Missing <!DOCTYPE html> declaration at top of document.',
      });
    }

    const $ = cheerio.load(html);
    if (!$('html').attr('lang')) {
      issues.push({
        file: page,
        severity: 'warning',
        category: 'accessibility',
        message: 'Missing lang attribute on <html> element.',
      });
    }
    if (!$('meta[name="viewport"]').length) {
      issues.push({
        file: page,
        severity: 'warning',
        category: 'seo',
        message: 'Missing <meta name="viewport"> for responsive display.',
      });
    }
    if (!$('title').text().trim()) {
      issues.push({
        file: page,
        severity: 'warning',
        category: 'seo',
        message: 'Missing or empty <title> tag.',
      });
    }

    const refSelectors: Array<{ sel: string; attr: string }> = [
      { sel: 'link[href]', attr: 'href' },
      { sel: 'script[src]', attr: 'src' },
      { sel: 'img[src]', attr: 'src' },
      { sel: 'a[href]', attr: 'href' },
      { sel: 'source[src]', attr: 'src' },
    ];

    for (const { sel, attr } of refSelectors) {
      $(sel).each((_, el) => {
        const raw = $(el).attr(attr) || '';
        if (/^\s*javascript:/i.test(raw)) {
          issues.push({
            file: page,
            severity: 'error',
            category: 'security',
            message: `Blocked unsafe javascript: URL in ${attr}="${raw.slice(0, 60)}".`,
          });
          return;
        }
        if (!isLocalRef(raw)) return;
        const resolved = resolveRelativeSiteRef(page, raw);
        if (!resolved) {
          brokenReferences.push({ file: page, ref: raw, attr });
          issues.push({
            file: page,
            severity: 'error',
            category: 'structure',
            message: `Invalid local reference "${raw}" in <${(el as { tagName?: string }).tagName || 'el'} ${attr}>.`,
          });
          return;
        }
        if (fileSet.has(resolved)) {
          referencedAssets.add(resolved);
        } else if (attr === 'href' && fileSet.has(`${resolved}/index.html`)) {
          referencedAssets.add(`${resolved}/index.html`);
        } else {
          brokenReferences.push({ file: page, ref: raw, attr });
          issues.push({
            file: page,
            severity: 'error',
            category: 'structure',
            message: `Broken local reference "${raw}" (expected file "${resolved}" not found).`,
          });
        }
      });
    }
  }

  const unusedAssets = fileList
    .map((f) => f.rel)
    .filter((rel) => {
      if (rel === 'index.html' || pages.includes(rel)) return false;
      if (/\.(md|txt|sh|xml|webmanifest)$/i.test(rel)) return false;
      return !referencedAssets.has(rel);
    });

  // Also keep track of JSON/data files referenced from JS via fetch
  const filteredUnused: string[] = [];
  if (unusedAssets.length > 0) {
    const jsTexts: string[] = [];
    for (const f of fileList) {
      if (/\.(js|mjs|css)$/i.test(f.rel)) {
        const abs = path.resolve(resolvedBase, f.rel);
        if (abs.startsWith(resolvedBase + path.sep)) {
          jsTexts.push(await fs.readFile(abs, 'utf8').catch(() => ''));
        }
      }
    }
    const combinedCode = jsTexts.join('\n');
    for (const asset of unusedAssets) {
      const base = path.posix.basename(asset);
      if (combinedCode.includes(asset) || combinedCode.includes(base)) continue;
      filteredUnused.push(asset);
    }
  }

  const hasError = issues.some((i) => i.severity === 'error');
  return {
    ok: hasIndexHtml && !hasError,
    hasIndexHtml,
    entryFile: hasIndexHtml ? 'index.html' : pages[0],
    totalFiles: fileList.length,
    totalBytes,
    folders: Array.from(folderSet).sort(),
    filesByType,
    pages,
    brokenReferences,
    unusedAssets: filteredUnused,
    issues,
  };
}

function checkCssBalance(content: string, file: string, issues: SiteIssue[]): void {
  let depth = 0;
  let inComment = false;
  let quote: '"' | "'" | null = null;
  let line = 1;

  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    const next = content[i + 1];
    if (ch === '\n') line += 1;

    if (inComment) {
      if (ch === '*' && next === '/') {
        inComment = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      inComment = true;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth < 0) {
        issues.push({
          file,
          line,
          severity: 'error',
          category: 'syntax',
          message: 'Unexpected closing brace "}" in CSS.',
        });
        depth = 0;
      }
    }
  }

  if (inComment) {
    issues.push({
      file,
      line,
      severity: 'error',
      category: 'syntax',
      message: 'Unclosed CSS comment "/* ...".',
    });
  }
  if (quote) {
    issues.push({
      file,
      line,
      severity: 'error',
      category: 'syntax',
      message: `Unclosed CSS string literal (${quote}).`,
    });
  }
  if (depth !== 0) {
    issues.push({
      file,
      line,
      severity: 'error',
      category: 'syntax',
      message: `Unbalanced CSS braces (${depth} unclosed "{").`,
    });
  }
}

export async function debugAndLintStaticSite(params: {
  ownerId: string;
  projectId: string;
  structure?: SiteStructureReport;
}): Promise<SiteLintReport> {
  const workspaceDir = await ensureWorkspace(params.ownerId, params.projectId);
  const resolvedBase = path.resolve(workspaceDir);
  const fileList: Array<{ rel: string; sizeBytes: number }> = [];
  await listWorkspaceStaticFiles(resolvedBase, resolvedBase, fileList);
  fileList.sort((a, b) => a.rel.localeCompare(b.rel));

  const issues: SiteIssue[] = params.structure ? [...params.structure.issues] : [];
  let checkedFiles = 0;

  for (const f of fileList) {
    const abs = path.resolve(resolvedBase, f.rel);
    if (!abs.startsWith(resolvedBase + path.sep)) continue;
    const ext = path.posix.extname(f.rel).toLowerCase();
    if (!ALLOWED_STATIC_EXTENSIONS.has(ext) && ext !== '.svg') {
      issues.push({
        file: f.rel,
        severity: 'warning',
        category: 'quality',
        message: `Non-standard static extension "${ext || '(none)'}" found in workspace.`,
      });
      continue;
    }

    const content = await fs.readFile(abs, 'utf8').catch(() => '');
    checkedFiles += 1;

    if (ext === '.js' || ext === '.mjs') {
      try {
        await esbuild.transform(content, {
          loader: 'js',
          target: 'es2020',
          logLevel: 'silent',
        });
      } catch (err) {
        const eb = err as { errors?: esbuild.Message[] };
        if (Array.isArray(eb.errors) && eb.errors.length > 0) {
          for (const e of eb.errors.slice(0, 5)) {
            issues.push({
              file: f.rel,
              line: e.location?.line,
              column: e.location?.column,
              severity: 'error',
              category: 'syntax',
              message: redactSecretsInText(e.text),
            });
          }
        } else {
          issues.push({
            file: f.rel,
            severity: 'error',
            category: 'syntax',
            message: redactSecretsInText(err instanceof Error ? err.message : 'JS syntax error'),
          });
        }
      }

      if (/\beval\s*\(|\bnew\s+Function\s*\(/.test(content)) {
        issues.push({
          file: f.rel,
          severity: 'warning',
          category: 'security',
          message: 'Avoid eval() or new Function() in client-side scripts.',
        });
      }
      if (/\bdocument\.write\s*\(/.test(content)) {
        issues.push({
          file: f.rel,
          severity: 'warning',
          category: 'security',
          message: 'Avoid document.write(); use DOM methods (createElement/textContent).',
        });
      }
      if (/\.(?:innerHTML|outerHTML)\s*=/.test(content)) {
        issues.push({
          file: f.rel,
          severity: 'info',
          category: 'security',
          message: 'Uses innerHTML/outerHTML — prefer textContent or createElement when rendering dynamic text.',
        });
      }
    } else if (ext === '.json' || ext === '.webmanifest') {
      try {
        JSON.parse(content);
      } catch (err) {
        issues.push({
          file: f.rel,
          severity: 'error',
          category: 'syntax',
          message: `Invalid JSON: ${err instanceof Error ? err.message : 'parse error'}`,
        });
      }
    } else if (ext === '.css') {
      checkCssBalance(content, f.rel, issues);
    } else if (ext === '.html' || ext === '.htm') {
      const $ = cheerio.load(content);
      const imgsMissingAlt = $('img:not([alt])').length;
      if (imgsMissingAlt > 0) {
        issues.push({
          file: f.rel,
          severity: 'warning',
          category: 'accessibility',
          message: `${imgsMissingAlt} <img> element(s) missing alt attribute.`,
        });
      }
      const seenIds = new Set<string>();
      const dupIds = new Set<string>();
      $('[id]').each((_, el) => {
        const id = ($(el).attr('id') || '').trim();
        if (!id) return;
        if (seenIds.has(id)) dupIds.add(id);
        seenIds.add(id);
      });
      if (dupIds.size > 0) {
        issues.push({
          file: f.rel,
          severity: 'warning',
          category: 'quality',
          message: `Duplicate HTML id attribute(s): ${Array.from(dupIds).slice(0, 5).join(', ')}.`,
        });
      }
      // Check inline JS syntax inside <script> tags without src
      const inlineScripts = $('script:not([src])');
      for (let i = 0; i < inlineScripts.length; i += 1) {
        const node = inlineScripts.eq(i);
        const type = (node.attr('type') || '').toLowerCase();
        if (type && !['text/javascript', 'application/javascript', 'module'].includes(type)) {
          if (type === 'application/ld+json') {
            try {
              JSON.parse(node.text().trim() || '{}');
            } catch (err) {
              issues.push({
                file: f.rel,
                severity: 'error',
                category: 'syntax',
                message: `Invalid JSON-LD block: ${err instanceof Error ? err.message : 'parse error'}`,
              });
            }
          }
          continue;
        }
        const js = node.text();
        if (!js.trim()) continue;
        try {
          await esbuild.transform(js, { loader: 'js', target: 'es2020', logLevel: 'silent' });
        } catch (err) {
          const eb = err as { errors?: esbuild.Message[] };
          issues.push({
            file: f.rel,
            severity: 'error',
            category: 'syntax',
            message: `Inline <script> syntax error: ${redactSecretsInText(eb.errors?.[0]?.text || (err instanceof Error ? err.message : 'syntax error'))}`,
          });
        }
      }
    } else if (ext === '.sh') {
      const firstLine = content.split(/\r?\n/)[0] || '';
      if (!firstLine.startsWith('#!')) {
        issues.push({
          file: f.rel,
          line: 1,
          severity: 'warning',
          category: 'quality',
          message: 'Shell script missing shebang (e.g., #!/usr/bin/env bash or #!/bin/sh).',
        });
      }
      if (/\brm\s+-rf\s+\/(\s|$)/.test(content)) {
        issues.push({
          file: f.rel,
          severity: 'error',
          category: 'security',
          message: 'Blocked destructive root deletion pattern in shell script.',
        });
      }
    }
  }

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;
  const infoCount = issues.filter((i) => i.severity === 'info').length;
  const rawScore = 100 - errorCount * 18 - warningCount * 5 - infoCount * 1;
  const qualityScore = Math.max(0, Math.min(100, rawScore));

  return {
    ok: errorCount === 0,
    errorCount,
    warningCount,
    infoCount,
    qualityScore,
    qualityScoreLabel: 'heuristic static quality score (0-100)',
    checkedFiles,
    issues,
  };
}

export async function buildAndPackageStaticWebsite(params: {
  ownerId: string;
  projectId: string;
  title?: string;
  files?: StaticSiteFileInput[];
  cleanWorkspace?: boolean;
}): Promise<BuiltStaticWebsiteResult> {
  const projectTitle = params.title || 'Static Website';
  const errors: string[] = [];
  let writtenFiles: Array<{ path: string; sizeBytes: number }> = [];
  let rejectedFiles: Array<{ path: string; reason: string }> = [];

  if (params.files && params.files.length > 0) {
    const wr = await writeWebsiteProjectFiles({
      ownerId: params.ownerId,
      projectId: params.projectId,
      files: params.files,
      cleanWorkspace: params.cleanWorkspace,
    });
    writtenFiles = wr.written;
    rejectedFiles = wr.rejected;
    for (const rej of rejList(wr.rejected)) errors.push(rej);
  }

  const workspaceDir = await ensureWorkspace(params.ownerId, params.projectId);
  const structure = await validateStaticSiteStructure({
    ownerId: params.ownerId,
    projectId: params.projectId,
  });
  const lint = await debugAndLintStaticSite({
    ownerId: params.ownerId,
    projectId: params.projectId,
    structure,
  });

  if (!structure.hasIndexHtml) {
    errors.push('Cannot build preview: index.html is missing.');
    return {
      ok: false,
      projectTitle,
      workspaceDir,
      previewVerified: false,
      previewByteSize: 0,
      structure,
      lint,
      writtenFiles,
      rejectedFiles,
      errors,
    };
  }

  const buildRec = await runStaticBuild({
    ownerId: params.ownerId,
    projectId: params.projectId,
    pureStatic: true,
  });

  if (buildRec.status !== 'succeeded') {
    for (const e of buildRec.errors) {
      errors.push(e.message);
    }
    return {
      ok: false,
      projectTitle,
      workspaceDir,
      build: {
        buildId: buildRec.buildId,
        status: buildRec.status,
        durationMs: buildRec.durationMs,
        totalSizeBytes: buildRec.totalSizeBytes,
        outputs: buildRec.outputs,
      },
      previewVerified: false,
      previewByteSize: 0,
      structure,
      lint,
      writtenFiles,
      rejectedFiles,
      errors,
    };
  }

  const previewCheck = await readPreviewAsset(buildRec.buildId, 'index.html');
  const previewVerified = Boolean(previewCheck && previewCheck.buffer.byteLength > 0);
  const zipCheck = await buildDistZipBuffer(buildRec.buildId, params.ownerId);

  return {
    ok: previewVerified && errors.length === 0 && lint.errorCount === 0,
    projectTitle,
    workspaceDir,
    build: {
      buildId: buildRec.buildId,
      status: buildRec.status,
      durationMs: buildRec.durationMs,
      previewUrl: buildRec.previewUrl,
      downloadUrl: buildRec.downloadUrl,
      totalSizeBytes: buildRec.totalSizeBytes,
      outputs: buildRec.outputs,
      zipSizeBytes: zipCheck?.buffer.byteLength,
    },
    previewVerified,
    previewByteSize: previewCheck?.buffer.byteLength || 0,
    structure,
    lint,
    writtenFiles,
    rejectedFiles,
    errors,
  };
}

function rejList(rejected: Array<{ path: string; reason: string }>): string[] {
  return rejected.map((r) => `Rejected "${r.path}": ${r.reason}`);
}

export function buildStaticWebsitePromptInstructions(userPrompt: string): string {
  return [
    `User request: ${userPrompt}`,
    '',
    'You are building a REAL, complete, production-quality **PURE STATIC** website (NO React, NO Vite, NO TypeScript, NO JSX, NO Tailwind build step, NO backend server code, NO external bundler required).',
    'Allowed file formats ONLY: .html, .htm, .css, .js, .mjs, .json, .sh, .md, .txt, .xml, .svg, .csv, .webmanifest.',
    'Forbidden: .tsx, .ts, .jsx, .vue, .svelte, .php, .py, .env, keys, or secrets.',
    '',
    'Requirements:',
    '1. Always include a root `index.html` with `<!DOCTYPE html>`, `<html lang="en">`, `<meta charset="UTF-8">`, `<meta name="viewport" content="width=device-width, initial-scale=1.0">`, and a meaningful `<title>`.',
    '2. Organize cleanly into folders (for example: `index.html`, `css/styles.css`, `js/app.js`, `data/content.json`, optional secondary pages like `about.html`, `README.md`, and `scripts/serve.sh` with `#!/bin/sh`).',
    '3. Every local `<link href>`, `<script src>`, `<img src>`, and `<a href>` MUST point to a file you actually include in `files`. Avoid broken links and avoid external unverified image URLs (use inline crisp SVGs or clean CSS gradients/layouts).',
    '4. Write genuine, interactive vanilla JavaScript (navigation, filters, modals, smooth scroll, form validation, theme toggle, data rendering from JSON when appropriate) with zero syntax errors.',
    '5. Use clean semantic HTML, accessible alt text and aria labels, unique element IDs, responsive CSS Grid/Flexbox, cohesive color system, strong typography, and crisp hover/transition polish.',
    '6. Avoid `eval()`, `new Function()`, `document.write()`, and unsafe `javascript:` URLs. Prefer `textContent` / `createElement` over `innerHTML`.',
    '7. Output a concise overview followed by EXACTLY ONE fenced block using the info string `json:website-files` matching this schema:',
    '```json:website-files',
    '{',
    '  "title": "Short Project Title",',
    '  "summary": "Brief description of pages, styles, scripts, and data files.",',
    '  "files": [',
    '    { "path": "index.html", "content": "..." },',
    '    { "path": "css/styles.css", "content": "..." },',
    '    { "path": "js/app.js", "content": "..." },',
    '    { "path": "data/content.json", "content": "{}" },',
    '    { "path": "scripts/serve.sh", "content": "#!/bin/sh\\npython3 -m http.server 8000\\n" },',
    '    { "path": "README.md", "content": "..." }',
    '  ]',
    '}',
    '```',
  ].join('\n');
}

export function buildStaticWebsiteRepairPrompt(params: {
  originalPrompt: string;
  previousFiles: StaticSiteFileInput[];
  issues: SiteIssue[];
}): string {
  const errorLines = params.issues
    .filter((i) => i.severity === 'error' || i.severity === 'warning')
    .slice(0, 20)
    .map((i) => `- [${i.severity.toUpperCase()}] ${i.file}${i.line ? `:${i.line}` : ''}: ${i.message}`)
    .join('\n');
  const fileManifest = params.previousFiles.map((f) => `- ${f.path} (${f.content.length} chars)`).join('\n');
  return [
    `Original request: ${params.originalPrompt}`,
    '',
    'Static validation/lint found the following real issues that need fixing before delivering the website:',
    errorLines,
    '',
    'Current files:',
    fileManifest,
    '',
    'Return the corrected COMPLETE set of files inside a single ```json:website-files block (pure HTML, CSS, JS, JSON, SH, MD only). Fix every error above and keep all working features intact.',
  ].join('\n');
}

export function formatWebsiteBuildSummaryMarkdown(params: {
  title: string;
  aiIntro: string;
  result: BuiltStaticWebsiteResult;
  repaired: boolean;
}): string {
  const { result, title, aiIntro, repaired } = params;
  const lines: string[] = [];

  if (aiIntro.trim()) {
    lines.push(aiIntro.trim());
    lines.push('');
  } else {
    lines.push(`### ${title}`);
    lines.push('');
  }

  const statusText = result.ok
    ? 'Ready — static build, preview check, and ZIP package succeeded'
    : result.build?.status === 'succeeded'
      ? `Built with ${result.lint.errorCount} error(s) — review findings below`
      : 'Build could not complete cleanly — review errors below';

  lines.push(`**Build Status:** ${statusText}${repaired ? ' (auto-repaired after validation)' : ''}`);
  lines.push(
    `**Files:** ${result.structure.totalFiles} files (${(result.structure.totalBytes / 1024).toFixed(1)} KB)` +
      (result.structure.folders.length > 0 ? ` · Folders: \`${result.structure.folders.join('`, `')}\`` : ''),
  );
  const typeSummary = Object.entries(result.structure.filesByType)
    .map(([ext, count]) => `${ext} (${count})`)
    .join(', ');
  if (typeSummary) {
    lines.push(`**Formats:** ${typeSummary}`);
  }
  lines.push(
    `**Checks:** Structure ${result.structure.ok ? 'passed' : 'needs attention'} · ` +
      `Errors: ${result.lint.errorCount} · Warnings: ${result.lint.warningCount} · ` +
      `Quality: ${result.lint.qualityScore}/100 (${result.lint.qualityScoreLabel}) · ` +
      `Preview: ${result.previewVerified ? `verified (${result.previewByteSize} bytes)` : 'not verified'}` +
      (result.build?.zipSizeBytes ? ` · ZIP: ${(result.build.zipSizeBytes / 1024).toFixed(1)} KB` : ''),
  );

  if (result.writtenFiles.length > 0) {
    lines.push('');
    lines.push('**Generated Structure:**');
    for (const f of result.writtenFiles.slice(0, 25)) {
      lines.push(`- \`${f.path}\` (${(f.sizeBytes / 1024).toFixed(1)} KB)`);
    }
    if (result.writtenFiles.length > 25) {
      lines.push(`- …and ${result.writtenFiles.length - 25} more files`);
    }
  }

  if (result.rejectedFiles.length > 0) {
    lines.push('');
    lines.push('**Skipped / Rejected Files:**');
    for (const rej of result.rejectedFiles.slice(0, 10)) {
      lines.push(`- \`${rej.path}\`: ${rej.reason}`);
    }
  }

  const significantIssues = result.lint.issues.filter(
    (i) => i.severity === 'error' || i.severity === 'warning',
  );
  if (significantIssues.length > 0) {
    lines.push('');
    lines.push('**Validation & Lint Findings:**');
    for (const iss of significantIssues.slice(0, 12)) {
      lines.push(
        `- **${iss.severity.toUpperCase()}** \`${iss.file}${iss.line ? `:${iss.line}` : ''}\` (${iss.category}): ${iss.message}`,
      );
    }
    if (significantIssues.length > 12) {
      lines.push(`- …and ${significantIssues.length - 12} more findings`);
    }
  }

  if (result.errors.length > 0 && significantIssues.length === 0) {
    lines.push('');
    lines.push('**Errors:**');
    for (const e of result.errors.slice(0, 8)) {
      lines.push(`- ${e}`);
    }
  }

  return lines.join('\n');
}
