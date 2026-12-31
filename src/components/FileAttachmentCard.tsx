import React from 'react';
import {
  AlertCircle,
  File as FileIcon,
  FileArchive,
  FileCode2,
  FileImage,
  FileJson,
  FileSpreadsheet,
  FileText,
  Loader2,
  X,
} from 'lucide-react';

export type AttachmentStatus = 'uploading' | 'ready' | 'error';

interface FileIconSpec {
  Icon: React.ComponentType<{ className?: string }>;
  toneClass: string;
  label: string;
}

function getFileIconSpec(filename: string): FileIconSpec {
  const lower = filename.toLowerCase();
  const dot = lower.lastIndexOf('.');
  const ext = dot >= 0 ? lower.slice(dot + 1) : '';

  if (['zip', 'tar', 'gz', 'rar', '7z'].includes(ext)) {
    return {
      Icon: FileArchive,
      toneClass: 'bg-amber-500/12 text-amber-600 dark:text-amber-400',
      label: ext.toUpperCase() || 'ZIP',
    };
  }
  if (['json', 'jsonc', 'yaml', 'yml', 'toml', 'xml'].includes(ext)) {
    return {
      Icon: FileJson,
      toneClass: 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400',
      label: ext.toUpperCase(),
    };
  }
  if (['csv', 'tsv', 'xls', 'xlsx'].includes(ext)) {
    return {
      Icon: FileSpreadsheet,
      toneClass: 'bg-teal-500/12 text-teal-600 dark:text-teal-400',
      label: ext.toUpperCase(),
    };
  }
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif'].includes(ext)) {
    return {
      Icon: FileImage,
      toneClass: 'bg-purple-500/12 text-purple-600 dark:text-purple-400',
      label: ext.toUpperCase(),
    };
  }
  if (
    [
      'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'go', 'rs', 'java', 'kt',
      'c', 'cpp', 'cc', 'h', 'cs', 'php', 'rb', 'sh', 'bash', 'sql', 'html',
      'htm', 'css', 'scss', 'vue', 'svelte', 'graphql', 'swift', 'dart',
    ].includes(ext)
  ) {
    return {
      Icon: FileCode2,
      toneClass: 'bg-sky-500/12 text-sky-600 dark:text-sky-400',
      label: ext.toUpperCase(),
    };
  }
  if (['md', 'mdx', 'txt', 'pdf', 'doc', 'docx', 'log', 'rst'].includes(ext)) {
    return {
      Icon: FileText,
      toneClass: 'bg-zinc-500/12 text-zinc-700 dark:text-zinc-300',
      label: ext.toUpperCase(),
    };
  }
  return {
    Icon: FileIcon,
    toneClass: 'bg-muted text-muted-foreground',
    label: ext ? ext.toUpperCase().slice(0, 6) : 'FILE',
  };
}

export const FileAttachmentCard: React.FC<{
  name: string;
  subtitle?: string;
  status?: AttachmentStatus;
  onRemove?: () => void;
  compact?: boolean;
}> = ({ name, subtitle, status = 'ready', onRemove, compact = false }) => {
  const { Icon, toneClass, label } = getFileIconSpec(name);
  const isUploading = status === 'uploading';
  const isError = status === 'error';

  const statusText =
    subtitle ||
    (isUploading ? 'Uploading…' : isError ? 'Upload failed' : label);

  return (
    <div
      role="status"
      aria-live="polite"
      className={`group relative flex items-center gap-3 rounded-[16px] border bg-background/90 text-foreground transition-all animate-card-enter ${
        isError
          ? 'border-destructive/45 bg-destructive/5'
          : 'border-border hover:border-foreground/25'
      } ${
        compact
          ? 'px-2.5 py-2 max-w-[260px]'
          : 'pl-2.5 pr-3 py-2 min-w-[200px] max-w-[290px]'
      }`}
    >
      {/* Left: file format icon box or circular processing spinner while uploading */}
      <div
        className={`relative flex shrink-0 items-center justify-center rounded-[12px] ${
          compact ? 'w-9 h-9' : 'w-10 h-10'
        } ${
          isError
            ? 'bg-destructive/12 text-destructive'
            : isUploading
              ? 'bg-accent text-foreground'
              : toneClass
        }`}
      >
        {isUploading ? (
          <Loader2 className="w-5 h-5 animate-spin text-foreground" aria-label="Uploading" />
        ) : isError ? (
          <AlertCircle className="w-5 h-5" aria-label="Error" />
        ) : (
          <Icon className="w-5 h-5" />
        )}
      </div>

      {/* Right: file name and concise format/status subtitle */}
      <div className="min-w-0 flex-1 pr-1">
        <p className="truncate text-[13px] font-medium leading-tight text-foreground" title={name}>
          {name}
        </p>
        <p
          className={`truncate text-[11px] leading-tight mt-0.5 ${
            isError ? 'text-destructive' : 'text-muted-foreground'
          }`}
          title={statusText}
        >
          {statusText}
        </p>
      </div>

      {onRemove && (
        <button
          type="button"
          onClick={onRemove}
          aria-label={`Remove ${name}`}
          title={`Remove ${name}`}
          className="w-6 h-6 rounded-full flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer shrink-0"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  );
};
