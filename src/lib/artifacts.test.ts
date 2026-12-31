import test from 'node:test';
import assert from 'node:assert/strict';
import { extractArtifacts } from './artifacts.ts';
import type { Conversation } from '../types.ts';

test('extracts HTML previews, CSV tables, code blocks, and deliverable reports from chat history', () => {
  const reportBody = Array.from(
    { length: 18 },
    (_, i) => `- Finding ${i + 1}: Detailed evidence and action step for crawl optimization.`,
  ).join('\n');

  const convs: Conversation[] = [
    {
      id: 'c1',
      title: 'SEO Audit Session',
      createdAt: '2026-12-31T10:00:00.000Z',
      updatedAt: '2026-12-31T10:05:00.000Z',
      messages: [
        {
          id: 'u1',
          role: 'user',
          content: 'Give me an audit report, hero banner, and CSV.',
          createdAt: '2026-12-31T10:00:00.000Z',
        },
        {
          id: 'a1',
          role: 'assistant',
          content: `# SEO Audit Report\n\n${reportBody}\n\n\`\`\`html\n<section><h1>Launch Fast</h1><p>Hero text</p></section>\n\`\`\`\n\n\`\`\`csv\nIssue,Severity\nMissing H1,High\nSlow LCP,Medium\n\`\`\``,
          createdAt: '2026-12-31T10:01:00.000Z',
        },
      ],
    },
  ];

  const artifacts = extractArtifacts({ conversations: convs });
  assert.ok(artifacts.some((a) => a.category === 'document' && a.title === 'SEO Audit Report'));
  assert.ok(artifacts.some((a) => a.category === 'preview' && a.format === 'html' && a.title === 'Launch Fast'));
  assert.ok(artifacts.some((a) => a.category === 'data' && a.format === 'csv'));
});

test('includes live crawl audit artifact when present', () => {
  const artifacts = extractArtifacts({
    conversations: [],
    crawlResult: {
      targetUrl: 'https://example.com/',
      startedAt: '2026-12-31T10:00:00.000Z',
      finishedAt: '2026-12-31T10:00:02.000Z',
      robots: { found: false, rawPreview: '', sitemaps: [], disallowedPaths: [] },
      sitemapUrlsFound: 0,
      pages: [],
      audit: {
        url: 'https://example.com/',
        auditedAt: '2026-12-31T10:00:02.000Z',
        pagesAnalyzed: 0,
        scores: {
          overall: 84,
          technical: 90,
          onPage: 70,
          indexability: 80,
          content: 85,
          image: 100,
          security: 80,
          formulaNote: 'Weighted average of technical, on-page, content, image, security, and indexability scores.',
          weights: {
            technical: '20%',
            onPage: '20%',
            content: '15%',
            image: '10%',
            security: '15%',
            indexability: '20%',
          },
        },
        counts: { critical: 0, high: 0, medium: 2, low: 1, info: 0 },
        issues: [],
        duplicateTitles: [],
        duplicateDescriptions: [],
        orphanCandidates: [],
      },
      skippedByRobots: [],
    },
  });

  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0].category, 'tool');
  assert.equal(artifacts[0].format, 'audit');
  assert.ok(artifacts[0].summary.includes('84/100'));
});
