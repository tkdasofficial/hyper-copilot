import React, { useState } from 'react';
import { ExternalLink, Loader2, MapPin, Search } from 'lucide-react';
import { useWorkspace } from '../lib/workspaceContext';
import { MarkdownRenderer } from '../components/MarkdownRenderer';
import { isValidSafeUrl, makeId } from '../lib/utils';
import type { ResearchSnapshot } from '../types';

interface ResearchViewProps {
  mode: 'keywords' | 'serp' | 'competitors' | 'content';
}

const CONFIG = {
  keywords: {
    title: 'Keyword Intelligence',
    subtitle: 'Discover keyword clusters, long-tail opportunities, and search intent using Google Search grounding. Never fabricates search volume or CPC.',
    placeholder: 'e.g. open source website crawler SEO audit tool',
    button: 'Research keywords',
    apiMode: 'keywords' as const,
  },
  serp: {
    title: 'SERP Research',
    subtitle: 'Capture dated public search snapshots comparing titles, formats, intent, and local visibility via Google Search or Maps grounding.',
    placeholder: 'e.g. technical SEO checklist for React apps',
    button: 'Analyze SERP',
    apiMode: 'serp' as const,
  },
  competitors: {
    title: 'Competitor Intelligence',
    subtitle: 'Identify overlapping domains, content depth gaps, and structural opportunities backed by public web evidence.',
    placeholder: 'e.g. competitors to example.com in developer analytics',
    button: 'Compare competitors',
    apiMode: 'competitors' as const,
  },
  content: {
    title: 'Content Intelligence',
    subtitle: 'Inspect crawled word counts, heading hierarchies, thin content flags, and generate SEO content briefs requiring human review.',
    placeholder: 'e.g. complete guide to Core Web Vitals optimization',
    button: 'Generate content brief',
    apiMode: 'content_outline' as const,
  },
};

export const ResearchView: React.FC<ResearchViewProps> = ({ mode }) => {
  const { activeProject, crawlResult, researchHistory, addResearchSnapshot } = useWorkspace();
  const cfg = CONFIG[mode];

  const [queryText, setQueryText] = useState('');
  const [useMaps, setUseMaps] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [latest, setLatest] = useState<ResearchSnapshot | null>(null);

  const historyForMode = researchHistory.filter((r) =>
    mode === 'serp'
      ? r.mode === 'serp' || r.mode === 'local_seo'
      : mode === 'content'
        ? r.mode === 'content_outline'
        : r.mode === cfg.apiMode,
  );

  const displayed = latest && historyForMode.some((h) => h.id === latest.id) ? latest : historyForMode[0] || latest;

  const handleRun = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!queryText.trim()) return;
    setLoading(true);
    setError('');
    try {
      const apiMode = mode === 'serp' && useMaps ? 'local_seo' : cfg.apiMode;
      const res = await fetch('/api/research/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: apiMode,
          query: queryText.trim(),
          targetUrl: activeProject.websiteUrl || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Research query failed.');
      const snap: ResearchSnapshot = {
        id: makeId('res'),
        mode: apiMode,
        query: queryText.trim(),
        content: data.content,
        modelUsed: data.modelUsed,
        metricSource: data.metricSource,
        retrievedAt: data.retrievedAt,
        sources: data.sources || [],
      };
      setLatest(snap);
      await addResearchSnapshot(snap);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Research request failed.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div>
        <h1 className="font-display text-2xl font-semibold text-slate-900 dark:text-white">{cfg.title}</h1>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">{cfg.subtitle}</p>
      </div>

      {/* Crawled content depth table for Content Intelligence */}
      {mode === 'content' && crawlResult && crawlResult.pages.length > 0 && (
        <div className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 dark:border-[#222936] text-sm font-semibold text-slate-900 dark:text-white">
            Crawled Page Content Inventory
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 dark:bg-[#141a24] text-slate-500">
                <tr>
                  <th className="px-4 py-2 font-medium">Page</th>
                  <th className="px-3 py-2 font-medium text-right">Words</th>
                  <th className="px-3 py-2 font-medium text-right">H1</th>
                  <th className="px-3 py-2 font-medium text-right">H2</th>
                  <th className="px-3 py-2 font-medium text-right">H3</th>
                  <th className="px-3 py-2 font-medium">Assessment</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-[#1c222d]">
                {crawlResult.pages.map((p) => (
                  <tr key={p.url}>
                    <td className="px-4 py-2 max-w-[260px] truncate text-slate-800 dark:text-slate-200">
                      {p.title || p.finalUrl}
                    </td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums">{p.wordCount}</td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums">{p.h1.length}</td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums">{p.h2Count}</td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums">{p.h3Count}</td>
                    <td className="px-3 py-2 text-slate-600 dark:text-slate-400">
                      {p.wordCount < 150 ? 'Thin / JS-rendered' : p.wordCount < 500 ? 'Moderate depth' : 'Substantive'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <form
        onSubmit={handleRun}
        className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-4 space-y-3"
      >
        <div className="flex flex-col sm:flex-row gap-2.5">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
            <input
              value={queryText}
              onChange={(e) => setQueryText(e.target.value)}
              placeholder={cfg.placeholder}
              className="w-full rounded-lg border border-slate-200 dark:border-[#242c3b] bg-slate-50 dark:bg-[#0b0e13] py-2 pl-9 pr-3 text-sm text-slate-900 dark:text-slate-100"
            />
          </div>
          <button
            type="submit"
            disabled={loading || !queryText.trim()}
            className="inline-flex items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            {loading && <Loader2 className="w-4 h-4 animate-spin" />}
            <span>{loading ? 'Researching...' : cfg.button}</span>
          </button>
        </div>
        {mode === 'serp' && (
          <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400 cursor-pointer">
            <input
              type="checkbox"
              checked={useMaps}
              onChange={(e) => setUseMaps(e.target.checked)}
              className="rounded border-slate-300"
            />
            <MapPin className="w-3.5 h-3.5" />
            <span>Use Google Maps grounding for local SEO competitor analysis</span>
          </label>
        )}
      </form>

      {error && (
        <div className="rounded-lg border border-red-300 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 px-4 py-2.5 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {displayed ? (
        <div className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-5 space-y-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-slate-200 dark:border-[#222936] pb-3">
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                {displayed.query}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Source: {displayed.metricSource} · Model: {displayed.modelUsed} ·{' '}
                {new Date(displayed.retrievedAt).toLocaleString()}
              </p>
            </div>
          </div>
          <MarkdownRenderer content={displayed.content} />
          {displayed.sources.length > 0 && (
            <div className="border-t border-slate-200 dark:border-[#222936] pt-3 space-y-1.5">
              <div className="text-[11px] font-medium text-slate-500">Grounded citations</div>
              <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                {displayed.sources.map((src) =>
                  isValidSafeUrl(src.url) ? (
                    <a
                      key={src.url}
                      href={src.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-xs text-blue-600 dark:text-blue-400 hover:underline max-w-xs truncate"
                    >
                      {src.type === 'maps' ? <MapPin className="w-3 h-3 shrink-0" /> : <ExternalLink className="w-3 h-3 shrink-0" />}
                      <span className="truncate">{src.title || src.url}</span>
                    </a>
                  ) : null,
                )}
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-8 text-center text-xs text-slate-500">
          Submit a topic or query above to capture a dated, grounded research snapshot.
        </div>
      )}

      {historyForMode.length > 1 && (
        <div className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-4 space-y-2">
          <div className="text-xs font-semibold text-slate-700 dark:text-slate-300">Saved snapshots</div>
          <div className="divide-y divide-slate-100 dark:divide-[#1c222d]">
            {historyForMode.slice(0, 8).map((snap) => (
              <button
                key={snap.id}
                onClick={() => setLatest(snap)}
                className="flex w-full items-center justify-between py-2 text-left text-xs hover:text-blue-600 dark:hover:text-blue-400 cursor-pointer"
              >
                <span className="truncate pr-4 text-slate-800 dark:text-slate-200">{snap.query}</span>
                <span className="font-mono text-slate-500 shrink-0">
                  {new Date(snap.retrievedAt).toLocaleDateString()}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
