import crypto from 'node:crypto';
import JSZip from 'jszip';
import { z } from 'zod';

export type ZipIssueSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type ZipIssueCategory = 'security' | 'bug' | 'syntax' | 'seo' | 'accessibility' | 'config';

export interface ExtractedZipFile {
  path: string;
  content: string;
  bytes: number;
  lines: number;
  language: string;
}

export interface PreservedBinaryEntry {
  path: string;
  bytes: Uint8Array;
  sizeBytes: number;
}

export interface ArchiveChangeEntry {
  id: string;
  revision: number;
  op: 'write' | 'patch' | 'rename' | 'delete' | 'undo';
  path: string;
  fromPath?: string;
  summary: string;
  linesAdded: number;
  linesRemoved: number;
  diffPreview?: string;
  timestamp: string;
}

export interface ArchiveDownloadArtifact {
  kind: 'zip' | 'file';
  archiveId: string;
  filename: string;
  path?: string;
  url: string;
  sizeBytes?: number;
  revision?: number;
  label: string;
}

export interface ArchiveOpResult {
  op: string;
  path?: string;
  from?: string;
  to?: string;
  ok: boolean;
  message: string;
  linesAdded?: number;
  linesRemoved?: number;
}

export interface ZipDebugIssue {
  ruleId: string;
  severity: ZipIssueSeverity;
  category: ZipIssueCategory;
  title: string;
  description: string;
  filePath: string;
  line?: number;
  evidence?: string;
}

export interface ZipLanguageStat {
  language: string;
  files: number;
  lines: number;
}

export interface ZipArchiveAnalysis {
  archiveName: string;
  isCodebase: boolean;
  framework: string;
  stackTags: string[];
  entryPoints: string[];
  totalFiles: number;
  totalLines: number;
  totalBytes: number;
  healthScore: number; // Heuristic static score (0-100)
  counts: Record<ZipIssueSeverity, number>;
  languages: ZipLanguageStat[];
  dependenciesCount: number;
  devDependenciesCount: number;
  issues: ZipDebugIssue[];
}

export interface StoredZipArchive {
  id: string;
  ownerId: string;
  name: string;
  sizeBytes: number;
  totalEntries: number;
  extractedCount: number;
  excludedSecrets: string[];
  skippedBinary: number;
  skippedLarge: number;
  skippedVendor: number;
  skippedOverflow: number;
  files: ExtractedZipFile[];
  initialFiles: ExtractedZipFile[];
  binaryEntries: PreservedBinaryEntry[];
  revision: number;
  changeLog: ArchiveChangeEntry[];
  undoStack: Array<{ revision: number; files: ExtractedZipFile[]; label: string }>;
  analysis: ZipArchiveAnalysis;
  createdAt: string;
  updatedAt: string;
  expiresAt: number;
}

export interface ZipArchiveSummary {
  archiveId: string;
  name: string;
  sizeBytes: number;
  totalEntries: number;
  extractedCount: number;
  binaryCount: number;
  revision: number;
  changeCount: number;
  canUndo: boolean;
  excludedSecrets: string[];
  skippedBinary: number;
  skippedLarge: number;
  skippedVendor: number;
  skippedOverflow: number;
  isCodebase: boolean;
  framework: string;
  stackTags: string[];
  totalLines: number;
  totalBytes: number;
  healthScore: number;
  counts: Record<ZipIssueSeverity, number>;
  languages: ZipLanguageStat[];
  fileList: Array<{ path: string; lines: number; bytes: number; language: string }>;
  topIssues: ZipDebugIssue[];
  recentChanges: ArchiveChangeEntry[];
  createdAt: string;
  updatedAt: string;
}

export const MAX_ZIP_UPLOAD_BYTES = 15 * 1024 * 1024; // 15 MB raw archive
const MAX_EXTRACTED_FILES = 300;
const MAX_SINGLE_FILE_BYTES = 350_000;
const MAX_TOTAL_EXTRACTED_BYTES = 8 * 1024 * 1024; // 8 MB total text guard against zip bombs
const MAX_PRESERVED_BINARY_BYTES = 12 * 1024 * 1024; // 12 MB preserved assets for lossless repack
const MAX_UNDO_SNAPSHOTS = 10;
const MAX_STORED_ARCHIVES = 40;
const ARCHIVE_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours

const BINARY_EXT_RE =
  /\.(png|jpe?g|webp|gif|bmp|ico|pdf|zip|gz|tar|rar|7z|mp3|mp4|mov|webm|wav|woff2?|ttf|otf|eot|exe|dll|so|dylib|class|pyc|wasm|sqlite|db)$/i;
const VENDOR_DIR_RE =
  /(^|\/)(node_modules|\.git|\.next|dist|build|coverage|__pycache__|\.venv|venv|\.turbo|\.cache)(\/|$)/i;

const ARCHIVE_STORE = new Map<string, StoredZipArchive>();

function purgeExpiredArchives(): void {
  const now = Date.now();
  for (const [id, arch] of ARCHIVE_STORE.entries()) {
    if (arch.expiresAt <= now) {
      ARCHIVE_STORE.delete(id);
    }
  }
}

export function isSensitiveArchivePath(filePath: string): boolean {
  const clean = filePath.replace(/\\/g, '/').toLowerCase();
  const base = clean.split('/').pop() || '';
  if (
    base === '.env' ||
    (base.startsWith('.env.') && !base.endsWith('.example') && !base.endsWith('.sample'))
  ) {
    return true;
  }
  if (/\.(pem|key|p12|pfx|keystore|jks)$/i.test(base)) return true;
  if (
    /^(id_rsa|id_ed25519|id_dsa|credentials\.json|service-account.*\.json|secrets?\.json)$/i.test(
      base,
    )
  ) {
    return true;
  }
  return false;
}

export function sanitizeArchiveEntryPath(rawPath: string): string | null {
  if (!rawPath || rawPath.includes('\0')) return null;
  if (rawPath.startsWith('/') || rawPath.startsWith('\\')) return null;
  if (/^[a-zA-Z]:/.test(rawPath)) return null;
  const normalized = rawPath.replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.some((p) => p === '..' || p === '.')) return null;
  return parts.join('/');
}

function stripCommonRootFolder(paths: string[]): (p: string) => string {
  if (paths.length === 0) return (p) => p;
  const firstSegments = new Set(paths.map((p) => (p.includes('/') ? p.split('/')[0] : '')));
  if (firstSegments.size === 1) {
    const root = [...firstSegments][0];
    if (root && paths.every((p) => p.startsWith(`${root}/`))) {
      return (p) => p.slice(root.length + 1);
    }
  }
  return (p) => p;
}

export function redactSecretsInText(text: string): string {
  return text
    .replace(
      /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
      '[REDACTED_PRIVATE_KEY]',
    )
    .replace(/\bAIza[0-9A-Za-z_-]{30,}\b/g, '[REDACTED_GOOGLE_KEY]')
    .replace(/\bsk-[A-Za-z0-9_-]{24,}\b/g, '[REDACTED_SECRET_KEY]')
    .replace(/\b(?:ghp|gho|github_pat)_[A-Za-z0-9_]{20,}\b/g, '[REDACTED_GITHUB_TOKEN]')
    .replace(/\bsbp_[A-Za-z0-9]{20,}\b/g, '[REDACTED_SUPABASE_TOKEN]');
}

function detectLanguage(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tsx')) return 'TSX';
  if (lower.endsWith('.ts') || lower.endsWith('.mts') || lower.endsWith('.cts')) return 'TypeScript';
  if (lower.endsWith('.jsx')) return 'JSX';
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return 'JavaScript';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'HTML';
  if (lower.endsWith('.css') || lower.endsWith('.scss') || lower.endsWith('.sass')) return 'CSS';
  if (lower.endsWith('.json')) return 'JSON';
  if (lower.endsWith('.md') || lower.endsWith('.mdx')) return 'Markdown';
  if (lower.endsWith('.py')) return 'Python';
  if (lower.endsWith('.go')) return 'Go';
  if (lower.endsWith('.rs')) return 'Rust';
  if (lower.endsWith('.java') || lower.endsWith('.kt')) return 'Java/Kotlin';
  if (lower.endsWith('.php')) return 'PHP';
  if (lower.endsWith('.rb')) return 'Ruby';
  if (lower.endsWith('.sql')) return 'SQL';
  if (lower.endsWith('.svg') || lower.endsWith('.xml')) return 'XML/SVG';
  if (lower.endsWith('.yml') || lower.endsWith('.yaml')) return 'YAML';
  if (lower.endsWith('.sh') || lower.endsWith('.bash')) return 'Shell';
  if (lower.endsWith('.txt') || lower.endsWith('.csv')) return 'Text';
  return 'Other';
}

function findLineNumber(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < content.length; i++) {
    if (content.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function snippetAt(content: string, line: number): string {
  const lines = content.split('\n');
  return redactSecretsInText((lines[line - 1] || '').trim()).slice(0, 140);
}

function safeParseJson(content: string): { ok: true; data: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, data: JSON.parse(content) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON syntax' };
  }
}

export function analyzeArchiveFiles(
  files: ExtractedZipFile[],
  archiveName: string,
  excludedSecrets: string[] = [],
): ZipArchiveAnalysis {
  const issues: ZipDebugIssue[] = [];
  const langMap = new Map<string, { files: number; lines: number }>();
  const stackTags = new Set<string>();
  const entryPoints: string[] = [];

  let totalLines = 0;
  let totalBytes = 0;
  let dependenciesCount = 0;
  let devDependenciesCount = 0;
  let framework = 'General Archive / Documents';

  const hasFile = (re: RegExp) => files.some((f) => re.test(f.path));
  const getFile = (re: RegExp) => files.find((f) => re.test(f.path));

  const codeFileCount = files.filter((f) =>
    /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|php|rb|c|cpp|h|cs|html|htm|css|scss|sql)$/i.test(
      f.path,
    ),
  ).length;
  const isCodebase = codeFileCount > 0 || hasFile(/(^|\/)(package\.json|pyproject\.toml|requirements\.txt|Cargo\.toml|go\.mod)$/i);

  const pkgFile = getFile(/(^|\/)package\.json$/i);
  if (pkgFile) {
    const parsed = safeParseJson(pkgFile.content);
    if (parsed.ok && parsed.data && typeof parsed.data === 'object') {
      const pkg = parsed.data as Record<string, unknown>;
      const deps = (
        pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}
      ) as Record<string, string>;
      const devDeps = (
        pkg.devDependencies && typeof pkg.devDependencies === 'object' ? pkg.devDependencies : {}
      ) as Record<string, string>;
      const allDeps = { ...deps, ...devDeps };
      dependenciesCount = Object.keys(deps).length;
      devDependenciesCount = Object.keys(devDeps).length;

      if (allDeps.next) {
        framework = 'Next.js';
        stackTags.add('Next.js');
      } else if (allDeps.vite && allDeps.react) {
        framework = 'React + Vite';
        stackTags.add('React');
        stackTags.add('Vite');
      } else if (allDeps.react) {
        framework = 'React';
        stackTags.add('React');
      } else if (allDeps.vue) {
        framework = 'Vue';
        stackTags.add('Vue');
      } else if (allDeps.svelte) {
        framework = 'Svelte';
        stackTags.add('Svelte');
      } else if (allDeps.express) {
        framework = 'Node.js + Express';
        stackTags.add('Express');
      } else {
        framework = 'Node.js / JavaScript';
        stackTags.add('Node.js');
      }

      if (allDeps.typescript || hasFile(/tsconfig\.json$/i)) stackTags.add('TypeScript');
      if (allDeps.tailwindcss || allDeps['@tailwindcss/vite']) stackTags.add('Tailwind CSS');
      if (allDeps['@supabase/supabase-js']) stackTags.add('Supabase');
      if (allDeps.firebase) stackTags.add('Firebase');
      if (allDeps['@google/genai']) stackTags.add('Gemini SDK');

      const scripts = (
        pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {}
      ) as Record<string, string>;
      if (!scripts.build && !scripts.start) {
        issues.push({
          ruleId: 'pkg-missing-scripts',
          severity: 'low',
          category: 'config',
          title: 'package.json has no build or start script',
          description: 'Adding standard scripts helps testing, CI, and deployment run cleanly.',
          filePath: pkgFile.path,
        });
      }

      for (const [dep, ver] of Object.entries(allDeps)) {
        if (ver === '*' || ver === 'latest') {
          issues.push({
            ruleId: 'pkg-unpinned-dep',
            severity: 'medium',
            category: 'config',
            title: `Unpinned dependency version: ${dep}`,
            description: `Dependency "${dep}" uses "${ver}", which can cause unexpected breaking updates.`,
            filePath: pkgFile.path,
            evidence: `"${dep}": "${ver}"`,
          });
        }
      }
    }
  } else if (hasFile(/(^|\/)(requirements\.txt|pyproject\.toml)$/i) || hasFile(/\.py$/i)) {
    framework = 'Python';
    stackTags.add('Python');
  } else if (hasFile(/(^|\/)go\.mod$/i) || hasFile(/\.go$/i)) {
    framework = 'Go';
    stackTags.add('Go');
  } else if (hasFile(/(^|\/)Cargo\.toml$/i) || hasFile(/\.rs$/i)) {
    framework = 'Rust';
    stackTags.add('Rust');
  } else if (hasFile(/\.html?$/i)) {
    framework = 'Static HTML';
    stackTags.add('HTML');
  }

  if (isCodebase) {
    const gitignoreFile = getFile(/(^|\/)\.gitignore$/i);
    if (!gitignoreFile) {
      issues.push({
        ruleId: 'missing-gitignore',
        severity: 'medium',
        category: 'security',
        title: 'Missing .gitignore file',
        description: 'Without .gitignore, .env files, dependencies, and build output risk being committed.',
        filePath: '.gitignore',
      });
    } else if (!/^\.env\b/m.test(gitignoreFile.content)) {
      issues.push({
        ruleId: 'gitignore-missing-env',
        severity: 'high',
        category: 'security',
        title: '.gitignore does not ignore .env files',
        description: 'Ignoring .env files prevents accidental exposure of API keys and secrets.',
        filePath: gitignoreFile.path,
      });
    }
  }

  if (excludedSecrets.length > 0) {
    issues.push({
      ruleId: 'archive-contained-secrets',
      severity: 'high',
      category: 'security',
      title: `Excluded ${excludedSecrets.length} sensitive file(s) automatically`,
      description: 'Sensitive files were blocked during backend extraction and never sent to AI.',
      filePath: excludedSecrets[0],
      evidence: excludedSecrets.slice(0, 5).join(', '),
    });
  }

  const SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
    { name: 'Hardcoded Google API key', re: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
    { name: 'Hardcoded secret key (sk-...)', re: /\bsk-[A-Za-z0-9_-]{24,}\b/g },
    { name: 'Hardcoded GitHub token', re: /\b(?:ghp|gho|github_pat)_[A-Za-z0-9_]{20,}\b/g },
    { name: 'Hardcoded Supabase access token', re: /\bsbp_[A-Za-z0-9]{20,}\b/g },
    { name: 'Private key block detected', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g },
  ];

  for (const file of files) {
    totalLines += file.lines;
    totalBytes += file.bytes;
    const prev = langMap.get(file.language) || { files: 0, lines: 0 };
    langMap.set(file.language, { files: prev.files + 1, lines: prev.lines + file.lines });

    if (
      /(^|\/)(index\.html|src\/main\.(t|j)sx?|src\/App\.(t|j)sx?|server\.(t|j)s|app\/page\.(t|j)sx?|app\/layout\.(t|j)sx?|main\.py|app\.py|main\.go|src\/main\.rs)$/i.test(
        file.path,
      )
    ) {
      entryPoints.push(file.path);
    }

    const lower = file.path.toLowerCase();
    const isCode = /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(lower);
    const isMarkup = /\.(html|htm|tsx|jsx)$/.test(lower);
    const isJson = lower.endsWith('.json');
    const isTest = /\.(test|spec)\.(ts|tsx|js|jsx)$/.test(lower);

    if (isJson) {
      const parsed = safeParseJson(file.content);
      if (!parsed.ok) {
        issues.push({
          ruleId: 'invalid-json',
          severity: 'critical',
          category: 'syntax',
          title: 'Invalid JSON syntax',
          description: parsed.error,
          filePath: file.path,
        });
      }
    }

    if (isCode || isMarkup || isJson) {
      for (const pat of SECRET_PATTERNS) {
        pat.re.lastIndex = 0;
        const m = pat.re.exec(file.content);
        if (m) {
          const line = findLineNumber(file.content, m.index);
          issues.push({
            ruleId: 'hardcoded-secret',
            severity: 'critical',
            category: 'security',
            title: pat.name,
            description: 'Move credentials to server environment secrets and rotate the exposed value.',
            filePath: file.path,
            line,
            evidence: snippetAt(file.content, line),
          });
        }
      }
    }

    if (isCode) {
      const evalMatch = /\beval\s*\(|new\s+Function\s*\(/.exec(file.content);
      if (evalMatch) {
        const line = findLineNumber(file.content, evalMatch.index);
        issues.push({
          ruleId: 'unsafe-eval',
          severity: 'high',
          category: 'security',
          title: 'Dynamic code execution (eval / new Function)',
          description: 'Replace dynamic evaluation with structured parsing.',
          filePath: file.path,
          line,
          evidence: snippetAt(file.content, line),
        });
      }

      const sinkMatch = /dangerouslySetInnerHTML|\.(?:innerHTML|outerHTML)\s*=|document\.write\s*\(/.exec(
        file.content,
      );
      if (sinkMatch) {
        const line = findLineNumber(file.content, sinkMatch.index);
        issues.push({
          ruleId: 'raw-html-sink',
          severity: 'high',
          category: 'security',
          title: 'Raw HTML sink detected',
          description: 'Avoid injecting untrusted content into raw HTML sinks; use safe text rendering.',
          filePath: file.path,
          line,
          evidence: snippetAt(file.content, line),
        });
      }

      const emptyCatchMatch = /catch\s*(?:\([^)]*\))?\s*\{\s*\}/.exec(file.content);
      if (emptyCatchMatch) {
        const line = findLineNumber(file.content, emptyCatchMatch.index);
        issues.push({
          ruleId: 'empty-catch',
          severity: 'medium',
          category: 'bug',
          title: 'Empty catch block swallows errors silently',
          description: 'Handle or log errors explicitly so root causes are visible.',
          filePath: file.path,
          line,
          evidence: snippetAt(file.content, line),
        });
      }

      if (!isTest) {
        const varMatch = /\bvar\s+[A-Za-z_$]/.exec(file.content);
        if (varMatch) {
          const line = findLineNumber(file.content, varMatch.index);
          issues.push({
            ruleId: 'legacy-var',
            severity: 'low',
            category: 'bug',
            title: 'Legacy var declaration',
            description: 'Use block-scoped let/const to avoid accidental hoisting bugs.',
            filePath: file.path,
            line,
            evidence: snippetAt(file.content, line),
          });
        }

        const consoleMatch = /^\s*console\.log\s*\([^;\n]*\);\s*$/m.exec(file.content);
        if (consoleMatch) {
          const line = findLineNumber(file.content, consoleMatch.index);
          issues.push({
            ruleId: 'console-log',
            severity: 'low',
            category: 'bug',
            title: 'Debug console.log left in source',
            description: 'Remove stray debug logs before shipping.',
            filePath: file.path,
            line,
            evidence: snippetAt(file.content, line),
          });
        }
      }

      const todoMatch = /\/\/\s*(?:TODO|FIXME)\b.*$/im.exec(file.content);
      if (todoMatch) {
        const line = findLineNumber(file.content, todoMatch.index);
        issues.push({
          ruleId: 'todo-marker',
          severity: 'info',
          category: 'bug',
          title: 'Unresolved TODO / FIXME note',
          description: 'Review pending work notes before release.',
          filePath: file.path,
          line,
          evidence: snippetAt(file.content, line),
        });
      }
    }

    if (isMarkup) {
      const blankRe = /<a\b[^>]*target\s*=\s*["']_blank["'][^>]*>/gi;
      let bm: RegExpExecArray | null;
      while ((bm = blankRe.exec(file.content)) !== null) {
        if (!/rel\s*=\s*["'][^"']*noopener/i.test(bm[0])) {
          const line = findLineNumber(file.content, bm.index);
          issues.push({
            ruleId: 'target-blank-noopener',
            severity: 'medium',
            category: 'security',
            title: 'External link missing rel="noopener noreferrer"',
            description: 'Links opening in a new tab should include rel="noopener noreferrer".',
            filePath: file.path,
            line,
            evidence: bm[0].slice(0, 120),
          });
          break;
        }
      }

      const imgRe = /<img\b[^>]*>/gi;
      let im: RegExpExecArray | null;
      while ((im = imgRe.exec(file.content)) !== null) {
        if (!/\balt\s*=/i.test(im[0])) {
          const line = findLineNumber(file.content, im.index);
          issues.push({
            ruleId: 'img-missing-alt',
            severity: 'medium',
            category: 'accessibility',
            title: 'Image element missing alt attribute',
            description: 'Add descriptive alt text (or alt="" for decorative images).',
            filePath: file.path,
            line,
            evidence: im[0].slice(0, 120),
          });
          break;
        }
      }
    }

    if (/(^|\/)index\.html?$/i.test(file.path)) {
      if (!/<html\b[^>]*\blang\s*=/i.test(file.content) && /<html\b/i.test(file.content)) {
        issues.push({
          ruleId: 'html-missing-lang',
          severity: 'medium',
          category: 'accessibility',
          title: 'HTML tag missing lang attribute',
          description: 'Add lang="en" (or primary language) for accessibility and SEO.',
          filePath: file.path,
        });
      }
      if (!/<meta\b[^>]*name\s*=\s*["']viewport["']/i.test(file.content) && /<\/head>/i.test(file.content)) {
        issues.push({
          ruleId: 'html-missing-viewport',
          severity: 'high',
          category: 'seo',
          title: 'Missing mobile viewport meta tag',
          description: 'Include a responsive viewport meta tag for mobile browsers.',
          filePath: file.path,
        });
      }
      if (!/<title\b[^>]*>[^<]+<\/title>/i.test(file.content) && /<\/head>/i.test(file.content)) {
        issues.push({
          ruleId: 'html-missing-title',
          severity: 'medium',
          category: 'seo',
          title: 'Missing or empty <title> tag',
          description: 'Provide a concise descriptive title for tabs and search snippets.',
          filePath: file.path,
        });
      }
    }
  }

  const sevWeight: Record<ZipIssueSeverity, number> = {
    critical: 5,
    high: 4,
    medium: 3,
    low: 2,
    info: 1,
  };
  issues.sort((a, b) => sevWeight[b.severity] - sevWeight[a.severity] || a.filePath.localeCompare(b.filePath));

  const counts: Record<ZipIssueSeverity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0,
  };
  for (const iss of issues) counts[iss.severity] += 1;

  const penalty =
    counts.critical * 18 + counts.high * 10 + counts.medium * 4 + counts.low * 1.5;
  const healthScore = Math.max(0, Math.min(100, Math.round(100 - penalty)));

  const languages = Array.from(langMap.entries())
    .map(([language, stat]) => ({ language, ...stat }))
    .sort((a, b) => b.lines - a.lines);

  return {
    archiveName,
    isCodebase,
    framework,
    stackTags: Array.from(stackTags),
    entryPoints,
    totalFiles: files.length,
    totalLines,
    totalBytes,
    healthScore,
    counts,
    languages,
    dependenciesCount,
    devDependenciesCount,
    issues,
  };
}

export async function extractAndStoreZip(
  buffer: Buffer | Uint8Array,
  rawArchiveName: string,
  ownerId: string,
): Promise<StoredZipArchive> {
  purgeExpiredArchives();

  if (buffer.byteLength === 0) {
    throw new Error('The uploaded ZIP archive is empty.');
  }
  if (buffer.byteLength > MAX_ZIP_UPLOAD_BYTES) {
    throw new Error(`ZIP archive exceeds the ${Math.round(MAX_ZIP_UPLOAD_BYTES / (1024 * 1024))} MB limit.`);
  }

  const safeArchiveName =
    rawArchiveName.replace(/[^a-zA-Z0-9._ -]/g, '_').trim().slice(0, 140) || 'archive.zip';

  const zip = await JSZip.loadAsync(buffer);
  const rawEntries = Object.values(zip.files).filter((e) => !e.dir);

  const excludedSecrets: string[] = [];
  let skippedBinary = 0;
  let skippedLarge = 0;
  let skippedVendor = 0;
  let skippedOverflow = 0;

  const candidates: Array<{ raw: JSZip.JSZipObject; cleanPath: string; isBinaryExt: boolean }> = [];
  for (const entry of rawEntries) {
    const clean = sanitizeArchiveEntryPath(entry.name);
    if (!clean) continue;
    if (VENDOR_DIR_RE.test(clean)) {
      skippedVendor += 1;
      continue;
    }
    if (isSensitiveArchivePath(clean)) {
      excludedSecrets.push(clean);
      continue;
    }
    candidates.push({ raw: entry, cleanPath: clean, isBinaryExt: BINARY_EXT_RE.test(clean) });
  }

  const stripRoot = stripCommonRootFolder(candidates.map((c) => c.cleanPath));
  const files: ExtractedZipFile[] = [];
  const binaryEntries: PreservedBinaryEntry[] = [];
  let totalExtractedBytes = 0;
  let totalBinaryBytes = 0;

  for (const item of candidates) {
    const finalPath = stripRoot(item.cleanPath);
    if (!finalPath || isSensitiveArchivePath(finalPath)) continue;

    if (item.isBinaryExt) {
      skippedBinary += 1;
      if (totalBinaryBytes < MAX_PRESERVED_BINARY_BYTES) {
        const binBytes = await item.raw.async('uint8array');
        if (totalBinaryBytes + binBytes.byteLength <= MAX_PRESERVED_BINARY_BYTES) {
          binaryEntries.push({ path: finalPath, bytes: binBytes, sizeBytes: binBytes.byteLength });
          totalBinaryBytes += binBytes.byteLength;
        }
      }
      continue;
    }

    if (files.length >= MAX_EXTRACTED_FILES || totalExtractedBytes >= MAX_TOTAL_EXTRACTED_BYTES) {
      skippedOverflow += 1;
      continue;
    }
    const rawBytes = await item.raw.async('uint8array');
    const text = new TextDecoder('utf-8', { fatal: false }).decode(rawBytes);
    if (text.includes('\0')) {
      skippedBinary += 1;
      if (totalBinaryBytes + rawBytes.byteLength <= MAX_PRESERVED_BINARY_BYTES) {
        binaryEntries.push({ path: finalPath, bytes: rawBytes, sizeBytes: rawBytes.byteLength });
        totalBinaryBytes += rawBytes.byteLength;
      }
      continue;
    }
    const byteLen = Buffer.byteLength(text, 'utf8');
    if (byteLen > MAX_SINGLE_FILE_BYTES) {
      skippedLarge += 1;
      continue;
    }
    if (totalExtractedBytes + byteLen > MAX_TOTAL_EXTRACTED_BYTES) {
      skippedOverflow += 1;
      continue;
    }

    totalExtractedBytes += byteLen;
    files.push({
      path: finalPath,
      content: text,
      bytes: byteLen,
      lines: text.split('\n').length,
      language: detectLanguage(finalPath),
    });
  }

  files.sort((a, b) => a.path.localeCompare(b.path));

  const analysis = analyzeArchiveFiles(files, safeArchiveName, excludedSecrets);
  const archiveId = `zip_${crypto.randomBytes(8).toString('hex')}`;
  const nowIso = new Date().toISOString();

  if (ARCHIVE_STORE.size >= MAX_STORED_ARCHIVES) {
    const oldestKey = ARCHIVE_STORE.keys().next().value;
    if (oldestKey) ARCHIVE_STORE.delete(oldestKey);
  }

  const record: StoredZipArchive = {
    id: archiveId,
    ownerId,
    name: safeArchiveName,
    sizeBytes: buffer.byteLength,
    totalEntries: rawEntries.length,
    extractedCount: files.length,
    excludedSecrets,
    skippedBinary,
    skippedLarge,
    skippedVendor,
    skippedOverflow,
    files,
    initialFiles: files.map((f) => ({ ...f })),
    binaryEntries,
    revision: 1,
    changeLog: [],
    undoStack: [],
    analysis,
    createdAt: nowIso,
    updatedAt: nowIso,
    expiresAt: Date.now() + ARCHIVE_TTL_MS,
  };
  ARCHIVE_STORE.set(archiveId, record);
  return record;
}

export function getStoredArchive(archiveId: string, ownerId: string): StoredZipArchive | null {
  purgeExpiredArchives();
  const arch = ARCHIVE_STORE.get(archiveId);
  if (!arch || arch.ownerId !== ownerId) return null;
  return arch;
}

export function readArchiveFile(
  archiveId: string,
  rawFilePath: string,
  ownerId: string,
): ExtractedZipFile | null {
  const arch = getStoredArchive(archiveId, ownerId);
  if (!arch) return null;
  const clean = sanitizeArchiveEntryPath(rawFilePath);
  if (!clean || isSensitiveArchivePath(clean)) return null;
  return arch.files.find((f) => f.path === clean) || null;
}

export function deleteStoredArchive(archiveId: string, ownerId: string): boolean {
  const arch = ARCHIVE_STORE.get(archiveId);
  if (!arch || arch.ownerId !== ownerId) return false;
  return ARCHIVE_STORE.delete(archiveId);
}

function buildCompactDiffPreview(before: string, after: string, filePath: string): {
  linesAdded: number;
  linesRemoved: number;
  diffPreview: string;
} {
  const beforeLines = before === '' ? [] : before.split('\n');
  const afterLines = after === '' ? [] : after.split('\n');

  let prefix = 0;
  const maxPrefix = Math.min(beforeLines.length, afterLines.length);
  while (prefix < maxPrefix && beforeLines[prefix] === afterLines[prefix]) {
    prefix += 1;
  }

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
  const contextBefore = beforeLines.slice(Math.max(0, prefix - 2), prefix).map((l) => ` ${l}`);
  const removedLines = removed.slice(0, 40).map((l) => `-${l}`);
  const addedLines = added.slice(0, 40).map((l) => `+${l}`);
  const contextAfter = afterLines
    .slice(afterLines.length - suffix, Math.min(afterLines.length, afterLines.length - suffix + 2))
    .map((l) => ` ${l}`);

  const lines = [header, ...contextBefore, ...removedLines, ...addedLines, ...contextAfter];
  if (removed.length > 40 || added.length > 40) {
    lines.push('... (diff truncated for preview)');
  }

  return {
    linesAdded: added.length,
    linesRemoved: removed.length,
    diffPreview: redactSecretsInText(lines.join('\n')).slice(0, 4000),
  };
}

function pushUndoSnapshot(arch: StoredZipArchive, label: string): void {
  arch.undoStack.push({
    revision: arch.revision,
    files: arch.files.map((f) => ({ ...f })),
    label,
  });
  if (arch.undoStack.length > MAX_UNDO_SNAPSHOTS) {
    arch.undoStack.shift();
  }
}

function refreshArchiveAnalysis(arch: StoredZipArchive): void {
  arch.files.sort((a, b) => a.path.localeCompare(b.path));
  arch.extractedCount = arch.files.length;
  arch.analysis = analyzeArchiveFiles(arch.files, arch.name, arch.excludedSecrets);
  arch.updatedAt = new Date().toISOString();
  arch.expiresAt = Date.now() + ARCHIVE_TTL_MS;
}

function makeFileRecord(cleanPath: string, content: string): ExtractedZipFile {
  const normalized = content.replace(/\r\n/g, '\n');
  return {
    path: cleanPath,
    content: normalized,
    bytes: Buffer.byteLength(normalized, 'utf8'),
    lines: normalized.length === 0 ? 0 : normalized.split('\n').length,
    language: detectLanguage(cleanPath),
  };
}

export function searchArchiveFiles(
  archiveId: string,
  query: string,
  ownerId: string,
  options?: { maxResults?: number; pathFilter?: string },
): {
  query: string;
  totalMatches: number;
  matches: Array<{ path: string; line: number; preview: string }>;
} | null {
  const arch = getStoredArchive(archiveId, ownerId);
  if (!arch) return null;
  const needle = query.trim().toLowerCase();
  if (!needle) return { query, totalMatches: 0, matches: [] };
  const maxResults = Math.min(100, Math.max(1, options?.maxResults ?? 40));
  const pathFilter = options?.pathFilter?.trim().toLowerCase();

  const matches: Array<{ path: string; line: number; preview: string }> = [];
  let totalMatches = 0;

  for (const file of arch.files) {
    if (pathFilter && !file.path.toLowerCase().includes(pathFilter)) continue;
    const lines = file.content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(needle)) {
        totalMatches += 1;
        if (matches.length < maxResults) {
          matches.push({
            path: file.path,
            line: i + 1,
            preview: redactSecretsInText(lines[i].trim()).slice(0, 180),
          });
        }
      }
    }
  }
  return { query, totalMatches, matches };
}

export function writeArchiveFile(
  archiveId: string,
  rawFilePath: string,
  content: string,
  ownerId: string,
  summary?: string,
): { ok: true; file: ExtractedZipFile; change: ArchiveChangeEntry; summary: ZipArchiveSummary } | { ok: false; error: string } {
  const arch = getStoredArchive(archiveId, ownerId);
  if (!arch) return { ok: false, error: 'Archive not found or expired.' };
  const clean = sanitizeArchiveEntryPath(rawFilePath);
  if (!clean) return { ok: false, error: `Invalid file path: ${rawFilePath}` };
  if (isSensitiveArchivePath(clean)) {
    return { ok: false, error: `Refusing to write sensitive file path: ${clean}` };
  }
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > MAX_SINGLE_FILE_BYTES) {
    return { ok: false, error: `File "${clean}" exceeds the ${Math.round(MAX_SINGLE_FILE_BYTES / 1000)} KB limit.` };
  }
  const existingIdx = arch.files.findIndex((f) => f.path === clean);
  if (existingIdx < 0 && arch.files.length >= MAX_EXTRACTED_FILES) {
    return { ok: false, error: `Archive file limit (${MAX_EXTRACTED_FILES}) reached.` };
  }

  const beforeContent = existingIdx >= 0 ? arch.files[existingIdx].content : '';
  const nextFile = makeFileRecord(clean, content);

  pushUndoSnapshot(arch, existingIdx >= 0 ? `Before updating ${clean}` : `Before creating ${clean}`);
  arch.revision += 1;

  if (existingIdx >= 0) {
    arch.files[existingIdx] = nextFile;
  } else {
    arch.files.push(nextFile);
  }
  // Remove preserved binary entry if replaced with text file of same path
  arch.binaryEntries = arch.binaryEntries.filter((b) => b.path !== clean);

  const diff = buildCompactDiffPreview(beforeContent, nextFile.content, clean);
  const change: ArchiveChangeEntry = {
    id: `chg_${crypto.randomBytes(4).toString('hex')}`,
    revision: arch.revision,
    op: 'write',
    path: clean,
    summary: summary || (existingIdx >= 0 ? `Updated ${clean}` : `Created ${clean}`),
    linesAdded: diff.linesAdded,
    linesRemoved: diff.linesRemoved,
    diffPreview: diff.diffPreview,
    timestamp: new Date().toISOString(),
  };
  arch.changeLog.push(change);
  refreshArchiveAnalysis(arch);

  return { ok: true, file: nextFile, change, summary: toArchiveSummary(arch) };
}

export function patchArchiveFile(
  archiveId: string,
  rawFilePath: string,
  search: string,
  replace: string,
  ownerId: string,
  options?: { replaceAll?: boolean; summary?: string },
): { ok: true; file: ExtractedZipFile; change: ArchiveChangeEntry; summary: ZipArchiveSummary } | { ok: false; error: string } {
  const arch = getStoredArchive(archiveId, ownerId);
  if (!arch) return { ok: false, error: 'Archive not found or expired.' };
  const clean = sanitizeArchiveEntryPath(rawFilePath);
  if (!clean || isSensitiveArchivePath(clean)) {
    return { ok: false, error: `Invalid or protected file path: ${rawFilePath}` };
  }
  const idx = arch.files.findIndex((f) => f.path === clean);
  if (idx < 0) return { ok: false, error: `File not found in archive: ${clean}` };
  if (!search) return { ok: false, error: 'Patch search text cannot be empty.' };

  const current = arch.files[idx].content;
  const normalizedSearch = search.replace(/\r\n/g, '\n');
  const normalizedReplace = replace.replace(/\r\n/g, '\n');
  if (!current.includes(normalizedSearch)) {
    return { ok: false, error: `Search text not found in "${clean}". Read the file again before patching.` };
  }

  const nextContent = options?.replaceAll
    ? current.split(normalizedSearch).join(normalizedReplace)
    : current.replace(normalizedSearch, () => normalizedReplace);

  if (Buffer.byteLength(nextContent, 'utf8') > MAX_SINGLE_FILE_BYTES) {
    return { ok: false, error: `Patched file "${clean}" exceeds the single-file size limit.` };
  }

  pushUndoSnapshot(arch, `Before patching ${clean}`);
  arch.revision += 1;
  const nextFile = makeFileRecord(clean, nextContent);
  arch.files[idx] = nextFile;

  const diff = buildCompactDiffPreview(current, nextFile.content, clean);
  const change: ArchiveChangeEntry = {
    id: `chg_${crypto.randomBytes(4).toString('hex')}`,
    revision: arch.revision,
    op: 'patch',
    path: clean,
    summary: options?.summary || `Patched ${clean}`,
    linesAdded: diff.linesAdded,
    linesRemoved: diff.linesRemoved,
    diffPreview: diff.diffPreview,
    timestamp: new Date().toISOString(),
  };
  arch.changeLog.push(change);
  refreshArchiveAnalysis(arch);

  return { ok: true, file: nextFile, change, summary: toArchiveSummary(arch) };
}

export function renameArchiveFile(
  archiveId: string,
  rawFromPath: string,
  rawToPath: string,
  ownerId: string,
): { ok: true; change: ArchiveChangeEntry; summary: ZipArchiveSummary } | { ok: false; error: string } {
  const arch = getStoredArchive(archiveId, ownerId);
  if (!arch) return { ok: false, error: 'Archive not found or expired.' };
  const fromClean = sanitizeArchiveEntryPath(rawFromPath);
  const toClean = sanitizeArchiveEntryPath(rawToPath);
  if (!fromClean || !toClean) return { ok: false, error: 'Invalid source or destination path.' };
  if (isSensitiveArchivePath(fromClean) || isSensitiveArchivePath(toClean)) {
    return { ok: false, error: 'Refusing to rename sensitive file paths.' };
  }
  const idx = arch.files.findIndex((f) => f.path === fromClean);
  if (idx < 0) return { ok: false, error: `Source file not found: ${fromClean}` };
  if (arch.files.some((f) => f.path === toClean)) {
    return { ok: false, error: `Destination already exists: ${toClean}` };
  }

  pushUndoSnapshot(arch, `Before renaming ${fromClean} to ${toClean}`);
  arch.revision += 1;
  arch.files[idx] = makeFileRecord(toClean, arch.files[idx].content);

  const change: ArchiveChangeEntry = {
    id: `chg_${crypto.randomBytes(4).toString('hex')}`,
    revision: arch.revision,
    op: 'rename',
    path: toClean,
    fromPath: fromClean,
    summary: `Renamed ${fromClean} → ${toClean}`,
    linesAdded: 0,
    linesRemoved: 0,
    timestamp: new Date().toISOString(),
  };
  arch.changeLog.push(change);
  refreshArchiveAnalysis(arch);

  return { ok: true, change, summary: toArchiveSummary(arch) };
}

export function deleteArchiveFile(
  archiveId: string,
  rawFilePath: string,
  ownerId: string,
): { ok: true; change: ArchiveChangeEntry; summary: ZipArchiveSummary } | { ok: false; error: string } {
  const arch = getStoredArchive(archiveId, ownerId);
  if (!arch) return { ok: false, error: 'Archive not found or expired.' };
  const clean = sanitizeArchiveEntryPath(rawFilePath);
  if (!clean) return { ok: false, error: `Invalid file path: ${rawFilePath}` };
  const idx = arch.files.findIndex((f) => f.path === clean);
  if (idx < 0) return { ok: false, error: `File not found in archive: ${clean}` };

  const removed = arch.files[idx];
  pushUndoSnapshot(arch, `Before deleting ${clean}`);
  arch.revision += 1;
  arch.files.splice(idx, 1);

  const change: ArchiveChangeEntry = {
    id: `chg_${crypto.randomBytes(4).toString('hex')}`,
    revision: arch.revision,
    op: 'delete',
    path: clean,
    summary: `Deleted ${clean}`,
    linesAdded: 0,
    linesRemoved: removed.lines,
    timestamp: new Date().toISOString(),
  };
  arch.changeLog.push(change);
  refreshArchiveAnalysis(arch);

  return { ok: true, change, summary: toArchiveSummary(arch) };
}

export function undoArchiveChange(
  archiveId: string,
  ownerId: string,
): { ok: true; restoredLabel: string; summary: ZipArchiveSummary } | { ok: false; error: string } {
  const arch = getStoredArchive(archiveId, ownerId);
  if (!arch) return { ok: false, error: 'Archive not found or expired.' };
  const snap = arch.undoStack.pop();
  if (!snap) return { ok: false, error: 'No earlier archive snapshot available to undo.' };

  arch.files = snap.files.map((f) => ({ ...f }));
  arch.revision += 1;
  arch.changeLog.push({
    id: `chg_${crypto.randomBytes(4).toString('hex')}`,
    revision: arch.revision,
    op: 'undo',
    path: '*',
    summary: `Reverted (${snap.label})`,
    linesAdded: 0,
    linesRemoved: 0,
    timestamp: new Date().toISOString(),
  });
  refreshArchiveAnalysis(arch);

  return { ok: true, restoredLabel: snap.label, summary: toArchiveSummary(arch) };
}

export function getArchiveDiffReport(archiveId: string, ownerId: string) {
  const arch = getStoredArchive(archiveId, ownerId);
  if (!arch) return null;

  const initialMap = new Map(arch.initialFiles.map((f) => [f.path, f]));
  const currentMap = new Map(arch.files.map((f) => [f.path, f]));

  const created: Array<{ path: string; lines: number }> = [];
  const deleted: Array<{ path: string; lines: number }> = [];
  const modified: Array<{ path: string; linesAdded: number; linesRemoved: number; diffPreview: string }> = [];

  for (const [p, cur] of currentMap.entries()) {
    const init = initialMap.get(p);
    if (!init) {
      created.push({ path: p, lines: cur.lines });
    } else if (init.content !== cur.content) {
      const d = buildCompactDiffPreview(init.content, cur.content, p);
      modified.push({ path: p, ...d });
    }
  }
  for (const [p, init] of initialMap.entries()) {
    if (!currentMap.has(p)) {
      deleted.push({ path: p, lines: init.lines });
    }
  }

  return {
    archiveId: arch.id,
    name: arch.name,
    revision: arch.revision,
    totalChangedFiles: created.length + modified.length + deleted.length,
    created,
    modified,
    deleted,
    changeLog: arch.changeLog.slice(-30),
  };
}

function guessMimeType(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html; charset=utf-8';
  if (lower.endsWith('.css')) return 'text/css; charset=utf-8';
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return 'text/javascript; charset=utf-8';
  if (lower.endsWith('.ts') || lower.endsWith('.tsx') || lower.endsWith('.jsx')) return 'text/plain; charset=utf-8';
  if (lower.endsWith('.md') || lower.endsWith('.mdx')) return 'text/markdown; charset=utf-8';
  if (lower.endsWith('.csv')) return 'text/csv; charset=utf-8';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.xml')) return 'application/xml; charset=utf-8';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  return 'application/octet-stream';
}

export function getArchiveFileForDownload(
  archiveId: string,
  rawFilePath: string,
  ownerId: string,
): { filename: string; contentType: string; buffer: Buffer } | null {
  const arch = getStoredArchive(archiveId, ownerId);
  if (!arch) return null;
  const clean = sanitizeArchiveEntryPath(rawFilePath);
  if (!clean || isSensitiveArchivePath(clean)) return null;

  const baseName = clean.split('/').pop()?.replace(/[^a-zA-Z0-9._ -]/g, '_') || 'file.txt';
  const textFile = arch.files.find((f) => f.path === clean);
  if (textFile) {
    return {
      filename: baseName,
      contentType: guessMimeType(clean),
      buffer: Buffer.from(textFile.content, 'utf8'),
    };
  }
  const binFile = arch.binaryEntries.find((b) => b.path === clean);
  if (binFile) {
    return {
      filename: baseName,
      contentType: guessMimeType(clean),
      buffer: Buffer.from(binFile.bytes),
    };
  }
  return null;
}

export async function repackArchiveToZipBuffer(
  archiveId: string,
  ownerId: string,
  options?: { filename?: string; includeChangeManifest?: boolean },
): Promise<{
  filename: string;
  buffer: Buffer;
  fileCount: number;
  binaryCount: number;
  revision: number;
} | null> {
  const arch = getStoredArchive(archiveId, ownerId);
  if (!arch) return null;

  const zip = new JSZip();
  let fileCount = 0;
  let binaryCount = 0;

  for (const f of arch.files) {
    const clean = sanitizeArchiveEntryPath(f.path);
    if (!clean || isSensitiveArchivePath(clean)) continue;
    zip.file(clean, f.content);
    fileCount += 1;
  }
  for (const b of arch.binaryEntries) {
    const clean = sanitizeArchiveEntryPath(b.path);
    if (!clean || isSensitiveArchivePath(clean)) continue;
    zip.file(clean, b.bytes);
    binaryCount += 1;
  }
  if (options?.includeChangeManifest && arch.changeLog.length > 0) {
    zip.file(
      'HYPER_COPILOT_CHANGES.json',
      JSON.stringify(
        {
          archiveName: arch.name,
          revision: arch.revision,
          repackedAt: new Date().toISOString(),
          changes: arch.changeLog,
        },
        null,
        2,
      ),
    );
  }

  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });

  const baseStem = arch.name.replace(/\.zip$/i, '').replace(/[^a-zA-Z0-9._-]/g, '-') || 'archive';
  const requestedName = options?.filename
    ? options.filename.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 100)
    : arch.revision > 1
      ? `${baseStem}-v${arch.revision}.zip`
      : `${baseStem}.zip`;
  const finalName = requestedName.toLowerCase().endsWith('.zip') ? requestedName : `${requestedName}.zip`;

  return {
    filename: finalName,
    buffer,
    fileCount,
    binaryCount,
    revision: arch.revision,
  };
}

export function toArchiveSummary(arch: StoredZipArchive): ZipArchiveSummary {
  return {
    archiveId: arch.id,
    name: arch.name,
    sizeBytes: arch.sizeBytes,
    totalEntries: arch.totalEntries,
    extractedCount: arch.extractedCount,
    binaryCount: arch.binaryEntries.length,
    revision: arch.revision,
    changeCount: arch.changeLog.length,
    canUndo: arch.undoStack.length > 0,
    excludedSecrets: arch.excludedSecrets,
    skippedBinary: arch.skippedBinary,
    skippedLarge: arch.skippedLarge,
    skippedVendor: arch.skippedVendor,
    skippedOverflow: arch.skippedOverflow,
    isCodebase: arch.analysis.isCodebase,
    framework: arch.analysis.framework,
    stackTags: arch.analysis.stackTags,
    totalLines: arch.analysis.totalLines,
    totalBytes: arch.analysis.totalBytes,
    healthScore: arch.analysis.healthScore,
    counts: arch.analysis.counts,
    languages: arch.analysis.languages,
    fileList: arch.files.map((f) => ({
      path: f.path,
      lines: f.lines,
      bytes: f.bytes,
      language: f.language,
    })),
    topIssues: arch.analysis.issues.slice(0, 40),
    recentChanges: arch.changeLog.slice(-15),
    createdAt: arch.createdAt,
    updatedAt: arch.updatedAt,
  };
}

function filePriority(
  file: ExtractedZipFile,
  promptLower: string,
  promptTerms: string[],
  flaggedPaths: Set<string>,
  entryPoints: Set<string>,
  wantsDebug: boolean,
  recentlyModified: Set<string>,
): number {
  const lowerPath = file.path.toLowerCase();
  const baseName = lowerPath.split('/').pop() || lowerPath;
  let score = 0;

  if (promptLower.includes(lowerPath)) {
    score += 200;
  } else if (baseName.length >= 3 && promptLower.includes(baseName)) {
    score += 140;
  }
  if (recentlyModified.has(file.path)) {
    score += 90;
  }
  if (/(^|\/)(package\.json|pyproject\.toml|requirements\.txt|cargo\.toml|go\.mod|tsconfig\.json|readme\.md)$/i.test(file.path)) {
    score += 65;
  }
  if (entryPoints.has(file.path)) {
    score += 55;
  }
  if (flaggedPaths.has(file.path)) {
    score += wantsDebug ? 80 : 40;
  }
  if (promptTerms.length > 0) {
    const contentSample = file.content.slice(0, 8000).toLowerCase();
    let hits = 0;
    for (const term of promptTerms) {
      if (lowerPath.includes(term)) hits += 2;
      else if (contentSample.includes(term)) hits += 1;
    }
    score += Math.min(45, hits * 8);
  }
  if (/\.(ts|tsx|js|jsx|py|go|rs|html|css|sql|json)$/i.test(lowerPath)) {
    score += 20;
  }
  if (file.bytes < 12_000) score += 8;
  return score;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'your', 'about', 'what', 'which',
  'into', 'have', 'does', 'read', 'file', 'files', 'zip', 'archive', 'please', 'make',
  'edit', 'modify', 'update', 'change', 'create', 'write', 'delete', 'rename', 'repack',
  'download', 'give', 'show', 'check', 'analyze', 'summarize', 'explain', 'code', 'project',
]);

export function detectsArchiveMutationIntent(prompt: string): boolean {
  return /\b(edit|modify|update|change|patch|replace|fix|refactor|create|add\s+(?:a\s+)?file|write\s+(?:a\s+)?(?:new\s+)?file|delete|remove\s+(?:file|the)|rename|move|repack|rebuild\s+zip|export\s+(?:zip|file)|download|give\s+me\s+(?:the\s+)?(?:updated|modified|new|repacked|fixed|file|zip)|save\s+to|undo|revert|restore|diff|changes)\b/i.test(
    prompt,
  );
}

/**
 * Builds a complete, secret-redacted context bundle containing the archive structure,
 * preserved binary asset list, revision history, real static analysis findings, and
 * actual contents of extracted files so the AI can genuinely read, analyze, debug,
 * and emit verified backend file operations.
 */
export function buildArchiveContextForAI(
  arch: StoredZipArchive,
  userPrompt: string,
  maxChars = 44_000,
): {
  context: string;
  filesReadCount: number;
  filesTruncatedCount: number;
  filesOmittedCount: number;
  wantsDebug: boolean;
  wantsMutation: boolean;
} {
  const promptLower = userPrompt.toLowerCase();
  const wantsDebug =
    /\b(debug|bug|error|fix|broken|crash|issue|problem|vulnerab|security|audit|review|refactor|optimiz|patch|repair)\b/.test(
      promptLower,
    );
  const wantsMutation = detectsArchiveMutationIntent(userPrompt);
  const promptTerms = Array.from(
    new Set(
      promptLower
        .replace(/[^a-z0-9_./-]+/g, ' ')
        .split(/\s+/)
        .filter((t) => t.length >= 4 && !STOP_WORDS.has(t)),
    ),
  ).slice(0, 12);

  const a = arch.analysis;
  const headerLines = [
    `## Uploaded ZIP Archive: ${arch.name} (archiveId: ${arch.id}, revision: v${arch.revision})`,
    `- Type: ${a.isCodebase ? 'Software Codebase / Source Project' : 'Documents / General Archive'}`,
    `- Detected Framework / Stack: ${a.framework}${a.stackTags.length ? ` (${a.stackTags.join(', ')})` : ''}`,
    `- Extracted Files: ${arch.extractedCount} editable text file(s) · ${arch.binaryEntries.length} preserved binary asset(s) · ${a.totalLines.toLocaleString()} lines · ${(a.totalBytes / 1024).toFixed(1)} KB`,
    `- Static Health Score (Heuristic): ${a.healthScore}/100`,
    `- Changes Applied So Far: ${arch.changeLog.length}${arch.undoStack.length > 0 ? ' (undo available)' : ''}`,
    `- Skipped Automatically: ${arch.excludedSecrets.length} sensitive secret file(s), ${arch.skippedVendor} vendor file(s), ${arch.skippedLarge} oversized file(s)`,
    a.languages.length
      ? `- Languages: ${a.languages.map((l) => `${l.language} (${l.files} files, ${l.lines} lines)`).join(', ')}`
      : '',
    arch.excludedSecrets.length > 0
      ? `- Excluded sensitive paths (contents NEVER read): ${arch.excludedSecrets.join(', ')}`
      : '',
    '',
    '### Complete Extracted Text File Tree',
    ...arch.files.map((f) => `- ${f.path} (${f.lines} lines, ${f.language})`),
    arch.binaryEntries.length > 0
      ? `\n### Preserved Binary Assets (kept on ZIP repack)\n${arch.binaryEntries.slice(0, 60).map((b) => `- ${b.path} (${Math.max(1, Math.round(b.sizeBytes / 1024))} KB)`).join('\n')}`
      : '',
    arch.changeLog.length > 0
      ? `\n### Recent Revisions\n${arch.changeLog.slice(-10).map((c) => `- v${c.revision} [${c.op}] ${c.summary} (+${c.linesAdded}/-${c.linesRemoved})`).join('\n')}`
      : '',
    '',
    '### Deterministic Static Analysis Findings',
    a.issues.length === 0
      ? 'No static syntax, security, bug, accessibility, or SEO issues were detected.'
      : a.issues
          .slice(0, 50)
          .map(
            (i) =>
              `- [${i.severity.toUpperCase()}] (${i.category}) ${i.title} at ${i.filePath}${i.line ? `:${i.line}` : ''}: ${i.description}${i.evidence ? ` | Evidence: ${i.evidence}` : ''}`,
          )
          .join('\n'),
    '',
    '### Extracted File Contents',
  ].filter(Boolean);

  let usedChars = headerLines.join('\n').length;
  const fileBlocks: string[] = [];

  const flaggedPaths = new Set(a.issues.map((i) => i.filePath));
  const entryPoints = new Set(a.entryPoints);
  const recentlyModified = new Set(arch.changeLog.slice(-5).map((c) => c.path));
  const ranked = [...arch.files].sort(
    (x, y) =>
      filePriority(y, promptLower, promptTerms, flaggedPaths, entryPoints, wantsDebug, recentlyModified) -
        filePriority(x, promptLower, promptTerms, flaggedPaths, entryPoints, wantsDebug, recentlyModified) ||
      x.path.localeCompare(y.path),
  );

  let filesReadCount = 0;
  let filesTruncatedCount = 0;
  let filesOmittedCount = 0;

  for (const file of ranked) {
    const remaining = maxChars - usedChars;
    if (remaining < 350) {
      filesOmittedCount += 1;
      continue;
    }

    const sanitizedContent = redactSecretsInText(file.content);
    const openFence = `\n#### FILE: ${file.path} (${file.lines} lines, ${file.language})\n\`\`\`\n`;
    const closeFence = '\n```\n';
    const availableBudget = remaining - openFence.length - closeFence.length - 80;

    if (availableBudget < 120) {
      filesOmittedCount += 1;
      continue;
    }

    const maxFileSlice = Math.min(sanitizedContent.length, availableBudget);

    let body = sanitizedContent;
    if (sanitizedContent.length > maxFileSlice) {
      body = `${sanitizedContent.slice(0, maxFileSlice)}\n... [truncated for context budget; ${sanitizedContent.length - maxFileSlice} chars remaining]`;
      filesTruncatedCount += 1;
    }

    const block = `${openFence}${body}${closeFence}`;
    fileBlocks.push(block);
    usedChars += block.length;
    filesReadCount += 1;
  }

  const opsProtocol = wantsMutation
    ? [
        '',
        '### Backend Archive Action Protocol (ACTIVE)',
        'You can REALLY modify, create, patch, rename, delete, undo, repack into a downloadable `.zip`, and provide downloadable individual files from this archive.',
        'When the user asks to perform any archive change or download, include **EXACTLY ONE** fenced code block with language `json:archive-ops` containing valid JSON matching this schema:',
        '```json:archive-ops',
        '{',
        '  "ops": [',
        '    { "op": "write", "path": "relative/path.ext", "content": "full file text", "summary": "short reason" },',
        '    { "op": "patch", "path": "relative/path.ext", "search": "exact existing snippet", "replace": "replacement text", "replaceAll": false, "summary": "short reason" },',
        '    { "op": "rename", "from": "old/path.ext", "to": "new/path.ext" },',
        '    { "op": "delete", "path": "relative/path.ext" },',
        '    { "op": "undo" }',
        '  ],',
        '  "exportZip": true,',
        '  "zipFilename": "optional-output-name.zip",',
        '  "exportFiles": ["relative/path.ext"]',
        '}',
        '```',
        'Rules:',
        '- Omit unused op types; keep `ops` minimal and exact. Use `patch` for targeted edits to existing files (copy `search` verbatim from the file content above!) and `write` for new files or complete rewrites.',
        '- Set `exportZip: true` when the user wants a repacked/updated `.zip` download.',
        '- List paths in `exportFiles` when the user wants individual downloadable files (modified/created files are automatically offered too!).',
        '- NEVER write sensitive files (`.env`, `*.pem`, `*.key`, credentials).',
        '- The backend will execute your `json:archive-ops` block directly and attach verified download cards & diffs to your message.',
      ].join('\n')
    : '';

  const footer = `\n### Coverage Note\nRead ${filesReadCount} of ${arch.files.length} extracted text files` +
    (filesTruncatedCount > 0 ? ` (${filesTruncatedCount} partially truncated due to size)` : '') +
    (filesOmittedCount > 0 ? ` (${filesOmittedCount} omitted from this prompt budget — user can ask about any specific path by name to inspect it fully).` : ' in full.');

  return {
    context: [...headerLines, ...fileBlocks, footer, opsProtocol].filter(Boolean).join('\n'),
    filesReadCount,
    filesTruncatedCount,
    filesOmittedCount,
    wantsDebug,
    wantsMutation,
  };
}

const archiveOpSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('write'),
    path: z.string().min(1).max(300),
    content: z.string().max(MAX_SINGLE_FILE_BYTES),
    summary: z.string().max(200).optional(),
  }),
  z.object({
    op: z.literal('patch'),
    path: z.string().min(1).max(300),
    search: z.string().min(1).max(120_000),
    replace: z.string().max(120_000),
    replaceAll: z.boolean().optional(),
    summary: z.string().max(200).optional(),
  }),
  z.object({
    op: z.literal('rename'),
    from: z.string().min(1).max(300),
    to: z.string().min(1).max(300),
  }),
  z.object({
    op: z.literal('delete'),
    path: z.string().min(1).max(300),
  }),
  z.object({
    op: z.literal('undo'),
  }),
  z.object({
    op: z.literal('export_zip'),
    filename: z.string().max(120).optional(),
  }),
  z.object({
    op: z.literal('export_file'),
    path: z.string().min(1).max(300),
  }),
]);

const archiveOpsBlockSchema = z.object({
  ops: z.array(archiveOpSchema).max(40).optional().default([]),
  exportZip: z.boolean().optional(),
  zipFilename: z.string().max(120).optional(),
  exportFiles: z.array(z.string().min(1).max(300)).max(25).optional(),
});

const ARCHIVE_OPS_FENCE_RE = /```(?:json:archive-ops|archive-ops)\s*\n([\s\S]*?)```/i;

export async function parseAndExecuteArchiveOps(
  archiveId: string,
  ownerId: string,
  rawReply: string,
): Promise<{
  cleanedReply: string;
  appliedChanges: ArchiveOpResult[];
  downloads: ArchiveDownloadArtifact[];
  updatedSummary: ZipArchiveSummary | null;
}> {
  const match = ARCHIVE_OPS_FENCE_RE.exec(rawReply);
  if (!match) {
    return {
      cleanedReply: rawReply,
      appliedChanges: [],
      downloads: [],
      updatedSummary: null,
    };
  }

  const cleanedReply = rawReply.replace(ARCHIVE_OPS_FENCE_RE, '').trim();
  const appliedChanges: ArchiveOpResult[] = [];
  const downloads: ArchiveDownloadArtifact[] = [];
  const fileExportPaths = new Set<string>();
  let wantsZipExport = false;
  let zipFilename: string | undefined;

  let parsedPayload: z.infer<typeof archiveOpsBlockSchema>;
  try {
    const jsonRaw = JSON.parse(match[1].trim());
    const validated = archiveOpsBlockSchema.safeParse(jsonRaw);
    if (!validated.success) {
      return {
        cleanedReply,
        appliedChanges: [
          {
            op: 'parse',
            ok: false,
            message: 'Archive operation block had an invalid schema and was skipped safely.',
          },
        ],
        downloads: [],
        updatedSummary: null,
      };
    }
    parsedPayload = validated.data;
  } catch {
    return {
      cleanedReply,
      appliedChanges: [
        {
          op: 'parse',
          ok: false,
          message: 'Archive operation JSON could not be parsed and was skipped safely.',
        },
      ],
      downloads: [],
      updatedSummary: null,
    };
  }

  if (parsedPayload.exportZip) wantsZipExport = true;
  if (parsedPayload.zipFilename) zipFilename = parsedPayload.zipFilename;
  for (const p of parsedPayload.exportFiles || []) {
    const clean = sanitizeArchiveEntryPath(p);
    if (clean && !isSensitiveArchivePath(clean)) fileExportPaths.add(clean);
  }

  let mutated = false;
  for (const op of parsedPayload.ops) {
    if (op.op === 'write') {
      const res = writeArchiveFile(archiveId, op.path, op.content, ownerId, op.summary);
      if (res.ok) {
        mutated = true;
        fileExportPaths.add(res.file.path);
        appliedChanges.push({
          op: 'write',
          path: res.file.path,
          ok: true,
          message: res.change.summary,
          linesAdded: res.change.linesAdded,
          linesRemoved: res.change.linesRemoved,
        });
      } else {
        appliedChanges.push({ op: 'write', path: op.path, ok: false, message: res.error });
      }
    } else if (op.op === 'patch') {
      const res = patchArchiveFile(archiveId, op.path, op.search, op.replace, ownerId, {
        replaceAll: op.replaceAll,
        summary: op.summary,
      });
      if (res.ok) {
        mutated = true;
        fileExportPaths.add(res.file.path);
        appliedChanges.push({
          op: 'patch',
          path: res.file.path,
          ok: true,
          message: res.change.summary,
          linesAdded: res.change.linesAdded,
          linesRemoved: res.change.linesRemoved,
        });
      } else {
        appliedChanges.push({ op: 'patch', path: op.path, ok: false, message: res.error });
      }
    } else if (op.op === 'rename') {
      const res = renameArchiveFile(archiveId, op.from, op.to, ownerId);
      if (res.ok) {
        mutated = true;
        appliedChanges.push({
          op: 'rename',
          from: op.from,
          to: op.to,
          path: res.change.path,
          ok: true,
          message: res.change.summary,
        });
      } else {
        appliedChanges.push({ op: 'rename', from: op.from, to: op.to, ok: false, message: res.error });
      }
    } else if (op.op === 'delete') {
      const res = deleteArchiveFile(archiveId, op.path, ownerId);
      if (res.ok) {
        mutated = true;
        appliedChanges.push({
          op: 'delete',
          path: res.change.path,
          ok: true,
          message: res.change.summary,
          linesRemoved: res.change.linesRemoved,
        });
      } else {
        appliedChanges.push({ op: 'delete', path: op.path, ok: false, message: res.error });
      }
    } else if (op.op === 'undo') {
      const res = undoArchiveChange(archiveId, ownerId);
      if (res.ok) {
        mutated = true;
        appliedChanges.push({
          op: 'undo',
          ok: true,
          message: `Undid last change (${res.restoredLabel})`,
        });
      } else {
        appliedChanges.push({ op: 'undo', ok: false, message: res.error });
      }
    } else if (op.op === 'export_zip') {
      wantsZipExport = true;
      if (op.filename) zipFilename = op.filename;
    } else if (op.op === 'export_file') {
      const clean = sanitizeArchiveEntryPath(op.path);
      if (clean && !isSensitiveArchivePath(clean)) fileExportPaths.add(clean);
    }
  }

  const arch = getStoredArchive(archiveId, ownerId);
  if (!arch) {
    return { cleanedReply, appliedChanges, downloads, updatedSummary: null };
  }

  if (wantsZipExport || mutated) {
    const baseStem = arch.name.replace(/\.zip$/i, '').replace(/[^a-zA-Z0-9._-]/g, '-') || 'archive';
    const outZipName = zipFilename
      ? (zipFilename.replace(/[^a-zA-Z0-9._-]/g, '-').endsWith('.zip')
          ? zipFilename.replace(/[^a-zA-Z0-9._-]/g, '-')
          : `${zipFilename.replace(/[^a-zA-Z0-9._-]/g, '-')}.zip`)
      : `${baseStem}-v${arch.revision}.zip`;
    const params = new URLSearchParams({ filename: outZipName });
    downloads.push({
      kind: 'zip',
      archiveId: arch.id,
      filename: outZipName,
      url: `/api/zip/${encodeURIComponent(arch.id)}/export?${params.toString()}`,
      revision: arch.revision,
      label: `Download ${outZipName}`,
    });
  }

  for (const filePath of fileExportPaths) {
    const fileEntry =
      arch.files.find((f) => f.path === filePath) ||
      arch.binaryEntries.find((b) => b.path === filePath);
    if (!fileEntry) continue;
    const baseName = filePath.split('/').pop() || filePath;
    const sizeBytes = 'sizeBytes' in fileEntry ? fileEntry.sizeBytes : fileEntry.bytes;
    downloads.push({
      kind: 'file',
      archiveId: arch.id,
      path: filePath,
      filename: baseName,
      url: `/api/zip/${encodeURIComponent(arch.id)}/file/download?path=${encodeURIComponent(filePath)}`,
      sizeBytes,
      revision: arch.revision,
      label: filePath,
    });
  }

  return {
    cleanedReply:
      cleanedReply ||
      (appliedChanges.length > 0
        ? `Executed ${appliedChanges.filter((c) => c.ok).length} archive update(s). Use the download buttons below to grab the updated ZIP or individual files.`
        : rawReply),
    appliedChanges,
    downloads,
    updatedSummary: toArchiveSummary(arch),
  };
}
