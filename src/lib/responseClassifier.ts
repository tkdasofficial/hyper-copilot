/**
 * Pure response-format detection and parsing helpers for Hyper Copilot chat messages.
 * Ensures normal conversational answers, explanations, and checklists render as
 * clean flowing prose rather than being trapped inside a generic "Task" box,
 * while genuine structured artifacts (tables, HTML/SVG, JSON, CSV, deliverables)
 * get tailored, format-native previews.
 */

export type MessagePresentationKind =
  | 'chat'
  | 'deliverable';

export interface ParsedFence {
  lang: string;
  code: string;
  format:
    | 'html'
    | 'svg'
    | 'json'
    | 'csv'
    | 'xml'
    | 'markdown'
    | 'code';
  extension: string;
}

export interface CsvTableData {
  headers: string[];
  rows: string[][];
}

export interface JsonInspection {
  valid: boolean;
  formatted: string;
  error?: string;
  isArrayOfObjects: boolean;
  tableHeaders?: string[];
  tableRows?: string[][];
}

export interface ClassifiedSegment {
  type: 'prose' | 'deliverable';
  content: string;
  label?: string;
}

const DELIVERABLE_HEADING_RE =
  /^#\s+.*\b(seo audit report|content brief|editorial brief|technical specification|implementation plan|action plan|executive summary|robots\.txt|sitemap|proposal|prd|specification|checklist report|competitor report)\b/i;

/**
 * Classifies an assistant message so ordinary chat replies, Q&A, explanations,
 * and short bulleted checklists render directly as clean unboxed prose.
 */
export function classifyMessageKind(
  content: string,
  userPrompt?: string,
): MessagePresentationKind {
  const trimmed = content.trim();
  if (!trimmed) return 'chat';

  // Only treat as a standalone deliverable card when it is genuinely substantial
  // AND explicitly structured like a full downloadable document/brief/report.
  const lineCount = trimmed.split('\n').length;
  if (trimmed.length < 950 || lineCount < 16) {
    return 'chat';
  }

  const firstHeading = trimmed.split('\n').find((l) => /^#{1,2}\s+/.test(l.trim())) || '';
  if (DELIVERABLE_HEADING_RE.test(firstHeading.trim())) {
    return 'deliverable';
  }

  if (
    userPrompt &&
    /\b(full report|comprehensive report|executive summary|content brief|action plan document|write a document|draft a report|generate a spec|create a brief|exportable)\b/i.test(
      userPrompt,
    ) &&
    /^#{1,2}\s+/.test(trimmed)
  ) {
    return 'deliverable';
  }

  return 'chat';
}

/**
 * Splits a message into display segments. Almost all replies stay pure `prose`
 * (no outer box). Only genuine standalone deliverables get a clean framed card
 * with Copy + Download (.md) controls.
 */
export function segmentAssistantMessage(
  content: string,
  userPrompt?: string,
): ClassifiedSegment[] {
  const trimmed = content.trim();
  if (!trimmed) return [];

  const kind = classifyMessageKind(trimmed, userPrompt);
  if (kind === 'chat') {
    return [{ type: 'prose', content: trimmed }];
  }

  const lines = trimmed.split('\n');
  const firstHeadingIdx = lines.findIndex((l) => /^#{1,2}\s+/.test(l.trim()));
  if (firstHeadingIdx <= 0) {
    const label = inferDeliverableLabel(trimmed);
    return [{ type: 'deliverable', content: trimmed, label }];
  }

  const intro = lines.slice(0, firstHeadingIdx).join('\n').trim();
  const body = lines.slice(firstHeadingIdx).join('\n').trim();
  const label = inferDeliverableLabel(body);

  const segments: ClassifiedSegment[] = [];
  if (intro && intro.length < 320) {
    segments.push({ type: 'prose', content: intro });
  }
  segments.push({ type: 'deliverable', content: body, label });
  return segments;
}

export function inferDeliverableLabel(content: string): string {
  const head = (content.split('\n').find((l) => /^#{1,2}\s+/.test(l.trim())) || '').toLowerCase();
  if (head.includes('brief')) return 'Content Brief';
  if (head.includes('audit')) return 'Audit Report';
  if (head.includes('competitor')) return 'Competitor Report';
  if (head.includes('action plan') || head.includes('implementation plan')) return 'Action Plan';
  if (head.includes('summary')) return 'Executive Summary';
  if (head.includes('spec')) return 'Specification';
  return 'Document';
}

const LANG_EXT_MAP: Record<string, string> = {
  html: 'html',
  htm: 'html',
  svg: 'svg',
  json: 'json',
  jsonld: 'json',
  'application/ld+json': 'json',
  csv: 'csv',
  tsv: 'tsv',
  xml: 'xml',
  markdown: 'md',
  md: 'md',
  txt: 'txt',
  text: 'txt',
  robots: 'txt',
  js: 'js',
  javascript: 'js',
  ts: 'ts',
  typescript: 'ts',
  tsx: 'tsx',
  jsx: 'jsx',
  css: 'css',
  py: 'py',
  python: 'py',
  sh: 'sh',
  bash: 'sh',
  yaml: 'yaml',
  yml: 'yaml',
  sql: 'sql',
};

/**
 * Detects the best preview mode and file extension for a fenced code block.
 */
export function detectFenceFormat(rawLang: string, code: string): ParsedFence {
  const lang = rawLang.trim().toLowerCase();
  const trimmed = code.trim();
  const extension = LANG_EXT_MAP[lang] || 'txt';

  if (lang === 'svg' || (/^<svg[\s>]/i.test(trimmed) && /<\/svg>\s*$/i.test(trimmed))) {
    return { lang: lang || 'svg', code, format: 'svg', extension: 'svg' };
  }

  if (
    lang === 'html' ||
    lang === 'htm' ||
    (!lang && /^(<!doctype html|<html[\s>]|<head[\s>]|<body[\s>]|<div[\s>]|<section[\s>]|<main[\s>])/i.test(trimmed))
  ) {
    return { lang: lang || 'html', code, format: 'html', extension: 'html' };
  }

  if (
    lang === 'json' ||
    lang === 'jsonld' ||
    lang === 'application/ld+json' ||
    (!lang && /^[\[{]/.test(trimmed) && /[\]}]$/.test(trimmed) && isValidJson(trimmed))
  ) {
    return { lang: lang || 'json', code, format: 'json', extension: 'json' };
  }

  if (lang === 'csv' || lang === 'tsv') {
    return { lang, code, format: 'csv', extension: lang };
  }

  if (lang === 'xml' || (!lang && /^<\?xml/i.test(trimmed))) {
    return { lang: lang || 'xml', code, format: 'xml', extension: 'xml' };
  }

  if (lang === 'md' || lang === 'markdown') {
    return { lang, code, format: 'markdown', extension: 'md' };
  }

  return { lang: lang || 'code', code, format: 'code', extension };
}

function isValidJson(raw: string): boolean {
  try {
    JSON.parse(raw);
    return true;
  } catch {
    return false;
  }
}

/**
 * Parses JSON safely and checks whether it can also be rendered as a compact table.
 */
export function inspectJson(raw: string): JsonInspection {
  try {
    const parsed = JSON.parse(raw);
    const formatted = JSON.stringify(parsed, null, 2);
    if (
      Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.every((item) => item && typeof item === 'object' && !Array.isArray(item))
    ) {
      const headerSet = new Set<string>();
      for (const row of parsed.slice(0, 50)) {
        Object.keys(row as Record<string, unknown>).forEach((k) => headerSet.add(k));
      }
      const headers = Array.from(headerSet).slice(0, 12);
      const rows = parsed.slice(0, 50).map((row) =>
        headers.map((h) => {
          const val = (row as Record<string, unknown>)[h];
          if (val === null || val === undefined) return '—';
          if (typeof val === 'object') return JSON.stringify(val);
          return String(val);
        }),
      );
      return {
        valid: true,
        formatted,
        isArrayOfObjects: true,
        tableHeaders: headers,
        tableRows: rows,
      };
    }
    return { valid: true, formatted, isArrayOfObjects: false };
  } catch (err) {
    return {
      valid: false,
      formatted: raw,
      error: err instanceof Error ? err.message : 'Invalid JSON',
      isArrayOfObjects: false,
    };
  }
}

/**
 * Parses RFC-4180-style CSV or TSV text into headers and rows for table preview.
 */
export function parseDelimitedTable(raw: string, delimiter?: string): CsvTableData | null {
  const lines = raw
    .trim()
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  if (lines.length < 2) return null;

  const sep = delimiter || (lines[0].includes('\t') && !lines[0].includes(',') ? '\t' : ',');
  const parseLine = (line: string): string[] => {
    const cells: string[] = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === sep && !inQuotes) {
        cells.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    cells.push(current.trim());
    return cells;
  };

  const headers = parseLine(lines[0]);
  if (headers.length < 2) return null;
  const rows = lines.slice(1, 101).map(parseLine);
  return { headers, rows };
}

/**
 * Wraps an HTML or SVG snippet in a clean, script-free preview document for a
 * sandboxed iframe (`sandbox=""` prevents scripts, popups, and top navigation).
 */
export function buildSafePreviewDocument(code: string, format: 'html' | 'svg'): string {
  const stripped = code
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');

  if (format === 'svg') {
    return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;display:flex;align-items:center;justify-content:center;background:#fff;font-family:system-ui,sans-serif;}svg{max-width:92%;max-height:92%;height:auto;}</style></head><body>${stripped}</body></html>`;
  }

  if (/<!doctype html|<html[\s>]/i.test(stripped)) {
    return stripped;
  }

  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;padding:16px;font-family:system-ui,-apple-system,sans-serif;line-height:1.5;color:#111827;background:#fff;}</style></head><body>${stripped}</body></html>`;
}
