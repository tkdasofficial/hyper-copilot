import React, { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Copy } from 'lucide-react';
import { isValidSafeUrl } from '../lib/utils';

const CodeBlock: React.FC<{ className?: string; children?: React.ReactNode }> = ({
  className,
  children,
}) => {
  const [copied, setCopied] = useState(false);
  const text = String(children ?? '').replace(/\n$/, '');
  const lang = /language-(\w+)/.exec(className || '')?.[1] || '';

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard denial
    }
  };

  return (
    <div className="my-3 overflow-hidden rounded-lg border border-slate-200 dark:border-[#222936] bg-slate-950">
      <div className="flex items-center justify-between border-b border-slate-800 px-3 py-1.5 text-xs text-slate-400">
        <span className="font-mono">{lang || 'text'}</span>
        <button
          onClick={copy}
          className="inline-flex items-center gap-1.5 text-slate-400 hover:text-slate-100 transition-colors cursor-pointer"
        >
          {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      <pre className="overflow-x-auto p-3.5 text-xs leading-relaxed text-slate-100 font-mono">
        <code>{text}</code>
      </pre>
    </div>
  );
};

export const MarkdownRenderer: React.FC<{ content: string }> = ({ content }) => {
  return (
    <div className="prose-sm max-w-none text-slate-800 dark:text-slate-200 leading-relaxed space-y-2.5 break-words">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          h1: ({ children }) => <h1 className="font-display text-lg font-semibold text-slate-900 dark:text-white pt-2">{children}</h1>,
          h2: ({ children }) => <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white pt-2">{children}</h2>,
          h3: ({ children }) => <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100 pt-1">{children}</h3>,
          p: ({ children }) => <p className="text-sm leading-6 text-slate-700 dark:text-slate-200">{children}</p>,
          ul: ({ children }) => <ul className="list-disc pl-5 space-y-1 text-sm text-slate-700 dark:text-slate-200">{children}</ul>,
          ol: ({ children }) => <ol className="list-decimal pl-5 space-y-1 text-sm text-slate-700 dark:text-slate-200">{children}</ol>,
          li: ({ children }) => <li className="leading-6">{children}</li>,
          a: ({ href, children }) => {
            if (!href || !isValidSafeUrl(href)) return <span>{children}</span>;
            return (
              <a
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className="text-blue-600 dark:text-blue-400 underline underline-offset-2 hover:text-blue-500"
              >
                {children}
              </a>
            );
          },
          table: ({ children }) => (
            <div className="my-3 overflow-x-auto rounded-lg border border-slate-200 dark:border-[#222936]">
              <table className="w-full text-left text-xs border-collapse">{children}</table>
            </div>
          ),
          thead: ({ children }) => (
            <thead className="bg-slate-100 dark:bg-[#161b23] text-slate-700 dark:text-slate-300">{children}</thead>
          ),
          th: ({ children }) => <th className="px-3 py-2 font-semibold border-b border-slate-200 dark:border-[#222936]">{children}</th>,
          td: ({ children }) => <td className="px-3 py-2 border-b border-slate-100 dark:border-[#1c222d] text-slate-700 dark:text-slate-300">{children}</td>,
          blockquote: ({ children }) => (
            <blockquote className="rounded-lg border border-slate-200 dark:border-[#222936] bg-slate-50 dark:bg-[#131820] px-3.5 py-2 text-xs text-slate-600 dark:text-slate-300">
              {children}
            </blockquote>
          ),
          code: ({ className, children }) => {
            const isBlock = Boolean(className) || String(children).includes('\n');
            if (isBlock) {
              return <CodeBlock className={className}>{children}</CodeBlock>;
            }
            return (
              <code className="rounded bg-slate-100 dark:bg-[#1c2330] px-1.5 py-0.5 font-mono text-[12px] text-slate-800 dark:text-blue-300">
                {children}
              </code>
            );
          },
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
};
