import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Loader2, Moon, Sun } from 'lucide-react';
import { BrandIcon } from '../components/BrandIcon';
import { useWorkspace } from '../lib/workspaceContext';

const OTP_LENGTH = 8;

const GoogleMark: React.FC = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" className="shrink-0">
    <path
      fill="#4285F4"
      d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47a5.53 5.53 0 0 1-2.4 3.63v3h3.86c2.26-2.09 3.56-5.17 3.56-8.87Z"
    />
    <path
      fill="#34A853"
      d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09A12 12 0 0 0 12 24Z"
    />
    <path
      fill="#FBBC05"
      d="M5.27 14.29a7.17 7.17 0 0 1 0-4.58V6.62H1.29a12 12 0 0 0 0 10.76l3.98-3.09Z"
    />
    <path
      fill="#EA4335"
      d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.29 6.62l3.98 3.09c.95-2.85 3.6-4.96 6.73-4.96Z"
    />
  </svg>
);

const GitHubMark: React.FC = () => (
  <svg
    width="18"
    height="18"
    viewBox="0 0 24 24"
    fill="currentColor"
    aria-hidden="true"
    className="shrink-0"
  >
    <path d="M12 0C5.37 0 0 5.37 0 12c0 5.3 3.44 9.8 8.21 11.39.6.11.82-.26.82-.58v-2.03c-3.34.73-4.04-1.61-4.04-1.61-.55-1.39-1.33-1.76-1.33-1.76-1.09-.74.08-.73.08-.73 1.2.09 1.84 1.24 1.84 1.24 1.07 1.83 2.81 1.3 3.5.99.1-.78.42-1.3.76-1.6-2.67-.3-5.47-1.34-5.47-5.93 0-1.31.47-2.38 1.24-3.22-.13-.3-.54-1.52.11-3.18 0 0 1.01-.32 3.3 1.23a11.5 11.5 0 0 1 6 0c2.29-1.55 3.3-1.23 3.3-1.23.65 1.66.24 2.88.12 3.18.77.84 1.23 1.91 1.23 3.22 0 4.61-2.81 5.63-5.48 5.92.43.37.81 1.1.81 2.22v3.29c0 .32.22.7.83.58A12 12 0 0 0 24 12c0-6.63-5.37-12-12-12Z" />
  </svg>
);

export const AuthView: React.FC<{
  onAuthenticated: () => void;
  onBack: () => void;
}> = ({ onAuthenticated, onBack }) => {
  const { theme, toggleTheme, refreshAuthSession } = useWorkspace();
  const [step, setStep] = useState<'email' | 'otp'>('email');
  const [email, setEmail] = useState('');
  const [digits, setDigits] = useState<string[]>(() => Array(OTP_LENGTH).fill(''));
  const [busy, setBusy] = useState<'email' | 'otp' | 'google' | 'github' | 'resend' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);

  const otpRefs = useRef<Array<HTMLInputElement | null>>([]);
  const popupRef = useRef<Window | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setTimeout(() => setCooldown((c) => Math.max(0, c - 1)), 1000);
    return () => window.clearTimeout(timer);
  }, [cooldown]);

  useEffect(() => {
    if (step === 'otp') {
      const id = window.setTimeout(() => otpRefs.current[0]?.focus(), 40);
      return () => window.clearTimeout(id);
    }
  }, [step]);

  useEffect(() => {
    const handleMessage = async (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (!popupRef.current || event.source !== popupRef.current) return;

      if (event.data?.type === 'OAUTH_AUTH_SUCCESS') {
        stopPolling();
        popupRef.current = null;
        setBusy(null);
        setError(null);
        await refreshAuthSession();
        onAuthenticated();
      } else if (event.data?.type === 'OAUTH_AUTH_ERROR') {
        stopPolling();
        popupRef.current = null;
        setBusy(null);
        setError(typeof event.data.error === 'string' ? event.data.error : 'Sign-in failed.');
      }
    };

    window.addEventListener('message', handleMessage);
    return () => {
      window.removeEventListener('message', handleMessage);
      stopPolling();
    };
  }, [onAuthenticated, refreshAuthSession, stopPolling]);

  const sendOtpCode = async (targetEmail: string, mode: 'email' | 'resend') => {
    setError(null);
    setBusy(mode);
    try {
      const resp = await fetch('/api/auth/email/send-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email: targetEmail }),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        error?: string;
        cooldownSec?: number;
        retryAfterSec?: number;
      };
      if (!resp.ok) {
        if (typeof data.retryAfterSec === 'number') setCooldown(data.retryAfterSec);
        throw new Error(data.error || 'Could not send code.');
      }
      setCooldown(data.cooldownSec ?? 30);
      setDigits(Array(OTP_LENGTH).fill(''));
      setStep('otp');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send code.');
    } finally {
      setBusy(null);
    }
  };

  const handleEmailSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = email.trim();
    if (!cleaned || !cleaned.includes('@')) {
      setError('Enter a valid email address.');
      return;
    }
    await sendOtpCode(cleaned, 'email');
  };

  const handleVerifySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const code = digits.join('');
    if (!/^\d{8}$/.test(code)) {
      setError('Enter all 8 digits.');
      return;
    }
    setError(null);
    setBusy('otp');
    try {
      const resp = await fetch('/api/auth/email/verify-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email: email.trim(), token: code }),
      });
      const data = (await resp.json().catch(() => ({}))) as { error?: string };
      if (!resp.ok) {
        throw new Error(data.error || 'Invalid or expired code.');
      }
      await refreshAuthSession();
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Verification failed.');
    } finally {
      setBusy(null);
    }
  };

  const handleOAuth = async (provider: 'google' | 'github') => {
    setError(null);
    setBusy(provider);
    try {
      const resp = await fetch(`/api/auth/${provider}/url`, { credentials: 'include' });
      const data = (await resp.json().catch(() => ({}))) as { url?: string; error?: string };
      if (!resp.ok || !data.url) {
        throw new Error(data.error || 'Sign-in is not configured.');
      }

      const popup = window.open(data.url, 'oauth_popup', 'width=600,height=700');
      if (!popup) {
        setBusy(null);
        setError('Allow popups to continue.');
        return;
      }

      popupRef.current = popup;
      stopPolling();
      pollTimerRef.current = window.setInterval(async () => {
        if (!popup.closed) return;
        stopPolling();
        popupRef.current = null;
        setBusy(null);
        const signedIn = await refreshAuthSession();
        if (signedIn) onAuthenticated();
      }, 500);
    } catch (err) {
      setBusy(null);
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    }
  };

  const updateDigit = (index: number, raw: string) => {
    const numeric = raw.replace(/\D/g, '');
    setError(null);
    if (!numeric) {
      setDigits((prev) => {
        const next = [...prev];
        next[index] = '';
        return next;
      });
      return;
    }

    if (numeric.length > 1) {
      setDigits((prev) => {
        const next = [...prev];
        for (let i = 0; i < numeric.length && index + i < OTP_LENGTH; i++) {
          next[index + i] = numeric[i];
        }
        return next;
      });
      const targetIdx = Math.min(index + numeric.length, OTP_LENGTH - 1);
      otpRefs.current[targetIdx]?.focus();
      return;
    }

    setDigits((prev) => {
      const next = [...prev];
      next[index] = numeric;
      return next;
    });
    if (index < OTP_LENGTH - 1) {
      otpRefs.current[index + 1]?.focus();
    }
  };

  const handleOtpKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace' && !digits[index] && index > 0) {
      otpRefs.current[index - 1]?.focus();
    } else if (e.key === 'ArrowLeft' && index > 0) {
      e.preventDefault();
      otpRefs.current[index - 1]?.focus();
    } else if (e.key === 'ArrowRight' && index < OTP_LENGTH - 1) {
      e.preventDefault();
      otpRefs.current[index + 1]?.focus();
    }
  };

  const handleOtpPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, OTP_LENGTH);
    if (!pasted) return;
    e.preventDefault();
    setError(null);
    setDigits(() => {
      const next = Array(OTP_LENGTH).fill('');
      for (let i = 0; i < pasted.length; i++) next[i] = pasted[i];
      return next;
    });
    otpRefs.current[Math.min(pasted.length, OTP_LENGTH - 1)]?.focus();
  };

  const isDisabled = busy !== null;
  const otpComplete = digits.every((d) => /^\d$/.test(d));

  return (
    <div className="relative min-h-[100dvh] w-full bg-background text-foreground flex items-center justify-center p-4 sm:p-6">
      <div className="fixed top-4 left-4 right-4 flex items-center justify-between pointer-events-none z-10">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back"
          className="pointer-events-auto w-9 h-9 rounded-full border border-border bg-card hover:bg-accent flex items-center justify-center text-foreground transition-colors cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
        </button>

        <button
          type="button"
          onClick={toggleTheme}
          aria-label="Toggle theme"
          className="pointer-events-auto w-9 h-9 rounded-full border border-border bg-card hover:bg-accent flex items-center justify-center text-foreground transition-colors cursor-pointer"
        >
          {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
        </button>
      </div>

      <main className="w-full max-w-[400px] rounded-[28px] border border-border bg-card p-7 sm:p-8 animate-card-enter">
        <div className="flex flex-col items-center text-center mb-7">
          <BrandIcon className="w-11 h-11 rounded-full border border-border/70 mb-4" />
          <h1 className="font-display text-[22px] font-semibold tracking-[-0.02em] text-foreground leading-tight">
            {step === 'email' ? 'Sign in' : 'Enter code'}
          </h1>
          {step === 'otp' && (
            <p className="mt-1.5 text-[13px] text-muted-foreground truncate max-w-full" title={email}>
              {email.trim()}
            </p>
          )}
        </div>

        {step === 'email' ? (
          <div className="flex flex-col gap-5">
            <form onSubmit={handleEmailSubmit} className="flex flex-col gap-3" noValidate>
              <label htmlFor="auth-email" className="sr-only">
                Email
              </label>
              <input
                id="auth-email"
                type="email"
                inputMode="email"
                autoComplete="email"
                placeholder="Email address"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  if (error) setError(null);
                }}
                disabled={isDisabled}
                className="h-11 w-full rounded-full border border-input bg-background px-4 text-[14px] text-foreground placeholder:text-muted-foreground/70 transition-colors focus:border-foreground/50 disabled:opacity-60"
              />
              <button
                type="submit"
                disabled={isDisabled}
                className="h-11 w-full rounded-full bg-primary text-primary-foreground text-[14px] font-medium flex items-center justify-center whitespace-nowrap transition-opacity hover:opacity-90 disabled:opacity-60 cursor-pointer"
              >
                {busy === 'email' ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Continue'}
              </button>
            </form>

            <div className="flex items-center gap-3" aria-hidden="true">
              <span className="h-px flex-1 bg-border" />
              <span className="text-[12px] text-muted-foreground leading-none">or</span>
              <span className="h-px flex-1 bg-border" />
            </div>

            <div className="flex flex-col gap-2.5">
              <button
                type="button"
                onClick={() => handleOAuth('google')}
                disabled={isDisabled}
                className="h-11 w-full rounded-full border border-border bg-background hover:bg-accent text-foreground text-[14px] font-medium grid grid-cols-[18px_1fr_18px] items-center px-4 whitespace-nowrap transition-colors disabled:opacity-60 cursor-pointer"
              >
                {busy === 'google' ? (
                  <Loader2 className="w-[18px] h-[18px] animate-spin" />
                ) : (
                  <GoogleMark />
                )}
                <span className="text-center">Google</span>
                <span aria-hidden="true" />
              </button>

              <button
                type="button"
                onClick={() => handleOAuth('github')}
                disabled={isDisabled}
                className="h-11 w-full rounded-full border border-border bg-background hover:bg-accent text-foreground text-[14px] font-medium grid grid-cols-[18px_1fr_18px] items-center px-4 whitespace-nowrap transition-colors disabled:opacity-60 cursor-pointer"
              >
                {busy === 'github' ? (
                  <Loader2 className="w-[18px] h-[18px] animate-spin" />
                ) : (
                  <GitHubMark />
                )}
                <span className="text-center">GitHub</span>
                <span aria-hidden="true" />
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleVerifySubmit} className="flex flex-col gap-4" noValidate>
            <div
              className="grid grid-cols-8 gap-1.5 sm:gap-2 w-full"
              role="group"
              aria-label="8-digit verification code"
            >
              {digits.map((digit, index) => (
                <input
                  key={index}
                  ref={(el) => {
                    otpRefs.current[index] = el;
                  }}
                  type="text"
                  inputMode="numeric"
                  autoComplete={index === 0 ? 'one-time-code' : 'off'}
                  maxLength={OTP_LENGTH}
                  value={digit}
                  aria-label={`Digit ${index + 1}`}
                  disabled={isDisabled}
                  onChange={(e) => updateDigit(index, e.target.value)}
                  onKeyDown={(e) => handleOtpKeyDown(index, e)}
                  onPaste={handleOtpPaste}
                  onFocus={(e) => e.currentTarget.select()}
                  className="h-11 w-full min-w-0 rounded-[12px] border border-input bg-background text-center font-mono tabular-nums text-[16px] font-medium text-foreground transition-colors focus:border-foreground/60 disabled:opacity-60"
                />
              ))}
            </div>

            <button
              type="submit"
              disabled={isDisabled || !otpComplete}
              className="h-11 w-full rounded-full bg-primary text-primary-foreground text-[14px] font-medium flex items-center justify-center whitespace-nowrap transition-opacity hover:opacity-90 disabled:opacity-50 cursor-pointer"
            >
              {busy === 'otp' ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Verify'}
            </button>

            <div className="flex items-center justify-between pt-0.5 text-[13px]">
              <button
                type="button"
                disabled={isDisabled}
                onClick={() => {
                  setStep('email');
                  setDigits(Array(OTP_LENGTH).fill(''));
                  setError(null);
                }}
                className="text-muted-foreground hover:text-foreground transition-colors whitespace-nowrap disabled:opacity-50 cursor-pointer"
              >
                Back
              </button>

              <button
                type="button"
                disabled={isDisabled || cooldown > 0}
                onClick={() => sendOtpCode(email.trim(), 'resend')}
                className="text-muted-foreground hover:text-foreground transition-colors tabular-nums whitespace-nowrap disabled:opacity-50 cursor-pointer"
              >
                {busy === 'resend' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin inline" />
                ) : cooldown > 0 ? (
                  `Resend (${cooldown}s)`
                ) : (
                  'Resend'
                )}
              </button>
            </div>
          </form>
        )}

        {error && (
          <p
            role="alert"
            className="mt-4 text-center text-[12.5px] leading-snug text-destructive"
          >
            {error}
          </p>
        )}
      </main>
    </div>
  );
};
