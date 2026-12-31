import crypto from 'node:crypto';
import JSZip from 'jszip';

export type ZipIssueSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type ZipIssueCategory = 'security' | 'bug' | 'syntax' | 'seo' | 'accessibility' | 'config';

export interface ExtractedZipFile {
  path: string;
  content: string;
  bytes: number;
  lines: number;
  language: string;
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
  analysis: ZipArchiveAnalysis;
  createdAt: string;
  expiresAt: number;
}

export interface ZipArchiveSummary {
  archiveId: string;
  name: string;
  sizeBytes: number;
  totalEntries: number;
  extractedCount: number;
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
  createdAt: string;
}

export const MAX_ZIP_UPLOAD_BYTES = 15 * 1024 * 1024; // 15 MB raw archive
const MAX_EXTRACTED_FILES = 300;
const MAX_SINGLE_FILE_BYTES = 350_000;
const MAX_TOTAL_EXTRACTED_BYTES = 8 * 1024 * 1024; // 8 MB total text guard against zip bombs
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

  const candidates: Array<{ raw: JSZip.JSZipObject; cleanPath: string }> = [];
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
    if (BINARY_EXT_RE.test(clean)) {
      skippedBinary += 1;
      continue;
    }
    candidates.push({ raw: entry, cleanPath: clean });
  }

  const stripRoot = stripCommonRootFolder(candidates.map((c) => c.cleanPath));
  const files: ExtractedZipFile[] = [];
  let totalExtractedBytes = 0;

  for (const item of candidates) {
    if (files.length >= MAX_EXTRACTED_FILES || totalExtractedBytes >= MAX_TOTAL_EXTRACTED_BYTES) {
      skippedOverflow += 1;
      continue;
    }
    const text = await item.raw.async('string');
    if (text.includes('\0')) {
      skippedBinary += 1;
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
    const finalPath = stripRoot(item.cleanPath);
    if (!finalPath || isSensitiveArchivePath(finalPath)) continue;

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
    analysis,
    createdAt: new Date().toISOString(),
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

export function toArchiveSummary(arch: StoredZipArchive): ZipArchiveSummary {
  return {
    archiveId: arch.id,
    name: arch.name,
    sizeBytes: arch.sizeBytes,
    totalEntries: arch.totalEntries,
    extractedCount: arch.extractedCount,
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
    createdAt: arch.createdAt,
  };
}

function filePriority(
  file: ExtractedZipFile,
  promptLower: string,
  flaggedPaths: Set<string>,
  entryPoints: Set<string>,
  wantsDebug: boolean,
): number {
  const lowerPath = file.path.toLowerCase();
  const baseName = lowerPath.split('/').pop() || lowerPath;
  let score = 0;

  if (promptLower.includes(lowerPath) || (baseName.length >= 4 && promptLower.includes(baseName))) {
    score += 100;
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
  if (/\.(ts|tsx|js|jsx|py|go|rs|html|sql)$/i.test(lowerPath)) {
    score += 20;
  }
  // Slightly prefer smaller readable files so we can fit MORE files completely
  if (file.bytes < 12_000) score += 8;
  return score;
}

/**
 * Builds a complete, secret-redacted context bundle containing the archive structure,
 * real static analysis findings, and actual contents of extracted files so the AI can
 * read, summarize, analyze architecture, and debug any uploaded ZIP project.
 */
export function buildArchiveContextForAI(
  arch: StoredZipArchive,
  userPrompt: string,
  maxChars = 26_000,
): {
  context: string;
  filesReadCount: number;
  filesTruncatedCount: number;
  filesOmittedCount: number;
  wantsDebug: boolean;
} {
  const promptLower = userPrompt.toLowerCase();
  const wantsDebug =
    /\b(debug|bug|error|fix|broken|crash|issue|problem|vulnerab|security|audit|review|refactor|optimiz|patch|repair)\b/.test(
      promptLower,
    );

  const a = arch.analysis;
  const headerLines = [
    `## Uploaded ZIP Archive: ${arch.name}`,
    `- Type: ${a.isCodebase ? 'Software Codebase / Source Project' : 'Documents / General Archive'}`,
    `- Detected Framework / Stack: ${a.framework}${a.stackTags.length ? ` (${a.stackTags.join(', ')})` : ''}`,
    `- Extracted Files: ${arch.extractedCount} text file(s) · ${a.totalLines.toLocaleString()} lines · ${(a.totalBytes / 1024).toFixed(1)} KB`,
    `- Static Health Score (Heuristic): ${a.healthScore}/100`,
    `- Skipped Automatically: ${arch.excludedSecrets.length} sensitive secret file(s), ${arch.skippedVendor} vendor file(s), ${arch.skippedBinary} binary file(s), ${arch.skippedLarge} oversized file(s)`,
    a.languages.length
      ? `- Languages: ${a.languages.map((l) => `${l.language} (${l.files} files, ${l.lines} lines)`).join(', ')}`
      : '',
    arch.excludedSecrets.length > 0
      ? `- Excluded sensitive paths (contents NEVER read): ${arch.excludedSecrets.join(', ')}`
      : '',
    '',
    '### Complete Extracted File Tree',
    ...arch.files.map((f) => `- ${f.path} (${f.lines} lines, ${f.language})`),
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
  const ranked = [...arch.files].sort(
    (x, y) =>
      filePriority(y, promptLower, flaggedPaths, entryPoints, wantsDebug) -
        filePriority(x, promptLower, flaggedPaths, entryPoints, wantsDebug) ||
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

  const footer = `\n### Coverage Note\nRead ${filesReadCount} of ${arch.files.length} extracted text files` +
    (filesTruncatedCount > 0 ? ` (${filesTruncatedCount} partially truncated due to size)` : '') +
    (filesOmittedCount > 0 ? ` (${filesOmittedCount} omitted from this prompt budget — user can ask about any specific path by name to inspect it fully).` : ' in full.');

  return {
    context: [...headerLines, ...fileBlocks, footer].join('\n'),
    filesReadCount,
    filesTruncatedCount,
    filesOmittedCount,
    wantsDebug,
  };
}
