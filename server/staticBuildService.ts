import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import * as esbuild from 'esbuild';
import { ensureWorkspace } from './sandboxRunner.ts';
import { isSensitiveArchivePath, sanitizeArchiveEntryPath } from './zipService.ts';

export interface StaticBuildRecord {
  buildId: string;
  ownerId: string;
  projectId: string;
  status: 'succeeded' | 'failed';
  durationMs: number;
  entryPoint?: string;
  outDir: string;
  outputs: Array<{ path: string; sizeBytes: number }>;
  totalSizeBytes: number;
  logs: string[];
  errors: Array<{ file?: string; line?: number; column?: number; message: string }>;
  warnings: Array<{ file?: string; line?: number; message: string }>;
  previewUrl?: string;
  downloadUrl?: string;
  builtAt: string;
  expiresAt: number;
}

const BUILD_ROOT = path.join(os.tmpdir(), 'hyper-copilot-static-builds');
const BUILD_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_BUILDS = 30;
const BUILD_STORE = new Map<string, StaticBuildRecord>();

const VENDOR_RE = /(^|\/)(node_modules|\.git|\.next|dist|build|coverage|__pycache__)(\/|$)/i;
const SCRIPT_SRC_RE = /<script\b([^>]*?)\bsrc\s*=\s*["']([^"']+)["']([^>]*)>\s*<\/script>/gi;

function purgeExpiredBuilds(): void {
  const now = Date.now();
  for (const [id, rec] of BUILD_STORE.entries()) {
    if (rec.expiresAt <= now) {
      BUILD_STORE.delete(id);
      void fs.rm(rec.outDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function copyStaticAssets(srcDir: string, curDir: string, outDir: string, skipRels: Set<string>, logs: string[]): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(curDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const abs = path.join(curDir, entry.name);
    const rel = path.relative(srcDir, abs).replace(/\\/g, '/');
    if (VENDOR_RE.test(rel) || isSensitiveArchivePath(rel) || skipRels.has(rel)) continue;
    if (entry.isDirectory()) {
      await copyStaticAssets(srcDir, abs, outDir, skipRels, logs);
    } else if (entry.isFile()) {
      // Do not copy raw TS/TSX/JSX source into static dist; they get bundled by esbuild
      if (/\.(tsx?|jsx|mts|cts)$/i.test(rel)) continue;
      const dest = path.join(outDir, rel);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.copyFile(abs, dest);
      logs.push(`copied ${rel}`);
    }
  }
}

async function collectOutputs(rootDir: string, curDir: string, out: Array<{ path: string; sizeBytes: number }>): Promise<void> {
  const entries = await fs.readdir(curDir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const abs = path.join(curDir, e.name);
    const rel = path.relative(rootDir, abs).replace(/\\/g, '/');
    if (e.isDirectory()) {
      await collectOutputs(rootDir, abs, out);
    } else if (e.isFile()) {
      const st = await fs.stat(abs);
      out.push({ path: rel, sizeBytes: st.size });
    }
  }
}

function guessMime(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html; charset=utf-8';
  if (lower.endsWith('.js') || lower.endsWith('.mjs')) return 'text/javascript; charset=utf-8';
  if (lower.endsWith('.css')) return 'text/css; charset=utf-8';
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8';
  if (lower.endsWith('.webmanifest')) return 'application/manifest+json; charset=utf-8';
  if (lower.endsWith('.md')) return 'text/markdown; charset=utf-8';
  if (lower.endsWith('.sh')) return 'text/x-shellscript; charset=utf-8';
  if (lower.endsWith('.csv')) return 'text/csv; charset=utf-8';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.ico')) return 'image/x-icon';
  if (lower.endsWith('.woff2')) return 'font/woff2';
  if (lower.endsWith('.woff')) return 'font/woff';
  if (lower.endsWith('.txt')) return 'text/plain; charset=utf-8';
  if (lower.endsWith('.xml')) return 'application/xml; charset=utf-8';
  return 'application/octet-stream';
}

export async function runStaticBuild(params: {
  ownerId: string;
  projectId: string;
  entryPoint?: string;
  pureStatic?: boolean;
}): Promise<StaticBuildRecord> {
  purgeExpiredBuilds();
  const t0 = Date.now();
  const workspaceDir = await ensureWorkspace(params.ownerId, params.projectId);
  const buildId = `bld_${crypto.randomBytes(8).toString('hex')}`;
  const outDir = path.join(BUILD_ROOT, buildId);
  await fs.mkdir(outDir, { recursive: true });

  const logs: string[] = [];
  const errors: StaticBuildRecord['errors'] = [];
  const warnings: StaticBuildRecord['warnings'] = [];
  let detectedEntry: string | undefined;

  const indexHtmlPath = path.join(workspaceDir, 'index.html');
  const hasIndexHtml = await fs.access(indexHtmlPath).then(() => true).catch(() => false);
  const publicDir = path.join(workspaceDir, 'public');
  const hasPublicDir = await fs.access(publicDir).then(() => true).catch(() => false);

  try {
    const candidateEntries = [
      params.entryPoint,
      'src/main.tsx',
      'src/main.ts',
      'src/main.jsx',
      'src/main.js',
      'src/index.tsx',
      'src/index.ts',
      'src/index.jsx',
      'src/index.js',
      'main.tsx',
      'main.ts',
      'main.jsx',
      'main.js',
      'index.tsx',
      'index.ts',
      'index.jsx',
      'index.js',
      'app.tsx',
      'app.ts',
      'app.jsx',
      'app.js',
    ].filter(Boolean) as string[];

    // Check script src inside index.html first if present
    let htmlContent = '';
    if (hasIndexHtml) {
      htmlContent = await fs.readFile(indexHtmlPath, 'utf8');
      SCRIPT_SRC_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = SCRIPT_SRC_RE.exec(htmlContent)) !== null) {
        const src = m[2].trim();
        if (/^https?:\/\//i.test(src) || src.startsWith('//')) continue;
        const cleanSrc = sanitizeArchiveEntryPath(src.replace(/^\.?\/+/, ''));
        if (cleanSrc && /\.(tsx?|jsx|mjs|js)$/i.test(cleanSrc)) {
          candidateEntries.unshift(cleanSrc);
        }
      }
    }

    // Find first existing entry file
    for (const rel of candidateEntries) {
      const clean = sanitizeArchiveEntryPath(rel);
      if (!clean || isSensitiveArchivePath(clean)) continue;
      const abs = path.join(workspaceDir, clean);
      if (!abs.startsWith(path.resolve(workspaceDir) + path.sep)) continue;
      const exists = await fs.access(abs).then(() => true).catch(() => false);
      if (exists) {
        detectedEntry = clean;
        break;
      }
    }

    if (!hasIndexHtml && !detectedEntry) {
      errors.push({
        message:
          'No index.html or JS/TS entry file found in the workspace. Sync a ZIP project or create index.html / src/main.tsx first.',
      });
    } else {
      const skipRels = new Set<string>(['index.html']);
      let bundledJsRel: string | null = null;
      let bundledCssRel: string | null = null;

      // Only bundle with esbuild when not in pureStatic mode and entry is TS/TSX/JSX, OR when index.html references a module/local script needing bundle
      const needsBundle =
        !params.pureStatic &&
        Boolean(detectedEntry) &&
        (/\.(tsx?|jsx|mjs)$/i.test(detectedEntry!) ||
          /type\s*=\s*["']module["']/i.test(htmlContent) ||
          !hasIndexHtml);

      if (detectedEntry && needsBundle) {
        logs.push(`esbuild bundling entry: ${detectedEntry}`);
        try {
          const result = await esbuild.build({
            entryPoints: [path.join(workspaceDir, detectedEntry)],
            bundle: true,
            minify: true,
            sourcemap: false,
            format: 'esm',
            target: 'es2020',
            outfile: path.join(outDir, 'assets', 'bundle.js'),
            logLevel: 'silent',
            jsx: 'automatic',
            loader: {
              '.png': 'dataurl',
              '.jpg': 'dataurl',
              '.jpeg': 'dataurl',
              '.webp': 'dataurl',
              '.gif': 'dataurl',
              '.svg': 'dataurl',
              '.woff2': 'dataurl',
            },
          });

          bundledJsRel = 'assets/bundle.js';
          logs.push('built assets/bundle.js');
          skipRels.add(detectedEntry);

          for (const w of result.warnings) {
            warnings.push({
              file: w.location?.file,
              line: w.location?.line,
              message: w.text,
            });
          }

          const cssPath = path.join(outDir, 'assets', 'bundle.css');
          const hasCss = await fs.access(cssPath).then(() => true).catch(() => false);
          if (hasCss) {
            bundledCssRel = 'assets/bundle.css';
            logs.push('built assets/bundle.css');
          }
        } catch (err) {
          const ebErr = err as { errors?: esbuild.Message[]; warnings?: esbuild.Message[]; message?: string };
          if (Array.isArray(ebErr.errors) && ebErr.errors.length > 0) {
            for (const e of ebErr.errors) {
              errors.push({
                file: e.location?.file,
                line: e.location?.line,
                column: e.location?.column,
                message: e.text,
              });
            }
          } else {
            errors.push({ message: err instanceof Error ? err.message : 'Static bundle build failed.' });
          }
        }
      }

      if (errors.length === 0) {
        if (hasPublicDir) {
          await copyStaticAssets(publicDir, publicDir, outDir, new Set(), logs);
        }
        await copyStaticAssets(workspaceDir, workspaceDir, outDir, skipRels, logs);

        if (hasIndexHtml) {
          let finalHtml = htmlContent;
          if (bundledJsRel && detectedEntry) {
            const escapedEntry = detectedEntry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const scriptRe = new RegExp(
              `<script\\b[^>]*src\\s*=\\s*["']\\.?\\/?${escapedEntry}["'][^>]*>\\s*<\\/script>`,
              'i',
            );
            const bundleTag = `<script type="module" src="./${bundledJsRel}"></script>`;
            if (scriptRe.test(finalHtml)) {
              finalHtml = finalHtml.replace(scriptRe, bundleTag);
            } else {
              finalHtml = /<\/body>/i.test(finalHtml)
                ? finalHtml.replace(/<\/body>/i, `${bundleTag}\n</body>`)
                : `${finalHtml}\n${bundleTag}`;
            }
          }
          if (bundledCssRel) {
            const cssTag = `<link rel="stylesheet" href="./${bundledCssRel}" />`;
            if (!finalHtml.includes(bundledCssRel)) {
              finalHtml = /<\/head>/i.test(finalHtml)
                ? finalHtml.replace(/<\/head>/i, `${cssTag}\n</head>`)
                : `${cssTag}\n${finalHtml}`;
            }
          }
          await fs.writeFile(path.join(outDir, 'index.html'), finalHtml, 'utf8');
          logs.push('wrote index.html');
        } else if (bundledJsRel) {
          const generatedHtml = [
            '<!doctype html>',
            '<html lang="en">',
            '<head>',
            '  <meta charset="UTF-8" />',
            '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
            '  <title>Static Build Preview</title>',
            bundledCssRel ? `  <link rel="stylesheet" href="./${bundledCssRel}" />` : '',
            '</head>',
            '<body>',
            '  <div id="root"></div>',
            `  <script type="module" src="./${bundledJsRel}"></script>`,
            '</body>',
            '</html>',
          ].filter(Boolean).join('\n');
          await fs.writeFile(path.join(outDir, 'index.html'), generatedHtml, 'utf8');
          logs.push('generated index.html shell');
        }
      }
    }
  } catch (err) {
    errors.push({ message: err instanceof Error ? err.message : 'Unexpected static build failure.' });
  }

  const outputs: Array<{ path: string; sizeBytes: number }> = [];
  if (errors.length === 0) {
    await collectOutputs(outDir, outDir, outputs);
    outputs.sort((a, b) => a.path.localeCompare(b.path));
  } else {
    await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
  }

  const totalSizeBytes = outputs.reduce((acc, o) => acc + o.sizeBytes, 0);
  const status: StaticBuildRecord['status'] = errors.length === 0 && outputs.length > 0 ? 'succeeded' : 'failed';

  if (BUILD_STORE.size >= MAX_BUILDS) {
    const oldest = BUILD_STORE.keys().next().value;
    if (oldest) {
      const oldRec = BUILD_STORE.get(oldest);
      BUILD_STORE.delete(oldest);
      if (oldRec) void fs.rm(oldRec.outDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  const record: StaticBuildRecord = {
    buildId,
    ownerId: params.ownerId,
    projectId: params.projectId,
    status,
    durationMs: Date.now() - t0,
    entryPoint: detectedEntry,
    outDir,
    outputs,
    totalSizeBytes,
    logs,
    errors,
    warnings,
    previewUrl: status === 'succeeded' ? `/api/preview/${buildId}/` : undefined,
    downloadUrl: status === 'succeeded' ? `/api/build/${buildId}/download` : undefined,
    builtAt: new Date().toISOString(),
    expiresAt: Date.now() + BUILD_TTL_MS,
  };
  BUILD_STORE.set(buildId, record);
  return record;
}

export function getStaticBuild(buildId: string, ownerId?: string): StaticBuildRecord | null {
  purgeExpiredBuilds();
  const rec = BUILD_STORE.get(buildId);
  if (!rec) return null;
  if (ownerId && rec.ownerId !== ownerId) return null;
  return rec;
}

export function toPublicBuildSummary(rec: StaticBuildRecord) {
  return {
    buildId: rec.buildId,
    projectId: rec.projectId,
    status: rec.status,
    durationMs: rec.durationMs,
    entryPoint: rec.entryPoint,
    outputs: rec.outputs,
    totalSizeBytes: rec.totalSizeBytes,
    logs: rec.logs,
    errors: rec.errors,
    warnings: rec.warnings,
    previewUrl: rec.previewUrl,
    downloadUrl: rec.downloadUrl,
    builtAt: rec.builtAt,
  };
}

export async function readPreviewAsset(
  buildId: string,
  subPath: string,
): Promise<{ contentType: string; buffer: Buffer } | null> {
  const rec = getStaticBuild(buildId);
  if (!rec || rec.status !== 'succeeded') return null;
  const requested = subPath.replace(/^\/+/, '') || 'index.html';
  const clean = sanitizeArchiveEntryPath(requested);
  if (!clean || isSensitiveArchivePath(clean)) return null;
  const resolvedBase = path.resolve(rec.outDir);
  let target = path.resolve(resolvedBase, clean);
  if (!target.startsWith(resolvedBase + path.sep)) return null;
  try {
    const buffer = await fs.readFile(target);
    return { contentType: guessMime(clean), buffer };
  } catch {
    // SPA fallback to index.html for clean client routes without file extensions
    if (!path.extname(clean)) {
      const idxTarget = path.resolve(resolvedBase, 'index.html');
      try {
        const buffer = await fs.readFile(idxTarget);
        return { contentType: 'text/html; charset=utf-8', buffer };
      } catch {
        return null;
      }
    }
    return null;
  }
}

export async function buildDistZipBuffer(
  buildId: string,
  ownerId: string,
): Promise<{ filename: string; buffer: Buffer } | null> {
  const rec = getStaticBuild(buildId, ownerId);
  if (!rec || rec.status !== 'succeeded') return null;
  const zip = new JSZip();
  for (const out of rec.outputs) {
    const clean = sanitizeArchiveEntryPath(out.path);
    if (!clean || isSensitiveArchivePath(clean)) continue;
    const data = await fs.readFile(path.join(rec.outDir, clean));
    zip.file(clean, data);
  }
  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
  return {
    filename: `static-build-${rec.buildId.slice(4, 12)}.zip`,
    buffer,
  };
}
