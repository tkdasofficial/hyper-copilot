import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { Components } from 'react-markdown';
import {
  Activity,
  ArrowUp,
  BarChart3,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FileArchive,
  FileCode2,
  FileText,
  Flag,
  FolderGit2,
  FolderOpen,
  Globe,
  Image as ImageIcon,
  Link2,
  MapPin,
  Mic,
  MicOff,
  Paperclip,
  RotateCcw,
  Search,
  ShieldCheck,
  Square,
  Terminal,
  TrendingUp,
  Volume2,
  VolumeX,
  Wrench,
  Zap,
} from 'lucide-react';
import { useWorkspace } from '../lib/workspaceContext';
import { downloadTextFile, isValidSafeUrl } from '../lib/utils';
import { segmentAssistantMessage, type ClassifiedSegment } from '../lib/responseClassifier';
import { FormatPreviewCard } from '../components/FormatPreviewCard';
import { FileAttachmentCard, type AttachmentStatus } from '../components/FileAttachmentCard';
import { ArchiveManagerDrawer } from '../components/ArchiveManagerDrawer';
import { CHAT_TASK_MODES, TaskModeSelector, type ChatTaskMode } from '../components/TaskModeSelector';
import { BrandIcon } from '../components/BrandIcon';
import type { ActiveZipMeta, AgentActivityEvent, ChatMessage } from '../types';

/* ── Marquee rows mirroring super-copilot EmptyState.tsx ── */
interface StarterChip {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  prompt: string;
  mode?: ChatTaskMode;
}

const MARQUEE_ROW_1: StarterChip[] = [
  { icon: ShieldCheck, label: 'SEO Audit', prompt: 'Audit https://example.com and report the top technical SEO issues.', mode: 'deep' },
  { icon: Globe, label: 'Live Crawl', prompt: 'Crawl https://example.com and summarize title tags, headings, and indexability.' },
  { icon: Activity, label: 'DNS & TLS', prompt: 'Diagnose DNS records, TLS certificate, and HTTP security headers for github.com.' },
  { icon: TrendingUp, label: 'SERP Research', prompt: 'Research the current SERP landscape for open-source website crawlers and content gaps.', mode: 'search' },
  { icon: MapPin, label: 'Maps Local SEO', prompt: 'Analyze local SEO and Google Maps optimization tips for independent coffee shops in Austin.', mode: 'maps' },
  { icon: Search, label: 'Keyword Gaps', prompt: 'Identify high-intent keyword gaps and topic clusters for a developer SEO tool.', mode: 'search' },
];

const MARQUEE_ROW_2: StarterChip[] = [
  { icon: Wrench, label: 'Technical SEO', prompt: 'Review canonical tags, robots.txt, and sitemap.xml best practices for modern React apps.', mode: 'deep' },
  { icon: Code2, label: 'Schema Markup', prompt: 'Write clean JSON-LD Organization and FAQPage schema templates for a SaaS website.', mode: 'fast' },
  { icon: ImageIcon, label: 'Image SEO', prompt: 'Explain image optimization, lazy loading, WebP sizing, and alt text standards.' },
  { icon: FolderGit2, label: 'GitHub Inspect', prompt: 'Inspect public GitHub repository vercel/next.js and summarize its framework structure.', mode: 'repo' },
  { icon: Link2, label: 'Internal Links', prompt: 'Design an internal linking architecture for a technical documentation site.' },
  { icon: Zap, label: 'Core Web Vitals', prompt: 'Give me a prioritized checklist to improve LCP, INP, and CLS on a Vite React SPA.', mode: 'fast' },
];

const MARQUEE_ROW_3: StarterChip[] = [
  { icon: FileText, label: 'Content Brief', prompt: 'Create an SEO content brief targeting "technical SEO audit checklist".', mode: 'search' },
  { icon: BarChart3, label: 'Competitors', prompt: 'Compare positioning and SEO content strengths of leading open-source site audit tools.', mode: 'search' },
  { icon: Terminal, label: 'Sandbox Shell', prompt: 'Check node version and inspect files in my project sandbox.', mode: 'repo' },
  { icon: ShieldCheck, label: 'Security Headers', prompt: 'Explain strict CSP, HSTS, X-Content-Type-Options, and Referrer-Policy headers.', mode: 'fast' },
  { icon: Bot, label: 'Robots Policy', prompt: 'Draft a balanced robots.txt configuration for a public marketing site and app.', mode: 'fast' },
  { icon: Globe, label: 'Hreflang Guide', prompt: 'Outline an international SEO hreflang architecture for multi-region pages.', mode: 'deep' },
];

const MARQUEE_ROWS = [MARQUEE_ROW_1, MARQUEE_ROW_2];

/* ── Typing phase detection mirroring super-copilot TypingIndicator.tsx ── */
type ThinkingPhase = 'thinking' | 'crawling' | 'analyzing' | 'researching' | 'inspecting' | 'writing';

const PHASE_LABELS: Record<ThinkingPhase, string> = {
  thinking: 'Thinking',
  crawling: 'Crawling webpage',
  analyzing: 'Analyzing',
  researching: 'Researching',
  inspecting: 'Inspecting repository',
  writing: 'Writing',
};

function detectThinkingPhase(content: string, mode: ChatTaskMode): ThinkingPhase {
  const lower = content.toLowerCase();
  if (/https?:\/\//.test(lower) || /\b(crawl|audit|fetch|diagnose|dns|tls)\b/.test(lower)) return 'crawling';
  if (mode === 'repo' || /\b(github|repo|repository|sandbox|shell)\b/.test(lower)) return 'inspecting';
  if (mode === 'search' || mode === 'maps' || /\b(serp|keyword|competitor|research|maps|local seo)\b/.test(lower)) return 'researching';
  if (/\b(write|draft|brief|schema|robots\.txt|generate)\b/.test(lower)) return 'writing';
  if (mode === 'deep' || /\b(analy|review|compare|evaluate)\b/.test(lower)) return 'analyzing';
  return 'thinking';
}

const markdownComponents: Components = {
  pre: ({ children }) => <>{children}</>,
  code: ({ children, className, ...props }) => {
    const isBlock = Boolean(className?.startsWith('language-')) || String(children).includes('\n');
    if (isBlock) return <FormatPreviewCard className={className}>{children}</FormatPreviewCard>;
    return (
      <code className="bg-accent px-2 py-0.5 rounded-full text-[13px] font-mono text-foreground" {...props}>
        {children}
      </code>
    );
  },
  a: ({ href, children }) => {
    const safe = href ? isValidSafeUrl(href) : false;
    if (!safe) return <span className="underline decoration-dotted">{children}</span>;
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="text-foreground underline underline-offset-2 decoration-muted-foreground hover:decoration-foreground"
      >
        {children}
      </a>
    );
  },
  table: ({ children }) => (
    <div className="overflow-x-auto my-3 rounded-[20px] border border-border">
      <table className="w-full border-collapse text-left text-xs">{children}</table>
    </div>
  ),
  th: ({ children }) => (
    <th className="border-b border-border bg-accent/80 px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-foreground">
      {children}
    </th>
  ),
  td: ({ children }) => (
    <td className="border-b border-border/60 px-3 py-2 text-foreground/90">{children}</td>
  ),
  h1: ({ children }) => <h1 className="font-display text-xl font-bold mt-4 mb-2 text-foreground">{children}</h1>,
  h2: ({ children }) => <h2 className="font-display text-lg font-semibold mt-4 mb-2 text-foreground">{children}</h2>,
  h3: ({ children }) => <h3 className="font-display text-base font-semibold mt-3 mb-1.5 text-foreground">{children}</h3>,
  p: ({ children }) => <p className="leading-[1.7] mb-2.5 last:mb-0 text-foreground/95">{children}</p>,
  ul: ({ children }) => <ul className="list-disc pl-5 space-y-1 my-2 text-foreground/95">{children}</ul>,
  ol: ({ children }) => <ol className="list-decimal pl-5 space-y-1 my-2 text-foreground/95">{children}</ol>,
  li: ({ children }) => <li className="leading-[1.65]">{children}</li>,
  blockquote: ({ children }) => (
    <blockquote className="rounded-[20px] border border-border/80 px-4 py-2.5 my-2.5 italic text-muted-foreground bg-accent/45">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="border-border my-4" />,
};

const TYPEWRITER_CPS = 200; // 200 characters per second, revealed smoothly one by one

const useSegmentedTypewriter = (
  segments: ClassifiedSegment[],
  enabled: boolean,
  onComplete?: () => void,
) => {
  const [charCounts, setCharCounts] = useState<number[]>(() =>
    enabled ? segments.map(() => 0) : segments.map((s) => s.content.length),
  );
  const [allDone, setAllDone] = useState(!enabled);
  const rafRef = useRef(0);
  const startRef = useRef(0);
  const completedRef = useRef(false);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  const timing = useMemo(() => {
    let offset = 0;
    return segments.map((s) => {
      const duration = s.content.length / TYPEWRITER_CPS;
      const start = offset;
      offset += duration;
      return { cps: TYPEWRITER_CPS, duration, start, len: s.content.length };
    });
  }, [segments]);

  useEffect(() => {
    if (!enabled) {
      setCharCounts(segments.map((s) => s.content.length));
      setAllDone(true);
      return;
    }
    const reduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced) {
      setCharCounts(segments.map((s) => s.content.length));
      setAllDone(true);
      if (!completedRef.current) {
        completedRef.current = true;
        onCompleteRef.current?.();
      }
      return;
    }

    completedRef.current = false;
    setCharCounts(segments.map(() => 0));
    setAllDone(false);
    startRef.current = performance.now();
    const totalDuration = timing.reduce((a, t) => a + t.duration, 0);

    const tick = (now: number) => {
      const elapsed = (now - startRef.current) / 1000;
      const counts = timing.map((t) => {
        if (elapsed <= t.start) return 0;
        const shown = Math.floor((elapsed - t.start) * t.cps);
        return Math.min(shown, t.len);
      });
      setCharCounts(counts);
      if (elapsed < totalDuration) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        setCharCounts(segments.map((s) => s.content.length));
        setAllDone(true);
        if (!completedRef.current) {
          completedRef.current = true;
          onCompleteRef.current?.();
        }
      }
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafRef.current);
  }, [segments, enabled, timing]);

  return { charCounts, allDone };
};

const DeliverableActions: React.FC<{ content: string; label: string }> = ({ content, label }) => {
  const [copied, setCopied] = useState(false);
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  return (
    <div className="flex items-center gap-1">
      <button
        type="button"
        onClick={() => {
          navigator.clipboard.writeText(content).catch(() => {});
          setCopied(true);
          setTimeout(() => setCopied(false), 1800);
        }}
        className="flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-medium text-muted-foreground hover:text-foreground bg-accent/80 hover:bg-accent border border-border transition-colors cursor-pointer"
      >
        {copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
        <span>{copied ? 'Copied' : 'Copy'}</span>
      </button>
      <button
        type="button"
        onClick={() => downloadTextFile(`hyper-copilot-${slug}.md`, content, 'text/markdown;charset=utf-8')}
        title={`Download ${label} (.md)`}
        aria-label={`Download ${label}`}
        className="w-7 h-7 rounded-full flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent border border-border transition-colors cursor-pointer"
      >
        <Download className="w-3 h-3" />
      </button>
    </div>
  );
};

/* ── Optional collapsed execution details (never primary chat experience) ── */
const ToolEventsList: React.FC<{ events: AgentActivityEvent[] }> = ({ events }) => {
  const [open, setOpen] = useState(false);
  if (!events.length) return null;
  return (
    <div className="pt-1">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-medium text-muted-foreground hover:text-foreground border border-border/80 bg-card hover:bg-accent transition-colors cursor-pointer"
      >
        <span>{open ? 'Hide details' : 'Details'}</span>
        {open ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
      </button>
      {open && (
        <div className="mt-2 rounded-[20px] border border-border bg-card divide-y divide-border overflow-hidden animate-collapse-in">
          {events.map((evt) => (
            <div key={evt.id} className="px-4 py-2 text-xs flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="font-medium text-foreground truncate">{evt.label}</div>
                <div className="text-[11px] text-muted-foreground truncate">
                  {evt.detail}
                </div>
              </div>
              <span className="font-mono tabular-nums text-[11px] text-muted-foreground shrink-0">
                {evt.durationMs}ms
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

/* ── Single chat message bubble (mirrors super-copilot ChatMessage.tsx) ── */
const MessageItem: React.FC<{
  message: ChatMessage;
  previousUserPrompt?: string;
  fullTurnContent?: string;
  showActionBar?: boolean;
  isNew: boolean;
  onNotice: (text: string) => void;
  onQuickPrompt: (prompt: string) => void;
  onRevealComplete: (id: string) => void;
  onRevealTick: () => void;
}> = ({
  message,
  previousUserPrompt,
  fullTurnContent,
  showActionBar = false,
  isNew,
  onNotice,
  onQuickPrompt,
  onRevealComplete,
  onRevealTick,
}) => {
  const isUser = message.role === 'user';
  const [copied, setCopied] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [reported, setReported] = useState(false);
  const [approvalDecision, setApprovalDecision] = useState<'approved' | 'declined' | null>(null);

  const shouldAnimate = isNew && !isUser;

  const segments = useMemo(
    () => (isUser ? [] : segmentAssistantMessage(message.content, previousUserPrompt)),
    [isUser, message.content, previousUserPrompt],
  );
  const handleComplete = useCallback(() => {
    onRevealComplete(message.id);
  }, [message.id, onRevealComplete]);
  const { charCounts, allDone } = useSegmentedTypewriter(segments, shouldAnimate, handleComplete);

  const totalShownChars = useMemo(
    () => charCounts.reduce((acc, c) => acc + c, 0),
    [charCounts],
  );
  useEffect(() => {
    if (shouldAnimate && !allDone && totalShownChars > 0) {
      onRevealTick();
    }
  }, [shouldAnimate, allDone, totalShownChars, onRevealTick]);

  const actionText = fullTurnContent || message.content;

  const handleCopy = () => {
    navigator.clipboard.writeText(actionText).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const handleSpeak = () => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      onNotice('Text-to-speech is not supported in this browser.');
      return;
    }
    if (speaking) {
      window.speechSynthesis.cancel();
      setSpeaking(false);
      return;
    }
    const plain = actionText
      .replace(/```[\s\S]*?```/g, ' code block ')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/[#*_~>\-|]/g, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/\n+/g, '. ')
      .trim();
    const u = new SpeechSynthesisUtterance(plain);
    u.onend = () => setSpeaking(false);
    u.onerror = () => setSpeaking(false);
    setSpeaking(true);
    window.speechSynthesis.speak(u);
  };

  const sizeClass =
    message.content.length < 60
      ? 'px-3.5 py-2 text-[15px] max-w-[82%] sm:max-w-[75%]'
      : message.content.length < 200
        ? 'px-3.5 py-2.5 text-[15px] max-w-[86%] sm:max-w-[82%]'
        : 'px-3.5 py-3 text-[14px] max-w-[92%] sm:max-w-[88%] leading-relaxed';

  const activeSegIdx =
    shouldAnimate && !allDone ? charCounts.findIndex((c, i) => c < segments[i].content.length) : -1;

  return (
    <div
      className={`px-3 sm:px-5 w-full max-w-3xl mx-auto ${isUser ? 'py-1.5' : 'py-3'} ${
        isNew ? (isUser ? 'animate-msg-user' : 'animate-msg-assistant') : 'animate-fade-in'
      }`}
    >
      {isUser ? (
        <div className="flex justify-end">
          <div className={`rounded-[24px] bg-muted text-foreground ${sizeClass}`}>
            {message.attachmentName && (
              <div className="mb-2">
                <FileAttachmentCard
                  name={message.attachmentName}
                  subtitle={message.attachmentSubtitle}
                  compact
                />
              </div>
            )}
            <p className="leading-relaxed whitespace-pre-wrap break-words">{message.content}</p>
          </div>
        </div>
      ) : (
        <div className="space-y-3 w-full">
          {segments.map((seg, i) => {
            const displayed = seg.content.slice(0, charCounts[i] ?? seg.content.length);
            const isActive = activeSegIdx === i;
            if (shouldAnimate && charCounts[i] === 0) return null;

            if (seg.type === 'deliverable') {
              const segDone = charCounts[i] >= seg.content.length;
              const docLabel = seg.label || 'Document';
              return (
                <div key={i} className="rounded-[24px] border border-border bg-card overflow-hidden w-full animate-card-enter">
                  <div className="flex items-center justify-between px-4 py-2.5 bg-muted/50 border-b border-border">
                    <div className="flex items-center gap-2">
                      <FileText className="w-3.5 h-3.5 text-muted-foreground" />
                      <span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">
                        {docLabel}
                      </span>
                    </div>
                    {segDone && <DeliverableActions content={seg.content} label={docLabel} />}
                  </div>
                  <div className="overflow-y-auto px-5 py-4 max-h-[65vh] text-[14px]">
                    <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
                      {displayed}
                    </ReactMarkdown>
                    {isActive && (
                      <span className="inline-block w-[2px] h-[1em] bg-foreground/70 align-middle animate-pulse ml-0.5" />
                    )}
                  </div>
                </div>
              );
            }

            // Default chat flow: clean unboxed prose directly on the canvas.
            return (
              <div key={i} className="text-[14px] sm:text-[15px] leading-[1.7] text-foreground">
                <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
                  {displayed}
                </ReactMarkdown>
                {isActive && (
                  <span className="inline-block w-[2px] h-[1em] bg-foreground/70 align-middle animate-pulse ml-0.5" />
                )}
              </div>
            );
          })}

          {message.approvalRequired && allDone && (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {approvalDecision ? (
                <span className="text-xs text-muted-foreground">
                  {approvalDecision === 'approved' ? 'Confirmation noted.' : 'Action cancelled.'}
                </span>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setApprovalDecision('approved');
                      onQuickPrompt(
                        'I confirm I want to review deployment requirements and checklist steps before authorizing production deployment.',
                      );
                    }}
                    className="rounded-full bg-foreground text-background px-4 py-1.5 text-xs font-medium hover:opacity-85 transition-opacity cursor-pointer"
                  >
                    Review deployment checklist
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setApprovalDecision('declined');
                      onNotice('No deployment or destructive action will be performed.');
                    }}
                    className="rounded-full border border-border bg-card text-foreground px-4 py-1.5 text-xs font-medium hover:bg-accent transition-colors cursor-pointer"
                  >
                    Keep read-only
                  </button>
                </>
              )}
            </div>
          )}

          {((message.archiveChanges && message.archiveChanges.length > 0) ||
            (message.archiveDownloads && message.archiveDownloads.length > 0)) &&
            allDone && (
              <div className="rounded-[22px] border border-border bg-card p-3.5 space-y-3 animate-card-enter">
                {message.archiveChanges && message.archiveChanges.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                      Archive Updates
                    </div>
                    <div className="space-y-1">
                      {message.archiveChanges.map((chg, idx) => (
                        <div
                          key={`${chg.op}-${chg.path || idx}-${idx}`}
                          className="flex items-center justify-between gap-2 rounded-full bg-muted/60 px-3 py-1.5 text-xs"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              className={`shrink-0 text-[10px] font-semibold uppercase tracking-wide ${
                                chg.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-destructive'
                              }`}
                            >
                              {chg.ok ? chg.op : 'skipped'}
                            </span>
                            <span className="truncate text-foreground/95" title={chg.message}>
                              {chg.message}
                            </span>
                          </div>
                          {chg.ok && (chg.linesAdded != null || chg.linesRemoved != null) && (
                            <span className="font-mono text-[11px] shrink-0 text-muted-foreground">
                              {chg.linesAdded ? <span className="text-emerald-600 dark:text-emerald-400">+{chg.linesAdded}</span> : null}
                              {chg.linesAdded && chg.linesRemoved ? '/' : ''}
                              {chg.linesRemoved ? <span className="text-destructive">-{chg.linesRemoved}</span> : null}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {message.archiveDownloads && message.archiveDownloads.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2">
                    {message.archiveDownloads
                      .filter((dl) => dl.url.startsWith('/api/zip/'))
                      .map((dl, idx) => (
                        <a
                          key={`${dl.url}-${idx}`}
                          href={dl.url}
                          download={dl.filename}
                          className={
                            dl.kind === 'zip'
                              ? 'inline-flex items-center gap-1.5 rounded-full bg-foreground text-background px-3.5 py-1.5 text-xs font-medium hover:opacity-85 transition-opacity'
                              : 'inline-flex items-center gap-1.5 rounded-full border border-border bg-background text-foreground px-3 py-1.5 text-xs font-medium hover:bg-accent transition-colors max-w-[260px]'
                          }
                        >
                          {dl.kind === 'zip' ? (
                            <FileArchive className="w-3.5 h-3.5 shrink-0" />
                          ) : (
                            <FileCode2 className="w-3.5 h-3.5 shrink-0 text-muted-foreground" />
                          )}
                          <span className="truncate">{dl.kind === 'zip' ? dl.label : dl.filename}</span>
                          <Download className="w-3 h-3 shrink-0 opacity-80" />
                        </a>
                      ))}
                  </div>
                )}
              </div>
            )}

          {message.sources && message.sources.length > 0 && allDone && (
            <div className="flex flex-wrap gap-1.5 pt-0.5">
              {message.sources.slice(0, 8).map((src, idx) =>
                isValidSafeUrl(src.url) ? (
                  <a
                    key={`${src.url}-${idx}`}
                    href={src.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2.5 py-1 text-[11px] text-muted-foreground hover:text-foreground hover:bg-accent transition-colors max-w-[240px]"
                  >
                    <ExternalLink className="w-3 h-3 shrink-0" />
                    <span className="truncate">{src.title || src.url}</span>
                  </a>
                ) : null,
              )}
            </div>
          )}

          {message.content && allDone && showActionBar && (
            <div className="flex flex-wrap items-center gap-1 pt-0.5 animate-fade-in">
              <button
                type="button"
                onClick={handleSpeak}
                title={speaking ? 'Stop reading' : 'Listen'}
                aria-label={speaking ? 'Stop reading' : 'Listen'}
                className={`w-8 h-8 rounded-full flex items-center justify-center transition-colors cursor-pointer ${
                  speaking ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                }`}
              >
                {speaking ? <VolumeX className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
              </button>
              <button
                type="button"
                onClick={handleCopy}
                title="Copy response"
                aria-label="Copy response"
                className={`w-8 h-8 rounded-full flex items-center justify-center transition-colors cursor-pointer ${
                  copied ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                }`}
              >
                {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              </button>
              <button
                type="button"
                onClick={() => {
                  setReported(true);
                  onNotice('Response flagged for review.');
                }}
                disabled={reported}
                title="Report response"
                aria-label="Report response"
                className={`w-8 h-8 rounded-full flex items-center justify-center transition-colors cursor-pointer disabled:opacity-50 ${
                  reported ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                }`}
              >
                <Flag className="w-3.5 h-3.5" />
              </button>
              {message.events && message.events.length > 0 && (
                <div className="ml-1">
                  <ToolEventsList events={message.events} />
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

/* ── Typing indicator mirroring super-copilot TypingIndicator.tsx ── */
const TypingIndicator: React.FC<{ phase: ThinkingPhase }> = ({ phase }) => {
  const [dots, setDots] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setDots((d) => (d + 1) % 4), 400);
    return () => clearInterval(id);
  }, []);
  return (
    <div className="flex items-center gap-2 px-5 py-3 w-full max-w-2xl mx-auto animate-fade-in">
      <span className="text-sm text-muted-foreground font-medium">
        {PHASE_LABELS[phase]}
        {'.'.repeat(dots)}
      </span>
    </div>
  );
};

/* ── Marquee row mirroring super-copilot EmptyState.tsx ── */
const MarqueeRow: React.FC<{
  items: StarterChip[];
  direction: 'left' | 'right';
  onPick: (chip: StarterChip) => void;
}> = ({ items, direction, onPick }) => {
  const doubled = [...items, ...items];
  return (
    <div className="relative w-full max-w-4xl mx-auto overflow-hidden py-1 marquee-fade-mask">
      <div
        className={`flex gap-2 w-max ${
          direction === 'left' ? 'animate-marquee-left' : 'animate-marquee-right'
        }`}
      >
        {doubled.map((item, idx) => {
          const Icon = item.icon;
          return (
            <button
              key={`${item.label}-${idx}`}
              type="button"
              onClick={() => onPick(item)}
              className="group flex h-9 items-center gap-2 px-3.5 rounded-full border border-border/80 bg-card hover:bg-accent hover:border-foreground/20 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Icon className="w-3.5 h-3.5 text-muted-foreground group-hover:text-foreground transition-colors shrink-0" />
              <span className="text-[12.5px] font-medium text-muted-foreground group-hover:text-foreground transition-colors">
                {item.label}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
};

async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

interface UploadedFileCard {
  id: string;
  name: string;
  status: AttachmentStatus;
  subtitle: string;
  sizeBytes: number;
  category?: string;
  aiContext?: string;
  archiveId?: string;
  isCodebase?: boolean;
  framework?: string;
  extractedCount?: number;
  backend?: string;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isLikelyTextFile(file: File): boolean {
  if (file.type.startsWith('text/')) return true;
  if (/json|xml|javascript|typescript|csv|yaml|x-sh|svg/.test(file.type)) return true;
  return /\.(txt|md|mdx|html|htm|css|scss|sass|less|js|jsx|mjs|cjs|ts|tsx|json|jsonc|xml|csv|tsv|svg|py|go|rs|java|kt|c|cpp|h|hpp|cs|php|rb|sh|bash|zsh|sql|yaml|yml|toml|ini|log|rst|graphql|gql|vue|svelte|swift|dart|lua|r)$/i.test(
    file.name,
  );
}

export const AgentChatView: React.FC = () => {
  const {
    activeConversation,
    isAgentRunning,
    stopAgent,
    sendAgentMessage,
    setConversationArchive,
    prefillPrompt,
    setPrefillPrompt,
  } = useWorkspace();

  const [input, setInput] = useState('');
  const [taskMode, setTaskMode] = useState<ChatTaskMode>('general');
  const [uploadedFile, setUploadedFile] = useState<UploadedFileCard | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [pendingArchive, setPendingArchive] = useState<ActiveZipMeta | null>(null);
  const [archiveManagerOpen, setArchiveManagerOpen] = useState(false);
  const [thinkingPhase, setThinkingPhase] = useState<ThinkingPhase>('thinking');
  const [isListening, setIsListening] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const isUploadingFile = uploadedFile?.status === 'uploading';

  const activeConvArchive = activeConversation?.archiveMeta || null;

  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const recognitionRef = useRef<{
    continuous: boolean;
    interimResults: boolean;
    lang: string;
    onresult: ((event: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
    onerror: (() => void) | null;
    onend: (() => void) | null;
    start: () => void;
    stop: () => void;
    abort: () => void;
  } | null>(null);
  const transcriptRef = useRef('');

  const messages = activeConversation?.messages || [];
  const knownIdsRef = useRef<Set<string>>(new Set(messages.map((m) => m.id)));
  const activeConvIdRef = useRef<string | undefined>(activeConversation?.id);
  const [newMessageIds, setNewMessageIds] = useState<Set<string>>(new Set());

  // Reset known IDs cleanly when switching conversations so history renders instantly without re-typing
  useEffect(() => {
    if (activeConvIdRef.current !== activeConversation?.id) {
      activeConvIdRef.current = activeConversation?.id;
      knownIdsRef.current = new Set((activeConversation?.messages || []).map((m) => m.id));
      setNewMessageIds(new Set());
      return;
    }
    const added: string[] = [];
    for (const msg of messages) {
      if (!knownIdsRef.current.has(msg.id)) {
        knownIdsRef.current.add(msg.id);
        if (msg.role === 'assistant') added.push(msg.id);
      }
    }
    if (added.length > 0) {
      setNewMessageIds((prev) => {
        const next = new Set(prev);
        added.forEach((id) => next.add(id));
        return next;
      });
    }
  }, [activeConversation?.id, activeConversation?.messages, messages]);

  const handleRevealComplete = useCallback((id: string) => {
    setNewMessageIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }, []);

  const handleRevealTick = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom < 180) {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  // Auto-hide transient toast notice
  useEffect(() => {
    if (!notice) return;
    const id = window.setTimeout(() => setNotice(null), 2400);
    return () => clearTimeout(id);
  }, [notice]);

  // Consume sidebar quick-launch prefill prompt
  useEffect(() => {
    if (!prefillPrompt) return;
    setInput(prefillPrompt);
    setPrefillPrompt('');
    requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        textareaRef.current.style.height = 'auto';
        textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 200)}px`;
      }
    });
  }, [prefillPrompt, setPrefillPrompt]);

  // Scroll to bottom on new messages / typing state
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
  }, [messages.length, isAgentRunning]);

  // Setup optional Web Speech API voice input
  useEffect(() => {
    const win = window as unknown as {
      SpeechRecognition?: new () => NonNullable<typeof recognitionRef.current>;
      webkitSpeechRecognition?: new () => NonNullable<typeof recognitionRef.current>;
    };
    const SR = win.SpeechRecognition || win.webkitSpeechRecognition;
    if (!SR) return;
    const rec = new SR();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = 'en-US';
    rec.onresult = (event) => {
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const res = event.results[i];
        if (res.isFinal) transcriptRef.current += res[0].transcript + ' ';
        else interim += res[0].transcript;
      }
      setInput((transcriptRef.current + interim).trimStart());
    };
    rec.onerror = () => setIsListening(false);
    rec.onend = () => setIsListening(false);
    recognitionRef.current = rec;
    return () => rec.abort();
  }, []);

  const autoResize = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, []);

  const toggleVoice = () => {
    if (!recognitionRef.current) {
      setNotice('Voice input is not supported in this browser.');
      return;
    }
    if (isListening) {
      recognitionRef.current.stop();
      setIsListening(false);
    } else {
      transcriptRef.current = input;
      try {
        recognitionRef.current.start();
        setIsListening(true);
      } catch {
        setIsListening(false);
      }
    }
  };

  const handleSubmit = async (customPrompt?: string, overrideMode?: ChatTaskMode) => {
    const rawText = (customPrompt ?? input).trim();
    if (isUploadingFile) {
      setNotice('Please wait a moment for the file upload to finish.');
      return;
    }
    if (isAgentRunning) return;

    const stagedZip = pendingArchive;
    const archiveToUse = stagedZip || activeConvArchive;
    const readyFile = uploadedFile?.status === 'ready' && !uploadedFile.archiveId ? uploadedFile : null;
    const text =
      rawText ||
      (stagedZip
        ? stagedZip.isCodebase
          ? `Analyze all files in "${stagedZip.name}", summarize the architecture and purpose, and highlight any bugs, risks, or improvements.`
          : `Read and summarize all extracted files in "${stagedZip.name}".`
        : readyFile
          ? `Analyze and summarize "${readyFile.name}".`
          : '');
    if (!text) return;

    if (isListening && recognitionRef.current) {
      recognitionRef.current.stop();
      setIsListening(false);
    }
    const modeId = overrideMode ?? taskMode;
    const modeCfg = CHAT_TASK_MODES.find((m) => m.id === modeId) || CHAT_TASK_MODES[0];

    setThinkingPhase(archiveToUse || readyFile ? 'inspecting' : detectThinkingPhase(text, modeId));
    setInput('');
    transcriptRef.current = '';

    const attachedForSend = readyFile
      ? { name: readyFile.name, content: readyFile.aiContext || readyFile.subtitle }
      : undefined;
    const attachmentName = stagedZip?.name || readyFile?.name;
    const attachmentSubtitle = stagedZip
      ? `${stagedZip.extractedCount} files · ${stagedZip.framework}`
      : readyFile?.subtitle;

    // Move staged file/ZIP out of composer immediately into the sent chat message
    if (readyFile) {
      setUploadedFile(null);
    }
    if (stagedZip) {
      setPendingArchive(null);
    }
    if (textareaRef.current) textareaRef.current.style.height = 'auto';

    await sendAgentMessage({
      prompt: text,
      tier: modeCfg.tier,
      useSearchGrounding: modeCfg.useSearchGrounding,
      useMapsGrounding: modeCfg.useMapsGrounding,
      attachment: attachedForSend,
      attachmentName,
      attachmentSubtitle,
      archiveId: archiveToUse?.archiveId,
      archiveMeta: stagedZip || activeConvArchive || undefined,
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || e.shiftKey) return;
    const isTouch =
      typeof window !== 'undefined' &&
      (window.matchMedia?.('(pointer: coarse)').matches || window.matchMedia?.('(hover: none)').matches);
    if (isTouch) return;
    e.preventDefault();
    handleSubmit();
  };

  const handleRemoveArchive = () => {
    const target = pendingArchive;
    setPendingArchive(null);
    if (target) {
      fetch(`/api/zip/${encodeURIComponent(target.archiveId)}`, { method: 'DELETE' }).catch(() => {});
    }
  };

  const handleRemoveUploadedFile = () => {
    if (uploadAbortRef.current) {
      uploadAbortRef.current.abort();
      uploadAbortRef.current = null;
    }
    setUploadedFile(null);
  };

  const processSelectedFile = async (file: File) => {
    if (uploadAbortRef.current) {
      uploadAbortRef.current.abort();
    }
    const cardId = `file-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const isZip = file.name.toLowerCase().endsWith('.zip') || /zip/i.test(file.type);
    const sizeLabel = formatFileSize(file.size);

    // Show the rounded-rectangle file card INSTANTLY with a circular spinner
    setUploadedFile({
      id: cardId,
      name: file.name,
      status: 'uploading',
      subtitle: isZip ? `Uploading & extracting… · ${sizeLabel}` : `Uploading… · ${sizeLabel}`,
      sizeBytes: file.size,
    });

    if (file.size === 0) {
      setUploadedFile({
        id: cardId,
        name: file.name,
        status: 'error',
        subtitle: 'File is empty',
        sizeBytes: 0,
      });
      return;
    }
    if (file.size > 15 * 1024 * 1024) {
      setUploadedFile({
        id: cardId,
        name: file.name,
        status: 'error',
        subtitle: 'Max file size is 15 MB',
        sizeBytes: file.size,
      });
      return;
    }

    const controller = new AbortController();
    uploadAbortRef.current = controller;

    try {
      const payload: Record<string, unknown> = {
        filename: file.name,
        mimeType: file.type || undefined,
        action: isZip ? 'extract_zip' : 'auto',
        persistToStorage: true,
      };

      if (!isZip && isLikelyTextFile(file) && file.size <= 2 * 1024 * 1024) {
        payload.textContent = await file.text();
      } else {
        payload.dataBase64 = await fileToBase64(file);
      }

      if (controller.signal.aborted) return;

      const res = await fetch('/api/files/process', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify(payload),
      });

      const rawText = await res.text();
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(rawText);
      } catch {
        data = {};
      }

      if (!res.ok || data.ok !== true) {
        throw new Error(
          typeof data.error === 'string' && data.error
            ? data.error
            : `Upload failed (HTTP ${res.status})`,
        );
      }

      if (isZip && typeof data.archiveId === 'string') {
        const meta: ActiveZipMeta = {
          archiveId: data.archiveId,
          name: String(data.name || file.name),
          extractedCount: Number(data.extractedCount || 0),
          binaryCount: Number(data.binaryCount || 0),
          revision: Number(data.revision || 1),
          changeCount: Number(data.changeCount || 0),
          canUndo: Boolean(data.canUndo),
          framework: String(data.framework || 'Archive'),
          isCodebase: Boolean(data.isCodebase),
          healthScore: Number(data.healthScore ?? 100),
          issueCount: Number(data.issueCount ?? 0),
          excludedSecretsCount: Number(data.excludedSecretsCount ?? 0),
        };
        setPendingArchive(meta);
        // Clear uploading card once staged archive card takes over cleanly in composer
        setUploadedFile(null);
        const secretNote =
          meta.excludedSecretsCount > 0
            ? ` · ${meta.excludedSecretsCount} sensitive file(s) excluded`
            : '';
        setNotice(
          `Ready: ${meta.name} (${meta.extractedCount} files · ${meta.framework}${secretNote})`,
        );
        return;
      }

      const summary = String(data.summary || sizeLabel);
      setUploadedFile({
        id: cardId,
        name: String(data.name || file.name),
        status: 'ready',
        subtitle: summary,
        sizeBytes: file.size,
        category: typeof data.category === 'string' ? data.category : undefined,
        aiContext: typeof data.aiContext === 'string' ? data.aiContext : undefined,
        backend: typeof data.backend === 'string' ? data.backend : undefined,
      });
    } catch (err) {
      if ((err as Error).name === 'AbortError') return;
      const msg = err instanceof Error ? err.message : 'Upload failed';
      setUploadedFile({
        id: cardId,
        name: file.name,
        status: 'error',
        subtitle: msg,
        sizeBytes: file.size,
      });
      setNotice(msg);
    } finally {
      if (uploadAbortRef.current === controller) {
        uploadAbortRef.current = null;
      }
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const inputEl = e.target;
    const file = inputEl.files?.[0];
    if (!file) return;
    try {
      await processSelectedFile(file);
    } finally {
      // Clear input value only after reading finishes so mobile WebKit keeps the File valid
      inputEl.value = '';
    }
  };

  const handleDropFile = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDraggingFile(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      void processSelectedFile(file);
    }
  };

  const hasReadyFile = uploadedFile?.status === 'ready';
  const hasContent =
    input.trim().length > 0 || hasReadyFile || Boolean(pendingArchive);

  return (
    <div className="flex flex-col h-full flex-1 min-w-0 bg-background">
      {/* Main scrollable conversation area or centered marquee empty state */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto min-h-0">
        {messages.length === 0 ? (
          <div className="flex flex-col items-center justify-center min-h-full py-12 px-4 animate-fade-up overflow-hidden">
            <div className="flex flex-col items-center mb-10">
              <div className="w-[72px] h-[72px] rounded-full overflow-hidden mb-6 border border-border/80 flex items-center justify-center animate-spin-slow">
                <BrandIcon className="w-full h-full rounded-full" imgClassName="p-[9%]" />
              </div>
              <h1 className="font-display text-[24px] sm:text-[28px] font-semibold tracking-[-0.025em] text-foreground text-center">
                What can I help you optimize?
              </h1>
            </div>

            <div className="w-full space-y-2.5">
              {MARQUEE_ROWS.map((row, idx) => (
                <MarqueeRow
                  key={idx}
                  items={row}
                  direction={idx % 2 === 0 ? 'left' : 'right'}
                  onPick={(chip) => {
                    if (chip.mode) setTaskMode(chip.mode);
                    handleSubmit(chip.prompt, chip.mode);
                  }}
                />
              ))}
            </div>
          </div>
        ) : (
          <div className="py-4">
            {messages.map((msg, idx) => {
              const prevUser =
                msg.role === 'assistant'
                  ? [...messages.slice(0, idx)].reverse().find((m) => m.role === 'user')?.content
                  : undefined;
              const nextMsg = messages[idx + 1];
              const isEndOfAssistantTurn =
                msg.role === 'assistant' &&
                (!nextMsg || nextMsg.role === 'user') &&
                !(idx === messages.length - 1 && isAgentRunning);
              let fullTurnContent: string | undefined;
              if (isEndOfAssistantTurn) {
                let start = idx;
                while (start > 0 && messages[start - 1].role === 'assistant') {
                  start -= 1;
                }
                fullTurnContent = messages
                  .slice(start, idx + 1)
                  .map((m) => m.content)
                  .join('\n\n');
              }
              return (
                <MessageItem
                  key={msg.id}
                  message={msg}
                  previousUserPrompt={prevUser}
                  fullTurnContent={fullTurnContent}
                  showActionBar={isEndOfAssistantTurn}
                  isNew={newMessageIds.has(msg.id)}
                  onNotice={setNotice}
                  onQuickPrompt={(p) => handleSubmit(p)}
                  onRevealComplete={handleRevealComplete}
                  onRevealTick={handleRevealTick}
                />
              );
            })}
            {isAgentRunning && <TypingIndicator phase={thinkingPhase} />}
          </div>
        )}
      </div>

      {/* Transient non-blocking notice */}
      {notice && (
        <div className="mx-auto mb-1.5 px-4 py-1.5 rounded-full border border-border bg-popover text-popover-foreground text-xs shadow-md animate-collapse-in">
          {notice}
        </div>
      )}

      {/* Floating composer */}
      <div className="w-full px-4 pb-5 pt-2 sm:px-6 sm:pb-6 shrink-0">
        <div className="max-w-[720px] mx-auto">
          {activeConvArchive && !pendingArchive && (
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-full border border-border/80 bg-card/90 px-3 py-1.5 text-xs animate-collapse-in">
              <div className="flex items-center gap-2 min-w-0">
                <FileArchive className="w-3.5 h-3.5 text-foreground shrink-0" />
                <span className="font-medium text-foreground truncate">{activeConvArchive.name}</span>
                <span className="text-[11px] font-mono text-muted-foreground shrink-0">
                  v{activeConvArchive.revision ?? 1}
                </span>
                <span className="hidden sm:inline text-[11px] text-muted-foreground truncate">
                  {activeConvArchive.extractedCount} files
                </span>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => setArchiveManagerOpen(true)}
                  className="inline-flex items-center gap-1 rounded-full border border-border bg-background px-2.5 py-1 text-[11px] font-medium text-foreground hover:bg-accent transition-colors cursor-pointer"
                >
                  <FolderOpen className="w-3 h-3" />
                  <span>Manage</span>
                </button>
                {activeConvArchive.canUndo && (
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        const res = await fetch(
                          `/api/zip/${encodeURIComponent(activeConvArchive.archiveId)}/undo`,
                          { method: 'POST' },
                        );
                        const data = await res.json();
                        if (res.ok && data.ok && activeConversation?.id && data.summary) {
                          setConversationArchive(activeConversation.id, {
                            ...activeConvArchive,
                            extractedCount: Number(data.summary.extractedCount || 0),
                            revision: Number(data.summary.revision || 1),
                            changeCount: Number(data.summary.changeCount || 0),
                            canUndo: Boolean(data.summary.canUndo),
                            healthScore: Number(data.summary.healthScore ?? 100),
                          });
                          setNotice('Reverted last archive change.');
                        }
                      } catch {
                        setNotice('Could not undo archive change.');
                      }
                    }}
                    title="Undo last change"
                    aria-label="Undo last archive change"
                    className="w-6 h-6 rounded-full border border-border bg-background flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent cursor-pointer"
                  >
                    <RotateCcw className="w-3 h-3" />
                  </button>
                )}
                <a
                  href={`/api/zip/${encodeURIComponent(activeConvArchive.archiveId)}/export?manifest=1`}
                  download
                  className="inline-flex items-center gap-1 rounded-full bg-foreground text-background px-2.5 py-1 text-[11px] font-medium hover:opacity-85 transition-opacity"
                >
                  <Download className="w-3 h-3" />
                  <span>ZIP</span>
                </a>
              </div>
            </div>
          )}
          <div
            data-composer-shell
            onDragOver={(e) => {
              e.preventDefault();
              if (!isDraggingFile) setIsDraggingFile(true);
            }}
            onDragLeave={() => setIsDraggingFile(false)}
            onDrop={handleDropFile}
            className={`border bg-card rounded-[28px] transition-all duration-200 focus-within:border-foreground/30 focus-within:shadow-sm overflow-hidden ${
              isDraggingFile ? 'border-foreground/50 ring-2 ring-ring/25' : 'border-border'
            }`}
          >
            {(uploadedFile || pendingArchive) && (
              <div className="px-4 pt-3 flex flex-wrap items-center gap-2 animate-collapse-in">
                {pendingArchive && (
                  <FileAttachmentCard
                    name={pendingArchive.name}
                    subtitle={`${pendingArchive.extractedCount} files · ${pendingArchive.framework}`}
                    status="ready"
                    onRemove={handleRemoveArchive}
                  />
                )}
                {uploadedFile && (
                  <FileAttachmentCard
                    name={uploadedFile.name}
                    subtitle={uploadedFile.subtitle}
                    status={uploadedFile.status}
                    onRemove={handleRemoveUploadedFile}
                  />
                )}
              </div>
            )}

            <div className="relative">
              {!input && (
                <span className="pointer-events-none absolute left-4 top-3.5 text-[15px] text-muted-foreground/80 select-none">
                  Ask anything
                </span>
              )}
              <textarea
                ref={textareaRef}
                value={input}
                onChange={(e) => {
                  setInput(e.target.value);
                  autoResize();
                }}
                onKeyDown={handleKeyDown}
                rows={1}
                aria-label="Ask Hyper Copilot"
                className="w-full bg-transparent text-foreground text-[15px] leading-[1.5] resize-none outline-none min-h-[48px] max-h-[200px] pt-3.5 pb-2 px-4"
              />
            </div>

            <div className="flex items-center justify-between px-3 pb-3">
              <div className="flex items-center gap-1.5">
                <input
                  ref={fileRef}
                  type="file"
                  onChange={handleFileChange}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileRef.current?.click()}
                  title="Attach file or ZIP"
                  aria-label="Attach file"
                  className="w-9 h-9 rounded-full flex items-center justify-center border border-border/80 text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
                >
                  <Paperclip className="w-[16px] h-[16px]" />
                </button>
                <TaskModeSelector selectedMode={taskMode} onModeChange={setTaskMode} />
              </div>

              {isAgentRunning ? (
                <button
                  type="button"
                  onClick={stopAgent}
                  title="Stop generating"
                  aria-label="Stop generating"
                  className="w-9 h-9 rounded-full flex items-center justify-center bg-foreground text-background hover:opacity-85 transition-opacity cursor-pointer"
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                </button>
              ) : !hasContent ? (
                <button
                  type="button"
                  onClick={toggleVoice}
                  title={isListening ? 'Stop listening' : 'Voice input'}
                  aria-label={isListening ? 'Stop listening' : 'Voice input'}
                  className={`w-9 h-9 rounded-full flex items-center justify-center border transition-colors cursor-pointer ${
                    isListening
                      ? 'bg-destructive text-destructive-foreground border-destructive animate-pulse'
                      : 'border-border/80 text-muted-foreground hover:text-foreground hover:bg-accent'
                  }`}
                >
                  {isListening ? <MicOff className="w-[16px] h-[16px]" /> : <Mic className="w-[16px] h-[16px]" />}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => handleSubmit()}
                  disabled={isUploadingFile}
                  title={isUploadingFile ? 'Uploading file…' : 'Send message'}
                  aria-label={isUploadingFile ? 'Uploading file' : 'Send message'}
                  className="w-9 h-9 rounded-full flex items-center justify-center bg-foreground text-background hover:opacity-85 transition-opacity cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                >
                  <ArrowUp className="w-[17px] h-[17px]" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
      {activeConvArchive && activeConversation?.id && (
        <ArchiveManagerDrawer
          open={archiveManagerOpen}
          archive={activeConvArchive}
          onClose={() => setArchiveManagerOpen(false)}
          onArchiveUpdated={(meta) => setConversationArchive(activeConversation.id, meta)}
          onAskAboutFile={(p) => handleSubmit(p)}
          onNotice={setNotice}
        />
      )}
    </div>
  );
};
