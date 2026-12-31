/**
 * Pure helper that collects every generated artifact across conversations and
 * live Hyper Copilot tool runs so users can browse, preview, copy, and download
 * all outputs from the single "Artifacts" view.
 */

import {
  detectFenceFormat,
  segmentAssistantMessage,
} from './responseClassifier.ts';
import type {
  Conversation,
  CrawlResult,
  DomainDiagnostics,
  RepoMetadata,
} from '../types.ts';

export type ArtifactCategory =
  | 'document'
  | 'preview'
  | 'data'
  | 'code'
  | 'tool';

export interface ArtifactItem {
  id: string;
  title: string;
  category: ArtifactCategory;
  format: string; // 'md' | 'html' | 'svg' | 'json' | 'csv' | 'xml' | 'audit' | 'dns' | 'repo' | code lang
  content: string;
  createdAt: string;
  conversationId?: string;
  conversationTitle?: string;
  summary: string;
  extension: string;
}

const FENCE_RE = /```([^\n`]*)\n([\s\S]*?)```/g;

function inferTitleFromCode(format: string, code: string, fallback: string): string {
  const firstLine = code.trim().split('\n')[0] || '';
  if (format === 'html') {
    const headingMatch = code.match(/<h[1-3][^>]*>([^<]{3,60})<\/h[1-3]>/i);
    if (headingMatch) return headingMatch[1].trim();
    const titleMatch = code.match(/<title[^>]*>([^<]{3,60})<\/title>/i);
    if (titleMatch) return titleMatch[1].trim();
    return 'HTML Preview';
  }
  if (format === 'svg') return 'SVG Graphic';
  if (format === 'csv') return 'CSV Table';
  if (format === 'json') return 'JSON Data';
  if (format === 'xml') return 'XML Document';
  if (firstLine.length > 3 && firstLine.length <= 48 && /^(\/\/|#|\/\*)/.test(firstLine)) {
    return firstLine.replace(/^(\/\/|#|\/\*)\s*/, '').replace(/\*\/$/, '').trim() || fallback;
  }
  return fallback;
}

function inferTitleFromDocument(content: string, fallback: string): string {
  const heading = content.split('\n').find((l) => /^#{1,2}\s+/.test(l.trim()));
  if (heading) return heading.replace(/^#{1,2}\s+/, '').trim().slice(0, 72);
  return fallback;
}

export function extractArtifacts(params: {
  conversations: Conversation[];
  crawlResult?: CrawlResult | null;
  domainDiagnostics?: DomainDiagnostics | null;
  repoMetadata?: RepoMetadata | null;
}): ArtifactItem[] {
  const items: ArtifactItem[] = [];

  // 1. Live tool session artifacts
  if (params.crawlResult) {
    const c = params.crawlResult;
    items.push({
      id: `tool-crawl-${c.targetUrl}`,
      title: `SEO Audit: ${c.targetUrl}`,
      category: 'tool',
      format: 'audit',
      content: JSON.stringify(
        {
          targetUrl: c.targetUrl,
          pagesCrawled: c.pages.length,
          scores: c.audit.scores,
          counts: c.audit.counts,
          topIssues: c.audit.issues.slice(0, 20),
        },
        null,
        2,
      ),
      createdAt: c.finishedAt || c.startedAt || new Date().toISOString(),
      summary: `${c.pages.length} ${c.pages.length === 1 ? 'page' : 'pages'} · Score ${c.audit.scores.overall}/100 · ${c.audit.issues.length} issues`,
      extension: 'json',
    });
  }

  if (params.domainDiagnostics) {
    const d = params.domainDiagnostics;
    items.push({
      id: `tool-dns-${d.domain}`,
      title: `DNS & TLS: ${d.domain}`,
      category: 'tool',
      format: 'dns',
      content: JSON.stringify(d, null, 2),
      createdAt: d.checkedAt || new Date().toISOString(),
      summary: `HTTP ${d.statusCode ?? '—'} · A:${d.dnsRecords.a.length} MX:${d.dnsRecords.mx.length} · TLS ${d.tlsInfo?.authorized ? 'valid' : 'unverified'}`,
      extension: 'json',
    });
  }

  if (params.repoMetadata) {
    const r = params.repoMetadata;
    const fullName = `${r.owner}/${r.repo}`;
    items.push({
      id: `tool-repo-${fullName}`,
      title: `Repo Inspection: ${fullName}`,
      category: 'tool',
      format: 'repo',
      content: JSON.stringify(
        {
          fullName,
          defaultBranch: r.defaultBranch,
          detectedFramework: r.detectedFramework,
          stars: r.stars,
          filesCount: r.fileList.length,
          sampleFiles: r.fileList.slice(0, 40),
        },
        null,
        2,
      ),
      createdAt: r.updatedAt || new Date().toISOString(),
      summary: `${r.detectedFramework} · ${r.fileList.length} ${r.fileList.length === 1 ? 'file' : 'files'} indexed`,
      extension: 'json',
    });
  }

  // 2. Artifacts generated inside chat conversations
  for (const conv of params.conversations) {
    for (let mIdx = 0; mIdx < conv.messages.length; mIdx++) {
      const msg = conv.messages[mIdx];
      if (msg.role !== 'assistant' || !msg.content) continue;

      const prevUser = [...conv.messages.slice(0, mIdx)]
        .reverse()
        .find((m) => m.role === 'user')?.content;

      // Deliverables (long reports, briefs, specs, action plans)
      const segments = segmentAssistantMessage(msg.content, prevUser);
      segments.forEach((seg, sIdx) => {
        if (seg.type === 'deliverable') {
          const title = inferTitleFromDocument(seg.content, seg.label || 'Document');
          items.push({
            id: `${msg.id}-doc-${sIdx}`,
            title,
            category: 'document',
            format: 'md',
            content: seg.content,
            createdAt: msg.createdAt,
            conversationId: conv.id,
            conversationTitle: conv.title,
            summary: `${seg.label || 'Document'} · ${seg.content.split(/\s+/).length} words`,
            extension: 'md',
          });
        }
      });

      // Fenced code blocks, HTML/SVG previews, JSON/CSV datasets
      let match: RegExpExecArray | null;
      FENCE_RE.lastIndex = 0;
      let fIdx = 0;
      while ((match = FENCE_RE.exec(msg.content)) !== null) {
        const rawLang = (match[1] || '').trim();
        const code = (match[2] || '').trim();
        if (!code || code.length < 16) continue;

        const fence = detectFenceFormat(rawLang, code);
        let category: ArtifactCategory = 'code';
        if (fence.format === 'html' || fence.format === 'svg') {
          category = 'preview';
        } else if (fence.format === 'json' || fence.format === 'csv') {
          category = 'data';
        }

        const lineCount = code.split('\n').length;
        const fallbackLabel =
          fence.format === 'code'
            ? `${fence.lang.toUpperCase()} Snippet`
            : `${fence.format.toUpperCase()} Output`;

        items.push({
          id: `${msg.id}-fence-${fIdx}`,
          title: inferTitleFromCode(fence.format, code, fallbackLabel),
          category,
          format: fence.format === 'code' ? fence.lang : fence.format,
          content: code,
          createdAt: msg.createdAt,
          conversationId: conv.id,
          conversationTitle: conv.title,
          summary: `${fence.extension.toUpperCase()} · ${lineCount} ${lineCount === 1 ? 'line' : 'lines'}`,
          extension: fence.extension,
        });
        fIdx++;
      }
    }
  }

  return items.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}
