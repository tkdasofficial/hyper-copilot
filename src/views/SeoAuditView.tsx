import React, { useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight, Info, ShieldCheck } from 'lucide-react';
import { useWorkspace } from '../lib/workspaceContext';
import type { IssueSeverity } from '../types';

const SEVERITY_LABEL: Record<IssueSeverity, string> = {
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
  info: 'Informational',
};

const SEVERITY_TEXT_CLASS: Record<IssueSeverity, string> = {
  critical: 'text-red-600 dark:text-red-400',
  high: 'text-orange-600 dark:text-orange-400',
  medium: 'text-amber-600 dark:text-amber-400',
  low: 'text-sky-600 dark:text-sky-400',
  info: 'text-slate-500 dark:text-slate-400',
};

export const SeoAuditView: React.FC = () => {
  const { audit, updateIssueStatus, setActiveModule } = useWorkspace();
  const [severityFilter, setSeverityFilter] = useState<'all' | IssueSeverity>('all');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [showFormula, setShowFormula] = useState(false);

  if (!audit) {
    return (
      <div className="mx-auto max-w-4xl rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-10 text-center space-y-4">
        <ShieldCheck className="w-8 h-8 mx-auto text-slate-400" />
        <h1 className="font-display text-xl font-semibold text-slate-900 dark:text-white">
          No SEO audit available yet
        </h1>
        <p className="text-sm text-slate-600 dark:text-slate-400 max-w-md mx-auto">
          Run a live crawl from the Dashboard or Website Explorer to generate evidence-backed technical, on-page, content, image, and security findings.
        </p>
        <button
          onClick={() => setActiveModule('explorer')}
          className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 cursor-pointer"
        >
          Open Website Explorer
        </button>
      </div>
    );
  }

  const filteredIssues =
    severityFilter === 'all'
      ? audit.issues
      : audit.issues.filter((i) => i.severity === severityFilter);

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-semibold text-slate-900 dark:text-white">
            SEO Audit Findings
          </h1>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {audit.url} · {audit.pagesAnalyzed} page(s) analyzed · {audit.issues.length} issue(s)
          </p>
        </div>
        <button
          onClick={() => setShowFormula((v) => !v)}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-[#2a3342] px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1a2230] cursor-pointer"
        >
          <Info className="w-3.5 h-3.5" />
          <span>How scores are calculated</span>
        </button>
      </div>

      {showFormula && (
        <div className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-4 text-xs text-slate-600 dark:text-slate-300 space-y-2">
          <p className="font-medium text-slate-900 dark:text-slate-100">{audit.scores.formulaNote}</p>
          <div className="flex flex-wrap gap-x-5 gap-y-1">
            {Object.entries(audit.scores.weights).map(([k, v]) => (
              <span key={k}>
                {k}: <span className="font-mono">{v}</span>
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Score cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3">
        {[
          { label: 'Overall', val: audit.scores.overall },
          { label: 'Technical', val: audit.scores.technical },
          { label: 'On-Page', val: audit.scores.onPage },
          { label: 'Indexability', val: audit.scores.indexability },
          { label: 'Content', val: audit.scores.content },
          { label: 'Image SEO', val: audit.scores.image },
          { label: 'Security', val: audit.scores.security },
        ].map((s) => (
          <div key={s.label} className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-3.5">
            <div className="text-[11px] text-slate-500 dark:text-slate-400">{s.label}</div>
            <div className="mt-1 font-mono text-xl font-semibold tabular-nums text-slate-900 dark:text-white">
              {s.val}
            </div>
          </div>
        ))}
      </div>

      {/* Filter bar */}
      <div className="flex flex-wrap items-center gap-1.5">
        {(['all', 'critical', 'high', 'medium', 'low', 'info'] as const).map((sev) => {
          const count = sev === 'all' ? audit.issues.length : audit.counts[sev];
          const active = severityFilter === sev;
          return (
            <button
              key={sev}
              onClick={() => setSeverityFilter(sev)}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                active
                  ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900'
                  : 'border border-slate-200 dark:border-[#242c3b] text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#171f2d]'
              }`}
            >
              {sev === 'all' ? 'All' : SEVERITY_LABEL[sev]} ({count})
            </button>
          );
        })}
      </div>

      {/* Issue accordion list */}
      <div className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] divide-y divide-slate-100 dark:divide-[#1c222d]">
        {filteredIssues.length === 0 ? (
          <p className="p-8 text-center text-xs text-slate-500">No issues match this severity filter.</p>
        ) : (
          filteredIssues.map((issue) => {
            const isOpen = Boolean(expanded[issue.id]);
            return (
              <div key={issue.id} className="p-4">
                <button
                  onClick={() => setExpanded((prev) => ({ ...prev, [issue.id]: !prev[issue.id] }))}
                  className="flex w-full items-start justify-between gap-4 text-left cursor-pointer"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className={`font-semibold uppercase ${SEVERITY_TEXT_CLASS[issue.severity]}`}>
                        {SEVERITY_LABEL[issue.severity]}
                      </span>
                      <span className="text-slate-400">·</span>
                      <span className="text-slate-500 capitalize">{issue.category}</span>
                      <span className="text-slate-400">·</span>
                      <span className="text-slate-500">Impact: {issue.estimatedImpact}</span>
                      <span className="text-slate-400">·</span>
                      <span className="text-slate-500">Status: {issue.status}</span>
                    </div>
                    <div className="text-sm font-medium text-slate-900 dark:text-slate-100">
                      {issue.title}
                    </div>
                    <div className="text-xs text-slate-500 dark:text-slate-400 truncate">
                      {issue.affectedUrl}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0 text-slate-400">
                    {isOpen ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                  </div>
                </button>

                {isOpen && (
                  <div className="mt-4 pt-3 border-t border-slate-100 dark:border-[#1c222d] grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                    <div className="space-y-2">
                      <div>
                        <span className="font-semibold text-slate-700 dark:text-slate-300">Description: </span>
                        <span className="text-slate-600 dark:text-slate-400">{issue.description}</span>
                      </div>
                      <div>
                        <span className="font-semibold text-slate-700 dark:text-slate-300">Evidence: </span>
                        <span className="font-mono text-slate-700 dark:text-slate-300 break-words">{issue.evidence}</span>
                      </div>
                    </div>
                    <div className="space-y-2">
                      <div>
                        <span className="font-semibold text-slate-700 dark:text-slate-300">Root cause: </span>
                        <span className="text-slate-600 dark:text-slate-400">{issue.rootCause}</span>
                      </div>
                      <div>
                        <span className="font-semibold text-slate-700 dark:text-slate-300">Recommended fix: </span>
                        <span className="text-slate-600 dark:text-slate-400">{issue.recommendedSolution}</span>
                      </div>
                    </div>
                    <div className="md:col-span-2 flex flex-wrap items-center gap-2 pt-1">
                      <button
                        onClick={() => updateIssueStatus(issue.id, 'verified')}
                        className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/40 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/30 cursor-pointer"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        Mark verified
                      </button>
                      <button
                        onClick={() => updateIssueStatus(issue.id, 'ignored')}
                        className="rounded-md border border-slate-200 dark:border-[#2a3342] px-2.5 py-1 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#1a2230] cursor-pointer"
                      >
                        Ignore
                      </button>
                      {issue.status !== 'open' && (
                        <button
                          onClick={() => updateIssueStatus(issue.id, 'open')}
                          className="rounded-md border border-slate-200 dark:border-[#2a3342] px-2.5 py-1 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#1a2230] cursor-pointer"
                        >
                          Reopen
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
