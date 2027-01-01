import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import * as esbuild from 'esbuild';
import {
  ensureWorkspace,
  getWorkspaceDir,
} from './sandboxRunner.ts';
import {
  getStoredArchive,
  isSensitiveArchivePath,
  redactSecretsInText,
  sanitizeArchiveEntryPath,
} from './zipService.ts';

export interface WorkspaceFileInfo {
  path: string;
  sizeBytes: number;
  lines: number;
  language: string;
  isBinary: boolean;
  updatedAt: string;
}

export interface WorkspaceLintIssue {
  ruleId: string;
  severity: 'error' | 'warning' | 'info';
  source: 'esbuild' | 'static-rule' | 'json-parse';
  line: number;
  column?: number;
  message: string;
  snippet?: string;
}

export interface WorkspaceLintResult {
  path: string;
  lineRange?: { startLine: number; endLine: number };
  loader: string;
  ok: boolean;
  errorCount: number;
  warningCount: number;
  infoCount: number;
  issues: WorkspaceLintIssue[];
  checkedAt: string;
}

const MAX_LIST_FILES = 500;
const MAX_SINGLE_FILE_BYTES = 500_000;
const VENDOR_SKIP_RE = /(^|\/)(node_modules|\.git|\.next|coverage|__pycache__|\.venv|venv|\.turbo|\.cache)(\/|$)/i;
const BINARY_EXT_RE =
  /\.(png|jpe?g|webp|gif|bmp|ico|pdf|zip|gz|tar|rar|7z|mp3|mp4|mov|webm|wav|woff2?|ttf|otf|eot|exe|dll|so|dylib|class|pyc|wasm|sqlite|db)$/i;

function detectLang(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tsx')) return 'TSX';
  if (lower.endsWith('.ts') || lower.endsWith('.mts') || lower.endsWith('.cts')) return 'TypeScript';
  if (lower.endsWith('.jsx')) return 'JSX';
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return 'JavaScript';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'HTML';
  if (lower.endsWith('.css') || lower.endsWith('.scss')) return 'CSS';
  if (lower.endsWith('.json')) return 'JSON';
  if (lower.endsWith('.md') || lower.endsWith('.mdx')) return 'Markdown';
  if (lower.endsWith('.svg')) return 'SVG';
  if (lower.endsWith('.py')) return 'Python';
  if (lower.endsWith('.sql')) return 'SQL';
  if (lower.endsWith('.yml') || lower.endsWith('.yaml')) return 'YAML';
  if (lower.endsWith('.sh')) return 'Shell';
  return 'Text';
}

function guessLoader(filePath: string): esbuild.Loader | null {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tsx')) return 'tsx';
  if (lower.endsWith('.ts') || lower.endsWith('.mts') || lower.endsWith('.cts')) return 'ts';
  if (lower.endsWith('.jsx')) return 'jsx';
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return 'js';
  if (lower.endsWith('.css')) return 'css';
  if (lower.endsWith('.json')) return 'json';
  return null;
}

function guessMimeType(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html; charset=utf-8';
  if (lower.endsWith('.css')) return 'text/css; charset=utf-8';
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return 'text/javascript; charset=utf-8';
  if (lower.endsWith('.ts') || lower.endsWith('.tsx') || lower.endsWith('.jsx')) return 'text/plain; charset=utf-8';
  if (lower.endsWith('.md')) return 'text/markdown; charset=utf-8';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.ico')) return 'image/x-icon';
  if (lower.endsWith('.woff2')) return 'font/woff2';
  return 'application/octet-stream';
}

function resolveSafeWorkspaceTarget(baseDir: string, rawPath: string): { cleanRel: string; absPath: string } | null {
  const cleanRel = sanitizeArchiveEntryPath(rawPath);
  if (!cleanRel) return null;
  if (isSensitiveArchivePath(cleanRel)) return null;
  if (VENDOR_SKIP_RE.test(cleanRel)) return null;
  const resolvedBase = path.resolve(baseDir);
  const absPath = path.resolve(resolvedBase, cleanRel);
  if (!absPath.startsWith(resolvedBase + path.sep)) return null;
  return { cleanRel, absPath };
}

function buildUnifiedDiff(before: string, after: string, filePath: string): {
  linesAdded: number;
  linesRemoved: number;
  diffPreview: string;
} {
  const beforeLines = before === '' ? [] : before.split('\n');
  const afterLines = after === '' ? [] : after.split('\n');

  let prefix = 0;
  const maxPrefix = Math.min(beforeLines.length, afterLines.length);
  while (prefix < maxPrefix && beforeLines[prefix] === afterLines[prefix]) prefix += 1;

  let suffix = 0;
  const maxSuffix = Math.min(beforeLines.length - prefix, afterLines.length - prefix);
  while (
    suffix < maxSuffix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const removed = beforeLines.slice(prefix, beforeLines.length - suffix);
  const added = afterLines.slice(prefix, afterLines.length - suffix);
  const header = `--- a/${filePath}\n+++ b/${filePath}\n@@ -${prefix + 1},${removed.length} +${prefix + 1},${added.length} @@`;
  const ctxBefore = beforeLines.slice(Math.max(0, prefix - 2), prefix).map((l) => ` ${l}`);
  const remLines = removed.slice(0, 40).map((l) => `-${l}`);
  const addLines = added.slice(0, 40).map((l) => `+${l}`);
  const ctxAfter = afterLines
    .slice(afterLines.length - suffix, Math.min(afterLines.length, afterLines.length - suffix + 2))
    .map((l) => ` ${l}`);

  const lines = [header, ...ctxBefore, ...remLines, ...addLines, ...ctxAfter];
  if (removed.length > 40 || added.length > 40) lines.push('... (diff truncated)');
  return {
    linesAdded: added.length,
    linesRemoved: removed.length,
    diffPreview: redactSecretsInText(lines.join('\n')).slice(0, 4000),
  };
}

async function walkWorkspace(rootDir: string, currentDir: string, out: WorkspaceFileInfo[]): Promise<void> {
  if (out.length >= MAX_LIST_FILES) return;
  let entries;
  try {
    entries = await fs.readdir(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (out.length >= MAX_LIST_FILES) return;
    const abs = path.join(currentDir, entry.name);
    const rel = path.relative(rootDir, abs).replace(/\\/g, '/');
    if (VENDOR_SKIP_RE.test(rel) || isSensitiveArchivePath(rel)) continue;
    if (entry.isDirectory()) {
      await walkWorkspace(rootDir, abs, out);
    } else if (entry.isFile()) {
      try {
        const stat = await fs.stat(abs);
        const isBinary = BINARY_EXT_RE.test(rel);
        let lines = 0;
        if (!isBinary && stat.size <= MAX_SINGLE_FILE_BYTES) {
          const text = await fs.readFile(abs, 'utf8');
          lines = text.length === 0 ? 0 : text.split('\n').length;
        }
        out.push({
          path: rel,
          sizeBytes: stat.size,
          lines,
          language: detectLang(rel),
          isBinary,
          updatedAt: stat.mtime.toISOString(),
        });
      } catch {
        // skip unreadable entry
      }
    }
  }
}

export async function listWorkspaceFiles(ownerId: string, projectId: string): Promise<{
  workspaceDirName: string;
  totalFiles: number;
  files: WorkspaceFileInfo[];
}> {
  const dir = await ensureWorkspace(ownerId, projectId);
  const files: WorkspaceFileInfo[] = [];
  await walkWorkspace(dir, dir, files);
  return {
    workspaceDirName: path.basename(dir),
    totalFiles: files.length,
    files,
  };
}

export async function readWorkspaceFile(
  ownerId: string,
  projectId: string,
  rawPath: string,
): Promise<{ path: string; content: string; lines: number; sizeBytes: number; language: string; updatedAt: string } | { error: string }> {
  const dir = await ensureWorkspace(ownerId, projectId);
  const target = resolveSafeWorkspaceTarget(dir, rawPath);
  if (!target) return { error: 'Invalid, restricted, or sensitive file path.' };
  if (BINARY_EXT_RE.test(target.cleanRel)) {
    return { error: 'Binary files cannot be opened in the text editor. Use download instead.' };
  }
  try {
    const stat = await fs.stat(target.absPath);
    if (!stat.isFile()) return { error: 'Path is not a file.' };
    if (stat.size > MAX_SINGLE_FILE_BYTES) {
      return { error: `File exceeds the ${Math.round(MAX_SINGLE_FILE_BYTES / 1000)} KB editor limit.` };
    }
    const content = await fs.readFile(target.absPath, 'utf8');
    if (content.includes('\0')) {
      return { error: 'File contains binary bytes and cannot be edited as text.' };
    }
    return {
      path: target.cleanRel,
      content,
      lines: content.length === 0 ? 0 : content.split('\n').length,
      sizeBytes: stat.size,
      language: detectLang(target.cleanRel),
      updatedAt: stat.mtime.toISOString(),
    };
  } catch {
    return { error: `File not found in workspace: ${target.cleanRel}` };
  }
}

export async function writeWorkspaceFile(
  ownerId: string,
  projectId: string,
  rawPath: string,
  content: string,
): Promise<
  | { ok: true; path: string; created: boolean; sizeBytes: number; lines: number; linesAdded: number; linesRemoved: number; diffPreview: string }
  | { ok: false; error: string }
> {
  const dir = await ensureWorkspace(ownerId, projectId);
  const target = resolveSafeWorkspaceTarget(dir, rawPath);
  if (!target) return { ok: false, error: 'Refusing to write invalid, vendor, or sensitive file path.' };
  const normalized = content.replace(/\r\n/g, '\n');
  const sizeBytes = Buffer.byteLength(normalized, 'utf8');
  if (sizeBytes > MAX_SINGLE_FILE_BYTES) {
    return { ok: false, error: `File exceeds ${Math.round(MAX_SINGLE_FILE_BYTES / 1000)} KB limit.` };
  }

  let before = '';
  let created = true;
  try {
    before = await fs.readFile(target.absPath, 'utf8');
    created = false;
  } catch {
    created = true;
  }

  await fs.mkdir(path.dirname(target.absPath), { recursive: true });
  await fs.writeFile(target.absPath, normalized, 'utf8');
  const diff = buildUnifiedDiff(before, normalized, target.cleanRel);
  return {
    ok: true,
    path: target.cleanRel,
    created,
    sizeBytes,
    lines: normalized.length === 0 ? 0 : normalized.split('\n').length,
    ...diff,
  };
}

export async function patchWorkspaceFile(
  ownerId: string,
  projectId: string,
  rawPath: string,
  options: {
    startLine?: number;
    endLine?: number;
    replacement?: string;
    search?: string;
    replace?: string;
    replaceAll?: boolean;
  },
): Promise<
  | { ok: true; path: string; content: string; lines: number; sizeBytes: number; linesAdded: number; linesRemoved: number; diffPreview: string; mode: 'line-range' | 'search-replace' }
  | { ok: false; error: string }
> {
  const dir = await ensureWorkspace(ownerId, projectId);
  const target = resolveSafeWorkspaceTarget(dir, rawPath);
  if (!target) return { ok: false, error: 'Invalid, vendor, or sensitive file path.' };

  let current: string;
  try {
    current = (await fs.readFile(target.absPath, 'utf8')).replace(/\r\n/g, '\n');
  } catch {
    return { ok: false, error: `File not found: ${target.cleanRel}` };
  }

  let nextContent: string;
  let mode: 'line-range' | 'search-replace';

  if (typeof options.startLine === 'number' && typeof options.endLine === 'number') {
    const lines = current.split('\n');
    const start = Math.floor(options.startLine);
    const end = Math.floor(options.endLine);
    if (start < 1 || end < start || start > lines.length + 1) {
      return { ok: false, error: `Invalid line range ${start}-${end} (file has ${lines.length} lines).` };
    }
    const clampedEnd = Math.min(end, lines.length);
    const repLines = (options.replacement ?? '').replace(/\r\n/g, '\n').split('\n');
    lines.splice(start - 1, Math.max(0, clampedEnd - (start - 1)), ...repLines);
    nextContent = lines.join('\n');
    mode = 'line-range';
  } else if (typeof options.search === 'string' && options.search.length > 0) {
    const needle = options.search.replace(/\r\n/g, '\n');
    const rep = (options.replace ?? '').replace(/\r\n/g, '\n');
    if (!current.includes(needle)) {
      return { ok: false, error: `Search text not found in "${target.cleanRel}". Read the file first.` };
    }
    nextContent = options.replaceAll
      ? current.split(needle).join(rep)
      : current.replace(needle, () => rep);
    mode = 'search-replace';
  } else {
    return { ok: false, error: 'Provide either (startLine, endLine, replacement) or (search, replace).' };
  }

  const sizeBytes = Buffer.byteLength(nextContent, 'utf8');
  if (sizeBytes > MAX_SINGLE_FILE_BYTES) {
    return { ok: false, error: `Patched file exceeds ${Math.round(MAX_SINGLE_FILE_BYTES / 1000)} KB limit.` };
  }

  await fs.writeFile(target.absPath, nextContent, 'utf8');
  const diff = buildUnifiedDiff(current, nextContent, target.cleanRel);
  return {
    ok: true,
    path: target.cleanRel,
    content: nextContent,
    lines: nextContent.length === 0 ? 0 : nextContent.split('\n').length,
    sizeBytes,
    mode,
    ...diff,
  };
}

export async function renameWorkspaceFile(
  ownerId: string,
  projectId: string,
  rawFrom: string,
  rawTo: string,
): Promise<{ ok: true; from: string; to: string } | { ok: false; error: string }> {
  const dir = await ensureWorkspace(ownerId, projectId);
  const fromTarget = resolveSafeWorkspaceTarget(dir, rawFrom);
  const toTarget = resolveSafeWorkspaceTarget(dir, rawTo);
  if (!fromTarget || !toTarget) {
    return { ok: false, error: 'Invalid, vendor, or sensitive source/destination path.' };
  }
  try {
    await fs.access(fromTarget.absPath);
  } catch {
    return { ok: false, error: `Source file not found: ${fromTarget.cleanRel}` };
  }
  try {
    await fs.access(toTarget.absPath);
    return { ok: false, error: `Destination already exists: ${toTarget.cleanRel}` };
  } catch {
    // destination does not exist — good
  }
  await fs.mkdir(path.dirname(toTarget.absPath), { recursive: true });
  await fs.rename(fromTarget.absPath, toTarget.absPath);
  return { ok: true, from: fromTarget.cleanRel, to: toTarget.cleanRel };
}

export async function deleteWorkspaceFile(
  ownerId: string,
  projectId: string,
  rawPath: string,
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const dir = await ensureWorkspace(ownerId, projectId);
  const target = resolveSafeWorkspaceTarget(dir, rawPath);
  if (!target) return { ok: false, error: 'Invalid, vendor, or sensitive file path.' };
  try {
    await fs.unlink(target.absPath);
    return { ok: true, path: target.cleanRel };
  } catch {
    return { ok: false, error: `File not found in workspace: ${target.cleanRel}` };
  }
}

export async function syncZipArchiveToWorkspace(
  ownerId: string,
  projectId: string,
  archiveId: string,
  options?: { cleanFirst?: boolean },
): Promise<{ ok: true; syncedText: number; syncedBinary: number; skippedSecrets: number; archiveName: string } | { ok: false; error: string }> {
  const arch = getStoredArchive(archiveId, ownerId);
  if (!arch) {
    return { ok: false, error: 'Uploaded ZIP archive not found or expired.' };
  }
  const dir = await ensureWorkspace(ownerId, projectId);
  if (options?.cleanFirst) {
    const existing = await fs.readdir(dir).catch(() => []);
    for (const entry of existing) {
      if (entry === 'node_modules') continue;
      await fs.rm(path.join(dir, entry), { recursive: true, force: true }).catch(() => {});
    }
  }

  let syncedText = 0;
  let syncedBinary = 0;
  for (const f of arch.files) {
    const target = resolveSafeWorkspaceTarget(dir, f.path);
    if (!target) continue;
    await fs.mkdir(path.dirname(target.absPath), { recursive: true });
    await fs.writeFile(target.absPath, f.content, 'utf8');
    syncedText += 1;
  }
  for (const b of arch.binaryEntries) {
    const target = resolveSafeWorkspaceTarget(dir, b.path);
    if (!target) continue;
    await fs.mkdir(path.dirname(target.absPath), { recursive: true });
    await fs.writeFile(target.absPath, b.bytes);
    syncedBinary += 1;
  }

  return {
    ok: true,
    syncedText,
    syncedBinary,
    skippedSecrets: arch.excludedSecrets.length,
    archiveName: arch.name,
  };
}

export async function getWorkspaceFileForDownload(
  ownerId: string,
  projectId: string,
  rawPath: string,
): Promise<{ filename: string; contentType: string; buffer: Buffer } | null> {
  const dir = getWorkspaceDir(ownerId, projectId);
  const target = resolveSafeWorkspaceTarget(dir, rawPath);
  if (!target) return null;
  try {
    const buffer = await fs.readFile(target.absPath);
    const baseName = target.cleanRel.split('/').pop()?.replace(/[^a-zA-Z0-9._ -]/g, '_') || 'file.txt';
    return {
      filename: baseName,
      contentType: guessMimeType(target.cleanRel),
      buffer,
    };
  } catch {
    return null;
  }
}

export async function exportWorkspaceToZipBuffer(
  ownerId: string,
  projectId: string,
): Promise<{ filename: string; buffer: Buffer; fileCount: number }> {
  const dir = await ensureWorkspace(ownerId, projectId);
  const listed = await listWorkspaceFiles(ownerId, projectId);
  const zip = new JSZip();
  let fileCount = 0;
  for (const entry of listed.files) {
    const target = resolveSafeWorkspaceTarget(dir, entry.path);
    if (!target) continue;
    const data = await fs.readFile(target.absPath);
    zip.file(target.cleanRel, data);
    fileCount += 1;
  }
  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
  return {
    filename: `hyper-copilot-workspace-${crypto.randomBytes(3).toString('hex')}.zip`,
    buffer,
    fileCount,
  };
}

function lineNumberOfIndex(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/**
 * Genuine real syntax/transpile lint using esbuild.transform + deterministic static rules.
 * Supports whole-file or exact line-range inspection (startLine..endLine).
 */
export async function lintCodeContent(params: {
  filePath: string;
  content: string;
  startLine?: number;
  endLine?: number;
}): Promise<WorkspaceLintResult> {
  const cleanPath = sanitizeArchiveEntryPath(params.filePath) || params.filePath;
  const normalized = params.content.replace(/\r\n/g, '\n');
  const allLines = normalized.split('\n');
  const issues: WorkspaceLintIssue[] = [];
  const loader = guessLoader(cleanPath);

  const rangeStart = typeof params.startLine === 'number' && params.startLine >= 1 ? Math.floor(params.startLine) : undefined;
  const rangeEnd = typeof params.endLine === 'number' && params.endLine >= (rangeStart ?? 1) ? Math.floor(params.endLine) : undefined;
  const inRange = (line: number) => {
    if (rangeStart !== undefined && line < rangeStart) return false;
    if (rangeEnd !== undefined && line > rangeEnd) return false;
    return true;
  };

  if (loader === 'json') {
    try {
      JSON.parse(normalized);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid JSON syntax';
      const lineMatch = /line\s+(\d+)/i.exec(msg);
      const line = lineMatch ? Number(lineMatch[1]) : 1;
      issues.push({
        ruleId: 'json-syntax',
        severity: 'error',
        source: 'json-parse',
        line,
        message: msg,
        snippet: redactSecretsInText((allLines[line - 1] || '').trim()).slice(0, 140),
      });
    }
  } else if (loader) {
    try {
      const transformed = await esbuild.transform(normalized, {
        loader,
        sourcefile: cleanPath,
        target: 'es2022',
      });
      for (const w of transformed.warnings) {
        const line = w.location?.line ?? 1;
        issues.push({
          ruleId: 'esbuild-warning',
          severity: 'warning',
          source: 'esbuild',
          line,
          column: w.location?.column,
          message: w.text,
          snippet: w.location?.lineText ? redactSecretsInText(w.location.lineText.trim()).slice(0, 140) : undefined,
        });
      }
    } catch (err) {
      const ebErr = err as { errors?: esbuild.Message[]; message?: string };
      if (Array.isArray(ebErr.errors) && ebErr.errors.length > 0) {
        for (const e of ebErr.errors) {
          const line = e.location?.line ?? 1;
          issues.push({
            ruleId: 'esbuild-syntax',
            severity: 'error',
            source: 'esbuild',
            line,
            column: e.location?.column,
            message: e.text,
            snippet: e.location?.lineText ? redactSecretsInText(e.location.lineText.trim()).slice(0, 140) : undefined,
          });
        }
      } else {
        issues.push({
          ruleId: 'esbuild-syntax',
          severity: 'error',
          source: 'esbuild',
          line: 1,
          message: err instanceof Error ? err.message : 'Syntax check failed.',
        });
      }
    }
  }

  // Deterministic static checks
  const RULES: Array<{ ruleId: string; severity: WorkspaceLintIssue['severity']; re: RegExp; message: string; codeOnly?: boolean; htmlOnly?: boolean }> = [
    { ruleId: 'hardcoded-secret', severity: 'error', re: /\b(?:AIza[0-9A-Za-z_-]{30,}|sk-[A-Za-z0-9_-]{24,}|(?:ghp|gho|github_pat)_[A-Za-z0-9_]{20,}|sbp_[A-Za-z0-9]{20,})\b/g, message: 'Possible hardcoded API key or token detected. Move to server secrets.' },
    { ruleId: 'unsafe-eval', severity: 'error', re: /\beval\s*\(|new\s+Function\s*\(/g, message: 'Dynamic evaluation (eval / new Function) introduces security risk.', codeOnly: true },
    { ruleId: 'raw-html-sink', severity: 'warning', re: /dangerouslySetInnerHTML|\.(?:innerHTML|outerHTML)\s*=|document\.write\s*\(/g, message: 'Raw HTML sink detected. Prefer safe text rendering.', codeOnly: true },
    { ruleId: 'empty-catch', severity: 'warning', re: /catch\s*(?:\([^)]*\))?\s*\{\s*\}/g, message: 'Empty catch block swallows errors silently.', codeOnly: true },
    { ruleId: 'legacy-var', severity: 'info', re: /\bvar\s+[A-Za-z_$]/g, message: 'Use block-scoped const/let instead of var.', codeOnly: true },
    { ruleId: 'debugger-statement', severity: 'warning', re: /^\s*debugger\s*;?\s*$/gm, message: 'Remove leftover debugger statement.', codeOnly: true },
    { ruleId: 'console-log', severity: 'info', re: /^\s*console\.log\s*\(/gm, message: 'Stray console.log left in source.', codeOnly: true },
    { ruleId: 'target-blank-noopener', severity: 'warning', re: /<a\b(?![^>]*\brel\s*=\s*["'][^"']*noopener)[^>]*target\s*=\s*["']_blank["'][^>]*>/gi, message: 'External link with target="_blank" should include rel="noopener noreferrer".', htmlOnly: true },
    { ruleId: 'img-missing-alt', severity: 'warning', re: /<img\b(?![^>]*\balt\s*=)[^>]*>/gi, message: '<img> tag is missing an alt attribute.', htmlOnly: true },
  ];

  const isCode = loader === 'js' || loader === 'jsx' || loader === 'ts' || loader === 'tsx';
  const isMarkup = /\.(html?|tsx|jsx)$/i.test(cleanPath);

  for (const rule of RULES) {
    if (rule.codeOnly && !isCode) continue;
    if (rule.htmlOnly && !isMarkup) continue;
    rule.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rule.re.exec(normalized)) !== null) {
      const line = lineNumberOfIndex(normalized, m.index);
      issues.push({
        ruleId: rule.ruleId,
        severity: rule.severity,
        source: 'static-rule',
        line,
        message: rule.message,
        snippet: redactSecretsInText((allLines[line - 1] || '').trim()).slice(0, 140),
      });
      if (issues.length >= 120) break;
    }
  }

  const scoped = rangeStart !== undefined ? issues.filter((i) => inRange(i.line)) : issues;
  scoped.sort((a, b) => {
    const w = { error: 0, warning: 1, info: 2 };
    return w[a.severity] - w[b.severity] || a.line - b.line;
  });

  const errorCount = scoped.filter((i) => i.severity === 'error').length;
  const warningCount = scoped.filter((i) => i.severity === 'warning').length;
  const infoCount = scoped.filter((i) => i.severity === 'info').length;

  return {
    path: cleanPath,
    lineRange: rangeStart !== undefined ? { startLine: rangeStart, endLine: rangeEnd ?? allLines.length } : undefined,
    loader: loader || (isMarkup ? 'html' : 'text'),
    ok: errorCount === 0,
    errorCount,
    warningCount,
    infoCount,
    issues: scoped,
    checkedAt: new Date().toISOString(),
  };
}
