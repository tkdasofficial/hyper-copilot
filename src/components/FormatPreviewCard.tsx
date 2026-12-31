import React, { useMemo, useState } from 'react';
import { Check, Code2, Copy, Download, Eye, FileCode, Table2 } from 'lucide-react';
import {
  buildSafePreviewDocument,
  detectFenceFormat,
  inspectJson,
  parseDelimitedTable,
} from '../lib/responseClassifier';
import { downloadTextFile } from '../lib/utils';

type ViewMode = 'code' | 'preview' | 'table';

/**
 * Format-native fenced block renderer for Crawl Agent chat messages.
 * Automatically surfaces safe live previews for HTML/SVG, structured table/pretty
 * views for JSON & CSV/TSV, plus one-click Copy and Download actions.
 */
export const FormatPreviewCard: React.FC<{
  className?: string;
  children: React.ReactNode;
}> = ({ className, children }) => {
  const rawLang = className?.replace(/^language-/, '') || '';
  const rawCode = String(children).replace(/\n$/, '');

  const fence = useMemo(() => detectFenceFormat(rawLang, rawCode), [rawLang, rawCode]);
  const csvTable = useMemo(
    () => (fence.format === 'csv' ? parseDelimitedTable(rawCode, fence.lang === 'tsv' ? '\t' : undefined) : null),
    [fence.format, fence.lang, rawCode],
  );
  const jsonInfo = useMemo(
    () => (fence.format === 'json' ? inspectJson(rawCode) : null),
    [fence.format, rawCode],
  );

  // Pick the most natural default view per detected format:
  // CSV -> Table, SVG -> Visual Preview, HTML -> Code (with Preview toggle), JSON -> Code (with Table toggle if array of objects).
  const initialMode: ViewMode =
    fence.format === 'csv' && csvTable
      ? 'table'
      : fence.format === 'svg'
        ? 'preview'
        : 'code';

  const [mode, setMode] = useState<ViewMode>(initialMode);
  const [copied, setCopied] = useState(false);

  const canPreviewHtmlOrSvg = fence.format === 'html' || fence.format === 'svg';
  const canShowTable = Boolean(csvTable) || Boolean(jsonInfo?.isArrayOfObjects);

  const handleCopy = () => {
    const payload = fence.format === 'json' && jsonInfo?.valid ? jsonInfo.formatted : rawCode;
    navigator.clipboard.writeText(payload).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const handleDownload = () => {
    const filename = `crawl-agent-output.${fence.extension}`;
    const payload = fence.format === 'json' && jsonInfo?.valid ? jsonInfo.formatted : rawCode;
    downloadTextFile(filename, payload, 'text/plain;charset=utf-8');
  };

  const displayLabel =
    fence.format === 'svg'
      ? 'SVG'
      : fence.format === 'html'
        ? 'HTML'
        : fence.format === 'json'
          ? 'JSON'
          : fence.format === 'csv'
            ? fence.lang.toUpperCase()
            : fence.format === 'xml'
              ? 'XML'
              : fence.lang === 'code'
                ? 'CODE'
                : fence.lang.toUpperCase();

  const tableHeaders = csvTable?.headers || jsonInfo?.tableHeaders || [];
  const tableRows = csvTable?.rows || jsonInfo?.tableRows || [];

  return (
    <div className="my-3 rounded-xl border border-border bg-card overflow-hidden">
      {/* Compact toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 bg-muted/60 border-b border-border">
        <div className="flex items-center gap-2 min-w-0">
          <FileCode className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
          <span className="text-[11px] font-mono font-medium text-muted-foreground uppercase tracking-wider">
            {displayLabel}
          </span>
          {fence.format === 'json' && jsonInfo && (
            <span
              className={`text-[10px] font-medium ${
                jsonInfo.valid ? 'text-muted-foreground' : 'text-destructive'
              }`}
            >
              {jsonInfo.valid ? 'Valid JSON' : 'Invalid JSON'}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1">
          {(canPreviewHtmlOrSvg || canShowTable) && (
            <div className="inline-flex items-center rounded-lg border border-border bg-background p-0.5 mr-1">
              <button
                type="button"
                onClick={() => setMode('code')}
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                  mode === 'code'
                    ? 'bg-accent text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <Code2 className="w-3 h-3" />
                <span>Code</span>
              </button>
              {canPreviewHtmlOrSvg && (
                <button
                  type="button"
                  onClick={() => setMode('preview')}
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                    mode === 'preview'
                      ? 'bg-accent text-foreground'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <Eye className="w-3 h-3" />
                  <span>Preview</span>
                </button>
              )}
              {canShowTable && (
                <button
                  type="button"
                  onClick={() => setMode('table')}
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                    mode === 'table'
                      ? 'bg-accent text-foreground'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <Table2 className="w-3 h-3" />
                  <span>Table</span>
                </button>
              )}
            </div>
          )}

          <button
            type="button"
            onClick={handleCopy}
            title="Copy code"
            aria-label="Copy code"
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
          >
            {copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </button>
          <button
            type="button"
            onClick={handleDownload}
            title={`Download .${fence.extension}`}
            aria-label={`Download .${fence.extension}`}
            className="p-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Body based on active mode */}
      {mode === 'preview' && canPreviewHtmlOrSvg ? (
        <div className="bg-white">
          <iframe
            title={`${displayLabel} preview`}
            sandbox=""
            srcDoc={buildSafePreviewDocument(rawCode, fence.format as 'html' | 'svg')}
            className="w-full h-[280px] border-0 bg-white block"
          />
        </div>
      ) : mode === 'table' && tableHeaders.length > 0 ? (
        <div className="overflow-x-auto max-h-[360px]">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="bg-muted/40 border-b border-border">
                {tableHeaders.map((h) => (
                  <th
                    key={h}
                    className="px-3.5 py-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground whitespace-nowrap"
                  >
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border/60">
              {tableRows.map((row, rIdx) => (
                <tr key={rIdx} className="hover:bg-accent/30 transition-colors">
                  {tableHeaders.map((_, cIdx) => (
                    <td key={cIdx} className="px-3.5 py-2.5 text-foreground/90 leading-relaxed align-top">
                      {row[cIdx] ?? '—'}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <pre className="p-3.5 overflow-x-auto text-[13px] font-mono leading-relaxed text-foreground">
          <code>{fence.format === 'json' && jsonInfo?.valid ? jsonInfo.formatted : rawCode}</code>
        </pre>
      )}
    </div>
  );
};
