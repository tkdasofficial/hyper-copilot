// Hyper Copilot — Supabase Edge Function for File Upload Processing & Analysis
// Actions: auto | upload_and_analyze | extract_zip | inspect_code | parse_data | summarize
// Blocks secret files (.env, keys, credentials) and redacts tokens before returning AI context.

import JSZip from 'npm:jszip@3.10.2';

type FileAction =
  | 'auto'
  | 'upload_and_analyze'
  | 'extract_zip'
  | 'inspect_code'
  | 'parse_data'
  | 'summarize';

type FileCategory = 'archive' | 'code' | 'data' | 'document' | 'markup' | 'image' | 'pdf' | 'file';

interface FileRequestPayload {
  action?: FileAction;
  filename: string;
  mimeType?: string;
  sizeBytes?: number;
  dataBase64?: string;
  textContent?: string;
  persistToStorage?: boolean;
}

const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
const MAX_EXTRACTED_FILES = 300;
const MAX_SINGLE_FILE_BYTES = 350 * 1024;
const MAX_TOTAL_EXTRACTED_BYTES = 8 * 1024 * 1024;
const MAX_CONTEXT_CHARS = 24_000;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  '.next',
  '.nuxt',
  '.cache',
  'dist',
  'build',
  'out',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  'vendor',
]);

const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff', '.avif',
  '.mp4', '.webm', '.mov', '.avi', '.mkv', '.mp3', '.wav', '.ogg', '.flac',
  '.woff', '.woff2', '.ttf', '.eot', '.otf', '.pdf', '.doc', '.docx', '.xls', '.xlsx',
  '.ppt', '.pptx', '.zip', '.gz', '.tar', '.rar', '.7z', '.bin', '.exe', '.dll', '.so',
  '.dylib', '.wasm', '.sqlite', '.db', '.class', '.jar', '.pyc', '.o', '.obj',
]);

const CODE_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.kt',
  '.c', '.cpp', '.cc', '.h', '.hpp', '.cs', '.php', '.rb', '.sh', '.bash', '.zsh',
  '.sql', '.graphql', '.gql', '.vue', '.svelte', '.swift', '.dart', '.lua', '.r',
]);

const DATA_EXTS = new Set(['.json', '.jsonc', '.csv', '.tsv', '.yaml', '.yml', '.toml', '.xml', '.ini']);
const MARKUP_EXTS = new Set(['.html', '.htm', '.css', '.scss', '.sass', '.less', '.svg']);
const DOC_EXTS = new Set(['.md', '.mdx', '.txt', '.rst', '.log', '.env.example', '.env.sample']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif', '.ico', '.tiff']);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS,
    },
  });
}

function getExt(name: string): string {
  const lower = name.toLowerCase();
  const base = lower.split('/').pop() || lower;
  if (base.endsWith('.env.example')) return '.env.example';
  if (base.endsWith('.env.sample')) return '.env.sample';
  const dot = base.lastIndexOf('.');
  return dot >= 0 ? base.slice(dot) : '';
}

function detectCategory(filename: string): FileCategory {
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

function isSecretFilePath(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, '/').toLowerCase();
  const base = norm.split('/').pop() || norm;
  if (base === '.env.example' || base === '.env.sample' || base === '.env.template') return false;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (/\.(pem|key|p12|pfx|jks|keystore|crt)$/.test(base)) return true;
  if (
    base === 'id_rsa' ||
    base === 'id_ed25519' ||
    base === 'credentials.json' ||
    base === 'service-account.json' ||
    base === 'serviceaccount.json' ||
    base === '.npmrc' ||
    base === '.pypirc'
  ) {
    return true;
  }
  return false;
}

function sanitizeFilename(raw: string): string {
  const cleaned = String(raw || 'upload.bin')
    .replace(/\\/g, '/')
    .split('/')
    .pop() || 'upload.bin';
  return cleaned.replace(/[\0<>:"|?*]/g, '').trim().slice(0, 180) || 'upload.bin';
}

function sanitizeZipPath(raw: string): string | null {
  if (!raw || raw.includes('\0')) return null;
  if (/^[a-zA-Z]:/.test(raw)) return null;
  if (raw.startsWith('/') || raw.startsWith('\\')) return null;
  const parts = raw.replace(/\\/g, '/').split('/').filter((p) => p.length > 0);
  if (parts.length === 0) return null;
  for (const p of parts) {
    if (p === '.' || p === '..') return null;
  }
  return parts.join('/');
}

function redactSecrets(text: string): { redacted: string; count: number } {
  let count = 0;
  const rules: RegExp[] = [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    /\bAIza[0-9A-Za-z\-_]{35}\b/g,
    /\bsk-[A-Za-z0-9\-_]{20,}\b/g,
    /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
    /\bsbp_[A-Za-z0-9]{20,}\b/g,
    /\bAKIA[0-9A-Z]{16}\b/g,
  ];
  let out = text;
  for (const rx of rules) {
    out = out.replace(rx, () => {
      count += 1;
      return '[REDACTED_SECRET]';
    });
  }
  return { redacted: out, count };
}

function base64ToUint8Array(b64: string): Uint8Array {
  const cleaned = b64.replace(/^data:[^;]+;base64,/, '');
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function analyzeSourceContent(path: string, content: string): { issues: string[]; lines: number } {
  const issues: string[] = [];
  const lines = content.split(/\r?\n/).length;
  const ext = getExt(path);

  if (ext === '.json') {
    try {
      JSON.parse(content);
    } catch (err) {
      issues.push(`${path}: Invalid JSON (${err instanceof Error ? err.message : 'parse error'})`);
    }
  }
  if (/\beval\s*\(|new\s+Function\s*\(/.test(content)) {
    issues.push(`${path}: Uses eval() or new Function()`);
  }
  if (/dangerouslySetInnerHTML|\.innerHTML\s*=|\.outerHTML\s*=|document\.write\s*\(/.test(content)) {
    issues.push(`${path}: Raw HTML sink detected`);
  }
  if (/catch\s*\([^)]*\)\s*\{\s*\}/.test(content)) {
    issues.push(`${path}: Empty catch block swallows errors`);
  }
  if (/\bTODO\b|\bFIXME\b|\bHACK\b/.test(content)) {
    issues.push(`${path}: Contains TODO/FIXME markers`);
  }
  return { issues, lines };
}

function parseDataPreview(filename: string, content: string): { summary: string; details?: Record<string, unknown> } {
  const ext = getExt(filename);
  if (ext === '.json') {
    try {
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed)) {
        return {
          summary: `JSON array with ${parsed.length} item(s)`,
          details: { type: 'array', length: parsed.length, sample: parsed.slice(0, 3) },
        };
      }
      if (parsed && typeof parsed === 'object') {
        const keys = Object.keys(parsed);
        return {
          summary: `JSON object with ${keys.length} top-level key(s)`,
          details: { type: 'object', keys: keys.slice(0, 20) },
        };
      }
      return { summary: `Valid JSON value (${typeof parsed})` };
    } catch (err) {
      return { summary: `Invalid JSON: ${err instanceof Error ? err.message : 'syntax error'}` };
    }
  }

  if (ext === '.csv' || ext === '.tsv') {
    const delim = ext === '.tsv' ? '\t' : ',';
    const rows = content.split(/\r?\n/).filter((r) => r.trim().length > 0);
    const headers = rows[0] ? rows[0].split(delim).map((h) => h.trim().replace(/^"|"$/g, '')) : [];
    return {
      summary: `${rows.length > 0 ? rows.length - 1 : 0} data row(s) · ${headers.length} column(s)`,
      details: { headers: headers.slice(0, 20), rowCount: Math.max(0, rows.length - 1) },
    };
  }

  return { summary: `${content.split(/\r?\n/).length} line(s) of structured data` };
}

async function maybeUploadToStorage(
  filename: string,
  bytes: Uint8Array,
  mimeType: string,
): Promise<{ stored: boolean; path?: string }> {
  const supaUrl = Deno.env.get('SUPABASE_URL')?.trim();
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')?.trim();
  if (!supaUrl || !serviceKey) return { stored: false };

  const objectPath = `uploads/${Date.now()}-${filename}`;
  try {
    const res = await fetch(`${supaUrl}/storage/v1/object/workspace-files/${encodeURIComponent(objectPath)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${serviceKey}`,
        apikey: serviceKey,
        'Content-Type': mimeType || 'application/octet-stream',
        'x-upsert': 'true',
      },
      body: bytes,
    });
    if (res.ok) {
      return { stored: true, path: objectPath };
    }
    return { stored: false };
  } catch {
    return { stored: false };
  }
}

async function processZipArchive(filename: string, bytes: Uint8Array) {
  const zip = await JSZip.loadAsync(bytes);
  const rawEntries = Object.values(zip.files).filter((f) => !f.dir);
  const validPaths: Array<{ entry: JSZip.JSZipObject; path: string }> = [];
  const excludedSecrets: string[] = [];
  let skippedVendorCount = 0;
  let skippedBinaryCount = 0;

  for (const entry of rawEntries) {
    const safe = sanitizeZipPath(entry.name);
    if (!safe) continue;
    const parts = safe.split('/');
    if (parts.some((p) => SKIP_DIRS.has(p))) {
      skippedVendorCount += 1;
      continue;
    }
    if (isSecretFilePath(safe)) {
      excludedSecrets.push(safe);
      continue;
    }
    if (BINARY_EXTS.has(getExt(safe))) {
      skippedBinaryCount += 1;
      continue;
    }
    validPaths.push({ entry, path: safe });
  }

  // Strip single common top-level directory
  const topSegments = new Set(validPaths.map((p) => p.path.split('/')[0]));
  const stripPrefix =
    topSegments.size === 1 && validPaths.every((p) => p.path.includes('/'))
      ? `${Array.from(topSegments)[0]}/`
      : '';

  const files: Array<{ path: string; content: string; size: number; lines: number }> = [];
  const allIssues: string[] = [];
  const stackTags = new Set<string>();
  let totalBytes = 0;
  let totalRedactions = 0;

  for (const item of validPaths.slice(0, MAX_EXTRACTED_FILES)) {
    const relPath = stripPrefix && item.path.startsWith(stripPrefix)
      ? item.path.slice(stripPrefix.length)
      : item.path;
    const rawBuf = await item.entry.async('uint8array');
    if (rawBuf.byteLength > MAX_SINGLE_FILE_BYTES) continue;
    if (totalBytes + rawBuf.byteLength > MAX_TOTAL_EXTRACTED_BYTES) break;

    const text = new TextDecoder('utf-8', { fatal: false }).decode(rawBuf);
    if (text.includes('\0')) {
      skippedBinaryCount += 1;
      continue;
    }

    const { redacted, count } = redactSecrets(text);
    totalRedactions += count;
    totalBytes += rawBuf.byteLength;
    const check = analyzeSourceContent(relPath, redacted);
    allIssues.push(...check.issues);

    if (relPath === 'package.json' || relPath.endsWith('/package.json')) {
      try {
        const pkg = JSON.parse(redacted) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
        const deps = { ...pkg.dependencies, ...pkg.devDependencies };
        if (deps.react) stackTags.add('React');
        if (deps.next) stackTags.add('Next.js');
        if (deps.vite) stackTags.add('Vite');
        if (deps.express) stackTags.add('Express');
        if (deps.tailwindcss) stackTags.add('Tailwind');
        if (deps['@supabase/supabase-js']) stackTags.add('Supabase');
        if (deps.typescript) stackTags.add('TypeScript');
      } catch {
        // invalid JSON already captured in issues
      }
    }

    files.push({
      path: relPath,
      content: redacted,
      size: rawBuf.byteLength,
      lines: check.lines,
    });
  }

  const framework = stackTags.size > 0 ? Array.from(stackTags).join(' + ') : 'Archive';
  const isCodebase = files.some((f) => CODE_EXTS.has(getExt(f.path)) || f.path.endsWith('package.json'));
  const healthScore = Math.max(40, 100 - Math.min(60, allIssues.length * 6));

  // Build prioritized AI context within safe token budget
  const chunks: string[] = [
    `Uploaded Archive: ${filename}`,
    `Extracted Files: ${files.length} · Stack: ${framework} · Issues Found: ${allIssues.length} · Secret Files Excluded: ${excludedSecrets.length} · Inline Secrets Redacted: ${totalRedactions}`,
    `File Tree:\n${files.map((f) => `- ${f.path} (${f.lines} lines)`).join('\n')}`,
  ];
  if (allIssues.length > 0) {
    chunks.push(`Static Analysis Findings:\n${allIssues.slice(0, 25).map((i) => `- ${i}`).join('\n')}`);
  }
  let used = chunks.join('\n\n').length;
  const sorted = [...files].sort((a, b) => {
    const score = (p: string) => {
      if (p === 'package.json' || p.toLowerCase() === 'readme.md') return 0;
      if (allIssues.some((i) => i.startsWith(`${p}:`))) return 1;
      if (/index\.|main\.|app\.|server\./i.test(p)) return 2;
      return 3;
    };
    return score(a.path) - score(b.path);
  });

  const fileBodies: string[] = [];
  for (const f of sorted) {
    const remain = MAX_CONTEXT_CHARS - used;
    if (remain < 120) break;
    const slice = f.content.slice(0, Math.min(remain - 60, 4000));
    const block = `### ${f.path}\n\`\`\`\n${slice}\n\`\`\``;
    fileBodies.push(block);
    used += block.length;
  }
  if (fileBodies.length > 0) {
    chunks.push(`File Contents (${fileBodies.length}/${files.length} included):\n\n${fileBodies.join('\n\n')}`);
  }

  return {
    actionExecuted: 'extract_zip' as const,
    category: 'archive' as const,
    name: filename,
    sizeBytes: bytes.byteLength,
    extractedCount: files.length,
    framework,
    isCodebase,
    healthScore,
    issueCount: allIssues.length,
    excludedSecretsCount: excludedSecrets.length,
    redactedSecretsCount: totalRedactions,
    skippedVendorCount,
    skippedBinaryCount,
    topIssues: allIssues.slice(0, 20),
    fileTree: files.map((f) => ({ path: f.path, size: f.size, lines: f.lines })),
    summary: `${files.length} file(s) extracted · ${framework}${allIssues.length ? ` · ${allIssues.length} issue(s)` : ''}`,
    aiContext: chunks.join('\n\n').slice(0, MAX_CONTEXT_CHARS),
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed. Use POST.' }, 405);
  }

  let body: FileRequestPayload;
  try {
    body = (await req.json()) as FileRequestPayload;
  } catch {
    return jsonResponse({ error: 'Invalid JSON upload payload.' }, 400);
  }

  if (!body || typeof body !== 'object' || !body.filename) {
    return jsonResponse({ error: 'A valid filename is required.' }, 400);
  }

  const filename = sanitizeFilename(body.filename);
  const category = detectCategory(filename);

  if (isSecretFilePath(filename)) {
    return jsonResponse(
      { error: `Sensitive file "${filename}" is blocked for security reasons.` },
      400,
    );
  }

  const requestedAction: FileAction = body.action || 'auto';
  const effectiveAction: FileAction =
    requestedAction !== 'auto'
      ? requestedAction
      : category === 'archive'
        ? 'extract_zip'
        : category === 'data'
          ? 'parse_data'
          : category === 'code' || category === 'markup'
            ? 'inspect_code'
            : 'summarize';

  try {
    if (effectiveAction === 'extract_zip') {
      if (!body.dataBase64) {
        return jsonResponse({ error: 'ZIP file dataBase64 payload is required.' }, 400);
      }
      const bytes = base64ToUint8Array(body.dataBase64);
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_UPLOAD_BYTES) {
        return jsonResponse({ error: 'ZIP archive must be between 1 byte and 15 MB.' }, 400);
      }
      const result = await processZipArchive(filename, bytes);
      const storage = body.persistToStorage
        ? await maybeUploadToStorage(filename, bytes, body.mimeType || 'application/zip')
        : { stored: false };
      return jsonResponse({ ok: true, backend: 'supabase-edge-function', storage, ...result });
    }

    // Non-ZIP single file processing
    let bytes: Uint8Array | null = null;
    let textContent = '';
    if (typeof body.textContent === 'string') {
      textContent = body.textContent;
      bytes = new TextEncoder().encode(textContent);
    } else if (typeof body.dataBase64 === 'string') {
      bytes = base64ToUint8Array(body.dataBase64);
      if (category !== 'image' && category !== 'pdf' && !BINARY_EXTS.has(getExt(filename))) {
        textContent = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      }
    } else {
      return jsonResponse({ error: 'Provide either textContent or dataBase64.' }, 400);
    }

    if (bytes.byteLength > MAX_UPLOAD_BYTES) {
      return jsonResponse({ error: 'File must be 15 MB or smaller.' }, 400);
    }

    const storage = body.persistToStorage
      ? await maybeUploadToStorage(filename, bytes, body.mimeType || 'application/octet-stream')
      : { stored: false };

    if (category === 'image' || category === 'pdf' || (BINARY_EXTS.has(getExt(filename)) && !textContent)) {
      return jsonResponse({
        ok: true,
        backend: 'supabase-edge-function',
        actionExecuted: 'upload_and_analyze',
        category,
        name: filename,
        mimeType: body.mimeType || 'application/octet-stream',
        sizeBytes: bytes.byteLength,
        storage,
        summary: `${category.toUpperCase()} uploaded (${Math.max(1, Math.round(bytes.byteLength / 1024))} KB)`,
        aiContext: `Uploaded binary file: ${filename} (${category}, ${bytes.byteLength} bytes, MIME: ${body.mimeType || 'unknown'}).`,
      });
    }

    const { redacted, count: redactedSecretsCount } = redactSecrets(textContent);
    const lines = redacted.split(/\r?\n/).length;
    const words = redacted.trim() ? redacted.trim().split(/\s+/).length : 0;

    let issues: string[] = [];
    let summary = `${lines} line(s) · ${words} word(s)`;
    let dataDetails: Record<string, unknown> | undefined;

    if (effectiveAction === 'parse_data') {
      const parsed = parseDataPreview(filename, redacted);
      summary = parsed.summary;
      dataDetails = parsed.details;
      const check = analyzeSourceContent(filename, redacted);
      issues = check.issues;
    } else if (effectiveAction === 'inspect_code') {
      const check = analyzeSourceContent(filename, redacted);
      issues = check.issues;
      summary = `${lines} line(s)${issues.length ? ` · ${issues.length} issue(s)` : ' · Clean'}`;
    }

    const aiContextParts = [
      `Uploaded File: ${filename} (${category}, ${bytes.byteLength} bytes, ${lines} lines)`,
      summary ? `Analysis Summary: ${summary}` : '',
      issues.length > 0 ? `Static Findings:\n${issues.map((i) => `- ${i}`).join('\n')}` : '',
      redactedSecretsCount > 0 ? `Note: ${redactedSecretsCount} inline secret token(s) redacted automatically.` : '',
      `Content:\n\`\`\`\n${redacted.slice(0, MAX_CONTEXT_CHARS - 800)}\n\`\`\``,
    ].filter(Boolean);

    return jsonResponse({
      ok: true,
      backend: 'supabase-edge-function',
      actionExecuted: effectiveAction,
      category,
      name: filename,
      mimeType: body.mimeType || 'text/plain',
      sizeBytes: bytes.byteLength,
      lines,
      words,
      issueCount: issues.length,
      topIssues: issues.slice(0, 20),
      redactedSecretsCount,
      dataDetails,
      storage,
      summary,
      contentPreview: redacted.slice(0, 12_000),
      aiContext: aiContextParts.join('\n\n'),
    });
  } catch (err) {
    return jsonResponse(
      { error: err instanceof Error ? err.message : 'File processing failed.' },
      400,
    );
  }
});
