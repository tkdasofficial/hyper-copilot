export interface ParsedCommand {
  ok: boolean;
  executable?: string;
  args?: string[];
  error?: string;
  requiresApproval?: boolean;
}

const ALLOWED_BINARIES = new Set([
  'node',
  'python3',
  'python',
  'pip',
  'pip3',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'bun',
  'tsc',
  'esbuild',
  'tsx',
  'supabase',
  'ls',
  'cat',
  'head',
  'tail',
  'wc',
  'grep',
  'find',
  'echo',
  'pwd',
  'date',
  'uname',
  'which',
  'git',
  'mkdir',
  'touch',
]);

const BLOCKED_SUBCOMMANDS = new Set([
  'rm',
  'rmdir',
  'sudo',
  'su',
  'chmod',
  'chown',
  'mkfs',
  'dd',
  'curl',
  'wget',
  'nc',
  'netcat',
  'ssh',
  'scp',
  'env',
  'printenv',
  'export',
  'kill',
  'pkill',
  'shutdown',
  'reboot',
  'apt',
  'apt-get',
  'yum',
  'dnf',
  'apk',
]);

const NPM_PKG_SPEC_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(?:@[0-9a-zA-Z.^~>=<*-]+)?$/;
const PIP_PKG_SPEC_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[A-Za-z0-9,._-]+\])?(?:(?:==|>=|<=|~=|!=|<|>)[A-Za-z0-9.*+-]+)?$/;

export function validatePackageSpec(
  rawSpec: string,
  ecosystem: 'npm' | 'pip',
): { ok: true; spec: string } | { ok: false; error: string } {
  const spec = rawSpec.trim();
  if (!spec || spec.length > 120) {
    return { ok: false, error: 'Provide a valid package name (1–120 characters).' };
  }
  if (spec.startsWith('-') || /[;&|`$<>\\/\s]/.test(spec.replace(/^@[a-z0-9-~][a-z0-9-._~]*\//, ''))) {
    return { ok: false, error: `Invalid ${ecosystem} package spec "${spec}". Flags, URLs, paths, and shell operators are blocked.` };
  }
  if (spec.includes('..') || spec.includes('http:') || spec.includes('https:') || spec.includes('git+')) {
    return { ok: false, error: `Only registry package names are permitted (no URLs or traversal).` };
  }
  const rx = ecosystem === 'npm' ? NPM_PKG_SPEC_RE : PIP_PKG_SPEC_RE;
  if (!rx.test(spec)) {
    return { ok: false, error: `Package name "${spec}" does not match valid ${ecosystem} registry syntax.` };
  }
  return { ok: true, spec };
}

export function tokenizeCommand(raw: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

export function validateSandboxCommand(rawCommand: string): ParsedCommand {
  const trimmed = rawCommand.trim();
  if (!trimmed) {
    return { ok: false, error: 'Command cannot be empty.' };
  }
  if (trimmed.length > 500) {
    return { ok: false, error: 'Command exceeds maximum allowed length (500 characters).' };
  }
  // Reject shell chaining, redirection, command substitution, or backticks
  if (/[;&|`$<>]/.test(trimmed)) {
    return {
      ok: false,
      error: 'Shell chaining, redirection, pipes, and command substitution are disabled in the isolated sandbox. Run single commands directly.',
    };
  }

  const tokens = tokenizeCommand(trimmed);
  if (tokens.length === 0) {
    return { ok: false, error: 'Command cannot be empty.' };
  }

  const executable = tokens[0];
  const args = tokens.slice(1);

  if (BLOCKED_SUBCOMMANDS.has(executable)) {
    return {
      ok: false,
      error: `Command '${executable}' is blocked by the sandbox safety policy (system/root package managers require the GitHub Actions Cloud Runner).`,
    };
  }

  if (!ALLOWED_BINARIES.has(executable)) {
    return {
      ok: false,
      error: `Command '${executable}' is not in the sandbox allowlist. Allowed: ${Array.from(ALLOWED_BINARIES).join(', ')}.`,
    };
  }

  // Block path traversal outside the sandbox workspace
  for (const arg of args) {
    if (arg.includes('..') || arg.startsWith('/etc') || arg.startsWith('/proc') || arg.startsWith('/root') || arg.includes('.env')) {
      return {
        ok: false,
        error: `Argument '${arg}' is restricted to prevent access outside the project workspace.`,
      };
    }
  }

  // Block dangerous git/npm/supabase operations without explicit approval
  if (executable === 'git' && args[0] && ['push', 'reset', 'clean', 'checkout'].includes(args[0])) {
    return {
      ok: false,
      error: `git ${args[0]} modifies repository state or remote branches and is disabled in this sandbox.`,
      requiresApproval: true,
    };
  }

  if (executable === 'npm' && args[0] && ['publish', 'login', 'adduser', 'token', 'config'].includes(args[0])) {
    return {
      ok: false,
      error: `npm ${args[0]} requires external account authorization and is blocked in this sandbox.`,
    };
  }

  if (executable === 'npm' && args[0] === 'install' && args.some((a) => a === '-g' || a === '--global')) {
    return {
      ok: false,
      error: 'Global npm installs are blocked in the non-root sandbox. Run `npm install <pkg>` to install inside the isolated workspace instead.',
    };
  }

  if (executable === 'supabase' && args[0] && ['login', 'logout', 'link', 'unlink', 'secrets', 'db'].includes(args[0])) {
    return {
      ok: false,
      error: `supabase ${args[0]} requires account credentials or remote database mutation and is disabled in the stripped sandbox.`,
      requiresApproval: true,
    };
  }

  // Block inline Node/Python access to process.env secrets or host filesystem escape
  const joinedArgs = args.join(' ').toLowerCase();
  if (
    joinedArgs.includes('process.env') ||
    joinedArgs.includes('os.environ') ||
    joinedArgs.includes('gemini_api_key') ||
    joinedArgs.includes('secret_vault_key') ||
    joinedArgs.includes('github_pat') ||
    joinedArgs.includes('supabase_access_token')
  ) {
    return {
      ok: false,
      error: 'Inspecting environment variables or secrets is blocked in the sandbox.',
    };
  }

  return { ok: true, executable, args };
}

export function buildStrippedSandboxEnv(workspaceDir: string, extraBinDirs: string[] = []): NodeJS.ProcessEnv {
  const basePath = process.env.PATH || '/usr/local/bin:/usr/bin:/bin';
  const combinedPath = [
    `${workspaceDir}/node_modules/.bin`,
    `${workspaceDir}/.venv/bin`,
    ...extraBinDirs,
    basePath,
  ]
    .filter(Boolean)
    .join(':');

  return {
    PATH: combinedPath,
    HOME: workspaceDir,
    TMPDIR: workspaceDir,
    NPM_CONFIG_CACHE: `${workspaceDir}/.npm-cache`,
    PIP_DISABLE_PIP_VERSION_CHECK: '1',
    LANG: 'en_US.UTF-8',
    NO_COLOR: '1',
    CI: '1',
  };
}

export function redactSensitiveOutput(text: string): string {
  return text
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_API_KEY]')
    .replace(/(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{20,}/g, '[REDACTED_GITHUB_TOKEN]')
    .replace(/github_pat_[0-9A-Za-z_]{20,}/g, '[REDACTED_GITHUB_TOKEN]')
    .replace(/sbp_[0-9A-Za-z]{20,}/g, '[REDACTED_SUPABASE_TOKEN]')
    .replace(/sk-[0-9A-Za-z\-_]{20,}/g, '[REDACTED_SECRET_KEY]');
}

