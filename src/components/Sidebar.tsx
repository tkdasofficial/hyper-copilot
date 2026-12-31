import React, { useMemo, useState } from 'react';
import {
  Check,
  Layers,
  LogIn,
  LogOut,
  Pencil,
  PenSquare,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { useWorkspace } from '../lib/workspaceContext';
import { extractArtifacts } from '../lib/artifacts';
import { BrandIcon } from './BrandIcon';

export const Sidebar: React.FC<{
  open: boolean;
  onClose: () => void;
  view: 'chat' | 'artifacts';
  onViewChange: (view: 'chat' | 'artifacts') => void;
}> = ({ open, onClose, view, onViewChange }) => {
  const {
    conversations,
    activeConversation,
    setActiveConversationId,
    newConversation,
    renameConversation,
    deleteConversation,
    crawlResult,
    domainDiagnostics,
    repoMetadata,
    user,
    signInWithGoogle,
    signOutUser,
  } = useWorkspace();

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState('');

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

  const filteredChats = searchQuery.trim()
    ? conversations.filter((c) => c.title.toLowerCase().includes(searchQuery.trim().toLowerCase()))
    : conversations;

  const handleNewChat = () => {
    newConversation();
    onViewChange('chat');
    onClose();
  };

  const handleOpenArtifacts = () => {
    onViewChange('artifacts');
    onClose();
  };

  const startRename = (id: string, title: string) => {
    setEditingId(id);
    setEditValue(title);
  };

  const confirmRename = () => {
    if (editingId && editValue.trim()) {
      renameConversation(editingId, editValue.trim());
    }
    setEditingId(null);
  };

  return (
    <>
      {open && (
        <div
          className="fixed inset-0 z-40 bg-background/60 backdrop-blur-sm lg:hidden animate-fade-in"
          onClick={onClose}
          aria-hidden="true"
        />
      )}
      <aside
        className={`fixed inset-y-0 left-0 z-50 flex w-[276px] lg:w-[252px] flex-col bg-sidebar border-r border-sidebar-border transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] lg:static lg:translate-x-0 shrink-0 ${
          open ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        {/* Brand row aligned with 56px top bar */}
        <div className="flex h-14 shrink-0 items-center justify-between px-4">
          <button
            type="button"
            onClick={handleNewChat}
            className="flex items-center gap-2.5 text-left cursor-pointer whitespace-nowrap rounded-full pr-2.5 py-1 hover:bg-sidebar-accent/70 transition-colors"
          >
            <BrandIcon className="w-7 h-7 rounded-full border border-border/80 shrink-0" imgClassName="p-[8%]" />
            <span className="font-display font-semibold tracking-[-0.015em] text-foreground text-[14.5px]">
              Hyper Copilot
            </span>
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close navigation menu"
            className="w-8 h-8 rounded-full flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-sidebar-accent transition-colors lg:hidden cursor-pointer"
          >
            <X className="w-[18px] h-[18px]" />
          </button>
        </div>

        {/* Primary drawer navigation */}
        <div className="px-2.5 pt-1 pb-2 space-y-1">
          <button
            type="button"
            onClick={handleNewChat}
            className="w-full h-10 flex items-center gap-2.5 px-3.5 rounded-full text-[13.5px] font-medium text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground transition-colors cursor-pointer"
          >
            <PenSquare className="w-4 h-4 shrink-0" />
            <span>New chat</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setSearchOpen((v) => !v);
              setSearchQuery('');
            }}
            className={`w-full h-10 flex items-center gap-2.5 px-3.5 rounded-full text-[13.5px] font-medium transition-colors cursor-pointer ${
              searchOpen
                ? 'bg-sidebar-accent text-sidebar-accent-foreground'
                : 'text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground'
            }`}
          >
            <Search className="w-4 h-4 shrink-0" />
            <span>Search</span>
          </button>
          {searchOpen && (
            <div className="px-0.5 py-1 animate-collapse-in">
              <div className="relative">
                <input
                  autoFocus
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search chats"
                  aria-label="Search chats"
                  className="w-full h-9 pl-3.5 pr-8 rounded-full text-[13px] bg-sidebar-accent/75 text-foreground placeholder:text-muted-foreground outline-none border border-sidebar-border focus:border-ring/50 transition-colors"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    aria-label="Clear search"
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-background/60 cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
            </div>
          )}

          <button
            type="button"
            onClick={handleOpenArtifacts}
            className={`w-full h-10 flex items-center gap-2.5 px-3.5 rounded-full text-[13.5px] font-medium transition-colors cursor-pointer ${
              view === 'artifacts'
                ? 'bg-sidebar-accent text-sidebar-accent-foreground'
                : 'text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground'
            }`}
          >
            <Layers className="w-4 h-4 shrink-0" />
            <span className="flex-1 text-left">Artifacts</span>
            {artifactCount > 0 && (
              <span className="text-[12px] font-mono tabular-nums text-muted-foreground">
                {artifactCount}
              </span>
            )}
          </button>
        </div>

        {/* Recent chats */}
        <div className="flex-1 overflow-y-auto px-2.5 pt-4 pb-3">
          {filteredChats.length > 0 ? (
            <div>
              <p className="px-3.5 pb-1.5 text-[11.5px] font-medium text-muted-foreground/75">
                {searchQuery ? 'Results' : 'Recent'}
              </p>
              <nav className="space-y-0.5" aria-label="Recent chats">
                {filteredChats.map((chat, idx) => {
                  const isActive = view === 'chat' && activeConversation?.id === chat.id;
                  return (
                    <div
                      key={chat.id}
                      style={{ animationDelay: `${Math.min(idx * 25, 200)}ms` }}
                      className="group relative animate-fade-in"
                    >
                      {editingId === chat.id ? (
                        <div className="flex items-center gap-1 px-0.5 py-0.5 animate-fade-in">
                          <input
                            autoFocus
                            value={editValue}
                            onChange={(e) => setEditValue(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') confirmRename();
                              if (e.key === 'Escape') setEditingId(null);
                            }}
                            className="flex-1 min-w-0 h-8 px-3 rounded-full text-[13px] bg-sidebar-accent text-foreground outline-none border border-ring/40"
                          />
                          <button
                            type="button"
                            onClick={confirmRename}
                            aria-label="Confirm rename"
                            className="w-7 h-7 rounded-full flex items-center justify-center text-foreground hover:bg-sidebar-accent cursor-pointer shrink-0"
                          >
                            <Check className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingId(null)}
                            aria-label="Cancel rename"
                            className="w-7 h-7 rounded-full flex items-center justify-center text-muted-foreground hover:bg-sidebar-accent cursor-pointer shrink-0"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-center gap-0.5">
                          <button
                            type="button"
                            onClick={() => {
                              setActiveConversationId(chat.id);
                              onViewChange('chat');
                              onClose();
                            }}
                            className={`flex-1 min-w-0 h-9 text-left px-3.5 rounded-full text-[13.5px] transition-colors truncate flex items-center cursor-pointer ${
                              isActive
                                ? 'bg-sidebar-accent text-sidebar-accent-foreground font-medium'
                                : 'text-sidebar-foreground hover:bg-sidebar-accent/70 hover:text-sidebar-accent-foreground'
                            }`}
                          >
                            <span className="truncate">{chat.title}</span>
                          </button>
                          <div className="hidden group-hover:flex items-center gap-0.5 pr-1 shrink-0 animate-fade-in">
                            <button
                              type="button"
                              onClick={() => startRename(chat.id, chat.title)}
                              aria-label="Rename chat"
                              className="w-7 h-7 rounded-full flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-sidebar-accent cursor-pointer"
                            >
                              <Pencil className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => deleteConversation(chat.id)}
                              aria-label="Delete chat"
                              className="w-7 h-7 rounded-full flex items-center justify-center text-muted-foreground hover:text-destructive hover:bg-destructive/10 cursor-pointer"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </nav>
            </div>
          ) : (
            <p className="px-3.5 text-[12.5px] text-muted-foreground/70 animate-fade-in">
              {searchQuery ? 'No matching chats' : 'No chats yet'}
            </p>
          )}
        </div>

        {/* Auth footer */}
        <div className="border-t border-sidebar-border/80 p-3">
          {user ? (
            <div className="flex items-center justify-between gap-2 pl-2 pr-1">
              <div className="min-w-0">
                <div className="truncate text-[13px] font-medium text-foreground">
                  {user.displayName || 'Account'}
                </div>
                <div className="truncate text-[11.5px] text-muted-foreground">{user.email}</div>
              </div>
              <button
                type="button"
                onClick={signOutUser}
                aria-label="Sign out"
                title="Sign out"
                className="w-9 h-9 rounded-full flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-sidebar-accent transition-colors cursor-pointer shrink-0"
              >
                <LogOut className="w-4 h-4" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={signInWithGoogle}
              className="flex h-10 w-full items-center justify-center gap-2 rounded-full border border-sidebar-border bg-background/70 px-4 text-[13px] font-medium text-foreground hover:bg-sidebar-accent transition-colors cursor-pointer"
            >
              <LogIn className="w-3.5 h-3.5 shrink-0" />
              <span className="whitespace-nowrap">Sign in with Google</span>
            </button>
          )}
        </div>
      </aside>
    </>
  );
};
