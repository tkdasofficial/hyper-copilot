/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState } from 'react';
import { Menu } from 'lucide-react';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Sidebar } from './components/Sidebar';
import { ProfileMenu } from './components/ProfileMenu';
import { OfflineIndicator, PWAInstallButton } from './components/PWAInstallButton';
import { WorkspaceProvider, useWorkspace } from './lib/workspaceContext';
import { AgentChatView } from './views/AgentChatView';
import { ArtifactsView } from './views/ArtifactsView';

const WorkspaceShell: React.FC = () => {
  const { activeConversation } = useWorkspace();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [view, setView] = useState<'chat' | 'artifacts'>('chat');

  const isChat = view === 'chat';
  const hasMessages = Boolean(activeConversation && activeConversation.messages.length > 0);
  const desktopTitle =
    view === 'artifacts' ? 'Artifacts' : hasMessages ? activeConversation!.title : '';

  return (
    <div className="flex h-[100dvh] bg-background text-foreground overflow-hidden">
      <Sidebar
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        view={view}
        onViewChange={setView}
      />

      <div className="flex flex-1 flex-col min-w-0">
        {/* Minimal 56px top bar aligned with sidebar brand row */}
        <header className="no-print flex h-14 shrink-0 items-center justify-between gap-4 border-b border-border/70 bg-background/90 backdrop-blur-sm px-4 sm:px-5">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => setSidebarOpen(true)}
              aria-label="Open navigation menu"
              className="p-2 -ml-2 rounded-lg text-muted-foreground hover:text-foreground hover:bg-accent transition-colors lg:hidden cursor-pointer shrink-0"
            >
              <Menu className="w-[18px] h-[18px]" />
            </button>
            <h2
              className="font-display text-[14px] font-semibold tracking-[-0.01em] text-foreground truncate max-w-[210px] sm:max-w-md lg:hidden"
            >
              {desktopTitle || 'Crawl Agent'}
            </h2>
            {desktopTitle && (
              <h2
                className="hidden lg:block font-display text-[14px] font-semibold tracking-[-0.01em] text-foreground truncate max-w-md"
                title={desktopTitle}
              >
                {desktopTitle}
              </h2>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <PWAInstallButton compact />
            <ProfileMenu onOpenArtifacts={() => setView('artifacts')} />
          </div>
        </header>

        <main
          className={
            isChat
              ? 'flex-1 flex flex-col min-h-0 overflow-hidden'
              : 'flex-1 overflow-y-auto px-4 py-6 sm:px-8 sm:py-8'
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
