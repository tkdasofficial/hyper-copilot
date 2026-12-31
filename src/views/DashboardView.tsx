import React, { useState } from 'react';
import {
  ArrowRight,
  Bot,
  FolderGit2,
  Globe,
  Loader2,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import { useWorkspace } from '../lib/workspaceContext';
import { formatRelativeTime } from '../lib/utils';

export const DashboardView: React.FC = () => {
  const {
    activeProject,
    audit,
    crawlResult,
    jobs,
    agentEvents,
    isCrawling,
    crawlError,
    runCrawl,
    setActiveModule,
    user,
    signInWithGoogle,
  } = useWorkspace();

  const [quickUrl, setQuickUrl] = useState(activeProject.websiteUrl || '');

  const handleAudit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!quickUrl.trim()) return;
    const res = await runCrawl(quickUrl.trim());
    if (res) {
      setActiveModule('audit');
    }
  };

  const scores = audit?.scores;

  return (
    <div className="mx-auto max-w-6xl space-y-8">
      {/* Header + quick crawl command bar */}
      <div className="space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="font-display text-2xl font-semibold tracking-tight text-slate-900 dark:text-white">
              {activeProject.name}
            </h1>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
              {activeProject.websiteUrl || 'Enter a public website URL below to run a live crawl, DNS/TLS inspection, and evidence-backed SEO audit.'}
            </p>
          </div>
          {!user && (
            <button
              onClick={signInWithGoogle}
              className="rounded-lg border border-slate-200 dark:border-[#2a3342] px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#161d29] transition-colors cursor-pointer whitespace-nowrap"
            >
              Sign in to sync projects
            </button>
          )}
        </div>

        <form
          onSubmit={handleAudit}
          className="flex flex-col sm:flex-row gap-2.5 rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-3"
        >
          <div className="relative flex-1">
            <Globe className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
            <input
              type="text"
              value={quickUrl}
              onChange={(e) => setQuickUrl(e.target.value)}
              placeholder="https://example.com"
              aria-label="Website URL to audit"
              className="w-full rounded-lg border border-slate-200 dark:border-[#242c3b] bg-slate-50 dark:bg-[#0b0e13] py-2.5 pl-9 pr-3 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/40"
            />
          </div>
          <button
            type="submit"
            disabled={isCrawling || !quickUrl.trim()}
            className="inline-flex items-center justify-center gap-2 rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            {isCrawling ? <Loader2 className="w-4 h-4 animate-spin" /> : <ShieldCheck className="w-4 h-4" />}
            <span>{isCrawling ? 'Crawling...' : 'Run live audit'}</span>
          </button>
        </form>

        {crawlError && (
          <div className="rounded-lg border border-red-300 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 px-4 py-2.5 text-xs text-red-700 dark:text-red-300">
            {crawlError}
          </div>
        )}
      </div>

      {/* Health Score Grid */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
            Website Health Overview
          </h2>
          <span className="text-xs text-slate-500 dark:text-slate-400">
            Heuristic Hyper Copilot scores · Not official Google ranking scores
          </span>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-7 gap-3">
          {[
            { label: 'Overall', val: scores?.overall },
            { label: 'Technical', val: scores?.technical },
            { label: 'On-Page', val: scores?.onPage },
            { label: 'Indexability', val: scores?.indexability },
            { label: 'Content', val: scores?.content },
            { label: 'Image SEO', val: scores?.image },
            { label: 'Security', val: scores?.security },
          ].map((item, idx) => (
            <div
              key={item.label}
              className={`rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-4 ${
                idx === 0 ? 'col-span-2 md:col-span-3 lg:col-span-1' : ''
              }`}
            >
              <div className="text-xs text-slate-500 dark:text-slate-400">{item.label}</div>
              <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-slate-900 dark:text-white">
                {item.val !== undefined ? `${item.val}` : '—'}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-500">
                {item.val !== undefined ? 'out of 100' : 'Not audited'}
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Quick Actions */}
      <section className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <button
          onClick={() => setActiveModule('agent')}
          className="group text-left rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-5 hover:border-blue-500/50 transition-colors cursor-pointer"
        >
          <Bot className="w-5 h-5 text-blue-600 dark:text-blue-400" />
          <div className="mt-3 font-display text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center justify-between">
            <span>Ask AI Agent</span>
            <ArrowRight className="w-4 h-4 text-slate-400 group-hover:translate-x-0.5 transition-transform" />
          </div>
          <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
            Run grounded Search & Maps research, orchestrate crawls, and generate action plans.
          </p>
        </button>

        <button
          onClick={() => setActiveModule('codebase')}
          className="group text-left rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-5 hover:border-blue-500/50 transition-colors cursor-pointer"
        >
          <FolderGit2 className="w-5 h-5 text-blue-600 dark:text-blue-400" />
          <div className="mt-3 font-display text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center justify-between">
            <span>Inspect Source Code</span>
            <ArrowRight className="w-4 h-4 text-slate-400 group-hover:translate-x-0.5 transition-transform" />
          </div>
          <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
            Import a public GitHub repo or upload a ZIP to analyze SEO metadata, edit files, and export.
          </p>
        </button>

        <button
          onClick={() => setActiveModule('terminal')}
          className="group text-left rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-5 hover:border-blue-500/50 transition-colors cursor-pointer"
        >
          <Terminal className="w-5 h-5 text-blue-600 dark:text-blue-400" />
          <div className="mt-3 font-display text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center justify-between">
            <span>Sandbox Terminal</span>
            <ArrowRight className="w-4 h-4 text-slate-400 group-hover:translate-x-0.5 transition-transform" />
          </div>
          <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
            Execute real isolated Node.js, Python, and workspace inspection commands safely.
          </p>
        </button>
      </section>

      {/* Two-column activity & findings */}
      <section className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
              Top Audit Findings
            </h2>
            <button
              onClick={() => setActiveModule('audit')}
              className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
            >
              View all
            </button>
          </div>
          {audit && audit.issues.length > 0 ? (
            <div className="divide-y divide-slate-100 dark:divide-[#1c222d]">
              {audit.issues.slice(0, 5).map((issue) => (
                <div key={issue.id} className="py-2.5 flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">
                      {issue.title}
                    </div>
                    <div className="text-xs text-slate-500 dark:text-slate-400 truncate">
                      {issue.severity.toUpperCase()} · {issue.category} · {issue.affectedUrl}
                    </div>
                  </div>
                  <span className="text-xs font-mono text-slate-500 dark:text-slate-400 shrink-0">
                    P{issue.priority}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-slate-500 dark:text-slate-400 py-6 text-center">
              No audit findings yet. Run a live audit on any public website URL to see evidence-backed issues.
            </p>
          )}
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
              Recent Jobs & Tool Events
            </h2>
            <button
              onClick={() => setActiveModule('jobs')}
              className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
            >
              View queue
            </button>
          </div>
          {jobs.length > 0 || agentEvents.length > 0 ? (
            <div className="divide-y divide-slate-100 dark:divide-[#1c222d]">
              {(jobs.length > 0 ? jobs.slice(0, 5) : []).map((j) => (
                <div key={j.id} className="py-2.5 flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">
                      {j.title}
                    </div>
                    <div className="text-xs text-slate-500 dark:text-slate-400">
                      {j.status} · {j.currentStep}
                    </div>
                  </div>
                  <span className="text-xs font-mono tabular-nums text-slate-500 shrink-0">
                    {formatRelativeTime(j.updatedAt)}
                  </span>
                </div>
              ))}
              {jobs.length === 0 &&
                agentEvents.slice(0, 5).map((e) => (
                  <div key={e.id} className="py-2.5 flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">
                        {e.label}
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        {e.status} · {e.detail}
                      </div>
                    </div>
                    <span className="text-xs font-mono tabular-nums text-slate-500 shrink-0">
                      {e.durationMs}ms
                    </span>
                  </div>
                ))}
            </div>
          ) : (
            <p className="text-xs text-slate-500 dark:text-slate-400 py-6 text-center">
              {crawlResult
                ? `${crawlResult.pages.length} page(s) crawled in last session.`
                : 'No background jobs recorded yet. Operations will appear here with timestamps.'}
            </p>
          )}
        </div>
      </section>
    </div>
  );
};
