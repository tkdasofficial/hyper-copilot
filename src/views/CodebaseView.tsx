import React, { useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  Download,
  FileCode2,
  FolderGit2,
  Loader2,
  RotateCcw,
  Search,
  Upload,
} from 'lucide-react';
import { useWorkspace } from '../lib/workspaceContext';
import { getAuthToken } from '../lib/firebase';
import { buildMarkdownReport, computeSimpleDiff, downloadBlob } from '../lib/utils';
import type { WorkspaceFile } from '../types';

export const CodebaseManagerView: React.FC = () => {
  const {
    activeProject,
    audit,
    repoMetadata,
    setRepoMetadata,
    workspaceFiles,
    setWorkspaceFiles,
    setActiveModule,
  } = useWorkspace();

  const [repoInput, setRepoInput] = useState(activeProject.repoUrl || '');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [syncMsg, setSyncMsg] = useState('');
  const zipRef = useRef<HTMLInputElement>(null);

  const handleGitHubImport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!repoInput.trim()) return;
    setLoading(true);
    setError('');
    try {
      const res = await fetch('/api/github/inspect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repo: repoInput.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Repository inspection failed.');
      setRepoMetadata({
        owner: data.owner,
        repo: data.repo,
        defaultBranch: data.defaultBranch,
        description: data.description,
        stars: data.stars,
        language: data.language,
        updatedAt: data.updatedAt,
        htmlUrl: data.htmlUrl,
        dependencies: data.dependencies,
        devDependencies: data.devDependencies,
        detectedFramework: data.detectedFramework,
        seoFindings: data.seoFindings,
        securityFindings: data.securityFindings,
        fileList: data.files,
      });

      // Preload up to 10 key text files into the editor workspace
      const interesting = (data.files as Array<{ path: string; type: string; size: number }>)
        .filter(
          (f) =>
            f.type === 'file' &&
            f.size < 120_000 &&
            /(package\.json|README\.md|index\.html|robots\.txt|sitemap\.xml|next\.config|vite\.config|tsconfig\.json|App\.tsx|layout\.tsx)$/i.test(
              f.path,
            ),
        )
        .slice(0, 10);

      const loaded: WorkspaceFile[] = [];
      for (const f of interesting) {
        try {
          const fr = await fetch('/api/github/file', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              owner: data.owner,
              repo: data.repo,
              branch: data.defaultBranch,
              filePath: f.path,
            }),
          });
          if (fr.ok) {
            const fd = await fr.json();
            loaded.push({
              path: f.path,
              content: fd.content,
              originalContent: fd.content,
              source: 'github',
              modified: false,
            });
          }
        } catch {
          // continue loading remaining files
        }
      }
      if (loaded.length > 0) setWorkspaceFiles(loaded);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'GitHub inspection failed.');
    } finally {
      setLoading(false);
    }
  };

  const handleZipUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setLoading(true);
    setError('');
    try {
      const zip = await JSZip.loadAsync(file);
      const extracted: WorkspaceFile[] = [];
      const entries = Object.values(zip.files).filter((entry) => !entry.dir).slice(0, 120);
      for (const entry of entries) {
        if (entry.name.includes('node_modules/') || entry.name.includes('.git/')) continue;
        if (/\.(png|jpg|jpeg|webp|gif|pdf|zip|woff2?|ico|mp4)$/i.test(entry.name)) continue;
        const text = await entry.async('string');
        if (text.length > 200_000) continue;
        extracted.push({
          path: entry.name,
          content: text,
          originalContent: text,
          source: 'upload',
          modified: false,
        });
      }
      setWorkspaceFiles(extracted);
      setRepoMetadata(null);
      setSyncMsg(`Imported ${extracted.length} text source file(s) from ${file.name}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not read ZIP file.');
    } finally {
      setLoading(false);
      e.target.value = '';
    }
  };

  const handleExportZip = async () => {
    if (workspaceFiles.length === 0) return;
    setError('');
    try {
      const res = await fetch('/api/export/zip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectName: activeProject.name,
          files: workspaceFiles.map((f) => ({ path: f.path, content: f.content })),
          reportMarkdown: buildMarkdownReport(activeProject, audit),
        }),
      });
      if (!res.ok) throw new Error('ZIP export failed.');
      const blob = await res.blob();
      downloadBlob(`${activeProject.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.zip`, blob);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ZIP export failed.');
    }
  };

  const handleSyncToSandbox = async () => {
    setSyncMsg('');
    const token = await getAuthToken();
    if (!token) {
      setError('Sign in with Google to sync workspace files into your isolated sandbox terminal.');
      return;
    }
    try {
      const res = await fetch('/api/workspace/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          projectId: activeProject.id,
          files: workspaceFiles.map((f) => ({ path: f.path, content: f.content })),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Sync failed.');
      setSyncMsg(`Synced ${data.synced} file(s) to sandbox (${data.skippedSecrets} sensitive file(s) excluded).`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sync failed.');
    }
  };

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div>
        <h1 className="font-display text-2xl font-semibold text-slate-900 dark:text-white">
          Codebase Manager
        </h1>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Inspect public GitHub repositories without credentials, upload local ZIP archives, review SEO/security checks, and export modified code cleanly without secrets.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <form
          onSubmit={handleGitHubImport}
          className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-5 space-y-3"
        >
          <div className="flex items-center gap-2 font-display text-sm font-semibold text-slate-900 dark:text-white">
            <FolderGit2 className="w-4 h-4 text-blue-500" />
            <span>Import public GitHub repository</span>
          </div>
          <div className="flex gap-2">
            <input
              value={repoInput}
              onChange={(e) => setRepoInput(e.target.value)}
              placeholder="owner/repo or https://github.com/owner/repo"
              className="flex-1 rounded-lg border border-slate-200 dark:border-[#242c3b] bg-slate-50 dark:bg-[#0b0e13] px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
            />
            <button
              type="submit"
              disabled={loading || !repoInput.trim()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              {loading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              Inspect
            </button>
          </div>
        </form>

        <div className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-5 space-y-3">
          <div className="flex items-center gap-2 font-display text-sm font-semibold text-slate-900 dark:text-white">
            <Upload className="w-4 h-4 text-blue-500" />
            <span>Upload local project ZIP</span>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <input ref={zipRef} type="file" accept=".zip" onChange={handleZipUpload} className="hidden" />
            <button
              type="button"
              onClick={() => zipRef.current?.click()}
              className="rounded-lg border border-slate-200 dark:border-[#2a3342] px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1a2230] cursor-pointer"
            >
              Choose ZIP file
            </button>
            <button
              type="button"
              onClick={handleExportZip}
              disabled={workspaceFiles.length === 0}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 px-3.5 py-2 text-xs font-medium text-white dark:text-slate-900 disabled:opacity-40 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              Export ZIP (no secrets)
            </button>
            <button
              type="button"
              onClick={handleSyncToSandbox}
              disabled={workspaceFiles.length === 0}
              className="rounded-lg border border-slate-200 dark:border-[#2a3342] px-3 py-2 text-xs text-slate-600 dark:text-slate-300 disabled:opacity-40 cursor-pointer"
            >
              Sync to terminal
            </button>
          </div>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-red-300 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 px-4 py-2.5 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}
      {syncMsg && (
        <div className="rounded-lg border border-emerald-300 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/30 px-4 py-2.5 text-xs text-emerald-800 dark:text-emerald-300">
          {syncMsg}
        </div>
      )}

      {repoMetadata && (
        <section className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-5 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                {repoMetadata.owner}/{repoMetadata.repo}
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                {repoMetadata.detectedFramework} · Branch: {repoMetadata.defaultBranch} ·{' '}
                {repoMetadata.fileList.length} entries · Stars: {repoMetadata.stars}
              </p>
              {repoMetadata.description && (
                <p className="text-xs text-slate-600 dark:text-slate-400 mt-1">{repoMetadata.description}</p>
              )}
            </div>
            <button
              onClick={() => setActiveModule('editor')}
              className="rounded-lg bg-blue-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-blue-700 cursor-pointer"
            >
              Open in Code Editor
            </button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
            <div className="space-y-1">
              <div className="font-semibold text-slate-700 dark:text-slate-300">SEO Implementation Checks</div>
              <ul className="list-disc pl-4 space-y-1 text-slate-600 dark:text-slate-400">
                {repoMetadata.seoFindings.map((f) => <li key={f}>{f}</li>)}
              </ul>
            </div>
            <div className="space-y-1">
              <div className="font-semibold text-slate-700 dark:text-slate-300">Security Hygiene</div>
              {repoMetadata.securityFindings.length ? (
                <ul className="list-disc pl-4 space-y-1 text-amber-700 dark:text-amber-300">
                  {repoMetadata.securityFindings.map((f) => <li key={f}>{f}</li>)}
                </ul>
              ) : (
                <p className="text-emerald-600 dark:text-emerald-400">No obvious committed .env or missing .gitignore detected.</p>
              )}
            </div>
          </div>
        </section>
      )}

      <section className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
            Loaded Workspace Files ({workspaceFiles.length})
          </h2>
          {workspaceFiles.length > 0 && (
            <button
              onClick={() => setActiveModule('editor')}
              className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
            >
              Edit files
            </button>
          )}
        </div>
        {workspaceFiles.length === 0 ? (
          <p className="text-xs text-slate-500 py-6 text-center">
            Import a public GitHub repository or upload a local ZIP file to inspect source files.
          </p>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
            {workspaceFiles.slice(0, 60).map((f) => (
              <div
                key={f.path}
                className="flex items-center justify-between rounded-lg border border-slate-200 dark:border-[#222936] px-3 py-2 text-xs"
              >
                <span className="font-mono truncate text-slate-800 dark:text-slate-200">{f.path}</span>
                {f.modified && <span className="text-amber-600 dark:text-amber-400 shrink-0 ml-2">modified</span>}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};

export const CodeEditorView: React.FC = () => {
  const { workspaceFiles, updateWorkspaceFile, restoreWorkspaceFile, setActiveModule } = useWorkspace();
  const [search, setSearch] = useState('');
  const [selectedPath, setSelectedPath] = useState(workspaceFiles[0]?.path || '');
  const [mode, setMode] = useState<'edit' | 'diff'>('edit');

  const filtered = workspaceFiles.filter(
    (f) => !search.trim() || f.path.toLowerCase().includes(search.toLowerCase()) || f.content.toLowerCase().includes(search.toLowerCase()),
  );
  const activeFile = workspaceFiles.find((f) => f.path === selectedPath) || filtered[0] || null;

  if (workspaceFiles.length === 0) {
    return (
      <div className="mx-auto max-w-4xl rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-10 text-center space-y-3">
        <FileCode2 className="w-8 h-8 mx-auto text-slate-400" />
        <h1 className="font-display text-xl font-semibold text-slate-900 dark:text-white">Code Editor</h1>
        <p className="text-sm text-slate-600 dark:text-slate-400">
          Load a public GitHub repository or upload a project ZIP in Codebase Manager to browse, edit, and diff source files.
        </p>
        <button
          onClick={() => setActiveModule('codebase')}
          className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 cursor-pointer"
        >
          Open Codebase Manager
        </button>
      </div>
    );
  }

  const diffLines = activeFile ? computeSimpleDiff(activeFile.originalContent, activeFile.content) : [];

  return (
    <div className="mx-auto max-w-7xl flex flex-col lg:flex-row gap-4 h-[calc(100vh-5.5rem)]">
      {/* File tree */}
      <aside className="w-full lg:w-64 shrink-0 rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] flex flex-col overflow-hidden max-h-56 lg:max-h-none">
        <div className="p-2.5 border-b border-slate-200 dark:border-[#222936]">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search files..."
              className="w-full rounded-md border border-slate-200 dark:border-[#242c3b] bg-slate-50 dark:bg-[#0b0e13] py-1.5 pl-8 pr-2 text-xs text-slate-900 dark:text-slate-100"
            />
          </div>
        </div>
        <div className="flex-1 overflow-y-auto p-2 space-y-0.5">
          {filtered.map((f) => (
            <button
              key={f.path}
              onClick={() => setSelectedPath(f.path)}
              className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left font-mono text-xs cursor-pointer ${
                activeFile?.path === f.path
                  ? 'bg-slate-100 dark:bg-[#192232] text-slate-900 dark:text-white font-medium'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-[#151c27]'
              }`}
            >
              <span className="truncate">{f.path}</span>
              {f.modified && <span className="text-amber-500 text-[10px]">M</span>}
            </button>
          ))}
        </div>
      </aside>

      {/* Editor / Diff pane */}
      <div className="flex-1 min-w-0 rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] flex flex-col overflow-hidden">
        {activeFile && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-[#222936] px-4 py-2.5">
              <div className="font-mono text-xs text-slate-800 dark:text-slate-200 truncate">
                {activeFile.path}
                {activeFile.modified && <span className="ml-2 text-amber-600 dark:text-amber-400">(unsaved vs snapshot)</span>}
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setMode('edit')}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${
                    mode === 'edit' ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900' : 'text-slate-500 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  Edit
                </button>
                <button
                  onClick={() => setMode('diff')}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${
                    mode === 'diff' ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900' : 'text-slate-500 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  Diff
                </button>
                {activeFile.modified && (
                  <button
                    onClick={() => restoreWorkspaceFile(activeFile.path)}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-200 dark:border-[#2a3342] px-2.5 py-1 text-xs text-slate-600 dark:text-slate-300 cursor-pointer"
                  >
                    <RotateCcw className="w-3 h-3" />
                    Restore original
                  </button>
                )}
              </div>
            </div>

            {mode === 'edit' ? (
              <textarea
                value={activeFile.content}
                onChange={(e) => updateWorkspaceFile(activeFile.path, e.target.value)}
                spellCheck={false}
                className="flex-1 w-full resize-none bg-slate-950 p-4 font-mono text-xs leading-6 text-slate-100 focus:outline-none"
              />
            ) : (
              <div className="flex-1 overflow-auto bg-slate-950 p-3 font-mono text-xs leading-6">
                {diffLines.map((line, idx) => (
                  <div
                    key={idx}
                    className={`px-2 whitespace-pre ${
                      line.type === 'add'
                        ? 'bg-emerald-950/60 text-emerald-300'
                        : line.type === 'remove'
                          ? 'bg-red-950/60 text-red-300'
                          : 'text-slate-400'
                    }`}
                  >
                    {line.type === 'add' ? '+ ' : line.type === 'remove' ? '- ' : '  '}
                    {line.text}
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};
