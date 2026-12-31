import React, { useState } from 'react';
import { Download, Printer } from 'lucide-react';
import { useWorkspace } from '../lib/workspaceContext';
import {
  buildIssuesCsv,
  buildMarkdownReport,
  downloadBlob,
  downloadTextFile,
  formatRelativeTime,
} from '../lib/utils';

export const JobsActivityView: React.FC = () => {
  const { jobs, agentEvents } = useWorkspace();
  const [filter, setFilter] = useState<'all' | 'completed' | 'running' | 'failed'>('all');

  const filteredJobs = filter === 'all' ? jobs : jobs.filter((j) => j.status === filter);

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div>
        <h1 className="font-display text-2xl font-semibold text-slate-900 dark:text-white">
          Jobs & Activity
        </h1>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Persistent background tasks and timestamped real tool execution events synced to Firestore when signed in.
        </p>
      </div>

      <div className="flex items-center gap-1.5">
        {(['all', 'running', 'completed', 'failed'] as const).map((s) => (
          <button
            key={s}
            onClick={() => setFilter(s)}
            className={`rounded-lg px-3 py-1.5 text-xs font-medium capitalize cursor-pointer ${
              filter === s
                ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900'
                : 'border border-slate-200 dark:border-[#242c3b] text-slate-600 dark:text-slate-300'
            }`}
          >
            {s}
          </button>
        ))}
      </div>

      <section className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] divide-y divide-slate-100 dark:divide-[#1c222d]">
        {filteredJobs.length === 0 ? (
          <p className="p-8 text-center text-xs text-slate-500">
            No jobs match this filter. Run a website crawl or audit to populate the queue.
          </p>
        ) : (
          filteredJobs.map((j) => (
            <div key={j.id} className="p-4 space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-sm font-medium text-slate-900 dark:text-white">{j.title}</div>
                <div className="text-xs font-mono tabular-nums text-slate-500">
                  {j.status.toUpperCase()} · {j.progress}% · {formatRelativeTime(j.updatedAt)}
                </div>
              </div>
              <div className="text-xs text-slate-600 dark:text-slate-400">{j.currentStep}</div>
              {j.error && <div className="text-xs text-red-600 dark:text-red-400">{j.error}</div>}
            </div>
          ))
        )}
      </section>

      <section className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-5 space-y-3">
        <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
          Tool Execution Events ({agentEvents.length})
        </h2>
        {agentEvents.length === 0 ? (
          <p className="text-xs text-slate-500 py-4 text-center">No agent tool executions recorded yet.</p>
        ) : (
          <div className="divide-y divide-slate-100 dark:divide-[#1c222d]">
            {agentEvents.map((e) => (
              <div key={e.id} className="py-2.5 flex items-start justify-between gap-3 text-xs">
                <div className="min-w-0">
                  <div className="font-mono text-slate-900 dark:text-slate-100 truncate">{e.label}</div>
                  <div className="text-slate-500">{e.status} · {e.detail}</div>
                </div>
                <span className="font-mono tabular-nums text-slate-500 shrink-0">{e.durationMs}ms</span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};

export const ReportsView: React.FC = () => {
  const { activeProject, audit, workspaceFiles } = useWorkspace();
  const [exportErr, setExportErr] = useState('');

  const markdown = buildMarkdownReport(activeProject, audit);

  const handleZip = async () => {
    setExportErr('');
    try {
      const res = await fetch('/api/export/zip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectName: activeProject.name,
          files: workspaceFiles.map((f) => ({ path: f.path, content: f.content })),
          reportMarkdown: markdown,
        }),
      });
      if (!res.ok) throw new Error('ZIP generation failed.');
      const blob = await res.blob();
      downloadBlob(`${activeProject.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-report.zip`, blob);
    } catch (err) {
      setExportErr(err instanceof Error ? err.message : 'ZIP export failed.');
    }
  };

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div>
        <h1 className="font-display text-2xl font-semibold text-slate-900 dark:text-white">
          Reports & Exports
        </h1>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Generate downloadable SEO & engineering reports in PDF (print), CSV, TXT, JSON, Markdown, or complete secret-free ZIP archives.
        </p>
      </div>

      <div className="flex flex-wrap gap-2.5 no-print">
        <button
          onClick={() => window.print()}
          className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-blue-700 cursor-pointer"
        >
          <Printer className="w-3.5 h-3.5" />
          Export PDF / Print
        </button>
        <button
          onClick={() => downloadTextFile('hyper-copilot-report.md', markdown, 'text/markdown;charset=utf-8')}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-[#2a3342] px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 cursor-pointer"
        >
          <Download className="w-3.5 h-3.5" />
          Markdown (.md)
        </button>
        <button
          onClick={() => downloadTextFile('hyper-copilot-report.txt', markdown)}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-[#2a3342] px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 cursor-pointer"
        >
          <Download className="w-3.5 h-3.5" />
          Plain Text (.txt)
        </button>
        <button
          onClick={() =>
            downloadTextFile(
              'hyper-copilot-report.json',
              JSON.stringify({ project: activeProject, audit, exportedAt: new Date().toISOString() }, null, 2),
              'application/json',
            )
          }
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-[#2a3342] px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 cursor-pointer"
        >
          <Download className="w-3.5 h-3.5" />
          JSON (.json)
        </button>
        <button
          onClick={() => downloadTextFile('hyper-copilot-issues.csv', buildIssuesCsv(audit?.issues ?? []), 'text/csv')}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-[#2a3342] px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 cursor-pointer"
        >
          <Download className="w-3.5 h-3.5" />
          Issues CSV (.csv)
        </button>
        <button
          onClick={handleZip}
          className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 px-3.5 py-2 text-xs font-medium text-white dark:text-slate-900 cursor-pointer"
        >
          <Download className="w-3.5 h-3.5" />
          Complete ZIP (no secrets)
        </button>
      </div>

      {exportErr && (
        <div className="rounded-lg border border-red-300 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 px-4 py-2.5 text-xs text-red-700 dark:text-red-300">
          {exportErr}
        </div>
      )}

      <div className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-6">
        <pre className="whitespace-pre-wrap font-mono text-xs leading-6 text-slate-700 dark:text-slate-300">
          {markdown}
        </pre>
      </div>
    </div>
  );
};
