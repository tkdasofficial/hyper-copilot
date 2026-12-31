import React, { useState } from 'react';
import { Loader2, Sparkles } from 'lucide-react';
import { useWorkspace } from '../lib/workspaceContext';
import { MarkdownRenderer } from '../components/MarkdownRenderer';

export const TechnicalSeoView: React.FC = () => {
  const { crawlResult, audit, setActiveModule } = useWorkspace();

  if (!crawlResult) {
    return (
      <div className="mx-auto max-w-4xl rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-10 text-center space-y-3">
        <h1 className="font-display text-xl font-semibold text-slate-900 dark:text-white">Technical SEO</h1>
        <p className="text-sm text-slate-600 dark:text-slate-400">
          Crawl a website first to inspect canonicals, robots directives, JSON-LD structured data, redirect chains, security headers, and orphan page candidates.
        </p>
        <button
          onClick={() => setActiveModule('explorer')}
          className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 cursor-pointer"
        >
          Crawl website
        </button>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div>
        <h1 className="font-display text-2xl font-semibold text-slate-900 dark:text-white">Technical SEO</h1>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Status codes, canonicals, robots directives, viewport, structured data, HTTPS, and security header checks across {crawlResult.pages.length} crawled page(s).
        </p>
      </div>

      <div className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 dark:bg-[#141a24] text-slate-500">
              <tr>
                <th className="px-4 py-2.5 font-medium">Page</th>
                <th className="px-3 py-2.5 font-medium">Status</th>
                <th className="px-3 py-2.5 font-medium">HTTPS</th>
                <th className="px-3 py-2.5 font-medium">Canonical</th>
                <th className="px-3 py-2.5 font-medium">Robots</th>
                <th className="px-3 py-2.5 font-medium">Viewport</th>
                <th className="px-3 py-2.5 font-medium">JSON-LD</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-[#1c222d]">
              {crawlResult.pages.map((p) => (
                <tr key={p.url}>
                  <td className="px-4 py-2.5 max-w-[240px] truncate text-slate-800 dark:text-slate-200">
                    {p.finalUrl}
                  </td>
                  <td className="px-3 py-2.5 font-mono tabular-nums">{p.statusCode || 'ERR'}</td>
                  <td className="px-3 py-2.5">{p.hasHttps ? 'Yes' : 'No'}</td>
                  <td className="px-3 py-2.5">{p.canonical ? 'Set' : 'Missing'}</td>
                  <td className="px-3 py-2.5">{p.robotsMeta || 'default'}</td>
                  <td className="px-3 py-2.5">{p.viewport ? 'Set' : 'Missing'}</td>
                  <td className="px-3 py-2.5">
                    {p.structuredDataTypes.length ? p.structuredDataTypes.join(', ') : p.structuredDataErrors.length ? 'Invalid' : 'None'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {audit && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
          <div className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-4 space-y-1.5">
            <div className="font-semibold text-slate-900 dark:text-slate-100">Duplicate titles</div>
            <div className="font-mono text-lg tabular-nums">{audit.duplicateTitles.length}</div>
            <p className="text-slate-500">Repeated across crawled URLs</p>
          </div>
          <div className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-4 space-y-1.5">
            <div className="font-semibold text-slate-900 dark:text-slate-100">Duplicate descriptions</div>
            <div className="font-mono text-lg tabular-nums">{audit.duplicateDescriptions.length}</div>
            <p className="text-slate-500">Repeated meta descriptions</p>
          </div>
          <div className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-4 space-y-1.5">
            <div className="font-semibold text-slate-900 dark:text-slate-100">Orphan candidates</div>
            <div className="font-mono text-lg tabular-nums">{audit.orphanCandidates.length}</div>
            <p className="text-slate-500">0 internal links seen in crawl</p>
          </div>
        </div>
      )}
    </div>
  );
};

export const ImageSeoView: React.FC = () => {
  const { crawlResult, activeProject, setActiveModule } = useWorkspace();
  const [altSuggestions, setAltSuggestions] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  if (!crawlResult) {
    return (
      <div className="mx-auto max-w-4xl rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-10 text-center space-y-3">
        <h1 className="font-display text-xl font-semibold text-slate-900 dark:text-white">Image SEO</h1>
        <p className="text-sm text-slate-600 dark:text-slate-400">
          Run a website crawl to inspect image alt text, formats (AVIF/WebP vs PNG/JPEG), dimensions, and lazy-loading attributes.
        </p>
        <button
          onClick={() => setActiveModule('explorer')}
          className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 cursor-pointer"
        >
          Crawl website
        </button>
      </div>
    );
  }

  const allImages = crawlResult.pages.flatMap((p) =>
    p.images.map((img) => ({ ...img, pageUrl: p.finalUrl })),
  );
  const missingAlt = allImages.filter((i) => !i.hasAlt);
  const legacyFmt = allImages.filter((i) => !i.isModernFormat);

  const generateAltSuggestions = async () => {
    const sample = (missingAlt.length ? missingAlt : allImages).slice(0, 10);
    if (sample.length === 0) return;
    setLoading(true);
    setError('');
    try {
      const res = await fetch('/api/research/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'alt_text',
          targetUrl: activeProject.websiteUrl,
          query: sample.map((img) => `Page: ${img.pageUrl} | Image: ${img.src} | Current alt: "${img.alt}"`).join('\n'),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Alt text generation failed.');
      setAltSuggestions(data.content);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to generate alt text.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-semibold text-slate-900 dark:text-white">Image SEO</h1>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {allImages.length} images discovered · {missingAlt.length} missing alt text · {legacyFmt.length} legacy format candidates (PNG/JPEG)
          </p>
        </div>
        <button
          onClick={generateAltSuggestions}
          disabled={loading || allImages.length === 0}
          className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50 cursor-pointer"
        >
          {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
          <span>Suggest alt text</span>
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-red-300 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 px-4 py-2.5 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {altSuggestions && (
        <div className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-5 space-y-2">
          <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
            Suggested Alt Text (Fast Model — review before applying)
          </h2>
          <MarkdownRenderer content={altSuggestions} />
        </div>
      )}

      <div className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 dark:bg-[#141a24] text-slate-500">
              <tr>
                <th className="px-4 py-2.5 font-medium">Image URL</th>
                <th className="px-3 py-2.5 font-medium">Format</th>
                <th className="px-3 py-2.5 font-medium">Alt text</th>
                <th className="px-3 py-2.5 font-medium">Dimensions</th>
                <th className="px-3 py-2.5 font-medium">Loading</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-[#1c222d]">
              {allImages.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                    No &lt;img&gt; elements discovered across crawled pages.
                  </td>
                </tr>
              ) : (
                allImages.slice(0, 80).map((img, i) => (
                  <tr key={`${img.src}-${i}`}>
                    <td className="px-4 py-2.5 max-w-[260px] truncate font-mono text-slate-700 dark:text-slate-300">
                      {img.src}
                    </td>
                    <td className="px-3 py-2.5 font-mono">
                      {img.format}
                      {!img.isModernFormat && (img.format === 'png' || img.format === 'jpeg') && (
                        <span className="text-amber-600 dark:text-amber-400"> (WebP/AVIF)</span>
                      )}
                    </td>
                    <td className="px-3 py-2.5 max-w-[200px] truncate">
                      {img.hasAlt ? img.alt : <span className="text-red-600 dark:text-red-400 font-medium">Missing</span>}
                    </td>
                    <td className="px-3 py-2.5 font-mono tabular-nums">
                      {img.width && img.height ? `${img.width}x${img.height}` : 'Unset'}
                    </td>
                    <td className="px-3 py-2.5">{img.loading || 'default'}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
