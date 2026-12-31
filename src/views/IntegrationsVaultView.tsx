import React, { useState } from 'react';
import { KeyRound, Lock, Plus, Trash2 } from 'lucide-react';
import { useWorkspace } from '../lib/workspaceContext';
import { getAuthToken } from '../lib/firebase';

const INTEGRATIONS = [
  {
    name: 'GitHub',
    status: 'Public repos ready (no key needed)',
    desc: 'Inspect public repository trees, dependencies, and SEO files directly. Add an optional token in Secret Vault for private repository access.',
    optional: true,
  },
  {
    name: 'Firebase (Firestore & Auth)',
    status: 'Connected',
    desc: 'Primary multi-user database and Google Sign-In authentication with owner-isolated security rules.',
    optional: false,
  },
  {
    name: 'Gemini AI + Search & Maps Grounding',
    status: 'Server-side configured',
    desc: 'Central model registry powering orchestration, live Search grounding, Maps local SEO grounding, and fast alt-text suggestions.',
    optional: false,
  },
  {
    name: 'Google Search Console',
    status: 'Optional adapter',
    desc: 'Connect property metrics when authorized. Without it, Hyper Copilot clearly labels public SERP observations separately.',
    optional: true,
  },
  {
    name: 'Google Analytics',
    status: 'Optional adapter',
    desc: 'Optional traffic and conversion context adapter. Core crawling and technical auditing work without credentials.',
    optional: true,
  },
  {
    name: 'Hosting & DNS Providers',
    status: 'Read-only diagnostics ready',
    desc: 'Public DNS records, TLS certificates, and HTTP security headers are analyzed live. Zone edits or deploys require explicit authorization.',
    optional: true,
  },
];

export const IntegrationsView: React.FC = () => {
  const { setActiveModule } = useWorkspace();

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div>
        <h1 className="font-display text-2xl font-semibold text-slate-900 dark:text-white">
          Integrations
        </h1>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          All core SEO research, crawling, GitHub public inspection, and sandbox workflows run without requiring third-party credentials.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {INTEGRATIONS.map((intg) => (
          <div
            key={intg.name}
            className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-5 flex flex-col justify-between gap-4"
          >
            <div className="space-y-2">
              <div className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                {intg.name}
              </div>
              <div className="text-xs font-medium text-blue-600 dark:text-blue-400">
                {intg.status}
              </div>
              <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                {intg.desc}
              </p>
            </div>
            {intg.optional && (
              <button
                onClick={() => setActiveModule('vault')}
                className="self-start rounded-lg border border-slate-200 dark:border-[#2a3342] px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1a2230] cursor-pointer"
              >
                Manage optional credentials
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
};

export const SecretVaultView: React.FC = () => {
  const {
    serverHealth,
    secrets,
    saveSecretMeta,
    toggleSecretEnabled,
    deleteSecret,
    user,
    signInWithGoogle,
  } = useWorkspace();

  const [name, setName] = useState('');
  const [integration, setIntegration] = useState('github');
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [saving, setSaving] = useState(false);

  const vaultEnabled = Boolean(serverHealth?.vaultEncryptionConfigured);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMsg('');
    if (!name.trim() || !value.trim()) {
      setError('Both credential label and value are required.');
      return;
    }
    const token = await getAuthToken();
    if (!token) {
      setError('Sign in with Google first to store encrypted credentials.');
      return;
    }
    setSaving(true);
    try {
      const res = await fetch('/api/vault/encrypt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ value }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Encryption failed.');
      await saveSecretMeta({
        name: name.trim(),
        integration,
        maskedPreview: data.maskedPreview,
        ciphertext: data.ciphertext,
        iv: data.iv,
        authTag: data.authTag,
      });
      setName('');
      setValue('');
      setMsg('Credential encrypted with AES-256-GCM and stored. Plaintext was discarded.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not store secret.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <div>
        <h1 className="font-display text-2xl font-semibold text-slate-900 dark:text-white">
          Secret Vault
        </h1>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Optional encrypted credential store (AES-256-GCM). Plaintext secrets are never stored in Firestore, never returned to the browser, and excluded from AI chats, logs, and ZIP exports.
        </p>
      </div>

      {!vaultEnabled && (
        <div className="rounded-xl border border-amber-300 dark:border-amber-900/50 bg-amber-50 dark:bg-amber-950/20 p-4 flex items-start gap-3 text-xs text-amber-800 dark:text-amber-200">
          <Lock className="w-4 h-4 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <div className="font-semibold">Persistent encryption is safely paused</div>
            <p>
              Set <span className="font-mono">SECRET_VAULT_KEY</span> (16+ characters) in server environment secrets to enable AES-256-GCM persistence. Hyper Copilot refuses to store plaintext credentials.
            </p>
          </div>
        </div>
      )}

      {!user && (
        <div className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-4 flex items-center justify-between gap-4 text-xs">
          <span className="text-slate-600 dark:text-slate-400">Sign in with Google to scope credentials strictly to your account.</span>
          <button
            onClick={signInWithGoogle}
            className="rounded-lg bg-blue-600 px-3 py-1.5 font-medium text-white cursor-pointer"
          >
            Sign in
          </button>
        </div>
      )}

      <form
        onSubmit={handleAdd}
        className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-5 space-y-4"
      >
        <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
          Add encrypted integration credential
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <div>
            <label htmlFor="sec-name" className="block text-xs text-slate-500 mb-1">Label</label>
            <input
              id="sec-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="GitHub Private PAT"
              className="w-full rounded-lg border border-slate-200 dark:border-[#242c3b] bg-slate-50 dark:bg-[#0b0e13] px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
            />
          </div>
          <div>
            <label htmlFor="sec-intg" className="block text-xs text-slate-500 mb-1">Integration</label>
            <select
              id="sec-intg"
              value={integration}
              onChange={(e) => setIntegration(e.target.value)}
              className="w-full rounded-lg border border-slate-200 dark:border-[#242c3b] bg-slate-50 dark:bg-[#0b0e13] px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
            >
              <option value="github">GitHub</option>
              <option value="gsc">Google Search Console</option>
              <option value="analytics">Google Analytics</option>
              <option value="hosting">Hosting Provider</option>
              <option value="dns">DNS Provider</option>
              <option value="custom">Custom API</option>
            </select>
          </div>
          <div>
            <label htmlFor="sec-val" className="block text-xs text-slate-500 mb-1">Secret value</label>
            <input
              id="sec-val"
              type="password"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder="Encrypted server-side"
              autoComplete="new-password"
              className="w-full rounded-lg border border-slate-200 dark:border-[#242c3b] bg-slate-50 dark:bg-[#0b0e13] px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
            />
          </div>
        </div>
        {error && <p className="text-xs text-red-600 dark:text-red-400">{error}</p>}
        {msg && <p className="text-xs text-emerald-600 dark:text-emerald-400">{msg}</p>}
        <button
          type="submit"
          disabled={saving || !vaultEnabled}
          className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-40 cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
          Encrypt & save
        </button>
      </form>

      <div className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] divide-y divide-slate-100 dark:divide-[#1c222d]">
        {secrets.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500 space-y-2">
            <KeyRound className="w-6 h-6 mx-auto text-slate-400" />
            <p>No encrypted credentials stored in this project.</p>
          </div>
        ) : (
          secrets.map((sec) => (
            <div key={sec.id} className="p-4 flex flex-wrap items-center justify-between gap-4 text-xs">
              <div>
                <div className="font-semibold text-slate-900 dark:text-white">{sec.name}</div>
                <div className="text-slate-500 font-mono">
                  {sec.integration} · {sec.maskedPreview}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => toggleSecretEnabled(sec.id, !sec.enabled)}
                  className="rounded-md border border-slate-200 dark:border-[#2a3342] px-2.5 py-1 text-slate-700 dark:text-slate-200 cursor-pointer"
                >
                  {sec.enabled ? 'Disable' : 'Enable'}
                </button>
                <button
                  onClick={() => deleteSecret(sec.id)}
                  aria-label={`Delete secret ${sec.name}`}
                  className="p-1.5 text-slate-500 hover:text-red-600 cursor-pointer"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
};
