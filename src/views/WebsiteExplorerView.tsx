import React, { useState } from 'react';
import { ExternalLink, Globe, Loader2, Shield } from 'lucide-react';
import { useWorkspace } from '../lib/workspaceContext';
import { formatBytes, isValidSafeUrl } from '../lib/utils';

export const WebsiteExplorerView: React.FC = () => {
  const {
    activeProject,
    crawlResult,
    domainDiagnostics,
    isCrawling,
    isDiagnosing,
    crawlError,
    runCrawl,
    runDomainCheck,
  } = useWorkspace();

  const [urlInput, setUrlInput] = useState(activeProject.websiteUrl || '');
  const [maxPages, setMaxPages] = useState(activeProject.crawlMaxPages || 6);
  const [maxDepth, setMaxDepth] = useState(activeProject.crawlMaxDepth || 2);

  const handleCrawl = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!urlInput.trim()) return;
    await Promise.all([
      runCrawl(urlInput.trim(), { maxPages, maxDepth }),
      runDomainCheck(urlInput.trim()),
    ]);
  };

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div>
        <h1 className="font-display text-2xl font-semibold text-slate-900 dark:text-white">
          Website Explorer & Domain Diagnostics
        </h1>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Discover pages via robots.txt and sitemap.xml, inspect live DNS/TLS certificates, verify HTTP headers, and extract page-level SEO metadata.
        </p>
      </div>

      <form
        onSubmit={handleCrawl}
        className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-4 space-y-3"
      >
        <div className="flex flex-col sm:flex-row gap-2.5">
          <div className="relative flex-1">
            <Globe className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
            <input
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder="https://example.com"
              aria-label="Target domain or URL"
              className="w-full rounded-lg border border-slate-200 dark:border-[#242c3b] bg-slate-50 dark:bg-[#0b0e13] py-2 pl-9 pr-3 text-sm text-slate-900 dark:text-slate-100"
            />
          </div>
          <button
            type="submit"
            disabled={isCrawling || isDiagnosing || !urlInput.trim()}
            className="inline-flex items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            {isCrawling || isDiagnosing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Shield className="w-4 h-4" />}
            <span>{isCrawling || isDiagnosing ? 'Scanning...' : 'Crawl & diagnose'}</span>
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-4 text-xs text-slate-600 dark:text-slate-400">
          <label className="inline-flex items-center gap-2">
            <span>Max pages</span>
            <input
              type="number"
              min={1}
              max={20}
              value={maxPages}
              onChange={(e) => setMaxPages(Math.max(1, Math.min(20, Number(e.target.value) || 6)))}
              className="w-16 rounded border border-slate-200 dark:border-[#242c3b] bg-slate-50 dark:bg-[#0b0e13] px-2 py-1 font-mono tabular-nums text-slate-900 dark:text-slate-100"
            />
          </label>
          <label className="inline-flex items-center gap-2">
            <span>Max depth</span>
            <input
              type="number"
              min={0}
              max={3}
              value={maxDepth}
              onChange={(e) => setMaxDepth(Math.max(0, Math.min(3, Number(e.target.value) || 2)))}
              className="w-16 rounded border border-slate-200 dark:border-[#242c3b] bg-slate-50 dark:bg-[#0b0e13] px-2 py-1 font-mono tabular-nums text-slate-900 dark:text-slate-100"
            />
          </label>
          <span>Respects robots.txt · Public URLs only</span>
        </div>
      </form>

      {crawlError && (
        <div className="rounded-lg border border-red-300 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 px-4 py-3 text-xs text-red-700 dark:text-red-300">
          {crawlError}
        </div>
      )}

      {/* Domain diagnostics */}
      {domainDiagnostics && (
        <section className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-5 space-y-3">
            <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
              Origin & TLS Certificate
            </h2>
            <dl className="grid grid-cols-2 gap-y-2 text-xs">
              <dt className="text-slate-500">Domain</dt>
              <dd className="font-mono text-slate-900 dark:text-slate-100 truncate">{domainDiagnostics.domain}</dd>
              <dt className="text-slate-500">HTTP Status</dt>
              <dd className="font-mono tabular-nums text-slate-900 dark:text-slate-100">
                {domainDiagnostics.statusCode ?? 'Unreachable'}
              </dd>
              <dt className="text-slate-500">Response Time</dt>
              <dd className="font-mono tabular-nums text-slate-900 dark:text-slate-100">
                {domainDiagnostics.responseTimeMs !== undefined ? `${domainDiagnostics.responseTimeMs} ms` : '—'}
              </dd>
              <dt className="text-slate-500">Server</dt>
              <dd className="font-mono text-slate-900 dark:text-slate-100 truncate">
                {domainDiagnostics.serverHeader || 'Not disclosed'}
              </dd>
              <dt className="text-slate-500">TLS Valid</dt>
              <dd className="text-slate-900 dark:text-slate-100">
                {domainDiagnostics.tlsInfo?.authorized ? 'Yes (authorized)' : 'Unverified / error'}
              </dd>
              <dt className="text-slate-500">Issuer</dt>
              <dd className="text-slate-900 dark:text-slate-100 truncate">
                {domainDiagnostics.tlsInfo?.issuer || '—'}
              </dd>
              <dt className="text-slate-500">Expires In</dt>
              <dd className="font-mono tabular-nums text-slate-900 dark:text-slate-100">
                {domainDiagnostics.tlsInfo?.daysRemaining !== undefined
                  ? `${domainDiagnostics.tlsInfo.daysRemaining} days`
                  : '—'}
              </dd>
              <dt className="text-slate-500">Sitemap</dt>
              <dd className="text-slate-900 dark:text-slate-100 truncate">
                {domainDiagnostics.sitemapUrl
                  ? `Found (${domainDiagnostics.sitemapUrlCount ?? 0} entries)`
                  : 'Not found'}
              </dd>
            </dl>
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-5 space-y-3">
            <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
              DNS Records
            </h2>
            <div className="space-y-2 text-xs">
              <div>
                <span className="text-slate-500 font-medium">A: </span>
                <span className="font-mono text-slate-800 dark:text-slate-200">
                  {domainDiagnostics.dnsRecords.a.length ? domainDiagnostics.dnsRecords.a.join(', ') : 'None'}
                </span>
              </div>
              <div>
                <span className="text-slate-500 font-medium">AAAA: </span>
                <span className="font-mono text-slate-800 dark:text-slate-200">
                  {domainDiagnostics.dnsRecords.aaaa.length ? domainDiagnostics.dnsRecords.aaaa.join(', ') : 'None'}
                </span>
              </div>
              <div>
                <span className="text-slate-500 font-medium">NS: </span>
                <span className="font-mono text-slate-800 dark:text-slate-200">
                  {domainDiagnostics.dnsRecords.ns.length ? domainDiagnostics.dnsRecords.ns.join(', ') : 'None'}
                </span>
              </div>
              <div>
                <span className="text-slate-500 font-medium">MX: </span>
                <span className="font-mono text-slate-800 dark:text-slate-200">
                  {domainDiagnostics.dnsRecords.mx.length
                    ? domainDiagnostics.dnsRecords.mx.map((m) => `${m.exchange} (${m.priority})`).join(', ')
                    : 'None'}
                </span>
              </div>
              <div>
                <span className="text-slate-500 font-medium">TXT: </span>
                <span className="font-mono text-slate-800 dark:text-slate-200 break-all">
                  {domainDiagnostics.dnsRecords.txt.length ? domainDiagnostics.dnsRecords.txt.slice(0, 2).join(' | ') : 'None'}
                </span>
              </div>
            </div>
            <div className="pt-2 border-t border-slate-100 dark:border-[#1c222d]">
              <div className="text-[11px] text-slate-500 mb-1.5">Security headers</div>
              <div className="grid grid-cols-2 gap-1.5 text-xs">
                {Object.entries(domainDiagnostics.securityHeaders).map(([k, present]) => (
                  <div key={k} className="text-slate-700 dark:text-slate-300 truncate">
                    <span className={present ? 'text-emerald-600 dark:text-emerald-400 font-medium' : 'text-amber-600 dark:text-amber-400 font-medium'}>
                      {present ? 'Present' : 'Missing'}
                    </span>
                    <span className="text-slate-500"> · {k}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Robots.txt preview */}
      {crawlResult?.robots?.found && (
        <section className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-5 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-white">robots.txt</h2>
            <span className="text-slate-500">
              {crawlResult.robots.disallowedPaths.length} disallow rule(s) · {crawlResult.skippedByRobots.length} URL(s) skipped
            </span>
          </div>
          <pre className="max-h-40 overflow-auto rounded-lg bg-slate-950 p-3 text-xs font-mono text-slate-200">
            {crawlResult.robots.rawPreview}
          </pre>
        </section>
      )}

      {/* Crawled pages table */}
      <section className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-[#222936] flex items-center justify-between">
          <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
            Crawled Pages ({crawlResult?.pages.length ?? 0})
          </h2>
          {crawlResult?.sitemapUrl && (
            <span className="text-xs text-slate-500 truncate max-w-xs">
              Sitemap URLs found: {crawlResult.sitemapUrlsFound}
            </span>
          )}
        </div>
        {crawlResult && crawlResult.pages.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 dark:bg-[#141a24] text-slate-500 dark:text-slate-400">
                <tr>
                  <th className="px-4 py-2.5 font-medium">URL</th>
                  <th className="px-3 py-2.5 font-medium">Status</th>
                  <th className="px-3 py-2.5 font-medium">Title</th>
                  <th className="px-3 py-2.5 font-medium text-right">Words</th>
                  <th className="px-3 py-2.5 font-medium text-right">Images</th>
                  <th className="px-3 py-2.5 font-medium text-right">Time</th>
                  <th className="px-3 py-2.5 font-medium text-right">Size</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-[#1c222d]">
                {crawlResult.pages.map((page) => (
                  <tr key={page.url} className="hover:bg-slate-50 dark:hover:bg-[#131922]">
                    <td className="px-4 py-2.5 max-w-[260px]">
                      {isValidSafeUrl(page.finalUrl) ? (
                        <a
                          href={page.finalUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400 hover:underline truncate max-w-full"
                        >
                          <span className="truncate">{page.finalUrl}</span>
                          <ExternalLink className="w-3 h-3 shrink-0" />
                        </a>
                      ) : (
                        <span className="truncate">{page.finalUrl}</span>
                      )}
                    </td>
                    <td className="px-3 py-2.5 font-mono tabular-nums text-slate-800 dark:text-slate-200">
                      {page.statusCode || 'ERR'}
                    </td>
                    <td className="px-3 py-2.5 max-w-[240px] truncate text-slate-700 dark:text-slate-300">
                      {page.title || '—'}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                      {page.wordCount}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                      {page.images.length}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                      {page.responseTimeMs}ms
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                      {formatBytes(page.htmlSizeBytes)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
            No pages crawled yet. Enter any public website URL above to discover URLs, DNS records, TLS details, and extracted metadata.
          </p>
        )}
      </section>
    </div>
  );
};
