import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  buildStrippedSandboxEnv,
  redactSensitiveOutput,
  validatePackageSpec,
  validateSandboxCommand,
} from './terminalPolicy.ts';
import { sanitizeSegment } from './ssrf.ts';

const SANDBOX_ROOT = path.join(os.tmpdir(), 'hyper-copilot-sandboxes');
const APP_BIN_DIR = path.resolve(process.cwd(), 'node_modules', '.bin');
const MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 90_000;

interface ActiveProcess {
  id: string;
  proc: ChildProcess;
  startedAt: number;
  ownerScope: string;
}

const activeProcesses = new Map<string, ActiveProcess>();

export function getWorkspaceDir(ownerId: string, projectId: string): string {
  const ownerHash = crypto.createHash('sha256').update(ownerId).digest('hex').slice(0, 16);
  const safeProject = sanitizeSegment(projectId, 'default');
  return path.join(SANDBOX_ROOT, ownerHash, safeProject);
}

export async function ensureWorkspace(ownerId: string, projectId: string): Promise<string> {
  const dir = getWorkspaceDir(ownerId, projectId);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

export async function syncFilesToWorkspace(
  ownerId: string,
  projectId: string,
  files: Array<{ path: string; content: string }>,
): Promise<string> {
  const dir = await ensureWorkspace(ownerId, projectId);
  for (const file of files.slice(0, 200)) {
    const cleanRel = file.path.replace(/^\/+/, '');
    if (!cleanRel || cleanRel.includes('..')) continue;
    const target = path.resolve(dir, cleanRel);
    if (!target.startsWith(dir + path.sep)) continue;
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, file.content.slice(0, 300_000), 'utf8');
  }
  return dir;
}

export interface ExecutionResult {
  executionId: string;
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  cancelled: boolean;
  environment: string;
  startedAt: string;
}

export async function runSandboxCommand(params: {
  ownerId: string;
  projectId: string;
  command: string;
  executionId?: string;
  timeoutMs?: number;
}): Promise<ExecutionResult> {
  const validation = validateSandboxCommand(params.command);
  const executionId = params.executionId || `exec-${crypto.randomUUID().slice(0, 8)}`;
  const startedAt = new Date().toISOString();

  if (!validation.ok || !validation.executable || !validation.args) {
    return {
      executionId,
      command: params.command,
      stdout: '',
      stderr: validation.error || 'Command rejected by sandbox policy.',
      exitCode: 126,
      durationMs: 0,
      timedOut: false,
      cancelled: false,
      environment: 'isolated-container-sandbox',
      startedAt,
    };
  }

  const workspaceDir = await ensureWorkspace(params.ownerId, params.projectId);
  const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1000, params.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const t0 = Date.now();

  return new Promise<ExecutionResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let cancelled = false;
    let settled = false;

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeProcesses.delete(executionId);
      resolve({
        executionId,
        command: params.command,
        stdout: redactSensitiveOutput(stdout),
        stderr: redactSensitiveOutput(stderr),
        exitCode,
        durationMs: Date.now() - t0,
        timedOut,
        cancelled,
        environment: 'isolated-container-sandbox',
        startedAt,
      });
    };

    const proc = spawn(validation.executable!, validation.args!, {
      cwd: workspaceDir,
      env: buildStrippedSandboxEnv(workspaceDir, [APP_BIN_DIR]),
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    activeProcesses.set(executionId, {
      id: executionId,
      proc,
      startedAt: t0,
      ownerScope: `${params.ownerId}:${params.projectId}`,
    });

    const timer = setTimeout(() => {
      timedOut = true;
      stderr += `\n[Execution timed out after ${timeoutMs / 1000}s]`;
      proc.kill('SIGKILL');
    }, timeoutMs);

    proc.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_BYTES) {
        stdout += chunk.toString('utf8').slice(0, MAX_OUTPUT_BYTES - stdout.length);
      }
    });

    proc.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT_BYTES) {
        stderr += chunk.toString('utf8').slice(0, MAX_OUTPUT_BYTES - stderr.length);
      }
    });

    proc.on('error', (err) => {
      stderr += `\nFailed to start '${validation.executable}': ${err.message}`;
      finish(127);
    });

    proc.on('close', (code) => {
      finish(code);
    });
  });
}

/**
 * Installs a validated npm or pip package inside the isolated owner-scoped
 * sandbox workspace (never mutating global system directories).
 */
export async function runPackageInstall(params: {
  ownerId: string;
  projectId: string;
  ecosystem: 'npm' | 'pip';
  packageName: string;
  timeoutMs?: number;
}): Promise<ExecutionResult> {
  const checked = validatePackageSpec(params.packageName, params.ecosystem);
  const startedAt = new Date().toISOString();
  const executionId = `inst-${crypto.randomUUID().slice(0, 8)}`;

  if (!checked.ok) {
    return {
      executionId,
      command: `${params.ecosystem} install ${params.packageName}`,
      stdout: '',
      stderr: checked.error,
      exitCode: 126,
      durationMs: 0,
      timedOut: false,
      cancelled: false,
      environment: 'isolated-container-sandbox',
      startedAt,
    };
  }

  const workspaceDir = await ensureWorkspace(params.ownerId, params.projectId);
  const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(5_000, params.timeoutMs ?? 60_000));

  if (params.ecosystem === 'npm') {
    const pkgJsonPath = path.join(workspaceDir, 'package.json');
    try {
      await fs.access(pkgJsonPath);
    } catch {
      await fs.writeFile(
        pkgJsonPath,
        JSON.stringify({ name: 'hyper-copilot-sandbox', private: true, version: '1.0.0' }, null, 2),
        'utf8',
      );
    }
    return runSandboxCommand({
      ownerId: params.ownerId,
      projectId: params.projectId,
      command: `npm install --no-audit --no-fund --prefer-offline ${checked.spec}`,
      executionId,
      timeoutMs,
    });
  }

  // pip ecosystem: check if python3 -m pip actually exists in this container
  const pipCheck = await runSandboxCommand({
    ownerId: params.ownerId,
    projectId: params.projectId,
    command: 'python3 -m pip --version',
    timeoutMs: 8_000,
  });
  if (pipCheck.exitCode !== 0) {
    return {
      executionId,
      command: `python3 -m pip install --target .pydeps ${checked.spec}`,
      stdout: pipCheck.stdout,
      stderr: `${pipCheck.stderr.trim() || 'pip is not installed in this non-root container.'}\nUse the GitHub Actions Cloud Runner (ubuntu-latest) for pip/Python package installs or apt-get system installs.`,
      exitCode: pipCheck.exitCode ?? 127,
      durationMs: pipCheck.durationMs,
      timedOut: false,
      cancelled: false,
      environment: 'isolated-container-sandbox',
      startedAt,
    };
  }

  return runSandboxCommand({
    ownerId: params.ownerId,
    projectId: params.projectId,
    command: `python3 -m pip install --disable-pip-version-check --target .pydeps ${checked.spec}`,
    executionId,
    timeoutMs,
  });
}

export function cancelSandboxExecution(executionId: string, ownerId: string, projectId: string): boolean {
  const entry = activeProcesses.get(executionId);
  if (!entry) return false;
  if (entry.ownerScope !== `${ownerId}:${projectId}`) return false;
  entry.proc.kill('SIGTERM');
  return true;
}

export function getPythonBridgeScript(): string {
  return `#!/usr/bin/env python3
"""
Hyper Copilot — Optional Local Python Agent Bridge
Enables Crawl4AI / Playwright / BeautifulSoup execution on your own workstation
when headless browser binaries are not provisioned in the cloud container.

Usage:
  pip install httpx beautifulsoup4
  python3 crawl_agent_bridge.py --url https://example.com
"""
import argparse
import json
from datetime import datetime, timezone

def crawl_basic(url: str) -> dict:
    import httpx
    from bs4 import BeautifulSoup
    with httpx.Client(follow_redirects=True, timeout=15.0) as client:
        resp = client.get(url, headers={"User-Agent": "CrawlAgentLocalBridge/1.0"})
    soup = BeautifulSoup(resp.text, "html.parser")
    title = soup.title.string.strip() if soup.title and soup.title.string else ""
    desc_tag = soup.find("meta", attrs={"name": "description"})
    desc = desc_tag.get("content", "").strip() if desc_tag else ""
    return {
        "url": url,
        "finalUrl": str(resp.url),
        "statusCode": resp.status_code,
        "title": title,
        "metaDescription": desc,
        "h1": [h.get_text(strip=True) for h in soup.find_all("h1")],
        "imageCount": len(soup.find_all("img")),
        "missingAltCount": sum(1 for img in soup.find_all("img") if not (img.get("alt") or "").strip()),
        "fetchedAt": datetime.now(timezone.utc).isoformat(),
        "runner": "local-python-bridge",
    }

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Hyper Copilot Local Python Bridge")
    parser.add_argument("--url", required=True, help="Public URL to crawl")
    args = parser.parse_args()
    print(json.dumps(crawl_basic(args.url), indent=2))
`;
}
