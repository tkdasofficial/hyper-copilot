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
  'npm',
  'npx',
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
]);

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
      error: `Command '${executable}' is blocked by the sandbox safety policy.`,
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

  // Block dangerous git/npm operations without explicit approval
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

  // Block inline Node/Python access to process.env secrets or host filesystem escape
  const joinedArgs = args.join(' ').toLowerCase();
  if (
    joinedArgs.includes('process.env') ||
    joinedArgs.includes('os.environ') ||
    joinedArgs.includes('gemini_api_key') ||
    joinedArgs.includes('secret_vault_key')
  ) {
    return {
      ok: false,
      error: 'Inspecting environment variables or secrets is blocked in the sandbox.',
    };
  }

  return { ok: true, executable, args };
}

export function buildStrippedSandboxEnv(workspaceDir: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: workspaceDir,
    TMPDIR: workspaceDir,
    LANG: 'en_US.UTF-8',
    NO_COLOR: '1',
    CI: '1',
  };
}

export function redactSensitiveOutput(text: string): string {
  return text
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_API_KEY]')
    .replace(/ghp_[0-9A-Za-z]{20,}/g, '[REDACTED_GITHUB_TOKEN]')
    .replace(/sk-[0-9A-Za-z\-_]{20,}/g, '[REDACTED_SECRET_KEY]');
}
