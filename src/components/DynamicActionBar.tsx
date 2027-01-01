import React, { useState } from 'react';
import {
  Check,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  Monitor,
  RefreshCw,
  Smartphone,
  X,
} from 'lucide-react';
import type { DynamicResponseAction } from '../types';

interface DynamicActionBarProps {
  actions: DynamicResponseAction[];
  projectId?: string;
  onNotice?: (text: string) => void;
}

const SAFE_DOWNLOAD_PREFIXES = ['/api/zip/', '/api/workspace/', '/api/build/', '/api/terminal/python-bridge'];

function isSafeDownloadUrl(url?: string): boolean {
  if (!url) return false;
  return SAFE_DOWNLOAD_PREFIXES.some((p) => url.startsWith(p));
}

function isSafePreviewUrl(url?: string): boolean {
  if (!url) return false;
  return url.startsWith('/api/preview/') && !url.includes('..');
}

export const DynamicActionBar: React.FC<DynamicActionBarProps> = ({
  actions,
  projectId = 'default',
  onNotice,
}) => {
  const [viewerAction, setViewerAction] = useState<DynamicResponseAction | null>(null);
  const [viewerContent, setViewerContent] = useState<string>('');
  const [viewerLoading, setViewerLoading] = useState(false);
  const [viewerError, setViewerError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const [previewAction, setPreviewAction] = useState<DynamicResponseAction | null>(null);
  const [previewViewport, setPreviewViewport] = useState<'desktop' | 'mobile'>('desktop');
  const [previewKey, setPreviewKey] = useState(0);

  if (!actions || actions.length === 0) return null;

  const renderableActions = actions.filter((action) => {
    if (action.kind === 'download') return isSafeDownloadUrl(action.url);
    if (action.kind === 'open_preview') return isSafePreviewUrl(action.url);
    if (action.kind === 'view_code') return Boolean(action.contentPreview || action.path);
    return false;
  });

  if (renderableActions.length === 0) return null;

  const openCodeViewer = async (action: DynamicResponseAction) => {
    setViewerAction(action);
    setViewerError(null);
    if (action.contentPreview) {
      setViewerContent(action.contentPreview);
      return;
    }
    if (!action.path) {
      setViewerContent('');
      setViewerError('No file path attached to this action.');
      return;
    }
    setViewerLoading(true);
    try {
      const endpoint = action.archiveId
        ? `/api/zip/${encodeURIComponent(action.archiveId)}/file?path=${encodeURIComponent(action.path)}`
        : `/api/workspace/file?projectId=${encodeURIComponent(projectId)}&path=${encodeURIComponent(action.path)}`;
      const res = await fetch(endpoint);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not load file contents.');
      setViewerContent(String(data.content ?? ''));
    } catch (err) {
      setViewerError(err instanceof Error ? err.message : 'File unavailable.');
    } finally {
      setViewerLoading(false);
    }
  };

  return (
    <>
      <div className="flex flex-wrap items-center gap-1.5 pt-1">
        {renderableActions.map((action) => {
          const isPrimary = action.variant === 'primary';
          const cls = isPrimary
            ? 'inline-flex items-center gap-1.5 rounded-full bg-foreground text-background px-3.5 py-1.5 text-xs font-medium hover:opacity-85 transition-opacity cursor-pointer'
            : 'inline-flex items-center gap-1.5 rounded-full border border-border bg-card text-foreground px-3 py-1.5 text-xs font-medium hover:bg-accent transition-colors cursor-pointer max-w-[260px]';

          if (action.kind === 'download' && action.url) {
            return (
              <a
                key={action.id}
                href={action.url}
                download={action.filename || true}
                className={cls}
              >
                <Download className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{action.label}</span>
              </a>
            );
          }

          if (action.kind === 'open_preview' && action.url) {
            return (
              <button
                key={action.id}
                type="button"
                onClick={() => {
                  setPreviewViewport('desktop');
                  setPreviewKey((k) => k + 1);
                  setPreviewAction(action);
                }}
                className={cls}
              >
                <Eye className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{action.label}</span>
              </button>
            );
          }

          if (action.kind === 'view_code') {
            return (
              <button
                key={action.id}
                type="button"
                onClick={() => void openCodeViewer(action)}
                className={cls}
              >
                <Code2 className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{action.label}</span>
              </button>
            );
          }

          return null;
        })}
      </div>

      {/* Read-only Code Viewer modal */}
      {viewerAction && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/55 backdrop-blur-sm p-3 sm:p-6 animate-fade-in"
          onClick={() => setViewerAction(null)}
        >
          <div
            className="w-full max-w-3xl max-h-[82vh] flex flex-col rounded-[24px] border border-border bg-card text-foreground shadow-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-border/80">
              <div className="flex items-center gap-2 min-w-0">
                <Code2 className="w-4 h-4 text-muted-foreground shrink-0" />
                <span className="font-mono text-xs font-medium truncate">
                  {viewerAction.path || viewerAction.label}
                </span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard.writeText(viewerContent).catch(() => {});
                    setCopied(true);
                    onNotice?.('Code copied.');
                    window.setTimeout(() => setCopied(false), 1600);
                  }}
                  disabled={!viewerContent}
                  className="inline-flex items-center gap-1 rounded-full border border-border bg-background px-2.5 py-1 text-[11px] font-medium hover:bg-accent disabled:opacity-40 cursor-pointer"
                >
                  {copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                  <span>{copied ? 'Copied' : 'Copy'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setViewerAction(null)}
                  aria-label="Close code viewer"
                  className="w-8 h-8 rounded-full border border-border flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-auto p-4 bg-background/70">
              {viewerLoading ? (
                <p className="text-xs text-muted-foreground py-6 text-center">Loading file from server…</p>
              ) : viewerError ? (
                <p className="text-xs text-destructive py-6 text-center">{viewerError}</p>
              ) : (
                <pre className="font-mono text-[12px] leading-[1.6] text-foreground whitespace-pre overflow-x-auto">
                  {viewerContent}
                </pre>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Read-only Sandboxed Live Preview modal */}
      {previewAction && previewAction.url && isSafePreviewUrl(previewAction.url) && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 backdrop-blur-sm p-3 sm:p-6 animate-fade-in"
          onClick={() => setPreviewAction(null)}
        >
          <div
            className="w-full max-w-5xl h-[85vh] flex flex-col rounded-[24px] border border-border bg-card text-foreground shadow-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2 px-4 sm:px-5 py-3 border-b border-border/80">
              <div className="flex items-center gap-2 min-w-0">
                <Eye className="w-4 h-4 text-muted-foreground shrink-0" />
                <span className="text-xs font-medium truncate">
                  {previewAction.label || 'Live Preview'}
                </span>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <div className="hidden sm:flex items-center rounded-full border border-border bg-background p-0.5">
                  <button
                    type="button"
                    onClick={() => setPreviewViewport('desktop')}
                    aria-label="Desktop preview"
                    title="Desktop width"
                    className={`h-7 px-2.5 rounded-full inline-flex items-center gap-1 text-[11px] font-medium transition-colors cursor-pointer ${
                      previewViewport === 'desktop'
                        ? 'bg-foreground text-background'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    <Monitor className="w-3 h-3" />
                    <span>Desktop</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setPreviewViewport('mobile')}
                    aria-label="Mobile preview"
                    title="Mobile width"
                    className={`h-7 px-2.5 rounded-full inline-flex items-center gap-1 text-[11px] font-medium transition-colors cursor-pointer ${
                      previewViewport === 'mobile'
                        ? 'bg-foreground text-background'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    <Smartphone className="w-3 h-3" />
                    <span>Mobile</span>
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => setPreviewKey((k) => k + 1)}
                  aria-label="Reload preview"
                  title="Reload preview"
                  className="w-8 h-8 rounded-full border border-border bg-background flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                </button>

                <a
                  href={previewAction.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label="Open preview in new tab"
                  title="Open in new tab"
                  className="w-8 h-8 rounded-full border border-border bg-background flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>

                <button
                  type="button"
                  onClick={() => setPreviewAction(null)}
                  aria-label="Close live preview"
                  className="w-8 h-8 rounded-full border border-border flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 bg-muted/40 flex items-center justify-center overflow-auto p-2 sm:p-4">
              <div
                className={`h-full bg-white rounded-[18px] border border-border shadow-sm overflow-hidden transition-all duration-200 ${
                  previewViewport === 'mobile' ? 'w-[390px] max-w-full' : 'w-full'
                }`}
              >
                <iframe
                  key={`${previewAction.url}-${previewKey}`}
                  src={previewAction.url}
                  title={previewAction.label || 'Static Build Preview'}
                  sandbox="allow-scripts allow-forms"
                  className="w-full h-full border-0 bg-white"
                />
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
