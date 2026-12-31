import type { AuditSummary, Project, SeoIssue } from '../types';

export function makeId(prefix = 'id'): string {
  const rand = Math.random().toString(36).slice(2, 10);
  const ts = Date.now().toString(36);
  return `${prefix}_${ts}_${rand}`.replace(/[^a-zA-Z0-9_-]/g, '_');
}

export function formatRelativeTime(iso?: string): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const diffSec = Math.floor((Date.now() - date.getTime()) / 1000);
  if (diffSec < 60) return `${Math.max(1, diffSec)}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return date.toLocaleDateString();
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(val < 10 && idx > 0 ? 1 : 0)} ${units[idx]}`;
}

export function downloadTextFile(filename: string, content: string, mime = 'text/plain;charset=utf-8'): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function downloadBlob(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export interface DiffLine {
  type: 'same' | 'add' | 'remove';
  text: string;
  lineOld?: number;
  lineNew?: number;
}

export function computeSimpleDiff(oldText: string, newText: string): DiffLine[] {
  const oldLines = oldText.split('\n');
  const newLines = newText.split('\n');
  const out: DiffLine[] = [];
  const max = Math.max(oldLines.length, newLines.length);
  for (let i = 0; i < max; i++) {
    const o = oldLines[i];
    const n = newLines[i];
    if (o === n) {
      if (o !== undefined) out.push({ type: 'same', text: o, lineOld: i + 1, lineNew: i + 1 });
    } else {
      if (o !== undefined) out.push({ type: 'remove', text: o, lineOld: i + 1 });
      if (n !== undefined) out.push({ type: 'add', text: n, lineNew: i + 1 });
    }
  }
  return out;
}

export function buildMarkdownReport(project: Project, audit: AuditSummary | null): string {
  const lines: string[] = [
    `# Hyper Copilot — SEO & Engineering Report`,
    ``,
    `- **Project**: ${project.name}`,
    `- **Target Website**: ${project.websiteUrl || 'Not specified'}`,
    `- **Generated**: ${new Date().toISOString()}`,
    `- **Autonomy Level**: Level ${project.autonomyLevel}`,
    ``,
  ];
  if (!audit) {
    lines.push('No SEO audit has been executed for this project yet.');
    return lines.join('\n');
  }
  lines.push(
    `## Score Summary`,
    ``,
    `> ${audit.scores.formulaNote}`,
    ``,
    `| Dimension | Score | Weight |`,
    `| --- | ---: | ---: |`,
    `| Overall Heuristic Health | ${audit.scores.overall}/100 | 100% |`,
    `| Technical SEO | ${audit.scores.technical}/100 | 25% |`,
    `| On-Page SEO | ${audit.scores.onPage}/100 | 22% |`,
    `| Indexability | ${audit.scores.indexability}/100 | 18% |`,
    `| Content Quality | ${audit.scores.content}/100 | 15% |`,
    `| Image SEO | ${audit.scores.image}/100 | 10% |`,
    `| Security Headers | ${audit.scores.security}/100 | 10% |`,
    ``,
    `- **Pages Analyzed**: ${audit.pagesAnalyzed}`,
    `- **Audit Date**: ${audit.auditedAt}`,
    ``,
    `## Findings (${audit.issues.length})`,
    ``,
  );
  for (const iss of audit.issues) {
    lines.push(
      `### [${iss.severity.toUpperCase()}] ${iss.title}`,
      `- **URL**: ${iss.affectedUrl}`,
      `- **Category**: ${iss.category} · **Impact**: ${iss.estimatedImpact} · **Difficulty**: ${iss.difficulty} · **Status**: ${iss.status}`,
      `- **Evidence**: ${iss.evidence}`,
      `- **Root Cause**: ${iss.rootCause}`,
      `- **Recommendation**: ${iss.recommendedSolution}`,
      ``,
    );
  }
  return lines.join('\n');
}

export function buildIssuesCsv(issues: SeoIssue[]): string {
  const esc = (v: string | number) => `"${String(v).replace(/"/g, '""')}"`;
  const headers = ['ID', 'Severity', 'Category', 'Status', 'Title', 'Affected URL', 'Evidence', 'Root Cause', 'Recommended Solution', 'Impact', 'Difficulty', 'Priority'];
  const rows = issues.map((i) =>
    [i.id, i.severity, i.category, i.status, i.title, i.affectedUrl, i.evidence, i.rootCause, i.recommendedSolution, i.estimatedImpact, i.difficulty, i.priority]
      .map(esc)
      .join(','),
  );
  return [headers.join(','), ...rows].join('\n');
}

export function isValidSafeUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export const AUTONOMY_LEVELS = [
  { level: 1, name: 'Research Only', desc: 'Read, crawl, analyze, and report without proposing edits.' },
  { level: 2, name: 'Recommend', desc: 'Generate prioritized recommendations and implementation plans.' },
  { level: 3, name: 'Prepare Changes', desc: 'Create patches and diffs in workspace without modifying originals.' },
  { level: 4, name: 'Apply & Test', desc: 'Apply approved changes in isolated workspace and run tests.' },
  { level: 5, name: 'Authorized Deploy', desc: 'Prepare and execute production deployments only after explicit approval.' },
];
