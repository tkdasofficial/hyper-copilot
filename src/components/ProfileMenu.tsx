import React, { useEffect, useRef, useState } from 'react';
import {
  Layers,
  LogIn,
  LogOut,
  Moon,
  Sun,
  User,
} from 'lucide-react';
import { useWorkspace } from '../lib/workspaceContext';

export const ProfileMenu: React.FC<{
  onOpenArtifacts?: () => void;
}> = ({ onOpenArtifacts }) => {
  const { user, signInWithGoogle, signOutUser, theme, toggleTheme } = useWorkspace();
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    if (open) {
      document.addEventListener('mousedown', onOutside);
      document.addEventListener('keydown', onEscape);
    }
    return () => {
      document.removeEventListener('mousedown', onOutside);
      document.removeEventListener('keydown', onEscape);
    };
  }, [open]);

  return (
    <div ref={menuRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label="Account and theme menu"
        aria-expanded={open}
        className="w-8 h-8 rounded-full border border-border/80 bg-card hover:bg-accent flex items-center justify-center overflow-hidden transition-colors cursor-pointer"
      >
        {user?.photoURL ? (
          <img src={user.photoURL} alt={user.displayName || 'Profile'} className="w-full h-full object-cover" />
        ) : (
          <User className="w-4 h-4 text-foreground/80" />
        )}
      </button>

      {open && (
        <div className="absolute right-0 mt-2 w-52 rounded-xl border border-border bg-popover text-popover-foreground shadow-lg z-50 p-1.5 animate-fade-in">
          <div className="px-2.5 py-2 border-b border-border/80 mb-1">
            {user ? (
              <>
                <p className="text-[13px] font-medium text-foreground truncate">{user.displayName || 'Account'}</p>
                <p className="text-[11.5px] text-muted-foreground truncate">{user.email}</p>
              </>
            ) : (
              <p className="text-[13px] font-medium text-foreground">Guest</p>
            )}
          </div>

          {onOpenArtifacts && (
            <button
              type="button"
              onClick={() => {
                onOpenArtifacts();
                setOpen(false);
              }}
              className="w-full h-9 flex items-center gap-2.5 px-2.5 rounded-lg text-[13px] text-foreground hover:bg-accent transition-colors cursor-pointer text-left"
            >
              <Layers className="w-4 h-4 text-muted-foreground shrink-0" />
              <span>Artifacts</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              toggleTheme();
              setOpen(false);
            }}
            className="w-full h-9 flex items-center gap-2.5 px-2.5 rounded-lg text-[13px] text-foreground hover:bg-accent transition-colors cursor-pointer text-left"
          >
            {theme === 'dark' ? (
              <Sun className="w-4 h-4 text-muted-foreground shrink-0" />
            ) : (
              <Moon className="w-4 h-4 text-muted-foreground shrink-0" />
            )}
            <span>{theme === 'dark' ? 'Light theme' : 'Dark theme'}</span>
          </button>

          <div className="my-1 border-t border-border/80" />

          {user ? (
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                signOutUser();
              }}
              className="w-full h-9 flex items-center gap-2.5 px-2.5 rounded-lg text-[13px] text-destructive hover:bg-accent transition-colors cursor-pointer text-left"
            >
              <LogOut className="w-4 h-4 shrink-0" />
              <span>Sign out</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                signInWithGoogle();
              }}
              className="w-full h-9 flex items-center gap-2.5 px-2.5 rounded-lg text-[13px] font-medium text-foreground hover:bg-accent transition-colors cursor-pointer text-left"
            >
              <LogIn className="w-4 h-4 shrink-0" />
              <span>Sign in with Google</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
};
