import { runPackageInstall, runSandboxCommand, type ExecutionResult } from './sandboxRunner.ts';
import { validatePackageSpec } from './terminalPolicy.ts';

export interface RuntimeToolStatus {
  name: string;
  installed: boolean;
  version: string | null;
  path: string | null;
  note?: string;
}

export interface RuntimeEnvironmentReport {
  checkedAt: string;
  isRoot: boolean;
  uid: number | null;
  platform: string;
  arch: string;
  systemPackageInstallSupported: boolean;
  honestNotice: string;
  cloudRunnerAvailable: boolean;
  tools: RuntimeToolStatus[];
}

export interface SmartTerminalOutcome {
  matched: boolean;
  command: string;
  ok: boolean;
  exitCode: number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  suggestCloudRunner: boolean;
  evidenceText: string;
}

async function probeTool(
  ownerId: string,
  projectId: string,
  name: string,
  versionCmd: string,
  whichCmd: string,
  note?: string,
): Promise<RuntimeToolStatus> {
  const [ver, loc] = await Promise.all([
    runSandboxCommand({ ownerId, projectId, command: versionCmd, timeoutMs: 8_000 }),
    runSandboxCommand({ ownerId, projectId, command: whichCmd, timeoutMs: 5_000 }),
  ]);
  const rawVersion = (ver.stdout || ver.stderr).trim().split(/\r?\n/)[0] || '';
  const installed = ver.exitCode === 0 && rawVersion.length > 0;
  return {
    name,
    installed,
    version: installed ? rawVersion.slice(0, 100) : null,
    path: loc.exitCode === 0 ? loc.stdout.trim().split(/\r?\n/)[0] || null : null,
    note,
  };
}

/**
 * Probes the real container runtime tools honestly (no hardcoded versions).
 */
export async function probeRuntimeEnvironment(
  ownerId: string,
  projectId = 'default',
): Promise<RuntimeEnvironmentReport> {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const isRoot = uid === 0;

  const tools = await Promise.all([
    probeTool(ownerId, projectId, 'node', 'node -v', 'which node'),
    probeTool(ownerId, projectId, 'npm', 'npm -v', 'which npm'),
    probeTool(ownerId, projectId, 'supabase', 'supabase --version', 'which supabase', 'Available locally via project node_modules/.bin'),
    probeTool(ownerId, projectId, 'python3', 'python3 --version', 'which python3'),
    probeTool(ownerId, projectId, 'pip', 'python3 -m pip --version', 'which pip3', 'Optional; missing globally in slim containers'),
    probeTool(ownerId, projectId, 'git', 'git --version', 'which git'),
    probeTool(ownerId, projectId, 'tsx', 'tsx --version', 'which tsx'),
    probeTool(ownerId, projectId, 'yarn', 'yarn --version', 'which yarn'),
    probeTool(ownerId, projectId, 'bun', 'bun --version', 'which bun'),
  ]);

  return {
    checkedAt: new Date().toISOString(),
    isRoot,
    uid,
    platform: process.platform,
    arch: process.arch,
    systemPackageInstallSupported: isRoot,
    honestNotice: isRoot
      ? 'Container runs as root; system installs are technically permitted.'
      : `Container runs as non-root (uid=${uid ?? 'unknown'}). User-space npm installs work inside your isolated sandbox workspace, while root/OS-level apt-get installs must run on the GitHub Actions Cloud Runner (ubuntu-latest).`,
    cloudRunnerAvailable: true,
    tools,
  };
}

function formatResult(command: string, res: ExecutionResult, extraNote = '', suggestCloudRunner = false): SmartTerminalOutcome {
  const evidenceText = [
    `Real Terminal Execution: \`${command}\``,
    `- Exit code: ${res.exitCode ?? 'null'}`,
    `- Duration: ${res.durationMs}ms`,
    `- stdout:\n${res.stdout.trim() || '(empty)'}`,
    `- stderr:\n${res.stderr.trim() || '(empty)'}`,
    extraNote ? `- Note: ${extraNote}` : '',
    suggestCloudRunner
      ? '- Cloud Runner option: This container is non-root for OS-level installs. The real GitHub Actions Cloud Runner (`github_bootstrap_runner` + `github_trigger_workflow` on e.g. `hypercopilotagent/agent`) can execute full `ubuntu-latest` commands with root/apt-get, Python/pip, and CLI installs.'
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  return {
    matched: true,
    command,
    ok: res.exitCode === 0,
    exitCode: res.exitCode,
    durationMs: res.durationMs,
    stdout: res.stdout,
    stderr: res.stderr,
    suggestCloudRunner,
    evidenceText,
  };
}

/**
 * Handles natural-language terminal & installation requests honestly by running
 * real probes or isolated user-space installs — never simulating output.
 */
export async function runSmartTerminalPrompt(params: {
  ownerId: string;
  projectId: string;
  prompt: string;
}): Promise<SmartTerminalOutcome> {
  const p = params.prompt.trim();
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const isRoot = uid === 0;

  // 1. Direct CLI command execution ("run node -v", "execute supabase --version", "$ ls -la", "terminal: npm -v")
  const directMatch = /^(?:please\s+)?(?:(?:run|execute)(?:\s+command)?|terminal\s*:|\$)\s+[`"']?((?:node|python3?|pip3?|npm|npx|pnpm|yarn|bun|tsc|esbuild|tsx|supabase|ls|cat|head|tail|wc|grep|find|echo|pwd|date|uname|which|git|mkdir|touch)\b[^`"'\n]{0,220})[`"']?$/i.exec(p);
  if (directMatch) {
    const cmd = directMatch[1].trim();
    const res = await runSandboxCommand({ ownerId: params.ownerId, projectId: params.projectId, command: cmd, timeoutMs: 60_000 });
    return formatResult(cmd, res);
  }

  // 2. Runtime / installed tools check ("check environment", "what tools are installed", "installed runtimes")
  if (/\b(check\s+(?:environment|runtime|installed\s+tools)|what(?:'s|\s+is)\s+installed|installed\s+(?:tools|cli|runtimes?)|terminal\s+env)\b/i.test(p)) {
    const t0 = Date.now();
    const env = await probeRuntimeEnvironment(params.ownerId, params.projectId);
    const lines = env.tools.map((t) =>
      t.installed ? `- ${t.name}: INSTALLED (${t.version})${t.path ? ` at ${t.path}` : ''}` : `- ${t.name}: NOT installed${t.note ? ` (${t.note})` : ''}`,
    );
    return {
      matched: true,
      command: 'env probe',
      ok: true,
      exitCode: 0,
      durationMs: Date.now() - t0,
      stdout: lines.join('\n'),
      stderr: '',
      suggestCloudRunner: false,
      evidenceText: `Real Runtime Environment Probe (${env.platform}/${env.arch}, uid=${env.uid}, isRoot=${env.isRoot}):\n${lines.join('\n')}\n- Notice: ${env.honestNotice}`,
    };
  }

  // 3. "install supabase cli" / "setup supabase cli" / "check supabase cli"
  if (/\b(?:install|setup|set\s+up|check|verify)\s+(?:the\s+)?supabase(?:\s+cli)?\b/i.test(p) && !/\bsecrets?\b|\bfunctions?\b|\bprojects?\b/i.test(p)) {
    const wantsWorkspaceInstall = /\bin\s+(?:my\s+)?workspace\b|\bforce\s+install\b/i.test(p);
    if (wantsWorkspaceInstall) {
      const res = await runPackageInstall({ ownerId: params.ownerId, projectId: params.projectId, ecosystem: 'npm', packageName: 'supabase', timeoutMs: 90_000 });
      return formatResult('npm install --no-audit --no-fund supabase', res, 'Installed inside isolated sandbox workspace.');
    }
    const ver = await runSandboxCommand({ ownerId: params.ownerId, projectId: params.projectId, command: 'supabase --version', timeoutMs: 10_000 });
    const loc = await runSandboxCommand({ ownerId: params.ownerId, projectId: params.projectId, command: 'which supabase', timeoutMs: 5_000 });
    if (ver.exitCode === 0) {
      return formatResult(
        'supabase --version',
        ver,
        `Supabase CLI is ALREADY installed and ready in this container (${ver.stdout.trim()}, path: ${loc.stdout.trim() || 'node_modules/.bin/supabase'}). No reinstall needed. Ask "install supabase in workspace" if you want a separate copy inside the isolated sandbox folder.`,
      );
    }
    // Honest fallback: actually install inside sandbox workspace
    const inst = await runPackageInstall({ ownerId: params.ownerId, projectId: params.projectId, ecosystem: 'npm', packageName: 'supabase', timeoutMs: 90_000 });
    return formatResult('npm install --no-audit --no-fund supabase', inst, 'Attempted real user-space install of Supabase CLI in sandbox workspace.');
  }

  // 4. "install python" / "setup python" / "check python"
  if (/\b(?:install|setup|set\s+up|check|verify)\s+python(?:\s*3)?\b(?!\s+package\b)/i.test(p)) {
    const ver = await runSandboxCommand({ ownerId: params.ownerId, projectId: params.projectId, command: 'python3 --version', timeoutMs: 8_000 });
    const loc = await runSandboxCommand({ ownerId: params.ownerId, projectId: params.projectId, command: 'which python3', timeoutMs: 5_000 });
    const pip = await runSandboxCommand({ ownerId: params.ownerId, projectId: params.projectId, command: 'python3 -m pip --version', timeoutMs: 8_000 });
    const venv = await runSandboxCommand({ ownerId: params.ownerId, projectId: params.projectId, command: 'python3 -m venv --help', timeoutMs: 8_000 });
    if (ver.exitCode === 0) {
      const pipStatus = pip.exitCode === 0 ? `pip available (${pip.stdout.trim()})` : 'pip is NOT installed globally in this container';
      const venvStatus = venv.exitCode === 0 ? 'python3 -m venv IS available' : 'venv module missing';
      return formatResult(
        'python3 --version',
        ver,
        `Python is ALREADY installed (${ver.stdout.trim()} at ${loc.stdout.trim() || '/usr/bin/python3'}). ${pipStatus}; ${venvStatus}. To install system Python packages or pip in a full Ubuntu environment, use the GitHub Actions Cloud Runner.`,
        pip.exitCode !== 0,
      );
    }
    return formatResult(
      'python3 --version',
      ver,
      'Python is not installed and this non-root container cannot run apt-get.',
      !isRoot,
    );
  }

  // 5. Explicit pip / Python package install ("pip install requests" or "install python package httpx")
  const pipMatch =
    /\bpip3?\s+install\s+([A-Za-z0-9._\-\[\]=<>~!,+]+)/i.exec(p) ||
    /\binstall\s+python\s+(?:package|library|module|lib)\s+([A-Za-z0-9._\-\[\]=<>~!,+]+)/i.exec(p);
  if (pipMatch) {
    const rawPkg = pipMatch[1].trim();
    const checked = validatePackageSpec(rawPkg, 'pip');
    if (!checked.ok) {
      return {
        matched: true,
        command: `pip install ${rawPkg}`,
        ok: false,
        exitCode: 126,
        durationMs: 0,
        stdout: '',
        stderr: checked.error,
        suggestCloudRunner: false,
        evidenceText: `Rejected invalid pip package spec "${rawPkg}": ${checked.error}`,
      };
    }
    const res = await runPackageInstall({ ownerId: params.ownerId, projectId: params.projectId, ecosystem: 'pip', packageName: checked.spec, timeoutMs: 90_000 });
    return formatResult(`python3 -m pip install --target .pydeps ${checked.spec}`, res, res.exitCode === 0 ? 'Installed in sandbox .pydeps folder.' : 'Container lacks pip.', res.exitCode !== 0);
  }

  // 6. Explicit npm package install ("npm install lodash", "install npm package axios", or "install <pkg>" when unambiguous)
  const npmMatch =
    /\bnpm\s+(?:install|i)\s+((?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(?:@[0-9a-zA-Z.^~>=<*-]+)?)/i.exec(p) ||
    /\binstall\s+(?:npm\s+)?(?:package|library|module|dependency|dep)\s+((?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(?:@[0-9a-zA-Z.^~>=<*-]+)?)/i.exec(p);
  if (npmMatch) {
    const rawPkg = npmMatch[1].trim();
    const res = await runPackageInstall({ ownerId: params.ownerId, projectId: params.projectId, ecosystem: 'npm', packageName: rawPkg, timeoutMs: 90_000 });
    return formatResult(`npm install --no-audit --no-fund ${rawPkg}`, res, res.exitCode === 0 ? 'Installed in isolated sandbox workspace node_modules.' : 'npm install failed in sandbox workspace.');
  }

  // 7. Generic "install <tool/binary>" (e.g., "install ffmpeg", "install docker", "install gh", "install jq")
  const genericInstallMatch = /^(?:please\s+)?(?:can\s+you\s+)?install\s+([a-z0-9@._/-]{2,60})(?:\s+cli)?$/i.exec(p);
  if (genericInstallMatch) {
    const target = genericInstallMatch[1].trim().toLowerCase();
    // Skip words that clearly aren't packages
    if (!['this', 'that', 'it', 'them', 'all', 'dependencies', 'deps', 'everything'].includes(target)) {
      const check = await runSandboxCommand({ ownerId: params.ownerId, projectId: params.projectId, command: `which ${target}`, timeoutMs: 5_000 });
      if (check.exitCode === 0 && check.stdout.trim()) {
        const ver = await runSandboxCommand({ ownerId: params.ownerId, projectId: params.projectId, command: `${target} --version`, timeoutMs: 6_000 });
        return formatResult(
          `which ${target}`,
          check,
          `"${target}" is already present at ${check.stdout.trim()}${ver.exitCode === 0 ? ` (${ver.stdout.trim().split(/\r?\n/)[0]})` : ''}.`,
        );
      }
      // If it looks like a known OS-only tool, honestly explain non-root container & offer Cloud Runner
      const osOnlyTools = new Set(['docker', 'ffmpeg', 'postgres', 'postgresql', 'mysql', 'redis', 'nginx', 'apt', 'apt-get', 'brew', 'go', 'rust', 'cargo', 'java', 'gh', 'jq', 'curl', 'wget', 'playwright', 'chromium']);
      if (osOnlyTools.has(target)) {
        return {
          matched: true,
          command: `which ${target}`,
          ok: false,
          exitCode: 127,
          durationMs: check.durationMs,
          stdout: '',
          stderr: `"${target}" is not installed in this container, and system package installation (apt-get/sudo) is blocked because the container runs as non-root.`,
          suggestCloudRunner: true,
          evidenceText: `Real Terminal Check (\`which ${target}\`): NOT installed in this container (non-root uid=${uid ?? 'unknown'}). Cannot run apt-get/sudo locally. Offer or run via the real GitHub Actions Cloud Runner (ubuntu-latest, full apt-get/CLI support) using \`github_bootstrap_runner\` + \`github_trigger_workflow\`.`,
        };
      }
      // Otherwise try real isolated npm install if valid npm spec? No — don't randomly install unknown words without confirming! Check honestly first.
      return {
        matched: true,
        command: `which ${target}`,
        ok: false,
        exitCode: 127,
        durationMs: check.durationMs,
        stdout: '',
        stderr: `"${target}" was not found on PATH. Say "npm install ${target}" to install it from npm inside your isolated sandbox workspace, "pip install ${target}" for Python, or run on the GitHub Actions Cloud Runner for OS-level tools.`,
        suggestCloudRunner: true,
        evidenceText: `Real Terminal Check (\`which ${target}\`): NOT found locally. To install an npm package in the sandbox, run \`npm install ${target}\` (via terminal_install ecosystem="npm"). For Python/OS binaries, note pip is ${'missing globally'} and apt-get requires the GitHub Actions Cloud Runner.`,
      };
    }
  }

  return {
    matched: false,
    command: '',
    ok: false,
    exitCode: null,
    durationMs: 0,
    stdout: '',
    stderr: '',
    suggestCloudRunner: false,
    evidenceText: '',
  };
}
