import React, { useState } from 'react';
import { Download, Loader2, Play, Square, Trash2 } from 'lucide-react';
import { useWorkspace } from '../lib/workspaceContext';
import { getAuthToken } from '../lib/firebase';
import { downloadTextFile, makeId } from '../lib/utils';

const QUICK_COMMANDS = ['node -v', 'python3 --version', 'ls -la', 'pwd', 'date', 'uname -a'];

export const TerminalView: React.FC = () => {
  const { activeProject, terminalLogs, addTerminalLog, user, signInWithGoogle } = useWorkspace();
  const [command, setCommand] = useState('');
  const [running, setRunning] = useState(false);
  const [activeExecId, setActiveExecId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [clearedAt, setClearedAt] = useState<string | null>(null);

  const visibleLogs = clearedAt
    ? terminalLogs.filter((l) => l.startedAt > clearedAt)
    : terminalLogs;

  const runCommand = async (rawCmd?: string) => {
    const cmd = (rawCmd ?? command).trim();
    if (!cmd || running) return;
    setError('');

    const token = await getAuthToken();
    if (!token) {
      setError('Sign in with Google to run commands in your isolated project sandbox.');
      return;
    }

    const executionId = makeId('exec');
    setRunning(true);
    setActiveExecId(executionId);
    if (!rawCmd) setCommand('');

    try {
      const res = await fetch('/api/terminal/run', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          command: cmd,
          projectId: activeProject.id,
          executionId,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Terminal execution failed.');
      await addTerminalLog({
        id: data.executionId || executionId,
        command: data.command,
        stdout: data.stdout || '',
        stderr: data.stderr || '',
        exitCode: data.exitCode,
        durationMs: data.durationMs || 0,
        timedOut: Boolean(data.timedOut),
        cancelled: Boolean(data.cancelled),
        environment: data.environment || 'isolated-container-sandbox',
        startedAt: data.startedAt || new Date().toISOString(),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Execution failed.');
    } finally {
      setRunning(false);
      setActiveExecId(null);
    }
  };

  const handleCancel = async () => {
    if (!activeExecId) return;
    const token = await getAuthToken();
    if (!token) return;
    await fetch('/api/terminal/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ executionId: activeExecId, projectId: activeProject.id }),
    }).catch(() => {});
  };

  const handleDownloadLogs = () => {
    const content = visibleLogs
      .map(
        (l) =>
          `[${l.startedAt}] $ ${l.command} (exit ${l.exitCode ?? 'null'}, ${l.durationMs}ms)\n${l.stdout}${l.stderr ? `\nSTDERR:\n${l.stderr}` : ''}\n---`,
      )
      .join('\n');
    downloadTextFile('hyper-copilot-terminal-logs.txt', content || 'No logs recorded.');
  };

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-semibold text-slate-900 dark:text-white">
            Isolated Sandbox Terminal
          </h1>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Real container-local execution with allowlisted commands, stripped secrets environment, path confinement, and 15s timeout.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <a
            href="/api/terminal/python-bridge"
            download="crawl_agent_bridge.py"
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-[#2a3342] px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1a2230]"
          >
            <Download className="w-3.5 h-3.5" />
            Local Python Bridge
          </a>
          <button
            onClick={handleDownloadLogs}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-[#2a3342] px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1a2230] cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            Download logs
          </button>
          <button
            onClick={() => setClearedAt(new Date().toISOString())}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-[#2a3342] px-3 py-1.5 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#1a2230] cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
            Clear view
          </button>
        </div>
      </div>

      {!user && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300 dark:border-amber-900/50 bg-amber-50 dark:bg-amber-950/20 px-4 py-3 text-xs text-amber-800 dark:text-amber-200">
          <span>Sign in with Google to isolate sandbox execution per user and persist terminal logs to Firestore.</span>
          <button
            onClick={signInWithGoogle}
            className="rounded-lg bg-slate-900 dark:bg-slate-100 px-3 py-1.5 text-xs font-medium text-white dark:text-slate-900 cursor-pointer"
          >
            Sign in with Google
          </button>
        </div>
      )}

      {/* Quick chips */}
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <span className="text-slate-500 mr-1">Quick run:</span>
        {QUICK_COMMANDS.map((cmd) => (
          <button
            key={cmd}
            onClick={() => runCommand(cmd)}
            disabled={running}
            className="rounded-md border border-slate-200 dark:border-[#2a3342] bg-white dark:bg-[#10141a] px-2.5 py-1 font-mono text-slate-700 dark:text-slate-300 hover:border-blue-500/50 disabled:opacity-40 cursor-pointer"
          >
            {cmd}
          </button>
        ))}
      </div>

      {error && (
        <div className="rounded-lg border border-red-300 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 px-4 py-2.5 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {/* Terminal shell */}
      <div className="rounded-xl border border-slate-200 dark:border-[#222936] bg-slate-950 overflow-hidden">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            runCommand();
          }}
          className="flex items-center gap-2 border-b border-slate-800 px-4 py-2.5"
        >
          <span className="font-mono text-xs text-emerald-400 shrink-0">$</span>
          <input
            value={command}
            onChange={(e) => setCommand(e.target.value)}
            placeholder="node -v | python3 --version | ls -la | cat package.json"
            aria-label="Terminal command input"
            className="flex-1 bg-transparent font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none"
          />
          {running ? (
            <button
              type="button"
              onClick={handleCancel}
              className="inline-flex items-center gap-1.5 rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white cursor-pointer"
            >
              <Square className="w-3 h-3 fill-current" />
              Cancel
            </button>
          ) : (
            <button
              type="submit"
              disabled={!command.trim()}
              className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-40 cursor-pointer"
            >
              {running ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
              Run
            </button>
          )}
        </form>

        <div className="max-h-[520px] overflow-y-auto p-4 space-y-4 font-mono text-xs">
          {visibleLogs.length === 0 ? (
            <div className="text-slate-500 py-10 text-center">
              Ready. Allowed binaries: node, python3, python, npm, npx, ls, cat, head, tail, wc, grep, find, echo, pwd, date, uname, which, git.
            </div>
          ) : (
            visibleLogs.map((log) => (
              <div key={log.id} className="space-y-1.5 border-b border-slate-800/80 pb-3 last:border-0">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-emerald-400">
                    $ {log.command}
                  </div>
                  <div className="text-[11px] text-slate-500 tabular-nums">
                    exit {log.exitCode ?? 'null'} · {log.durationMs}ms · {new Date(log.startedAt).toLocaleTimeString()}
                  </div>
                </div>
                {log.stdout && (
                  <pre className="whitespace-pre-wrap break-words text-slate-200 leading-5">
                    {log.stdout}
                  </pre>
                )}
                {log.stderr && (
                  <pre className="whitespace-pre-wrap break-words text-red-400 leading-5">
                    {log.stderr}
                  </pre>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
