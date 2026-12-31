import React from 'react';
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { LogIn, LogOut, Moon, Sun } from 'lucide-react';
import { useWorkspace } from '../lib/workspaceContext';
import { PWAInstallButton } from '../components/PWAInstallButton';
import type { ModelTier } from '../types';

export const MonitoringView: React.FC = () => {
  const { monitoringSnapshots, setActiveModule } = useWorkspace();

  const chartData = monitoringSnapshots.map((s) => ({
    label: new Date(s.recordedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    Overall: s.overall,
    Technical: s.technical,
    OnPage: s.onPage,
    Indexability: s.indexability,
  }));

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div>
        <h1 className="font-display text-2xl font-semibold text-slate-900 dark:text-white">
          Monitoring
        </h1>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Track Hyper Copilot heuristic health scores and issue counts across repeated live audits.
        </p>
      </div>

      {chartData.length === 0 ? (
        <div className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-10 text-center space-y-3">
          <p className="text-sm text-slate-600 dark:text-slate-400">
            No monitoring snapshots recorded yet. Run an audit to record your baseline measurement.
          </p>
          <button
            onClick={() => setActiveModule('explorer')}
            className="rounded-lg bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-700 cursor-pointer"
          >
            Run baseline audit
          </button>
        </div>
      ) : (
        <>
          <div className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-5 space-y-4">
            <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
              Audit Health Score History
            </h2>
            <div className="h-72 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={chartData}>
                  <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.18)" />
                  <XAxis dataKey="label" tick={{ fontSize: 11, fill: '#94a3b8' }} />
                  <YAxis domain={[0, 100]} tick={{ fontSize: 11, fill: '#94a3b8' }} />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: '#10141a',
                      borderColor: '#242c3b',
                      borderRadius: '8px',
                      fontSize: '12px',
                    }}
                  />
                  <Line type="monotone" dataKey="Overall" stroke="#3b82f6" strokeWidth={2} />
                  <Line type="monotone" dataKey="Technical" stroke="#10b981" strokeWidth={1.5} />
                  <Line type="monotone" dataKey="OnPage" stroke="#f59e0b" strokeWidth={1.5} />
                </LineChart>
              </ResponsiveContainer>
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] overflow-hidden">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 dark:bg-[#141a24] text-slate-500">
                <tr>
                  <th className="px-4 py-2.5 font-medium">Recorded</th>
                  <th className="px-3 py-2.5 font-medium text-right">Overall</th>
                  <th className="px-3 py-2.5 font-medium text-right">Technical</th>
                  <th className="px-3 py-2.5 font-medium text-right">On-Page</th>
                  <th className="px-3 py-2.5 font-medium text-right">Pages</th>
                  <th className="px-3 py-2.5 font-medium text-right">Issues</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-[#1c222d]">
                {monitoringSnapshots.map((s) => (
                  <tr key={s.id}>
                    <td className="px-4 py-2.5 text-slate-700 dark:text-slate-300">
                      {new Date(s.recordedAt).toLocaleString()}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums">{s.overall}</td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums">{s.technical}</td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums">{s.onPage}</td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums">{s.pagesAnalyzed}</td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums">{s.issueCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
};

export const SettingsView: React.FC = () => {
  const {
    theme,
    toggleTheme,
    defaultModelTier,
    setDefaultModelTier,
    serverHealth,
    user,
    authError,
    signInWithGoogle,
    signOutUser,
  } = useWorkspace();

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <div>
        <h1 className="font-display text-2xl font-semibold text-slate-900 dark:text-white">
          Settings
        </h1>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Configure appearance, default Gemini model tier, PWA installation, and account session.
        </p>
      </div>

      {/* Appearance */}
      <section className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-white">Appearance</h2>
          <p className="text-xs text-slate-500 mt-0.5">Switch between dark engineering workspace and light reading theme.</p>
        </div>
        <button
          onClick={toggleTheme}
          className="inline-flex items-center gap-2 rounded-lg border border-slate-200 dark:border-[#2a3342] px-3.5 py-2 text-xs font-medium text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1a2230] cursor-pointer"
        >
          {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          <span>{theme === 'dark' ? 'Switch to light' : 'Switch to dark'}</span>
        </button>
      </section>

      {/* Model registry */}
      <section className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
              Default AI Model Tier
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">Configured centrally via the server model registry.</p>
          </div>
          <select
            value={defaultModelTier}
            onChange={(e) => setDefaultModelTier(e.target.value as ModelTier)}
            className="rounded-lg border border-slate-200 dark:border-[#242c3b] bg-slate-50 dark:bg-[#0b0e13] px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
          >
            <option value="fast">Fast (Economical)</option>
            <option value="general">General + Grounding</option>
            <option value="deep">Deep Analysis (High Thinking)</option>
          </select>
        </div>
        {serverHealth && (
          <div className="pt-2 border-t border-slate-100 dark:border-[#1c222d] grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
            {Object.values(serverHealth.models).map((m) => (
              <div key={m.tier} className="rounded-lg bg-slate-50 dark:bg-[#0d1117] p-3">
                <div className="font-medium text-slate-800 dark:text-slate-200">{m.label}</div>
                <div className="font-mono text-[11px] text-blue-600 dark:text-blue-400 mt-0.5">{m.id}</div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Install PWA */}
      <section className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
            Progressive Web App
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">Install Hyper Copilot as a standalone desktop or mobile app.</p>
        </div>
        <PWAInstallButton />
      </section>

      {/* Account */}
      <section className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
            Account & Data Sync
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            {user ? `Signed in as ${user.displayName} (${user.email})` : 'Sign in with Google to persist projects, audits, jobs, and terminal logs to Cloud Firestore.'}
          </p>
          {authError && <p className="text-xs text-red-600 dark:text-red-400 mt-1">{authError}</p>}
        </div>
        {user ? (
          <button
            onClick={signOutUser}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-200 dark:border-[#2a3342] px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 cursor-pointer"
          >
            <LogOut className="w-4 h-4" />
            Sign out
          </button>
        ) : (
          <button
            onClick={signInWithGoogle}
            className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-blue-700 cursor-pointer"
          >
            <LogIn className="w-4 h-4" />
            Sign in with Google
          </button>
        )}
      </section>
    </div>
  );
};
