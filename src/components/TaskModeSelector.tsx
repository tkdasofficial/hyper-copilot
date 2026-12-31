import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Brain,
  FolderGit2,
  MapPin,
  MessageSquare,
  Plus,
  Search,
  Zap,
} from 'lucide-react';
import type { ModelTier } from '../types';

export type ChatTaskMode = 'general' | 'fast' | 'deep' | 'search' | 'maps' | 'repo';

interface TaskModeOption {
  id: ChatTaskMode;
  label: string;
  description: string;
  icon: React.ComponentType<{ className?: string }>;
  tier: ModelTier;
  useSearchGrounding: boolean;
  useMapsGrounding: boolean;
}

export const CHAT_TASK_MODES: TaskModeOption[] = [
  {
    id: 'general',
    label: 'General',
    description: 'Balanced agent with tools',
    icon: MessageSquare,
    tier: 'general',
    useSearchGrounding: false,
    useMapsGrounding: false,
  },
  {
    id: 'fast',
    label: 'Fast',
    description: 'Quick checks and answers',
    icon: Zap,
    tier: 'fast',
    useSearchGrounding: false,
    useMapsGrounding: false,
  },
  {
    id: 'deep',
    label: 'Deep Audit',
    description: 'In-depth technical analysis',
    icon: Brain,
    tier: 'deep',
    useSearchGrounding: false,
    useMapsGrounding: false,
  },
  {
    id: 'search',
    label: 'Search SEO',
    description: 'Live web search grounding',
    icon: Search,
    tier: 'general',
    useSearchGrounding: true,
    useMapsGrounding: false,
  },
  {
    id: 'maps',
    label: 'Maps SEO',
    description: 'Local Maps grounding',
    icon: MapPin,
    tier: 'general',
    useSearchGrounding: false,
    useMapsGrounding: true,
  },
  {
    id: 'repo',
    label: 'Code & Repo',
    description: 'GitHub and sandbox analysis',
    icon: FolderGit2,
    tier: 'deep',
    useSearchGrounding: false,
    useMapsGrounding: false,
  },
];

export const TaskModeSelector: React.FC<{
  selectedMode: ChatTaskMode;
  onModeChange: (mode: ChatTaskMode) => void;
}> = ({ selectedMode, onModeChange }) => {
  const [isOpen, setIsOpen] = useState(false);
  const [popupPos, setPopupPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (isOpen && buttonRef.current) {
      const rect = buttonRef.current.getBoundingClientRect();
      const composer = buttonRef.current.closest('[data-composer-shell]');
      const topAnchor = composer ? composer.getBoundingClientRect().top : rect.top;
      const popupWidth = 246;
      let left = rect.left;
      if (left < 10) left = 10;
      if (left + popupWidth > window.innerWidth - 10) left = window.innerWidth - 10 - popupWidth;
      setPopupPos({ top: topAnchor - 10, left });
    }
  }, [isOpen]);

  useEffect(() => {
    const handleOutside = (e: MouseEvent | TouchEvent) => {
      if (
        popupRef.current &&
        !popupRef.current.contains(e.target as Node) &&
        buttonRef.current &&
        !buttonRef.current.contains(e.target as Node)
      ) {
        setIsOpen(false);
      }
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsOpen(false);
    };
    if (isOpen) {
      document.addEventListener('mousedown', handleOutside);
      document.addEventListener('touchstart', handleOutside, { passive: true });
      document.addEventListener('keydown', handleEscape);
    }
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('touchstart', handleOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [isOpen]);

  const currentMode = CHAT_TASK_MODES.find((m) => m.id === selectedMode) || CHAT_TASK_MODES[0];
  const CurrentIcon = currentMode.icon;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setIsOpen((v) => !v)}
        aria-label={`Chat mode: ${currentMode.label}`}
        aria-expanded={isOpen}
        title={`Mode: ${currentMode.label}`}
        className={`h-9 rounded-full flex items-center justify-center border transition-all gap-1.5 cursor-pointer whitespace-nowrap shrink-0 ${
          selectedMode === 'general' ? 'w-9' : 'px-3.5'
        } ${
          isOpen
            ? 'bg-foreground text-background border-foreground shadow-sm'
            : 'border-border/80 text-muted-foreground hover:text-foreground hover:bg-accent'
        }`}
      >
        {selectedMode === 'general' ? (
          <Plus className={`w-[17px] h-[17px] transition-transform duration-200 ${isOpen ? 'rotate-45' : ''}`} />
        ) : (
          <>
            <CurrentIcon className="w-3.5 h-3.5 shrink-0" />
            <span className="text-[12.5px] font-medium leading-none">{currentMode.label}</span>
          </>
        )}
      </button>

      {isOpen &&
        createPortal(
          <>
            <div
              className="fixed inset-0 z-[9998] bg-background/25 sm:bg-transparent animate-fade-in"
              onClick={() => setIsOpen(false)}
              aria-hidden="true"
            />
            <div
              ref={popupRef}
              style={{
                position: 'fixed',
                top: popupPos.top,
                left: popupPos.left,
              }}
              className="w-[246px] bg-popover text-popover-foreground border border-border rounded-[26px] shadow-[0_20px_50px_-12px_rgba(0,0,0,0.28)] dark:shadow-[0_20px_60px_-12px_rgba(0,0,0,0.7)] z-[9999] overflow-hidden animate-pop-up p-1.5 space-y-0.5"
            >
              {CHAT_TASK_MODES.map((mode) => {
                const Icon = mode.icon;
                const isSelected = mode.id === selectedMode;
                return (
                  <button
                    key={mode.id}
                    type="button"
                    onClick={() => {
                      onModeChange(mode.id);
                      setIsOpen(false);
                    }}
                    className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-full text-left transition-colors cursor-pointer ${
                      isSelected
                        ? 'bg-accent text-foreground'
                        : 'text-muted-foreground hover:bg-accent/65 hover:text-foreground'
                    }`}
                  >
                    <span
                      className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 transition-colors ${
                        isSelected ? 'bg-foreground text-background' : 'bg-muted text-muted-foreground'
                      }`}
                    >
                      <Icon className="w-3.5 h-3.5" />
                    </span>
                    <div className="min-w-0">
                      <p className="text-[13px] font-medium leading-tight">{mode.label}</p>
                      <p className="text-[11px] text-muted-foreground leading-tight mt-0.5 truncate">
                        {mode.description}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          </>,
          document.body,
        )}
    </>
  );
};
