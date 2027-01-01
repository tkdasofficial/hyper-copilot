/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Menu } from 'lucide-react';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Sidebar } from './components/Sidebar';
import { ProfileMenu } from './components/ProfileMenu';
import { OfflineIndicator, PWAInstallButton } from './components/PWAInstallButton';
import { WorkspaceProvider, useWorkspace } from './lib/workspaceContext';
import { extractArtifacts } from './lib/artifacts';
import { AgentChatView } from './views/AgentChatView';
import { ArtifactsView } from './views/ArtifactsView';
import { AuthView } from './views/AuthView';
import { GitHubCallbackView } from './views/GitHubCallbackView';

function isAuthPathname(pathname: string): boolean {
  return pathname === '/auth' || pathname === '/auth/';
}

function isGitHubCallbackPathname(pathname: string): boolean {
  return pathname === '/auth/github/callback' || pathname === '/auth/github/callback/';
}

/**
 * Lightweight global tap/click ripple indicator rendered cleanly at the viewport layer
 * so every button, link, or interactive tap produces immediate tactile visual feedback.
 */
const GlobalTapRipple: React.FC = () => {
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced) return;

    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      const interactive = target.closest('button, a, [role="button"]');
      if (!interactive) return;
      if ((interactive as HTMLButtonElement).disabled) return;

      const dot = document.createElement('span');
      dot.className = 'tap-ripple-dot';
      dot.style.left = `${e.clientX}px`;
      dot.style.top = `${e.clientY}px`;
      document.body.appendChild(dot);

      const cleanup = () => {
        dot.remove();
      };
      dot.addEventListener('animationend', cleanup, { once: true });
      window.setTimeout(cleanup, 520);
    };

    document.addEventListener('pointerdown', handlePointerDown, { passive: true });
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, []);

  return null;
};

const WorkspaceShell: React.FC = () => {
  const {
    activeConversation,
    conversations,
    crawlResult,
    domainDiagnostics,
    repoMetadata,
  } = useWorkspace();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [view, setView] = useState<'chat' | 'artifacts' | 'auth' | 'github-callback'>(() => {
    if (typeof window === 'undefined') return 'chat';
    if (isGitHubCallbackPathname(window.location.pathname)) return 'github-callback';
    if (isAuthPathname(window.location.pathname)) return 'auth';
    return 'chat';
  });

  useEffect(() => {
    const onPopState = () => {
      if (isGitHubCallbackPathname(window.location.pathname)) setView('github-callback');
      else if (isAuthPathname(window.location.pathname)) setView('auth');
      else setView('chat');
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigateTo = (next: 'chat' | 'artifacts' | 'auth') => {
    const targetPath = next === 'auth' ? '/auth' : '/';
    if (typeof window !== 'undefined' && window.location.pathname !== targetPath) {
      window.history.pushState({}, '', targetPath);
    }
    setView(next);
  };

  const isChat = view === 'chat';
  const hasMessages = Boolean(activeConversation && activeConversation.messages.length > 0);
  const chatTitle = hasMessages ? activeConversation!.title : '';

  const artifactCount = useMemo(
    () =>
      extractArtifacts({
        conversations,
        crawlResult,
        domainDiagnostics,
        repoMetadata,
      }).length,
    [conversations, crawlResult, domainDiagnostics, repoMetadata],
  );

  if (view === 'github-callback') {
    return (
      <>
        <GlobalTapRipple />
        <GitHubCallbackView onDone={() => navigateTo('chat')} />
        <OfflineIndicator />
      </>
    );
  }

  if (view === 'auth') {
    return (
      <>
        <GlobalTapRipple />
        <AuthView
          onAuthenticated={() => navigateTo('chat')}
          onBack={() => navigateTo('chat')}
        />
        <OfflineIndicator />
      </>
    );
  }

  return (
    <div className="flex h-[100dvh] bg-background text-foreground overflow-hidden">
      <GlobalTapRipple />

      <Sidebar
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        view={view === 'artifacts' ? 'artifacts' : 'chat'}
        onViewChange={(next) => navigateTo(next)}
      />

      <div className="flex flex-1 flex-col min-w-0 relative">
        {/* Global 56px header: transforms cleanly for Artifacts (left back, center title, no profile button) */}
        <header className="no-print relative z-30 flex h-14 shrink-0 items-center justify-between gap-3 border-b border-border/70 bg-background/95 backdrop-blur-md px-3.5 sm:px-5">
          {isChat ? (
            <div
              key="header-chat"
              className="flex flex-1 items-center justify-between gap-3 min-w-0 animate-header-swap"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <button
                  type="button"
                  onClick={() => setSidebarOpen(true)}
                  aria-label="Open navigation menu"
                  className="w-9 h-9 rounded-full flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent transition-colors lg:hidden cursor-pointer shrink-0"
                >
                  <Menu className="w-[18px] h-[18px]" />
                </button>
                <h2 className="font-display text-[14.5px] font-semibold tracking-[-0.01em] text-foreground truncate max-w-[200px] sm:max-w-md lg:hidden">
                  {chatTitle || 'Hyper Copilot'}
                </h2>
                {chatTitle && (
                  <h2
                    key={activeConversation?.id}
                    className="hidden lg:block font-display text-[14.5px] font-semibold tracking-[-0.01em] text-foreground truncate max-w-md animate-fade-in"
                    title={chatTitle}
                  >
                    {chatTitle}
                  </h2>
                )}
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <PWAInstallButton compact />
                <ProfileMenu
                  onOpenArtifacts={() => navigateTo('artifacts')}
                  onOpenAuth={() => navigateTo('auth')}
                />
              </div>
            </div>
          ) : (
            <div
              key="header-artifacts"
              className="relative flex flex-1 items-center justify-between min-w-0 animate-header-swap"
            >
              <button
                type="button"
                onClick={() => setView('chat')}
                aria-label="Back to chat"
                className="w-9 h-9 rounded-full flex items-center justify-center border border-border/80 bg-card text-foreground hover:bg-accent transition-colors cursor-pointer shrink-0 z-10"
              >
                <ArrowLeft className="w-4 h-4" />
              </button>

              <h1 className="pointer-events-none absolute left-1/2 -translate-x-1/2 font-display text-[15px] font-semibold tracking-[-0.015em] text-foreground whitespace-nowrap">
                Artifacts
              </h1>

              <span className="text-[12.5px] font-mono tabular-nums text-muted-foreground px-2 whitespace-nowrap shrink-0">
                {artifactCount} {artifactCount === 1 ? 'item' : 'items'}
              </span>
            </div>
          )}
        </header>

        <main
          key={view}
          className={
            isChat
              ? 'relative z-10 flex-1 flex flex-col min-h-0 overflow-hidden animate-page-enter'
              : 'relative z-10 flex-1 overflow-y-auto px-4 py-5 sm:px-8 sm:py-7 animate-page-enter'
          }
        >
          {isChat ? (
            <AgentChatView />
          ) : (
            <ArtifactsView onBackToChat={() => setView('chat')} />
          )}
        </main>
      </div>

      <OfflineIndicator />
    </div>
  );
};

export default function App() {
  return (
    <ErrorBoundary>
      <WorkspaceProvider>
        <WorkspaceShell />
      </WorkspaceProvider>
    </ErrorBoundary>
  );
}
