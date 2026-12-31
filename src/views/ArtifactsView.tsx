import React, { useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Activity,
  Check,
  Code2,
  Copy,
  Download,
  Eye,
  FileText,
  Layers,
  MessageSquare,
  Search,
  Table2,
  X,
} from 'lucide-react';
import { useWorkspace } from '../lib/workspaceContext';
import { extractArtifacts, type ArtifactCategory, type ArtifactItem } from '../lib/artifacts';
import { FormatPreviewCard } from '../components/FormatPreviewCard';
import { downloadTextFile, formatRelativeTime } from '../lib/utils';

const CATEGORY_FILTERS: Array<{ id: 'all' | ArtifactCategory; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'preview', label: 'Previews' },
  { id: 'document', label: 'Docs' },
  { id: 'data', label: 'Data' },
  { id: 'code', label: 'Code' },
  { id: 'tool', label: 'Tools' },
];

function categoryIcon(cat: ArtifactCategory) {
  switch (cat) {
    case 'preview':
      return Eye;
    case 'document':
      return FileText;
    case 'data':
      return Table2;
    case 'code':
      return Code2;
    case 'tool':
      return Activity;
  }
}

export const ArtifactsView: React.FC<{ onBackToChat: () => void }> = ({ onBackToChat }) => {
  const {
    conversations,
    crawlResult,
    domainDiagnostics,
    repoMetadata,
    setActiveConversationId,
  } = useWorkspace();

  const [category, setCategory] = useState<'all' | ArtifactCategory>('all');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<ArtifactItem | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const allArtifacts = useMemo(
    () =>
      extractArtifacts({
        conversations,
        crawlResult,
        domainDiagnostics,
        repoMetadata,
      }),
    [conversations, crawlResult, domainDiagnostics, repoMetadata],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allArtifacts.filter((item) => {
      if (category !== 'all' && item.category !== category) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.format.toLowerCase().includes(q) ||
        item.summary.toLowerCase().includes(q) ||
        (item.conversationTitle || '').toLowerCase().includes(q)
      );
    });
  }, [allArtifacts, category, search]);

  const handleCopy = (item: ArtifactItem) => {
    navigator.clipboard.writeText(item.content).catch(() => {});
    setCopiedId(item.id);
    setTimeout(() => setCopiedId(null), 1800);
  };

  const handleDownload = (item: ArtifactItem) => {
    const slug = item.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 48) || 'artifact';
    downloadTextFile(`${slug}.${item.extension}`, item.content, 'text/plain;charset=utf-8');
  };

  const openInChat = (item: ArtifactItem) => {
    if (item.conversationId) {
      setActiveConversationId(item.conversationId);
    }
    onBackToChat();
  };

  return (
    <div className="mx-auto max-w-5xl w-full space-y-6 pb-10">
      {/* Clean filter & search toolbar (Back + page title now live in global header) */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center justify-between sm:justify-start gap-1 p-1 rounded-full bg-muted/65 border border-border/60 overflow-x-auto hide-scrollbar">
          {CATEGORY_FILTERS.map((f) => {
            const active = category === f.id;
            return (
              <button
                key={f.id}
                type="button"
                onClick={() => setCategory(f.id)}
                className={`h-8 flex-1 sm:flex-initial px-3 sm:px-3.5 rounded-full text-[12px] sm:text-[12.5px] font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                  active
                    ? 'bg-background text-foreground shadow-sm border border-border/70 animate-tab-pop'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {f.label}
              </button>
            );
          })}
        </div>

        <div className="relative w-full sm:w-64 shrink-0">
          <Search className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search artifacts"
            aria-label="Search artifacts"
            className="w-full h-10 rounded-full border border-border bg-card pl-9 pr-9 text-[13px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-ring/50 transition-colors"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch('')}
              aria-label="Clear search"
              className="absolute right-2 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent cursor-pointer animate-fade-in"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Grid or clean empty state */}
      {filtered.length === 0 ? (
        <div className="rounded-[28px] border border-border/80 bg-card px-6 py-20 text-center space-y-5 animate-card-enter">
          <div className="w-14 h-14 mx-auto rounded-full border border-border/80 bg-muted/60 flex items-center justify-center">
            <Layers className="w-6 h-6 text-muted-foreground/65" />
          </div>
          <div className="space-y-1.5">
            <p className="font-display text-[17px] font-semibold text-foreground">
              {allArtifacts.length === 0 ? 'No artifacts yet' : 'No matches found'}
            </p>
            <p className="text-[13.5px] text-muted-foreground max-w-sm mx-auto">
              {allArtifacts.length === 0
                ? 'Generated documents, previews, tables, and code appear here.'
                : 'Try another filter or search term.'}
            </p>
          </div>
          {allArtifacts.length === 0 ? (
            <button
              type="button"
              onClick={onBackToChat}
              className="inline-flex h-10 items-center gap-2 rounded-full bg-foreground text-background px-5 text-[13px] font-medium hover:opacity-90 transition-opacity cursor-pointer"
            >
              <MessageSquare className="w-4 h-4" />
              <span>Start chat</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                setCategory('all');
                setSearch('');
              }}
              className="inline-flex h-10 items-center gap-2 rounded-full border border-border bg-background px-5 text-[13px] font-medium text-foreground hover:bg-accent transition-colors cursor-pointer"
            >
              <span>Reset filters</span>
            </button>
          )}
        </div>
      ) : (
        <div
          key={`${category}-${search}`}
          className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4"
        >
          {filtered.map((item, idx) => {
            const Icon = categoryIcon(item.category);
            return (
              <div
                key={item.id}
                style={{ animationDelay: `${Math.min(idx * 40, 320)}ms` }}
                className="group flex flex-col justify-between rounded-[24px] border border-border/80 bg-card hover:border-foreground/25 hover:-translate-y-0.5 transition-all overflow-hidden animate-card-enter"
              >
                <button
                  type="button"
                  onClick={() => setSelected(item)}
                  className="text-left p-5 space-y-2.5 flex-1 cursor-pointer active:scale-[0.985]"
                >
                  <div className="flex items-center justify-between gap-2 text-[12px] text-muted-foreground">
                    <span className="inline-flex items-center gap-2 font-mono">
                      <span className="w-7 h-7 rounded-full bg-muted flex items-center justify-center shrink-0">
                        <Icon className="w-3.5 h-3.5 text-foreground/80" />
                      </span>
                      <span>{item.format}</span>
                    </span>
                    <span className="tabular-nums">{formatRelativeTime(item.createdAt)}</span>
                  </div>
                  <div className="pt-0.5">
                    <div className="font-display text-[15px] font-semibold text-foreground line-clamp-2 leading-snug">
                      {item.title}
                    </div>
                    <p className="mt-1 text-[12.5px] text-muted-foreground line-clamp-1">
                      {item.summary}
                    </p>
                  </div>
                </button>

                <div className="flex items-center justify-between gap-2 border-t border-border/70 px-4 py-2.5">
                  {item.conversationId ? (
                    <button
                      type="button"
                      onClick={() => openInChat(item)}
                      className="text-[12px] text-muted-foreground hover:text-foreground truncate cursor-pointer rounded-full px-2.5 py-1 -ml-1 hover:bg-accent transition-colors"
                      title={item.conversationTitle}
                    >
                      {item.conversationTitle || 'Open chat'}
                    </button>
                  ) : (
                    <span className="text-[12px] text-muted-foreground truncate px-1">Tool run</span>
                  )}

                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleCopy(item)}
                      aria-label={`Copy ${item.title}`}
                      className="w-8 h-8 rounded-full flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
                    >
                      {copiedId === item.id ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDownload(item)}
                      aria-label={`Download ${item.title}`}
                      className="w-8 h-8 rounded-full flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
                    >
                      <Download className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Preview Modal */}
      {selected && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-sm p-4 animate-fade-in"
          onClick={() => setSelected(null)}
        >
          <div
            className="w-full max-w-4xl max-h-[88vh] flex flex-col rounded-[28px] border border-border bg-card shadow-2xl overflow-hidden animate-modal-in"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-border/80">
              <div className="min-w-0">
                <h2 className="font-display text-[15px] font-semibold text-foreground truncate">
                  {selected.title}
                </h2>
                <p className="text-[12px] text-muted-foreground truncate mt-0.5">
                  {selected.summary}
                  {selected.conversationTitle ? ` · ${selected.conversationTitle}` : ''}
                </p>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {selected.conversationId && (
                  <button
                    type="button"
                    onClick={() => {
                      const target = selected;
                      setSelected(null);
                      openInChat(target);
                    }}
                    className="inline-flex h-9 items-center gap-1.5 px-3.5 rounded-full border border-border text-[12.5px] font-medium text-foreground hover:bg-accent transition-colors cursor-pointer whitespace-nowrap"
                  >
                    <MessageSquare className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">Open in chat</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => handleCopy(selected)}
                  className="inline-flex h-9 items-center gap-1.5 px-3.5 rounded-full border border-border text-[12.5px] font-medium text-foreground hover:bg-accent transition-colors cursor-pointer whitespace-nowrap"
                >
                  {copiedId === selected.id ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedId === selected.id ? 'Copied' : 'Copy'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleDownload(selected)}
                  className="inline-flex h-9 items-center gap-1.5 px-4 rounded-full bg-foreground text-background text-[12.5px] font-medium hover:opacity-85 transition-opacity cursor-pointer whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Download</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSelected(null)}
                  aria-label="Close preview"
                  className="w-9 h-9 rounded-full flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-5 sm:p-6">
              {selected.category === 'document' ? (
                <div className="text-[14.5px] leading-[1.7] text-foreground space-y-2 max-w-[70ch]">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{selected.content}</ReactMarkdown>
                </div>
              ) : (
                <FormatPreviewCard
                  className={`language-${selected.category === 'tool' ? 'json' : selected.format}`}
                >
                  {selected.content}
                </FormatPreviewCard>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
