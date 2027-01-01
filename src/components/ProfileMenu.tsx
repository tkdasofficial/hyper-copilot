import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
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
  onOpenAuth?: () => void;
}> = ({ onOpenArtifacts, onOpenAuth }) => {
  const { user, signOutUser, theme, toggleTheme } = useWorkspace();
  const [open, setOpen] = useState(false);
  const [imgError, setImgError] = useState(false);
  const [pos, setPos] = useState<{ top: number; right: number }>({ top: 56, right: 16 });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const updatePosition = useCallback(() => {
    if (!triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const top = Math.min(rect.bottom + 10, window.innerHeight - 280);
    const right = Math.max(12, window.innerWidth - rect.right);
    setPos({ top, right });
  }, []);

  useEffect(() => {
    setImgError(false);
  }, [user?.photoURL]);

  useEffect(() => {
    if (!open) return;
    updatePosition();

    const onOutside = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node;
      if (
        panelRef.current &&
        !panelRef.current.contains(target) &&
        triggerRef.current &&
        !triggerRef.current.contains(target)
      ) {
        setOpen(false);
      }
    };
    const onEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onReposition = () => updatePosition();

    document.addEventListener('mousedown', onOutside);
    document.addEventListener('touchstart', onOutside, { passive: true });
    document.addEventListener('keydown', onEscape);
    window.addEventListener('resize', onReposition);
    window.addEventListener('scroll', onReposition, true);

    return () => {
      document.removeEventListener('mousedown', onOutside);
      document.removeEventListener('touchstart', onOutside);
      document.removeEventListener('keydown', onEscape);
      window.removeEventListener('resize', onReposition);
      window.removeEventListener('scroll', onReposition, true);
    };
  }, [open, updatePosition]);

  const showPhoto = Boolean(user?.photoURL && !imgError);

  return (
    <div className="relative">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label="Account and theme menu"
        aria-expanded={open}
        aria-haspopup="menu"
        className={`w-9 h-9 rounded-full border bg-card hover:bg-accent flex items-center justify-center overflow-hidden transition-all cursor-pointer ${
          open ? 'border-foreground/40 ring-2 ring-ring/20 scale-95' : 'border-border/80'
        }`}
      >
        {showPhoto ? (
          <img
            src={user!.photoURL!}
            alt={user?.displayName || 'Profile'}
            referrerPolicy="no-referrer"
            onError={() => setImgError(true)}
            className="w-full h-full object-cover"
          />
        ) : (
          <User className="w-4 h-4 text-foreground/85" />
        )}
      </button>

      {open &&
        createPortal(
          <>
            {/* Subtle click-shield backdrop prevents visual crossover with main screen text/elements */}
            <div
              className="fixed inset-0 z-[9998] bg-background/40 dark:bg-black/45 backdrop-blur-[2px] sm:bg-transparent sm:dark:bg-transparent sm:backdrop-blur-none animate-fade-in"
              onClick={() => setOpen(false)}
              aria-hidden="true"
            />
            <div
              ref={panelRef}
              role="menu"
              style={{
                position: 'fixed',
                top: `${pos.top}px`,
                right: `${pos.right}px`,
              }}
              className="z-[9999] w-[256px] rounded-[26px] border border-border bg-popover text-popover-foreground shadow-[0_20px_50px_-12px_rgba(0,0,0,0.28)] dark:shadow-[0_20px_60px_-12px_rgba(0,0,0,0.7)] p-2 animate-pop-in"
            >
              {/* User summary card */}
              <div className="flex items-center gap-3 px-2.5 py-2.5 mb-1 rounded-[20px] bg-accent/55">
                <div className="w-10 h-10 rounded-full border border-border bg-card flex items-center justify-center overflow-hidden shrink-0">
                  {showPhoto ? (
                    <img
                      src={user!.photoURL!}
                      alt={user?.displayName || 'Profile'}
                      referrerPolicy="no-referrer"
                      onError={() => setImgError(true)}
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <User className="w-4 h-4 text-foreground/80" />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  {user ? (
                    <>
                      <p className="text-[13.5px] font-semibold text-foreground truncate leading-tight">
                        {user.displayName || 'Account'}
                      </p>
                      <p className="text-[11.5px] text-muted-foreground truncate mt-0.5 leading-tight">
                        {user.email}
                      </p>
                    </>
                  ) : (
                    <>
                      <p className="text-[13.5px] font-semibold text-foreground leading-tight">
                        Guest
                      </p>
                      <p className="text-[11.5px] text-muted-foreground mt-0.5 leading-tight">
                        Local workspace
                      </p>
                    </>
                  )}
                </div>
              </div>

              {/* Action capsule items */}
              <div className="space-y-0.5">
                {onOpenArtifacts && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpen(false);
                      onOpenArtifacts();
                    }}
                    className="w-full h-11 flex items-center gap-2.5 px-2.5 rounded-full text-[13.5px] font-medium text-foreground hover:bg-accent transition-colors cursor-pointer text-left"
                  >
                    <span className="w-7 h-7 rounded-full bg-muted flex items-center justify-center shrink-0">
                      <Layers className="w-3.5 h-3.5 text-muted-foreground" />
                    </span>
                    <span>Artifacts</span>
                  </button>
                )}

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    toggleTheme();
                    setOpen(false);
                  }}
                  className="w-full h-11 flex items-center gap-2.5 px-2.5 rounded-full text-[13.5px] font-medium text-foreground hover:bg-accent transition-colors cursor-pointer text-left"
                >
                  <span className="w-7 h-7 rounded-full bg-muted flex items-center justify-center shrink-0">
                    {theme === 'dark' ? (
                      <Sun className="w-3.5 h-3.5 text-muted-foreground" />
                    ) : (
                      <Moon className="w-3.5 h-3.5 text-muted-foreground" />
                    )}
                  </span>
                  <span>{theme === 'dark' ? 'Light theme' : 'Dark theme'}</span>
                </button>
              </div>

              {user ? (
                <>
                  <div className="my-1.5 mx-2 border-t border-border/80" />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpen(false);
                      signOutUser();
                    }}
                    className="w-full h-11 flex items-center gap-2.5 px-2.5 rounded-full text-[13.5px] font-medium text-destructive hover:bg-destructive/10 transition-colors cursor-pointer text-left"
                  >
                    <span className="w-7 h-7 rounded-full bg-destructive/10 flex items-center justify-center shrink-0">
                      <LogOut className="w-3.5 h-3.5 text-destructive" />
                    </span>
                    <span>Sign out</span>
                  </button>
                </>
              ) : onOpenAuth ? (
                <>
                  <div className="my-1.5 mx-2 border-t border-border/80" />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpen(false);
                      onOpenAuth();
                    }}
                    className="w-full h-11 flex items-center gap-2.5 px-2.5 rounded-full text-[13.5px] font-medium text-foreground hover:bg-accent transition-colors cursor-pointer text-left"
                  >
                    <span className="w-7 h-7 rounded-full bg-muted flex items-center justify-center shrink-0">
                      <LogIn className="w-3.5 h-3.5 text-muted-foreground" />
                    </span>
                    <span>Sign in</span>
                  </button>
                </>
              ) : null}
            </div>
          </>,
          document.body,
        )}
    </div>
  );
};
