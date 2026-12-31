import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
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
  FileText,
  Flag,
  FolderGit2,
  Globe,
  Image as ImageIcon,
  Link2,
  MapPin,
  Mic,
  MicOff,
  Paperclip,
  Search,
  ShieldCheck,
  Square,
  Terminal,
  ThumbsDown,
  ThumbsUp,
  TrendingUp,
  Volume2,
  VolumeX,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import { useWorkspace } from '../lib/workspaceContext';
import { downloadTextFile, isValidSafeUrl } from '../lib/utils';
import { segmentAssistantMessage, type ClassifiedSegment } from '../lib/responseClassifier';
import { FormatPreviewCard } from '../components/FormatPreviewCard';
import { CHAT_TASK_MODES, TaskModeSelector, type ChatTaskMode } from '../components/TaskModeSelector';
import { BrandIcon } from '../components/BrandIcon';
import type { AgentActivityEvent, ChatMessage } from '../types';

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

const useSegmentedTypewriter = (segments: ClassifiedSegment[], enabled: boolean) => {
  const [charCounts, setCharCounts] = useState<number[]>(() =>
    enabled ? segments.map(() => 0) : segments.map((s) => s.content.length),
  );
  const [allDone, setAllDone] = useState(!enabled);
  const rafRef = useRef(0);
  const startRef = useRef(0);

  const timing = useMemo(() => {
    let offset = 0;
    return segments.map((s) => {
      const cps = s.type === 'deliverable' ? 280 : 120;
      const duration = Math.max(0.08, s.content.length / cps);
      const start = offset;
      offset += duration;
      return { cps, duration, start, len: s.content.length };
    });
  }, [segments]);

  useEffect(() => {
    if (!enabled) {
      setCharCounts(segments.map((s) => s.content.length));
      setAllDone(true);
      return;
    }
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced) {
      setCharCounts(segments.map((s) => s.content.length));
      setAllDone(true);
      return;
    }
    setCharCounts(segments.map(() => 0));
    setAllDone(false);
    startRef.current = performance.now();
    const totalDuration = timing.reduce((a, t) => a + t.duration, 0);

    const tick = (now: number) => {
      const elapsed = (now - startRef.current) / 1000;
      const counts = timing.map((t) => {
        if (elapsed < t.start) return 0;
        return Math.min(Math.floor((elapsed - t.start) * t.cps), t.len);
      });
      setCharCounts(counts);
      if (elapsed < totalDuration) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        setCharCounts(segments.map((s) => s.content.length));
        setAllDone(true);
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

/* ── Tool execution event cards ── */
const ToolEventsList: React.FC<{ events: AgentActivityEvent[] }> = ({ events }) => {
  const [open, setOpen] = useState(false);
  if (!events.length) return null;
  return (
    <div className="rounded-[22px] border border-border bg-card overflow-hidden animate-card-enter">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between px-4 py-2.5 text-xs text-muted-foreground hover:text-foreground hover:bg-accent/40 transition-colors cursor-pointer"
      >
        <span className="font-medium">
          {events.length} {events.length === 1 ? 'tool step' : 'tool steps'} executed
        </span>
        {open ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
      </button>
      {open && (
        <div className="divide-y divide-border border-t border-border animate-collapse-in">
          {events.map((evt) => (
            <div key={evt.id} className="px-4 py-2.5 text-xs flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="font-medium text-foreground truncate">{evt.label}</div>
                <div className="text-[11px] text-muted-foreground truncate">
                  {evt.tool} · {evt.detail}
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
  isNew: boolean;
  onNotice: (text: string) => void;
}> = ({ message, previousUserPrompt, isNew, onNotice }) => {
  const isUser = message.role === 'user';
  const [copied, setCopied] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [feedback, setFeedback] = useState<'up' | 'down' | null>(null);
  const [reported, setReported] = useState(false);
  const mountedRef = useRef(false);

  const shouldAnimate = isNew && !isUser && !mountedRef.current;
  useEffect(() => {
    mountedRef.current = true;
  }, []);

  const segments = useMemo(
    () => (isUser ? [] : segmentAssistantMessage(message.content, previousUserPrompt)),
    [isUser, message.content, previousUserPrompt],
  );
  const { charCounts, allDone } = useSegmentedTypewriter(segments, shouldAnimate);

  const handleCopy = () => {
    navigator.clipboard.writeText(message.content).catch(() => {});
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
    const plain = message.content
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
              <div className="mb-1.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <Paperclip className="w-3 h-3" />
                <span className="truncate">{message.attachmentName}</span>
              </div>
            )}
            <p className="leading-relaxed whitespace-pre-wrap break-words">{message.content}</p>
          </div>
        </div>
      ) : (
        <div className="space-y-3 w-full">
          {message.events && message.events.length > 0 && <ToolEventsList events={message.events} />}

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

          {message.content && allDone && (
            <div className="flex items-center gap-1 pt-0.5 animate-fade-in">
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
                  setFeedback((prev) => (prev === 'up' ? null : 'up'));
                  onNotice('Feedback saved.');
                }}
                title="Good response"
                aria-label="Good response"
                className={`w-8 h-8 rounded-full flex items-center justify-center transition-colors cursor-pointer ${
                  feedback === 'up'
                    ? 'bg-accent text-foreground'
                    : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                }`}
              >
                <ThumbsUp className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setFeedback((prev) => (prev === 'down' ? null : 'down'));
                  onNotice('Thanks — feedback recorded.');
                }}
                title="Needs improvement"
                aria-label="Needs improvement"
                className={`w-8 h-8 rounded-full flex items-center justify-center transition-colors cursor-pointer ${
                  feedback === 'down'
                    ? 'bg-accent text-foreground'
                    : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                }`}
              >
                <ThumbsDown className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setReported(true);
                  onNotice('Response flagged for review.');
                }}
                disabled={reported}
                title="Flag response"
                aria-label="Flag response"
                className={`w-8 h-8 rounded-full flex items-center justify-center transition-colors cursor-pointer disabled:opacity-50 ${
                  reported ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                }`}
              >
                <Flag className="w-3.5 h-3.5" />
              </button>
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

export const AgentChatView: React.FC = () => {
  const {
    activeConversation,
    isAgentRunning,
    stopAgent,
    sendAgentMessage,
    prefillPrompt,
    setPrefillPrompt,
  } = useWorkspace();

  const [input, setInput] = useState('');
  const [taskMode, setTaskMode] = useState<ChatTaskMode>('general');
  const [attachment, setAttachment] = useState<{ name: string; content: string } | null>(null);
  const [thinkingPhase, setThinkingPhase] = useState<ThinkingPhase>('thinking');
  const [isListening, setIsListening] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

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
  const [newMessageIds, setNewMessageIds] = useState<Set<string>>(new Set());

  // Track genuinely newly arrived assistant messages for smooth typewriter reveal
  useEffect(() => {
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
  }, [messages]);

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
    const text = (customPrompt ?? input).trim();
    if (!text || isAgentRunning) return;
    if (isListening && recognitionRef.current) {
      recognitionRef.current.stop();
      setIsListening(false);
    }
    const modeId = overrideMode ?? taskMode;
    const modeCfg = CHAT_TASK_MODES.find((m) => m.id === modeId) || CHAT_TASK_MODES[0];

    setThinkingPhase(detectThinkingPhase(text, modeId));
    setInput('');
    transcriptRef.current = '';
    const attached = attachment;
    setAttachment(null);
    if (textareaRef.current) textareaRef.current.style.height = 'auto';

    await sendAgentMessage({
      prompt: text,
      tier: modeCfg.tier,
      useSearchGrounding: modeCfg.useSearchGrounding,
      useMapsGrounding: modeCfg.useMapsGrounding,
      attachment: attached || undefined,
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

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.name.toLowerCase().endsWith('.zip')) {
      try {
        const zip = await JSZip.loadAsync(file);
        const paths = Object.keys(zip.files)
          .filter((p) => !zip.files[p].dir)
          .filter((p) => !/(^|\/)(\.env|id_rsa|.*\.pem|.*\.key|credentials\.json)/i.test(p));
        const treePreview = paths.slice(0, 120).join('\n');
        const pkgFile = paths.find((p) => /(^|\/)package\.json$/i.test(p));
        let pkgText = '';
        if (pkgFile) {
          pkgText = `\n\n${pkgFile}:\n${(await zip.files[pkgFile].async('string')).slice(0, 1800)}`;
        }
        setAttachment({
          name: file.name,
          content: `ZIP Archive Summary (${paths.length} non-secret files):\n${treePreview}${pkgText}`,
        });
        setNotice(`Attached ${file.name} (${paths.length} files indexed).`);
      } catch {
        setNotice('Could not read that ZIP archive.');
      }
      return;
    }
    if (file.size > 400_000) {
      setNotice('Please attach text or code files under 400 KB.');
      return;
    }
    const content = await file.text();
    setAttachment({ name: file.name, content });
  };

  const hasContent = input.trim().length > 0 || Boolean(attachment);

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
              return (
                <MessageItem
                  key={msg.id}
                  message={msg}
                  previousUserPrompt={prevUser}
                  isNew={newMessageIds.has(msg.id)}
                  onNotice={setNotice}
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
          <div
            data-composer-shell
            className="border border-border bg-card rounded-[28px] transition-all duration-200 focus-within:border-foreground/30 focus-within:shadow-sm overflow-hidden"
          >
            {attachment && (
              <div className="px-4 pt-3 animate-collapse-in">
                <div className="inline-flex items-center gap-2 rounded-full border border-border bg-accent pl-3 pr-1.5 py-1 text-[12px] text-foreground">
                  <Paperclip className="w-3 h-3 text-muted-foreground" />
                  <span className="truncate max-w-[200px]">{attachment.name}</span>
                  <button
                    type="button"
                    onClick={() => setAttachment(null)}
                    aria-label="Remove attachment"
                    className="w-5 h-5 rounded-full flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-background/60 cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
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
                  accept=".txt,.md,.html,.htm,.css,.js,.ts,.tsx,.jsx,.json,.xml,.csv,.svg,.zip"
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
                  title="Send message"
                  aria-label="Send message"
                  className="w-9 h-9 rounded-full flex items-center justify-center bg-foreground text-background hover:opacity-85 transition-opacity cursor-pointer"
                >
                  <ArrowUp className="w-[17px] h-[17px]" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
