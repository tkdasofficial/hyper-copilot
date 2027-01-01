import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, CheckCircle2, AlertCircle, ExternalLink, Loader2 } from 'lucide-react';
import { BrandIcon } from '../components/BrandIcon';

type CallbackStatus = 'linking' | 'connected' | 'needs_installation' | 'error';

function isSafeGitHubInstallUrl(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' && parsed.hostname === 'github.com' && parsed.pathname.startsWith('/apps/');
  } catch {
    return false;
  }
}

export const GitHubCallbackView: React.FC<{ onDone: () => void }> = ({ onDone }) => {
  const [status, setStatus] = useState<CallbackStatus>('linking');
  const [message, setMessage] = useState('Linking GitHub integration...');
  const [githubLogin, setGithubLogin] = useState<string | null>(null);
  const [installUrl, setInstallUrl] = useState<string | null>(null);
  const startedRef = useRef(false);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;

    const params = new URLSearchParams(window.location.search);
    const code = params.get('code')?.trim() || '';
    const state = params.get('state')?.trim() || '';
    const oauthError = params.get('error')?.trim() || '';

    // Scrub sensitive OAuth query params from the visible URL immediately
    if (window.location.search) {
      window.history.replaceState({}, '', window.location.pathname);
    }

    if (oauthError) {
      setStatus('error');
      setMessage('GitHub authorization was cancelled or denied.');
      return;
    }

    if (!code || !/^[a-f0-9]{64}$/.test(state)) {
      setStatus('error');
      setMessage('Missing or invalid GitHub authorization callback parameters.');
      return;
    }

    (async () => {
      try {
        const res = await fetch('/api/github/integration/complete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ code, state }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          needsInstallation?: boolean;
          installAppUrl?: string | null;
          githubUser?: { login?: string };
        };
        if (!res.ok || data.ok === false) {
          setStatus('error');
          setMessage(data.error || 'Could not complete GitHub App authorization.');
          return;
        }
        const login = data.githubUser?.login || null;
        setGithubLogin(login);
        if (data.needsInstallation) {
          setInstallUrl(isSafeGitHubInstallUrl(data.installAppUrl) ? data.installAppUrl : null);
          setStatus('needs_installation');
          setMessage('Install the Hyper Copilot GitHub App on your repositories to finish connecting.');
        } else {
          setStatus('connected');
          setMessage(
            login
              ? `Connected GitHub account @${login}. Your Hyper Copilot session is unchanged.`
              : 'GitHub integration connected.',
          );
        }
      } catch {
        setStatus('error');
        setMessage('Could not reach the server to verify GitHub authorization.');
      }
    })();
  }, []);

  return (
    <div className="relative min-h-[100dvh] w-full bg-background text-foreground flex items-center justify-center p-4 sm:p-6">
      <div className="fixed top-4 left-4 flex items-center pointer-events-none z-10">
        <button
          type="button"
          onClick={onDone}
          aria-label="Back to chat"
          className="pointer-events-auto w-9 h-9 rounded-full border border-border bg-card hover:bg-accent flex items-center justify-center text-foreground transition-colors cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
        </button>
      </div>

      <main className="w-full max-w-[400px] rounded-[28px] border border-border bg-card p-7 sm:p-8 animate-card-enter text-center">
        <div className="flex flex-col items-center mb-6">
          <BrandIcon className="w-11 h-11 rounded-full border border-border/70 mb-4" />
          <h1 className="font-display text-[20px] font-semibold tracking-[-0.02em] text-foreground">
            {status === 'linking' && 'Connecting GitHub'}
            {status === 'connected' && 'GitHub connected'}
            {status === 'needs_installation' && 'Install GitHub App'}
            {status === 'error' && 'Connection failed'}
          </h1>
          {githubLogin && (
            <p className="mt-1 text-[13px] font-mono text-muted-foreground">@{githubLogin}</p>
          )}
        </div>

        <div className="flex flex-col items-center gap-4">
          {status === 'linking' && <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />}
          {status === 'connected' && <CheckCircle2 className="w-7 h-7 text-foreground" />}
          {status === 'needs_installation' && <ExternalLink className="w-6 h-6 text-foreground" />}
          {status === 'error' && <AlertCircle className="w-7 h-7 text-destructive" />}

          <p className="text-[13.5px] leading-relaxed text-muted-foreground">{message}</p>

          <div className="flex flex-col gap-2.5 w-full mt-2">
            {status === 'needs_installation' && installUrl && (
              <a
                href={installUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="h-11 w-full rounded-full bg-primary text-primary-foreground text-[14px] font-medium flex items-center justify-center gap-2 transition-opacity hover:opacity-90"
              >
                <span>Open GitHub App Setup</span>
                <ExternalLink className="w-4 h-4" />
              </a>
            )}

            <button
              type="button"
              onClick={onDone}
              className={
                status === 'needs_installation' && installUrl
                  ? 'h-11 w-full rounded-full border border-border bg-background hover:bg-accent text-foreground text-[14px] font-medium transition-colors cursor-pointer'
                  : 'h-11 w-full rounded-full bg-primary text-primary-foreground text-[14px] font-medium transition-opacity hover:opacity-90 cursor-pointer'
              }
            >
              Back to chat
            </button>
          </div>
        </div>
      </main>
    </div>
  );
};
