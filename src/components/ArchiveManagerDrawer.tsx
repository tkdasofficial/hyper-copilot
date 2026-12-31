import React, { useCallback, useEffect, useState } from 'react';
import {
  Check,
  Download,
  FileArchive,
  FileCode2,
  FilePlus2,
  FolderGit2,
  GitCompare,
  PencilLine,
  RotateCcw,
  Save,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type { ActiveZipMeta } from '../types';

interface ArchiveFileEntry {
  path: string;
  lines: number;
  bytes: number;
  language: string;
}

interface ArchiveSearchMatch {
  path: string;
  line: number;
  preview: string;
}

interface ArchiveDiffData {
  revision: number;
  totalChangedFiles: number;
  created: Array<{ path: string; lines: number }>;
  modified: Array<{ path: string; linesAdded: number; linesRemoved: number; diffPreview: string }>;
  deleted: Array<{ path: string; lines: number }>;
}

interface ArchiveManagerDrawerProps {
  open: boolean;
  archive: ActiveZipMeta;
  onClose: () => void;
  onArchiveUpdated: (meta: ActiveZipMeta) => void;
  onAskAboutFile: (prompt: string) => void;
  onNotice: (text: string) => void;
}

function toMeta(d: Record<string, unknown>): ActiveZipMeta {
  return {
    archiveId: String(d.archiveId || ''),
    name: String(d.name || 'archive.zip'),
    extractedCount: Number(d.extractedCount || 0),
    binaryCount: Number(d.binaryCount || 0),
    revision: Number(d.revision || 1),
    changeCount: Number(d.changeCount || 0),
    canUndo: Boolean(d.canUndo),
    framework: String(d.framework || 'Archive'),
    isCodebase: Boolean(d.isCodebase),
    healthScore: Number(d.healthScore ?? 100),
    issueCount: Array.isArray(d.topIssues) ? d.topIssues.length : 0,
    excludedSecretsCount: Array.isArray(d.excludedSecrets) ? d.excludedSecrets.length : 0,
  };
}

export const ArchiveManagerDrawer: React.FC<ArchiveManagerDrawerProps> = ({
  open,
  archive,
  onClose,
  onArchiveUpdated,
  onAskAboutFile,
  onNotice,
}) => {
  const [tab, setTab] = useState<'files' | 'search' | 'diff'>('files');
  const [files, setFiles] = useState<ArchiveFileEntry[]>([]);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [editorText, setEditorText] = useState('');
  const [originalText, setOriginalText] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [fileFilter, setFileFilter] = useState('');

  const [newFilePath, setNewFilePath] = useState('');
  const [creatingFile, setCreatingFile] = useState(false);
  const [renamingTo, setRenamingTo] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<ArchiveSearchMatch[]>([]);
  const [searchTotal, setSearchTotal] = useState(0);
  const [searching, setSearching] = useState(false);

  const [diffData, setDiffData] = useState<ArchiveDiffData | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadSummary = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/zip/${encodeURIComponent(archive.archiveId)}/files`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not load archive.');
      setFiles(Array.isArray(data.fileList) ? data.fileList : []);
      onArchiveUpdated(toMeta(data));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Archive unavailable.');
    } finally {
      setLoading(false);
    }
  }, [archive.archiveId, onArchiveUpdated]);

  const loadFile = useCallback(
    async (filePath: string) => {
      setErrorMsg(null);
      try {
        const res = await fetch(
          `/api/zip/${encodeURIComponent(archive.archiveId)}/file?path=${encodeURIComponent(filePath)}`,
        );
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not read file.');
        setSelectedPath(data.path);
        setEditorText(String(data.content ?? ''));
        setOriginalText(String(data.content ?? ''));
        setRenamingTo(null);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Could not open file.');
      }
    },
    [archive.archiveId],
  );

  const loadDiff = useCallback(async () => {
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/zip/${encodeURIComponent(archive.archiveId)}/diff`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not load diff.');
      setDiffData(data);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Diff unavailable.');
    }
  }, [archive.archiveId]);

  useEffect(() => {
    if (!open) return;
    void loadSummary();
  }, [open, loadSummary]);

  useEffect(() => {
    if (open && tab === 'diff') {
      void loadDiff();
    }
  }, [open, tab, loadDiff]);

  if (!open) return null;

  const isDirty = selectedPath !== null && editorText !== originalText;
  const filteredFiles = fileFilter.trim()
    ? files.filter((f) => f.path.toLowerCase().includes(fileFilter.trim().toLowerCase()))
    : files;

  const handleSave = async () => {
    if (!selectedPath) return;
    setSaving(true);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/zip/${encodeURIComponent(archive.archiveId)}/file`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: selectedPath, content: editorText, summary: `Edited ${selectedPath}` }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Failed to save file.');
      setOriginalText(editorText);
      setFiles(Array.isArray(data.summary?.fileList) ? data.summary.fileList : files);
      if (data.summary) onArchiveUpdated(toMeta(data.summary));
      onNotice(`Saved ${selectedPath}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Save failed.');
    } finally {
      setSaving(false);
    }
  };

  const handleCreateFile = async () => {
    const clean = newFilePath.trim();
    if (!clean) return;
    setSaving(true);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/zip/${encodeURIComponent(archive.archiveId)}/file`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: clean, content: '', summary: `Created ${clean}` }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Failed to create file.');
      setNewFilePath('');
      setCreatingFile(false);
      setFiles(Array.isArray(data.summary?.fileList) ? data.summary.fileList : files);
      if (data.summary) onArchiveUpdated(toMeta(data.summary));
      await loadFile(data.file.path);
      onNotice(`Created ${data.file.path}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Create failed.');
    } finally {
      setSaving(false);
    }
  };

  const handleRename = async () => {
    if (!selectedPath || !renamingTo || renamingTo.trim() === selectedPath) {
      setRenamingTo(null);
      return;
    }
    setSaving(true);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/zip/${encodeURIComponent(archive.archiveId)}/rename`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: selectedPath, to: renamingTo.trim() }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Rename failed.');
      setSelectedPath(data.change.path);
      setRenamingTo(null);
      setFiles(Array.isArray(data.summary?.fileList) ? data.summary.fileList : files);
      if (data.summary) onArchiveUpdated(toMeta(data.summary));
      onNotice(data.change.summary);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Rename failed.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (targetPath: string) => {
    setSaving(true);
    setErrorMsg(null);
    try {
      const res = await fetch(
        `/api/zip/${encodeURIComponent(archive.archiveId)}/file?path=${encodeURIComponent(targetPath)}`,
        { method: 'DELETE' },
      );
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Delete failed.');
      if (selectedPath === targetPath) {
        setSelectedPath(null);
        setEditorText('');
        setOriginalText('');
      }
      setFiles(Array.isArray(data.summary?.fileList) ? data.summary.fileList : files);
      if (data.summary) onArchiveUpdated(toMeta(data.summary));
      onNotice(`Deleted ${targetPath}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Delete failed.');
    } finally {
      setSaving(false);
    }
  };

  const handleUndo = async () => {
    setSaving(true);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/zip/${encodeURIComponent(archive.archiveId)}/undo`, {
        method: 'POST',
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Nothing to undo.');
      setFiles(Array.isArray(data.summary?.fileList) ? data.summary.fileList : files);
      if (data.summary) onArchiveUpdated(toMeta(data.summary));
      if (selectedPath) {
        const stillExists = data.summary?.fileList?.some((f: ArchiveFileEntry) => f.path === selectedPath);
        if (stillExists) await loadFile(selectedPath);
        else setSelectedPath(null);
      }
      if (tab === 'diff') await loadDiff();
      onNotice('Reverted last archive change.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Undo failed.');
    } finally {
      setSaving(false);
    }
  };

  const handleSearch = async () => {
    if (!searchQuery.trim()) return;
    setSearching(true);
    setErrorMsg(null);
    try {
      const res = await fetch(
        `/api/zip/${encodeURIComponent(archive.archiveId)}/search?q=${encodeURIComponent(searchQuery.trim())}`,
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Search failed.');
      setSearchResults(Array.isArray(data.matches) ? data.matches : []);
      setSearchTotal(Number(data.totalMatches || 0));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Search failed.');
    } finally {
      setSearching(false);
    }
  };

  const exportZipUrl = `/api/zip/${encodeURIComponent(archive.archiveId)}/export?manifest=1`;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 backdrop-blur-sm p-3 sm:p-5 animate-fade-in">
      <div className="w-full max-w-5xl max-h-[88dvh] flex flex-col rounded-[28px] border border-border bg-card shadow-2xl overflow-hidden animate-card-enter">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5 border-b border-border bg-background/80">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-full bg-accent flex items-center justify-center shrink-0">
              <FileArchive className="w-4 h-4 text-foreground" />
            </div>
            <div className="min-w-0">
              <div className="text-[14px] font-semibold text-foreground truncate">
                {archive.name}
                <span className="ml-2 text-[11px] font-mono text-muted-foreground">
                  v{archive.revision ?? 1}
                </span>
              </div>
              <div className="text-[11px] text-muted-foreground truncate">
                {archive.extractedCount} files
                {archive.binaryCount ? ` · ${archive.binaryCount} assets preserved` : ''}
                {` · ${archive.framework} · Health ${archive.healthScore}/100`}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            {archive.canUndo && (
              <button
                type="button"
                onClick={handleUndo}
                disabled={saving}
                className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground hover:bg-accent transition-colors cursor-pointer disabled:opacity-50"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Undo</span>
              </button>
            )}
            <a
              href={exportZipUrl}
              download
              className="inline-flex items-center gap-1.5 rounded-full bg-foreground text-background px-3.5 py-1.5 text-xs font-medium hover:opacity-85 transition-opacity"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Repack ZIP</span>
            </a>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close archive manager"
              className="w-8 h-8 rounded-full flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Tabs */}
        <div className="flex items-center justify-between gap-2 px-5 py-2 border-b border-border/80 bg-muted/30">
          <div className="flex items-center gap-1">
            {(
              [
                { id: 'files', label: 'Files', icon: FolderGit2 },
                { id: 'search', label: 'Search', icon: Search },
                { id: 'diff', label: `Changes${archive.changeCount ? ` (${archive.changeCount})` : ''}`, icon: GitCompare },
              ] as const
            ).map((t) => {
              const Icon = t.icon;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setTab(t.id)}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium transition-colors cursor-pointer ${
                    tab === t.id
                      ? 'bg-foreground text-background'
                      : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{t.label}</span>
                </button>
              );
            })}
          </div>
          {errorMsg && <span className="text-xs text-destructive truncate max-w-[320px]">{errorMsg}</span>}
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 flex overflow-hidden">
          {tab === 'files' && (
            <div className="flex flex-1 min-h-0 flex-col sm:flex-row">
              {/* File List */}
              <div className="w-full sm:w-64 shrink-0 border-b sm:border-b-0 sm:border-r border-border flex flex-col max-h-[210px] sm:max-h-none bg-background/40">
                <div className="p-2.5 space-y-2 border-b border-border/70">
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      value={fileFilter}
                      onChange={(e) => setFileFilter(e.target.value)}
                      placeholder="Filter files…"
                      className="flex-1 min-w-0 rounded-full border border-border bg-background px-3 py-1.5 text-xs text-foreground outline-none focus:border-foreground/40"
                    />
                    <button
                      type="button"
                      onClick={() => setCreatingFile((v) => !v)}
                      title="Create new file"
                      aria-label="Create new file"
                      className="w-8 h-8 rounded-full border border-border flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer shrink-0"
                    >
                      <FilePlus2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  {creatingFile && (
                    <div className="flex items-center gap-1">
                      <input
                        type="text"
                        value={newFilePath}
                        onChange={(e) => setNewFilePath(e.target.value)}
                        onKeyDown={(e) => e.key === 'Enter' && void handleCreateFile()}
                        placeholder="src/newFile.ts"
                        className="flex-1 min-w-0 rounded-full border border-border bg-background px-3 py-1 text-xs outline-none focus:border-foreground/40"
                      />
                      <button
                        type="button"
                        onClick={handleCreateFile}
                        disabled={saving}
                        className="w-7 h-7 rounded-full bg-foreground text-background flex items-center justify-center cursor-pointer shrink-0"
                      >
                        <Check className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </div>
                <div className="flex-1 overflow-y-auto p-1.5 space-y-0.5">
                  {loading && (
                    <div className="px-3 py-4 text-xs text-muted-foreground text-center">Loading…</div>
                  )}
                  {!loading && filteredFiles.length === 0 && (
                    <div className="px-3 py-4 text-xs text-muted-foreground text-center">No matching files.</div>
                  )}
                  {filteredFiles.map((f) => (
                    <button
                      key={f.path}
                      type="button"
                      onClick={() => void loadFile(f.path)}
                      className={`w-full text-left flex items-center gap-2 px-3 py-1.5 rounded-full text-xs transition-colors cursor-pointer ${
                        selectedPath === f.path
                          ? 'bg-accent text-foreground font-medium'
                          : 'text-muted-foreground hover:text-foreground hover:bg-accent/60'
                      }`}
                    >
                      <FileCode2 className="w-3.5 h-3.5 shrink-0 opacity-75" />
                      <span className="truncate flex-1">{f.path}</span>
                      <span className="text-[10px] font-mono opacity-60 shrink-0">{f.lines}</span>
                    </button>
                  ))}
                </div>
              </div>

              {/* Editor / Viewer */}
              <div className="flex-1 min-w-0 min-h-0 flex flex-col">
                {!selectedPath ? (
                  <div className="flex-1 flex flex-col items-center justify-center text-center p-6 text-muted-foreground">
                    <FileCode2 className="w-8 h-8 mb-2 opacity-40" />
                    <p className="text-sm font-medium text-foreground/80">Select a file to inspect, edit, or download</p>
                    <p className="text-xs mt-1 max-w-sm">
                      You can also ask Hyper Copilot in chat to read, edit, fix bugs, rename, delete, or repack this entire ZIP.
                    </p>
                  </div>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b border-border/80 bg-muted/20">
                      {renamingTo !== null ? (
                        <div className="flex items-center gap-1.5 flex-1 min-w-0">
                          <input
                            type="text"
                            value={renamingTo}
                            onChange={(e) => setRenamingTo(e.target.value)}
                            onKeyDown={(e) => e.key === 'Enter' && void handleRename()}
                            className="flex-1 min-w-0 rounded-full border border-border bg-background px-3 py-1 text-xs font-mono outline-none"
                          />
                          <button
                            type="button"
                            onClick={handleRename}
                            className="rounded-full bg-foreground text-background px-2.5 py-1 text-[11px] font-medium cursor-pointer"
                          >
                            Apply
                          </button>
                          <button
                            type="button"
                            onClick={() => setRenamingTo(null)}
                            className="rounded-full border border-border px-2.5 py-1 text-[11px] cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <span className="text-xs font-mono text-foreground truncate min-w-0">
                          {selectedPath}
                          {isDirty && <span className="ml-2 text-amber-500">• modified</span>}
                        </span>
                      )}

                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => {
                            onClose();
                            onAskAboutFile(`Inspect and explain ${selectedPath} in detail, including any bugs or improvements.`);
                          }}
                          className="rounded-full border border-border px-2.5 py-1 text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
                        >
                          Ask AI
                        </button>
                        <button
                          type="button"
                          onClick={() => setRenamingTo(selectedPath)}
                          title="Rename file"
                          aria-label="Rename file"
                          className="w-7 h-7 rounded-full border border-border flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent cursor-pointer"
                        >
                          <PencilLine className="w-3 h-3" />
                        </button>
                        <a
                          href={`/api/zip/${encodeURIComponent(archive.archiveId)}/file/download?path=${encodeURIComponent(selectedPath)}`}
                          download
                          title="Download this file"
                          aria-label="Download this file"
                          className="w-7 h-7 rounded-full border border-border flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent"
                        >
                          <Download className="w-3 h-3" />
                        </a>
                        <button
                          type="button"
                          onClick={() => void handleDelete(selectedPath)}
                          disabled={saving}
                          title="Delete file"
                          aria-label="Delete file"
                          className="w-7 h-7 rounded-full border border-border flex items-center justify-center text-muted-foreground hover:text-destructive hover:border-destructive/50 cursor-pointer disabled:opacity-40"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={handleSave}
                          disabled={!isDirty || saving}
                          className="inline-flex items-center gap-1 rounded-full bg-foreground text-background px-3 py-1 text-[11px] font-medium hover:opacity-85 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          <Save className="w-3 h-3" />
                          <span>Save</span>
                        </button>
                      </div>
                    </div>

                    <textarea
                      value={editorText}
                      onChange={(e) => setEditorText(e.target.value)}
                      spellCheck={false}
                      className="flex-1 w-full min-h-[260px] resize-none bg-background text-foreground font-mono text-[12.5px] leading-relaxed p-4 outline-none"
                    />
                  </>
                )}
              </div>
            </div>
          )}

          {tab === 'search' && (
            <div className="flex-1 flex flex-col min-h-0 p-4 gap-3 overflow-hidden">
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && void handleSearch()}
                  placeholder="Search across all extracted files…"
                  className="flex-1 rounded-full border border-border bg-background px-4 py-2 text-xs text-foreground outline-none focus:border-foreground/40"
                />
                <button
                  type="button"
                  onClick={handleSearch}
                  disabled={searching || !searchQuery.trim()}
                  className="rounded-full bg-foreground text-background px-4 py-2 text-xs font-medium hover:opacity-85 cursor-pointer disabled:opacity-40"
                >
                  {searching ? 'Searching…' : 'Search'}
                </button>
              </div>
              <div className="text-[11px] text-muted-foreground">
                {searchTotal > 0 ? `${searchTotal} match(es) found` : 'Enter a keyword, symbol, or string to search.'}
              </div>
              <div className="flex-1 overflow-y-auto space-y-1.5">
                {searchResults.map((m, idx) => (
                  <button
                    key={`${m.path}-${m.line}-${idx}`}
                    type="button"
                    onClick={() => {
                      setTab('files');
                      void loadFile(m.path);
                    }}
                    className="w-full text-left rounded-[16px] border border-border bg-background/60 hover:bg-accent px-3.5 py-2 transition-colors cursor-pointer"
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="font-mono font-medium text-foreground truncate">{m.path}</span>
                      <span className="font-mono text-muted-foreground shrink-0">:{m.line}</span>
                    </div>
                    <div className="font-mono text-[11.5px] text-muted-foreground truncate mt-0.5">{m.preview}</div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {tab === 'diff' && (
            <div className="flex-1 overflow-y-auto p-4 space-y-3">
              {!diffData || diffData.totalChangedFiles === 0 ? (
                <div className="py-10 text-center text-xs text-muted-foreground">
                  No changes yet compared to the original uploaded ZIP.
                </div>
              ) : (
                <>
                  <div className="text-xs text-muted-foreground">
                    Revision <span className="font-mono text-foreground">v{diffData.revision}</span> · {diffData.totalChangedFiles} changed file(s)
                  </div>
                  {diffData.created.map((c) => (
                    <div key={`c-${c.path}`} className="rounded-[18px] border border-emerald-500/30 bg-emerald-500/5 px-4 py-2.5 flex items-center justify-between text-xs">
                      <span className="font-mono text-foreground">Created: {c.path}</span>
                      <span className="font-mono text-emerald-600 dark:text-emerald-400">+{c.lines}</span>
                    </div>
                  ))}
                  {diffData.deleted.map((d) => (
                    <div key={`d-${d.path}`} className="rounded-[18px] border border-destructive/30 bg-destructive/5 px-4 py-2.5 flex items-center justify-between text-xs">
                      <span className="font-mono text-foreground">Deleted: {d.path}</span>
                      <span className="font-mono text-destructive">-{d.lines}</span>
                    </div>
                  ))}
                  {diffData.modified.map((m) => (
                    <div key={`m-${m.path}`} className="rounded-[18px] border border-border bg-background overflow-hidden">
                      <div className="flex items-center justify-between px-4 py-2 border-b border-border bg-muted/30 text-xs">
                        <span className="font-mono text-foreground">{m.path}</span>
                        <span className="font-mono text-muted-foreground">
                          <span className="text-emerald-600 dark:text-emerald-400">+{m.linesAdded}</span>
                          {' / '}
                          <span className="text-destructive">-{m.linesRemoved}</span>
                        </span>
                      </div>
                      <pre className="p-3 text-[11.5px] font-mono overflow-x-auto text-foreground/90 whitespace-pre">
                        {m.diffPreview}
                      </pre>
                    </div>
                  ))}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
