import { PUBLIC_CONFIG } from '../servers/supabase/config/index.ts';
import {
  extractAndStoreZip,
  isSensitiveArchivePath,
  MAX_ZIP_UPLOAD_BYTES,
  redactSecretsInText,
  toArchiveSummary,
} from './zipService.ts';

export type UploadedFileCategory =
  | 'archive'
  | 'code'
  | 'data'
  | 'document'
  | 'markup'
  | 'image'
  | 'pdf'
  | 'file';

export type FileProcessAction =
  | 'auto'
  | 'upload_and_analyze'
  | 'extract_zip'
  | 'inspect_code'
  | 'parse_data'
  | 'summarize';

export interface ProcessFileInput {
  filename: string;
  mimeType?: string;
  dataBase64?: string;
  textContent?: string;
  action?: FileProcessAction;
  persistToStorage?: boolean;
  ownerId: string;
}

export interface ProcessFileResult {
  ok: true;
  backend: 'supabase-edge-function' | 'local-processor';
  actionExecuted: string;
  category: UploadedFileCategory;
  name: string;
  sizeBytes: number;
  summary: string;
  archiveId?: string;
  extractedCount?: number;
  framework?: string;
  isCodebase?: boolean;
  healthScore?: number;
  issueCount?: number;
  excludedSecretsCount?: number;
  redactedSecretsCount?: number;
  topIssues?: string[];
  lines?: number;
  words?: number;
  contentPreview?: string;
  aiContext?: string;
  storage?: { stored: boolean; path?: string };
}

const CODE_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.kt',
  '.c', '.cpp', '.cc', '.h', '.hpp', '.cs', '.php', '.rb', '.sh', '.bash', '.zsh',
  '.sql', '.graphql', '.gql', '.vue', '.svelte', '.swift', '.dart', '.lua', '.r',
]);
const DATA_EXTS = new Set(['.json', '.jsonc', '.csv', '.tsv', '.yaml', '.yml', '.toml', '.xml', '.ini']);
const MARKUP_EXTS = new Set(['.html', '.htm', '.css', '.scss', '.sass', '.less', '.svg']);
const DOC_EXTS = new Set(['.md', '.mdx', '.txt', '.rst', '.log', '.env.example', '.env.sample']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif', '.ico', '.tiff']);
const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff', '.avif',
  '.mp4', '.webm', '.mov', '.avi', '.mkv', '.mp3', '.wav', '.ogg', '.flac',
  '.woff', '.woff2', '.ttf', '.eot', '.otf', '.pdf', '.doc', '.docx', '.xls', '.xlsx',
  '.ppt', '.pptx', '.zip', '.gz', '.tar', '.rar', '.7z', '.bin', '.exe', '.dll', '.so',
]);

function getExt(name: string): string {
  const lower = name.toLowerCase();
  const base = lower.split('/').pop() || lower;
  if (base.endsWith('.env.example')) return '.env.example';
  if (base.endsWith('.env.sample')) return '.env.sample';
  const dot = base.lastIndexOf('.');
  return dot >= 0 ? base.slice(dot) : '';
}

function detectCategory(filename: string): UploadedFileCategory {
  const ext = getExt(filename);
  if (ext === '.zip' || ext === '.tar' || ext === '.gz') return 'archive';
  if (ext === '.pdf') return 'pdf';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (CODE_EXTS.has(ext)) return 'code';
  if (DATA_EXTS.has(ext)) return 'data';
  if (MARKUP_EXTS.has(ext)) return 'markup';
  if (DOC_EXTS.has(ext)) return 'document';
  return 'file';
}

function sanitizeFilename(raw: string): string {
  const base = String(raw || 'upload.bin').replace(/\\/g, '/').split('/').pop() || 'upload.bin';
  return base.replace(/[\0<>:"|?*]/g, '').trim().slice(0, 180) || 'upload.bin';
}

function getFileEdgeFunctionUrl(): string | null {
  const candidate =
    process.env.SUPABASE_FILE_FUNCTION_URL?.trim() || PUBLIC_CONFIG.SUPABASE_FILE_FUNCTION_URL;
  try {
    const parsed = new URL(candidate);
    const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if (parsed.protocol !== 'https:' && !(isLocal && parsed.protocol === 'http:')) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

async function trySupabaseFileEdgeFunction(
  input: Omit<ProcessFileInput, 'ownerId'>,
): Promise<ProcessFileResult | null> {
  const url = getFileEdgeFunctionUrl();
  if (!url) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const authToken = process.env.SUPABASE_CHAT_AUTH_TOKEN?.trim();
    if (authToken) headers.Authorization = `Bearer ${authToken}`;

    const res = await fetch(url, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        action: input.action || 'auto',
        filename: input.filename,
        mimeType: input.mimeType,
        dataBase64: input.dataBase64,
        textContent: input.textContent,
        persistToStorage: input.persistToStorage ?? true,
      }),
    });

    if (!res.ok) {
      // 404 means the Edge Function has not been deployed yet — fall back smoothly
      return null;
    }
    const data = (await res.json()) as Record<string, unknown>;
    if (!data || data.ok !== true) return null;
    return data as unknown as ProcessFileResult;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function analyzeSingleText(filename: string, rawText: string, category: UploadedFileCategory) {
  const redacted = redactSecretsInText(rawText);
  const redactedSecretsCount = (redacted.match(/\[REDACTED_[A-Z_]+\]/g) || []).length;
  const lines = redacted.split(/\r?\n/).length;
  const words = redacted.trim() ? redacted.trim().split(/\s+/).length : 0;
  const ext = getExt(filename);
  const issues: string[] = [];

  if (ext === '.json') {
    try {
      JSON.parse(redacted);
    } catch (err) {
      issues.push(`${filename}: Invalid JSON (${err instanceof Error ? err.message : 'parse error'})`);
    }
  }
  if (category === 'code' || category === 'markup') {
    if (/\beval\s*\(|new\s+Function\s*\(/.test(redacted)) {
      issues.push(`${filename}: Uses eval() or new Function()`);
    }
    if (/dangerouslySetInnerHTML|\.innerHTML\s*=|\.outerHTML\s*=|document\.write\s*\(/.test(redacted)) {
      issues.push(`${filename}: Raw HTML sink detected`);
    }
    if (/catch\s*\([^)]*\)\s*\{\s*\}/.test(redacted)) {
      issues.push(`${filename}: Empty catch block swallows errors`);
    }
  }

  let summary = `${lines} line(s) · ${words} word(s)`;
  let actionExecuted: string = 'summarize';
  if (category === 'data') {
    actionExecuted = 'parse_data';
    if (ext === '.json') {
      try {
        const parsed = JSON.parse(redacted);
        summary = Array.isArray(parsed)
          ? `JSON · ${parsed.length} item(s)`
          : parsed && typeof parsed === 'object'
            ? `JSON · ${Object.keys(parsed).length} key(s)`
            : 'Valid JSON';
      } catch {
        summary = 'JSON · Syntax error';
      }
    } else if (ext === '.csv' || ext === '.tsv') {
      const delim = ext === '.tsv' ? '\t' : ',';
      const rows = redacted.split(/\r?\n/).filter((r) => r.trim().length > 0);
      const cols = rows[0] ? rows[0].split(delim).length : 0;
      summary = `${ext.slice(1).toUpperCase()} · ${Math.max(0, rows.length - 1)} row(s) · ${cols} col(s)`;
    }
  } else if (category === 'code' || category === 'markup') {
    actionExecuted = 'inspect_code';
    summary = `${lines} line(s)${issues.length ? ` · ${issues.length} issue(s)` : ''}`;
  }

  const aiContext = [
    `Uploaded File: ${filename} (${category}, ${lines} lines)`,
    `Summary: ${summary}`,
    issues.length > 0 ? `Static Findings:\n${issues.map((i) => `- ${i}`).join('\n')}` : '',
    redactedSecretsCount > 0 ? `Note: ${redactedSecretsCount} secret token(s) redacted automatically.` : '',
    `Content:\n\`\`\`\n${redacted.slice(0, 20_000)}\n\`\`\``,
  ]
    .filter(Boolean)
    .join('\n\n');

  return {
    actionExecuted,
    lines,
    words,
    issues,
    redactedSecretsCount,
    summary,
    contentPreview: redacted.slice(0, 12_000),
    aiContext,
  };
}

export async function processUploadedFile(input: ProcessFileInput): Promise<ProcessFileResult> {
  const filename = sanitizeFilename(input.filename);
  const category = detectCategory(filename);

  if (isSensitiveArchivePath(filename)) {
    throw new Error(`Sensitive file "${filename}" is blocked for security reasons.`);
  }

  const cleanedBase64 = input.dataBase64
    ? input.dataBase64.replace(/^data:[^;]+;base64,/, '')
    : undefined;
  const rawBuffer = cleanedBase64
    ? Buffer.from(cleanedBase64, 'base64')
    : input.textContent !== undefined
      ? Buffer.from(input.textContent, 'utf8')
      : Buffer.alloc(0);

  if (rawBuffer.byteLength === 0) {
    throw new Error('Uploaded file is empty.');
  }
  if (rawBuffer.byteLength > MAX_ZIP_UPLOAD_BYTES) {
    throw new Error('File must be 15 MB or smaller.');
  }

  // Call the deployed Supabase Edge Function first when available.
  const edgeResult = await trySupabaseFileEdgeFunction({
    action: input.action,
    filename,
    mimeType: input.mimeType,
    dataBase64: cleanedBase64,
    textContent: input.textContent,
    persistToStorage: input.persistToStorage,
  });

  // For ZIP archives, always keep an owner-scoped extracted copy in zipService
  // so follow-up chat turns can read every extracted file reliably.
  if (category === 'archive' && getExt(filename) === '.zip') {
    const stored = await extractAndStoreZip(rawBuffer, filename, input.ownerId);
    const summary = toArchiveSummary(stored);
    return {
      ok: true,
      backend: edgeResult ? 'supabase-edge-function' : 'local-processor',
      actionExecuted: 'extract_zip',
      category: 'archive',
      name: summary.name,
      sizeBytes: rawBuffer.byteLength,
      archiveId: summary.archiveId,
      extractedCount: summary.extractedCount,
      framework: summary.framework,
      isCodebase: summary.isCodebase,
      healthScore: summary.healthScore,
      issueCount: summary.topIssues.length,
      excludedSecretsCount: summary.excludedSecrets.length,
      redactedSecretsCount: edgeResult?.redactedSecretsCount ?? 0,
      topIssues: summary.topIssues.map((i) => `${i.filePath}: ${i.title}`).slice(0, 20),
      summary: `${summary.extractedCount} file(s) · ${summary.framework}`,
      storage: edgeResult?.storage,
    };
  }

  if (edgeResult) {
    return edgeResult;
  }

  // Local fallback when the Supabase Edge Function is not yet deployed
  const isBinary =
    category === 'image' ||
    category === 'pdf' ||
    (BINARY_EXTS.has(getExt(filename)) && input.textContent === undefined);

  if (isBinary) {
    const kb = Math.max(1, Math.round(rawBuffer.byteLength / 1024));
    return {
      ok: true,
      backend: 'local-processor',
      actionExecuted: 'upload_and_analyze',
      category,
      name: filename,
      sizeBytes: rawBuffer.byteLength,
      summary: `${category.toUpperCase()} · ${kb} KB`,
      aiContext: `Uploaded binary file: ${filename} (${category}, ${kb} KB, MIME: ${input.mimeType || 'unknown'}).`,
      storage: { stored: false },
    };
  }

  const text = input.textContent !== undefined ? input.textContent : rawBuffer.toString('utf8');
  const analyzed = analyzeSingleText(filename, text, category);

  return {
    ok: true,
    backend: 'local-processor',
    actionExecuted: analyzed.actionExecuted,
    category,
    name: filename,
    sizeBytes: rawBuffer.byteLength,
    lines: analyzed.lines,
    words: analyzed.words,
    issueCount: analyzed.issues.length,
    topIssues: analyzed.issues.slice(0, 20),
    redactedSecretsCount: analyzed.redactedSecretsCount,
    summary: analyzed.summary,
    contentPreview: analyzed.contentPreview,
    aiContext: analyzed.aiContext,
    storage: { stored: false },
  };
}
