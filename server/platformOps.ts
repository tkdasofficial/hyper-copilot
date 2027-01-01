import crypto from 'node:crypto';
import { z } from 'zod';
import {
  deleteWorkspaceFile,
  lintCodeContent,
  listWorkspaceFiles,
  patchWorkspaceFile,
  readWorkspaceFile,
  renameWorkspaceFile,
  syncZipArchiveToWorkspace,
  writeWorkspaceFile,
} from './workspaceService.ts';
import { runStaticBuild, toPublicBuildSummary } from './staticBuildService.ts';
import { runPackageInstall, runSandboxCommand } from './sandboxRunner.ts';
import { probeRuntimeEnvironment, runSmartTerminalPrompt } from './terminalRunner.ts';
import {
  deleteOwnerSecret,
  deleteSupabaseSecrets,
  getRealBackendStatus,
  getSecretsStorageStatus,
  listOwnerSecrets,
  listSupabaseFunctions,
  listSupabaseProjects,
  listSupabaseSecrets,
  probeCustomPublicApi,
  setSupabaseSecrets,
  upsertOwnerSecret,
} from './secretsAndBackendService.ts';
import { getStoredArchive, redactSecretsInText } from './zipService.ts';
import { callGitHubEdgeFunction, getGitHubFunctionUrl } from './github.ts';
import { inspectDeploymentReadiness } from './deploymentService.ts';
import { listRegisteredTools } from './toolRegistry.ts';
import {
  clonePublicGitHubRepo,
  getClonedRepoGitDiff,
  toPublicCloneSummary,
} from './gitCloneService.ts';
import { applyAutonomousSeoFixes } from './seoImplementer.ts';
import {
  auditEnvironmentAndSecrets,
  auditFirebaseHostingConfig,
  auditSupabaseProjectSource,
  getSearchIntegrationsStatus,
} from './managementAgents.ts';
import { listSkills } from './skillRegistry.ts';
import type { DynamicResponseAction } from '../src/types.ts';

export interface PlatformOpResult {
  op: string;
  ok: boolean;
  label: string;
  detail: string;
  linesAdded?: number;
  linesRemoved?: number;
}

const makeId = (prefix: string) => `${prefix}_${crypto.randomBytes(4).toString('hex')}`;

export function detectsPlatformOpIntent(prompt: string): boolean {
  return /\b(workspace|create\s+(?:a\s+)?file|edit\s+file|write\s+file|delete\s+file|rename\s+file|patch\s+lines?|lines?\s+\d+|lint|syntax\s+check|static\s+build|build\s+(?:and|&)?\s*preview|preview\s+(?:the\s+)?(?:app|site|project|build)|terminal|sandbox|shell|run\s+[a-z]|node\s+-v|npm\s+|pip3?\s+|install\s+[a-z0-9@._/-]+|setup\s+supabase|check\s+(?:environment|runtime|python|supabase|installed)|installed\s+(?:tools|cli|runtimes?)|which\s+[a-z0-9_-]+|supabase\s+cli|ls\b|pwd\b|python3?\b|secrets?|vault|api\s+keys?|pats?\b|backend\s+status|edge\s+functions?|supabase\s+(?:projects?|functions?|secrets?|audit|migrations?|rls)|probe\s+https?|test\s+api|endpoints?|github|repos?|pull\s+requests?|prs?\b|commits?|branch(?:es)?|issues?|workflows?|actions?|cloud\s+runner|gists?|releases?|milestones?|labels?|merg(?:e|ing)|review|collaborators?|compare\s+refs?|deploy(?:ment)?\s+(?:readiness|check|inspect|config|status)|firebase(?:\.json|\s+audit|\s+hosting)?|tool\s+registry|list\s+(?:registered\s+)?(?:tools|skills)|all\s+28\s+skills|skill\s+registry|clone\s+https?:\/\/github\.com|audit\s+(?:env|environment|supabase|firebase)|env\s+audit|search\s+console|ga4|analytics\s+status)\b/i.test(
    prompt,
  );
}

/**
 * Builds concise, real backend context + the json:platform-ops protocol
 * so the AI can execute any workspace, lint, build/preview, terminal, secrets,
 * or backend/API operation directly from chat.
 */
export async function buildPlatformContextForAI(params: {
  ownerId: string;
  projectId: string;
  userPrompt: string;
  archiveId?: string;
}): Promise<string> {
  const [wsListing, storage] = await Promise.all([
    listWorkspaceFiles(params.ownerId, params.projectId),
    Promise.resolve(getSecretsStorageStatus()),
  ]);
  const secretList = listOwnerSecrets(params.ownerId);

  const lines = [
    '## Real Chat-First Platform Capabilities (No Manual UI — Everything Runs via Chat)',
    `- Active Workspace Files (${wsListing.totalFiles}): ${
      wsListing.files.length > 0
        ? wsListing.files.slice(0, 40).map((f) => `${f.path} (${f.isBinary ? 'bin' : `${f.lines}L`})`).join(', ')
        : '(empty — create files directly or sync from an uploaded ZIP)'
    }`,
    `- Secrets Vault Mode: ${storage.storageMode} (${storage.honestNotice})`,
    `- Stored Secret Names (plaintext NEVER exposed): ${
      secretList.length > 0
        ? secretList.map((s) => `${s.name} [${s.scope}, ${s.enabled ? 'enabled' : 'disabled'}, ${s.maskedPreview}]`).join(', ')
        : '(none)'
    }`,
    params.archiveId ? `- Active Uploaded ZIP archiveId: ${params.archiveId}` : '',
    '',
    '### Platform Action Protocol (`json:platform-ops`)',
    'To perform real backend actions requested by the user, emit **EXACTLY ONE** fenced block with language `json:platform-ops`:',
    '```json:platform-ops',
    '{',
    '  "ops": [',
    '    { "op": "workspace_write", "path": "index.html", "content": "..." },',
    '    { "op": "workspace_patch", "path": "src/main.ts", "startLine": 2, "endLine": 4, "replacement": "..." },',
    '    { "op": "workspace_patch", "path": "src/main.ts", "search": "old", "replace": "new", "replaceAll": false },',
    '    { "op": "workspace_rename", "from": "old.ts", "to": "new.ts" },',
    '    { "op": "workspace_delete", "path": "unused.ts" },',
    '    { "op": "workspace_lint", "path": "src/main.ts", "startLine": 1, "endLine": 40 },',
    '    { "op": "workspace_sync_zip", "archiveId": "zip_..." },',
    '    { "op": "static_build", "entryPoint": "optional/entry.ts" },',
    '    { "op": "terminal_run", "command": "node -v" },',
    '    { "op": "terminal_env" },',
    '    { "op": "terminal_install", "ecosystem": "npm", "package": "supabase" },',
    '    { "op": "secret_set", "name": "MY_KEY", "value": "...", "scope": "api" },',
    '    { "op": "secret_delete", "name": "MY_KEY" },',
    '    { "op": "api_probe", "url": "https://example.com", "method": "GET" },',
    '    { "op": "backend_status" },',
    '    { "op": "deploy_inspect", "source": "workspace" },',
    '    { "op": "git_clone", "repoUrl": "https://github.com/owner/repo", "branch": "main" },',
    '    { "op": "seo_implement", "target": "clone", "targetId": "clone_...", "canonicalUrl": "https://example.com/", "siteName": "Site", "description": "Summary" },',
    '    { "op": "firebase_audit", "source": "current-repo" },',
    '    { "op": "supabase_audit", "source": "current-repo" },',
    '    { "op": "env_audit", "source": "current-repo" },',
    '    { "op": "supabase_list_projects" },',
    '    { "op": "supabase_list_functions", "projectRef": "hrdxnbijbsohtsgkxsww" },',
    '    { "op": "supabase_list_secrets", "projectRef": "hrdxnbijbsohtsgkxsww" },',
    '    { "op": "github_status" },',
    '    { "op": "github_list_repos", "limit": 20 },',
    '    { "op": "github_create_repo", "name": "my-repo", "description": "...", "private": true, "autoInit": true },',
    '    { "op": "github_update_repo", "owner": "org", "repo": "name", "description": "...", "topics": ["seo"] },',
    '    { "op": "github_inspect_repo", "owner": "org", "repo": "name" },',
    '    { "op": "github_list_collaborators", "owner": "org", "repo": "name" },',
    '    { "op": "github_read_file", "owner": "org", "repo": "name", "path": "README.md", "branch": "main" },',
    '    { "op": "github_write_file", "owner": "org", "repo": "name", "path": "README.md", "content": "...", "message": "update readme", "branch": "feat/x" },',
    '    { "op": "github_delete_file", "owner": "org", "repo": "name", "path": "old.txt", "message": "remove old.txt", "branch": "feat/x" },',
    '    { "op": "github_batch_commit", "owner": "org", "repo": "name", "branch": "feat/x", "message": "feat: add files", "files": [{ "path": "a.ts", "content": "..." }] },',
    '    { "op": "github_list_branches", "owner": "org", "repo": "name" },',
    '    { "op": "github_create_branch", "owner": "org", "repo": "name", "newBranch": "feat/x", "baseBranch": "main" },',
    '    { "op": "github_list_commits", "owner": "org", "repo": "name", "limit": 10 },',
    '    { "op": "github_get_commit", "owner": "org", "repo": "name", "sha": "abc123" },',
    '    { "op": "github_compare_refs", "owner": "org", "repo": "name", "baseRef": "main", "headRef": "feat/x" },',
    '    { "op": "github_search_code", "query": "term", "owner": "org", "repo": "name" },',
    '    { "op": "github_list_gists" }, { "op": "github_get_gist", "gistId": "..." }, { "op": "github_create_gist", "description": "...", "public": false, "gistFiles": { "note.md": "..." } },',
    '    { "op": "github_list_issues", "owner": "org", "repo": "name", "state": "open" }, { "op": "github_get_issue", "owner": "org", "repo": "name", "issueNumber": 1 },',
    '    { "op": "github_create_issue", "owner": "org", "repo": "name", "title": "...", "body": "...", "labels": ["bug"] },',
    '    { "op": "github_update_issue", "owner": "org", "repo": "name", "issueNumber": 1, "state": "closed" },',
    '    { "op": "github_list_issue_comments", "owner": "org", "repo": "name", "issueNumber": 1 }, { "op": "github_comment_issue", "owner": "org", "repo": "name", "issueNumber": 1, "body": "..." },',
    '    { "op": "github_list_labels", "owner": "org", "repo": "name" }, { "op": "github_create_label", "owner": "org", "repo": "name", "name": "priority", "color": "d93f0b" },',
    '    { "op": "github_list_milestones", "owner": "org", "repo": "name" }, { "op": "github_create_milestone", "owner": "org", "repo": "name", "title": "v1.0" },',
    '    { "op": "github_list_pulls", "owner": "org", "repo": "name", "state": "open" }, { "op": "github_get_pull", "owner": "org", "repo": "name", "pullNumber": 1 }, { "op": "github_list_pull_files", "owner": "org", "repo": "name", "pullNumber": 1 },',
    '    { "op": "github_create_pull_request", "owner": "org", "repo": "name", "title": "...", "newBranch": "feat/x", "baseBranch": "main", "body": "..." },',
    '    { "op": "github_update_pull", "owner": "org", "repo": "name", "pullNumber": 1, "state": "closed" },',
    '    { "op": "github_review_pull", "owner": "org", "repo": "name", "pullNumber": 1, "reviewEvent": "COMMENT", "body": "..." },',
    '    { "op": "github_merge_pull", "owner": "org", "repo": "name", "pullNumber": 1, "mergeMethod": "squash" },',
    '    { "op": "github_list_releases", "owner": "org", "repo": "name" }, { "op": "github_create_release", "owner": "org", "repo": "name", "tagName": "v1.0.0", "title": "v1.0.0", "body": "..." },',
    '    { "op": "github_bootstrap_runner", "owner": "org", "repo": "name" },',
    '    { "op": "github_list_workflows", "owner": "org", "repo": "name" },',
    '    { "op": "github_trigger_workflow", "owner": "org", "repo": "name", "workflowId": "hyper-copilot-runner.yml", "branch": "main", "inputs": { "command": "node -v", "workdir": "." } },',
    '    { "op": "github_list_workflow_runs", "owner": "org", "repo": "name" }, { "op": "github_get_workflow_run", "owner": "org", "repo": "name", "runId": 123 }, { "op": "github_get_workflow_logs", "owner": "org", "repo": "name", "runId": 123 },',
    '    { "op": "github_cancel_workflow_run", "owner": "org", "repo": "name", "runId": 123 }, { "op": "github_rerun_workflow_run", "owner": "org", "repo": "name", "runId": 123 }',
    '  ]',
    '}',
    '```',
    `- GitHub Edge Function URL: ${getGitHubFunctionUrl()} (live; reads GITHUB_PAT strictly from Supabase Secrets; secret files, repo/branch deletion, and force-push remain blocked by policy).`,
    'Honesty Rules: NEVER invent exit codes, build logs, preview URLs, HTTP statuses, GitHub responses, or claim an action succeeded before the backend executes it. If live evidence above already answered a read-only check (e.g. github_status or github_list_repos), summarize that evidence directly instead of emitting duplicate ops. Always write a helpful plain-language summary outside any json:platform-ops block.',
  ].filter(Boolean);

  return lines.join('\n');
}

/**
 * Runs real, safe, deterministic backend actions directly when the user's chat
 * prompt explicitly asks for live status, terminal command, API probe, secrets list,
 * code lint, or static build/preview so the AI responds with 100% real evidence.
 */
export async function runDirectPromptCapabilities(params: {
  ownerId: string;
  projectId: string;
  prompt: string;
  archiveId?: string;
}): Promise<{
  evidenceLines: string[];
  results: PlatformOpResult[];
  dynamicActions: DynamicResponseAction[];
  executedEvents: Array<{ tool: string; label: string; status: 'completed' | 'failed'; detail: string; durationMs: number }>;
}> {
  const evidenceLines: string[] = [];
  const results: PlatformOpResult[] = [];
  const dynamicActions: DynamicResponseAction[] = [];
  const executedEvents: Array<{ tool: string; label: string; status: 'completed' | 'failed'; detail: string; durationMs: number }> = [];
  const p = params.prompt.trim();
  const lower = p.toLowerCase();

  // 1. Live Backend Status
  if (/\b(backend\s+status|edge\s+function\s+status|server\s+status|check\s+backend)\b/i.test(p)) {
    const t0 = Date.now();
    const status = await getRealBackendStatus(params.ownerId);
    const ms = Date.now() - t0;
    const epSummary = status.endpoints
      .map((e) => `${e.name}: HTTP ${e.statusCode ?? 'ERR'} (${e.latencyMs}ms${e.error ? `, ${e.error}` : ''})`)
      .join('; ');
    evidenceLines.push(
      `Real Backend Status (checked ${status.checkedAt}): Node ${status.nodeVersion}, uptime ${status.uptimeSeconds}s, Supabase project ${status.supabaseProjectRef}, vault mode ${status.secretsStorage.storageMode} (${status.secretsStorage.honestNotice}), PAT configured in session: ${status.patConfiguredInSession}, endpoints: ${epSummary}.`,
    );
    results.push({
      op: 'backend_status',
      ok: status.endpoints.every((e) => e.reachable),
      label: 'Backend status checked',
      detail: epSummary,
    });
    executedEvents.push({
      tool: 'backend_status',
      label: 'Checked live backend status',
      status: status.endpoints.every((e) => e.reachable) ? 'completed' : 'failed',
      detail: epSummary,
      durationMs: ms,
    });
  }

  // 2. Real Secrets Vault inspection (never returns plaintext!)
  if (/\b(list|show|check|view)\b.*\b(secrets?|vault)\b|\bsecrets?\s+(?:status|mode|list)\b/i.test(p)) {
    const storage = getSecretsStorageStatus();
    const secrets = listOwnerSecrets(params.ownerId);
    const summary =
      secrets.length > 0
        ? secrets.map((s) => `${s.name} (${s.scope}, ${s.storageMode}, ${s.enabled ? 'enabled' : 'disabled'}, preview ${s.maskedPreview})`).join('; ')
        : 'No secrets currently stored.';
    evidenceLines.push(
      `Real Secrets Manager State: mode=${storage.storageMode}. ${storage.honestNotice} Stored entries (${secrets.length}): ${summary}`,
    );
    results.push({
      op: 'secrets_list',
      ok: true,
      label: `Secrets (${secrets.length})`,
      detail: `Mode: ${storage.storageMode}`,
    });
    executedEvents.push({
      tool: 'secrets_manager',
      label: 'Checked secrets metadata',
      status: 'completed',
      detail: `${secrets.length} secret(s) · ${storage.storageMode}`,
      durationMs: 1,
    });
  }

  // 3. Explicit SSRF-safe API Probe ("probe https://..." or "test api https://...")
  const probeMatch = /\b(?:probe|ping|test\s+(?:the\s+)?(?:api|endpoint|url))\s+(https?:\/\/[^\s"'`]+)/i.exec(p);
  if (probeMatch) {
    const url = probeMatch[1].replace(/[.,;:!?)]+$/, '');
    const probe = await probeCustomPublicApi({ url, method: 'GET' });
    evidenceLines.push(
      `Real API Probe (GET ${url}): ok=${probe.ok}, statusCode=${probe.statusCode ?? 'BLOCKED'}, latencyMs=${probe.latencyMs}, contentType=${probe.contentType || 'n/a'}${probe.error ? `, error=${probe.error}` : ''}${probe.bodyPreview ? `\nBody preview:\n${probe.bodyPreview.slice(0, 1000)}` : ''}`,
    );
    results.push({
      op: 'api_probe',
      ok: probe.ok,
      label: `GET ${url}`,
      detail: probe.error || `HTTP ${probe.statusCode} · ${probe.latencyMs}ms`,
    });
    executedEvents.push({
      tool: 'api_probe',
      label: `Probed ${url}`,
      status: probe.ok ? 'completed' : 'failed',
      detail: probe.error || `HTTP ${probe.statusCode} · ${probe.latencyMs}ms`,
      durationMs: probe.latencyMs,
    });
  }

  // 4. Smart real terminal & package install runner ("run node -v", "install supabase cli", "install python", "npm install lodash", "pip install requests", "check environment")
  const smartTerm = await runSmartTerminalPrompt({
    ownerId: params.ownerId,
    projectId: params.projectId,
    prompt: p,
  });
  if (smartTerm.matched) {
    evidenceLines.push(smartTerm.evidenceText);
    results.push({
      op: 'terminal_run',
      ok: smartTerm.ok,
      label: `$ ${smartTerm.command}`,
      detail: `exit ${smartTerm.exitCode ?? 'null'} · ${smartTerm.durationMs}ms`,
    });
    executedEvents.push({
      tool: 'terminal_run',
      label: `Ran ${smartTerm.command}`,
      status: smartTerm.ok ? 'completed' : 'failed',
      detail: `exit ${smartTerm.exitCode ?? 'null'} · ${smartTerm.durationMs}ms`,
      durationMs: smartTerm.durationMs,
    });
  }

  // 5. Explicit Static Build & Live Preview request
  if (/\b(static\s+build|build\s+and\s+preview|build\s+&\s*preview|build\s+my\s+(?:project|app|site|zip)|preview\s+(?:my\s+)?(?:project|app|site|build))\b/i.test(lower)) {
    if (params.archiveId) {
      await syncZipArchiveToWorkspace(params.ownerId, params.projectId, params.archiveId);
    }
    const buildRec = await runStaticBuild({ ownerId: params.ownerId, projectId: params.projectId });
    const summary = toPublicBuildSummary(buildRec);
    evidenceLines.push(
      `Real Static Build Result (esbuild): buildId=${summary.buildId}, status=${summary.status}, durationMs=${summary.durationMs}, entryPoint=${summary.entryPoint || 'none'}, outputs=${summary.outputs.map((o) => `${o.path} (${o.sizeBytes}B)`).join(', ') || 'none'}${summary.errors.length > 0 ? `\nErrors:\n${summary.errors.map((e) => `- ${e.file || ''}${e.line ? `:${e.line}` : ''} ${e.message}`).join('\n')}` : ''}`,
    );
    results.push({
      op: 'static_build',
      ok: summary.status === 'succeeded',
      label: `Static build (${summary.status})`,
      detail: summary.status === 'succeeded' ? `${summary.outputs.length} files · ${summary.durationMs}ms` : `${summary.errors.length} error(s)`,
    });
    executedEvents.push({
      tool: 'static_build',
      label: `Static build ${summary.status}`,
      status: summary.status === 'succeeded' ? 'completed' : 'failed',
      detail: summary.status === 'succeeded' ? `${(summary.totalSizeBytes / 1024).toFixed(1)} KB · ${summary.durationMs}ms` : summary.errors[0]?.message || 'Build failed',
      durationMs: summary.durationMs,
    });
    if (summary.status === 'succeeded' && summary.previewUrl && summary.downloadUrl) {
      dynamicActions.push(
        {
          id: makeId('act'),
          kind: 'open_preview',
          label: 'Open Live Preview',
          url: summary.previewUrl,
          buildId: summary.buildId,
          variant: 'primary',
        },
        {
          id: makeId('act'),
          kind: 'download',
          label: 'Download Build ZIP',
          url: summary.downloadUrl,
          filename: `static-build-${summary.buildId.slice(4, 12)}.zip`,
          variant: 'secondary',
        },
      );
    }
  }

  // 6. Explicit file lint request ("lint src/app.ts")
  const lintMatch = /\b(?:lint|syntax[\s-]?check)\s+([a-zA-Z0-9_./-]+\.[a-zA-Z0-9]+)\b/i.exec(p);
  if (lintMatch) {
    const filePath = lintMatch[1];
    let content: string | null = null;
    if (params.archiveId) {
      const arch = getStoredArchive(params.archiveId, params.ownerId);
      content = arch?.files.find((f) => f.path === filePath)?.content ?? null;
    }
    if (content === null) {
      const ws = await readWorkspaceFile(params.ownerId, params.projectId, filePath);
      if (!('error' in ws)) content = ws.content;
    }
    if (content !== null) {
      const report = await lintCodeContent({ filePath, content });
      evidenceLines.push(
        `Real Code-Lint (${report.loader}) for ${report.path}: ok=${report.ok}, errors=${report.errorCount}, warnings=${report.warningCount}, info=${report.infoCount}${report.issues.length ? `\nIssues:\n${report.issues.slice(0, 20).map((i) => `- L${i.line}${i.column !== undefined ? `:${i.column}` : ''} [${i.severity}] (${i.source}) ${i.message}`).join('\n')}` : ''}`,
      );
      results.push({
        op: 'workspace_lint',
        ok: report.ok,
        label: `Lint ${report.path}`,
        detail: `${report.errorCount} errors · ${report.warningCount} warnings`,
      });
      executedEvents.push({
        tool: 'code_lint',
        label: `Linted ${report.path}`,
        status: report.ok ? 'completed' : 'failed',
        detail: `${report.errorCount} errors · ${report.warningCount} warnings`,
        durationMs: 1,
      });
    } else {
      evidenceLines.push(`Real Code-Lint: Could not find "${filePath}" in workspace or active ZIP archive.`);
    }
  }

  // 7. Explicit GitHub status / account / PAT verification check
  if (/\b(github\s+(?:status|pat|token|connection|auth|account)|check\s+github|test\s+github)\b/i.test(p)) {
    const t0 = Date.now();
    const res = await callGitHubEdgeFunction<{
      login?: string;
      name?: string | null;
      publicRepos?: number;
      privateRepos?: number;
      scopes?: string[];
      tokenType?: string;
      rateLimit?: string | null;
      safetyNote?: string;
    }>({ action: 'status' });
    const ms = Date.now() - t0;
    if (res.ok && res.data) {
      const detail = `@${res.data.login} (${res.data.publicRepos ?? 0} public, ${res.data.privateRepos ?? 0} private, scopes: ${res.data.scopes?.join(', ') || res.data.tokenType || 'fine-grained'})`;
      evidenceLines.push(
        `Real GitHub PAT Status (via Supabase Edge Function, token never exposed): authenticated as @${res.data.login}${res.data.name ? ` (${res.data.name})` : ''}, publicRepos=${res.data.publicRepos ?? 0}, privateRepos=${res.data.privateRepos ?? 0}, tokenType=${res.data.tokenType || 'unknown'}, scopes=${res.data.scopes?.join(', ') || '(fine-grained/unspecified)'}, rateLimit=${res.data.rateLimit || 'n/a'}. ${res.data.safetyNote || ''}`,
      );
      results.push({ op: 'github_status', ok: true, label: `GitHub @${res.data.login}`, detail });
      executedEvents.push({ tool: 'github_status', label: 'Verified GitHub PAT', status: 'completed', detail, durationMs: ms });
    } else {
      evidenceLines.push(`Real GitHub PAT Status: FAILED (deployed=${res.deployed}, HTTP ${res.statusCode ?? 'ERR'}). ${res.error}`);
      results.push({ op: 'github_status', ok: false, label: 'GitHub PAT status', detail: res.error || 'Unavailable' });
      executedEvents.push({ tool: 'github_status', label: 'GitHub PAT check failed', status: 'failed', detail: res.error || 'Unavailable', durationMs: ms });
    }
  }

  // 8. Explicit "list my github repos" check
  if (/\b(list|show|get)\b.*\b(my\s+)?github\s+repos?\b|\blist\s+my\s+repos?\b/i.test(p)) {
    const t0 = Date.now();
    const res = await callGitHubEdgeFunction<{ count?: number; repos?: Array<{ fullName: string; private: boolean; defaultBranch: string; language: string | null }> }>({
      action: 'list_repos',
      limit: 25,
    });
    const ms = Date.now() - t0;
    if (res.ok && res.data) {
      const repos = res.data.repos || [];
      const summary = repos.map((r) => `${r.fullName} (${r.private ? 'private' : 'public'}, ${r.defaultBranch}, ${r.language || 'n/a'})`).join('; ');
      evidenceLines.push(`Real GitHub Repositories (${repos.length}): ${summary || '(none)'}`);
      results.push({ op: 'github_list_repos', ok: true, label: `GitHub repos (${repos.length})`, detail: 'Loaded via Edge Function' });
      executedEvents.push({ tool: 'github_list_repos', label: 'Listed GitHub repositories', status: 'completed', detail: `${repos.length} repo(s)`, durationMs: ms });
    } else {
      evidenceLines.push(`Real GitHub Repositories: FAILED (deployed=${res.deployed}, HTTP ${res.statusCode ?? 'ERR'}). ${res.error}`);
      results.push({ op: 'github_list_repos', ok: false, label: 'GitHub repos', detail: res.error || 'Unavailable' });
      executedEvents.push({ tool: 'github_list_repos', label: 'GitHub repo listing failed', status: 'failed', detail: res.error || 'Unavailable', durationMs: ms });
    }
  }

  // 9. Explicit deployment readiness / adapter inspection (read-only)
  if (/\b(deploy(?:ment)?\s+(?:readiness|check|inspect|config|status)|check\s+firebase\.json|inspect\s+deploy)\b/i.test(p)) {
    const t0 = Date.now();
    try {
      const source = params.archiveId ? 'zip-archive' : 'current-repo';
      const report = await inspectDeploymentReadiness({
        source,
        ownerId: params.ownerId,
        projectId: params.projectId,
        archiveId: params.archiveId,
      });
      const ms = Date.now() - t0;
      const targetSummary = report.targets
        .filter((t) => t.detected)
        .map((t) => `${t.provider} [${t.role}: ${t.readiness}]`)
        .join('; ');
      evidenceLines.push(
        `Real Deployment Readiness Inspection (${report.source}, framework=${report.framework}, deploymentExecuted=false): targets=[${targetSummary}], missingConfigs=[${report.missingConfigs.join(', ') || 'none'}], envExampleKeys=[${report.envExampleKeys.join(', ') || 'none'}]. ${report.authorizationNotice}`,
      );
      results.push({ op: 'deploy_inspect', ok: true, label: `Deploy check (${report.source})`, detail: targetSummary || report.framework });
      executedEvents.push({ tool: 'deploy_inspect', label: 'Inspected deployment readiness', status: 'completed', detail: report.framework, durationMs: ms });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Deployment inspection failed.';
      evidenceLines.push(`Deployment Readiness Inspection Failed: ${msg}`);
      results.push({ op: 'deploy_inspect', ok: false, label: 'Deploy check', detail: msg });
    }
  }

  // 10. Explicit Tool Registry discovery
  if (/\b(tool\s+registry|list\s+(?:registered\s+)?tools|available\s+tools)\b/i.test(p)) {
    const tools = listRegisteredTools();
    evidenceLines.push(
      `Registered Platform Tools (${tools.length}): ${tools.map((t) => `${t.id} (${t.category}, ${t.executionEnv}, ${t.securityClass})`).join('; ')}`,
    );
    results.push({ op: 'tool_registry', ok: true, label: `Tool registry (${tools.length})`, detail: 'Read-only metadata' });
    executedEvents.push({ tool: 'tool_registry', label: 'Listed registered tools', status: 'completed', detail: `${tools.length} tool(s)`, durationMs: 1 });
  }

  // 11. Explicit 28-Skill Registry discovery
  if (/\b(skill\s+registry|list\s+(?:all\s+)?skills|28\s+skills)\b/i.test(p)) {
    const skills = listSkills();
    const live = skills.filter((s) => s.status === 'live').length;
    const partial = skills.filter((s) => s.status === 'partial').length;
    const ext = skills.filter((s) => s.status === 'requires_external_credentials').length;
    evidenceLines.push(
      `Skill Registry (${skills.length} total — ${live} live, ${partial} partial, ${ext} requires_external_credentials): ${skills.map((s) => `${s.id} [${s.status}]`).join('; ')}`,
    );
    results.push({ op: 'skill_registry', ok: true, label: `Skill registry (${skills.length})`, detail: `${live} live · ${partial} partial · ${ext} external` });
  }

  // 12. Mode A: Real Public GitHub Clone ("clone https://github.com/owner/repo")
  const cloneMatch = /\bclone\s+(https:\/\/github\.com\/[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+(?:\.git)?)/i.exec(p);
  if (cloneMatch) {
    const t0 = Date.now();
    try {
      const rec = await clonePublicGitHubRepo({ ownerId: params.ownerId, repoUrl: cloneMatch[1] });
      const pub = toPublicCloneSummary(rec);
      const ms = Date.now() - t0;
      evidenceLines.push(
        `Real Git Clone Completed (Mode A): cloneId=${pub.cloneId}, repo=${pub.repoOwner}/${pub.repoName}, branch=${pub.branch}, commit=${pub.commitSha}, files=${pub.fileCount}, framework=${pub.architecture.primaryFramework}, rendering=${pub.architecture.renderingStrategy}, routes=${pub.architecture.discoveredRoutes.join(', ') || '/'}, robots=${pub.architecture.hasRobotsTxt}, sitemap=${pub.architecture.hasSitemapXml}, seoRecommendations=${pub.architecture.seoRecommendations.join(' | ') || 'none'}. Export ZIP: ${pub.downloadZipUrl}`,
      );
      results.push({ op: 'git_clone', ok: true, label: `Cloned ${pub.repoOwner}/${pub.repoName}`, detail: `${pub.architecture.primaryFramework} · ${pub.fileCount} files` });
      executedEvents.push({ tool: 'git_clone', label: `Cloned ${pub.repoOwner}/${pub.repoName}`, status: 'completed', detail: `${pub.fileCount} files · ${pub.commitSha}`, durationMs: ms });
      dynamicActions.push({
        id: makeId('act'),
        kind: 'download',
        label: 'Download Repo ZIP',
        url: pub.downloadZipUrl,
        filename: `${pub.repoName}-optimized.zip`,
        variant: 'primary',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Git clone failed.';
      evidenceLines.push(`Git Clone FAILED: ${msg}`);
      results.push({ op: 'git_clone', ok: false, label: 'Git clone failed', detail: msg });
    }
  }

  // 13. Specialized Firebase Hosting SEO Audit
  if (/\bfirebase(?:\.json|\s+hosting|\s+audit)\b/i.test(p)) {
    try {
      const source = params.archiveId ? 'zip-archive' : 'current-repo';
      const rep = await auditFirebaseHostingConfig({ source, ownerId: params.ownerId, targetId: params.archiveId });
      evidenceLines.push(
        `Real Firebase Hosting SEO Audit (${rep.source}): hasFirebaseJson=${rep.hasFirebaseJson}, hasFirebaseRc=${rep.hasFirebaseRc}, projectId=${rep.projectId || 'none'}, spaRewrite=${rep.hasSpaRewrite}, cacheHeaders=${rep.hasCacheHeaders}, robotsAndSitemap=${rep.hasRobotsAndSitemap}, issues=[${rep.issues.join(' | ') || 'none'}], deploymentExecuted=false.`,
      );
      results.push({ op: 'firebase_audit', ok: true, label: 'Firebase Hosting SEO audit', detail: `${rep.issues.length} issue(s)` });
    } catch (err) {
      results.push({ op: 'firebase_audit', ok: false, label: 'Firebase audit', detail: err instanceof Error ? err.message : 'Failed' });
    }
  }

  // 14. Specialized Supabase Schema / RLS / SEO Audit
  if (/\bsupabase\s+(?:audit|migrations?|rls|schema)\b/i.test(p)) {
    try {
      const source = params.archiveId ? 'zip-archive' : 'current-repo';
      const rep = await auditSupabaseProjectSource({ source, ownerId: params.ownerId, targetId: params.archiveId });
      evidenceLines.push(
        `Real Supabase Project Audit (${rep.source}): migrations=${rep.migrationFiles.length}, edgeFunctions=[${rep.edgeFunctions.join(', ') || 'none'}], tables=${rep.tablesDetected.length}, tablesWithRls=${rep.tablesWithRls.length}, tablesMissingRls=[${rep.tablesMissingRls.join(', ') || 'none'}], policies=${rep.policiesCount}, indexes=${rep.indexesCount}, seoColumns=[${rep.seoMetadataColumnsFound.join(', ') || 'none'}], serviceRoleWarnings=${rep.serviceRoleWarnings.length}.`,
      );
      results.push({ op: 'supabase_audit', ok: true, label: 'Supabase RLS/schema audit', detail: `${rep.tablesWithRls.length}/${rep.tablesDetected.length} RLS` });
    } catch (err) {
      results.push({ op: 'supabase_audit', ok: false, label: 'Supabase audit', detail: err instanceof Error ? err.message : 'Failed' });
    }
  }

  // 15. Environment Variable & Secret Reference Audit (never prints values!)
  if (/\b(audit\s+(?:env|environment|secrets?)|env\s+audit|missing\s+env)\b/i.test(p)) {
    try {
      const source = params.archiveId ? 'zip-archive' : 'current-repo';
      const rep = await auditEnvironmentAndSecrets({ source, ownerId: params.ownerId, targetId: params.archiveId });
      evidenceLines.push(
        `Real Environment & Secret Audit (${rep.source}): varsReferenced=${rep.variables.length}, hasEnvExample=${rep.hasEnvExample}, missingFromEnvExample=[${rep.missingFromEnvExample.join(', ') || 'none'}], potentialSecretLeaks=${rep.potentialSecretLeaks.length}. ${rep.securityNotice}`,
      );
      results.push({ op: 'env_audit', ok: true, label: 'Env & secret audit', detail: `${rep.variables.length} vars · ${rep.potentialSecretLeaks.length} alerts` });
    } catch (err) {
      results.push({ op: 'env_audit', ok: false, label: 'Env audit', detail: err instanceof Error ? err.message : 'Failed' });
    }
  }

  // 16. Search Console / GA4 Monitoring Status (honest)
  if (/\b(search\s+console|ga4|google\s+analytics\s+status|ranking\s+monitor)\b/i.test(p)) {
    const st = getSearchIntegrationsStatus();
    evidenceLines.push(
      `Real Search Integrations Status: GSC connected=${st.googleSearchConsole.connected} (${st.googleSearchConsole.honestNote}) | GA4 connected=${st.googleAnalytics4.connected} (${st.googleAnalytics4.honestNote}) | SERP provider=${st.serpDataProvider.status}`,
    );
    results.push({ op: 'search_monitoring', ok: true, label: 'Search integrations status', detail: `GSC=${st.googleSearchConsole.connected}, GA4=${st.googleAnalytics4.connected}` });
  }

  return { evidenceLines, results, dynamicActions, executedEvents };
}

const platformOpSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('workspace_write'), path: z.string().min(1).max(300), content: z.string().max(500_000) }),
  z.object({
    op: z.literal('workspace_patch'),
    path: z.string().min(1).max(300),
    startLine: z.number().int().min(1).optional(),
    endLine: z.number().int().min(1).optional(),
    replacement: z.string().max(200_000).optional(),
    search: z.string().max(200_000).optional(),
    replace: z.string().max(200_000).optional(),
    replaceAll: z.boolean().optional(),
  }),
  z.object({ op: z.literal('workspace_rename'), from: z.string().min(1).max(300), to: z.string().min(1).max(300) }),
  z.object({ op: z.literal('workspace_delete'), path: z.string().min(1).max(300) }),
  z.object({
    op: z.literal('workspace_lint'),
    path: z.string().min(1).max(300),
    startLine: z.number().int().min(1).optional(),
    endLine: z.number().int().min(1).optional(),
  }),
  z.object({ op: z.literal('workspace_sync_zip'), archiveId: z.string().min(1).max(128) }),
  z.object({ op: z.literal('static_build'), entryPoint: z.string().max(300).optional() }),
  z.object({ op: z.literal('terminal_run'), command: z.string().min(1).max(500) }),
  z.object({ op: z.literal('terminal_env') }),
  z.object({
    op: z.literal('terminal_install'),
    ecosystem: z.enum(['npm', 'pip']),
    package: z.string().min(1).max(120),
  }),
  z.object({
    op: z.literal('secret_set'),
    name: z.string().min(2).max(64),
    value: z.string().min(1).max(8192),
    scope: z.enum(['workspace', 'supabase', 'api']).optional(),
    description: z.string().max(160).optional(),
  }),
  z.object({ op: z.literal('secret_delete'), name: z.string().min(2).max(64) }),
  z.object({
    op: z.literal('api_probe'),
    url: z.string().min(4).max(1000),
    method: z.enum(['GET', 'HEAD', 'POST']).optional(),
    body: z.string().max(64_000).optional(),
  }),
  z.object({ op: z.literal('backend_status') }),
  z.object({ op: z.literal('deploy_inspect'), source: z.enum(['workspace', 'zip-archive', 'current-repo']).optional() }),
  z.object({ op: z.literal('git_clone'), repoUrl: z.string().min(5).max(300), branch: z.string().max(160).optional() }),
  z.object({ op: z.literal('git_diff'), cloneId: z.string().min(4).max(128) }),
  z.object({
    op: z.literal('seo_implement'),
    target: z.enum(['clone', 'workspace']),
    targetId: z.string().min(1).max(128),
    canonicalUrl: z.string().min(6).max(500),
    siteName: z.string().min(1).max(120),
    description: z.string().min(5).max(320),
    htmlPath: z.string().max(300).optional(),
  }),
  z.object({ op: z.literal('firebase_audit'), source: z.enum(['clone', 'workspace', 'zip-archive', 'current-repo']).optional(), targetId: z.string().max(128).optional() }),
  z.object({ op: z.literal('supabase_audit'), source: z.enum(['clone', 'workspace', 'zip-archive', 'current-repo']).optional(), targetId: z.string().max(128).optional() }),
  z.object({ op: z.literal('env_audit'), source: z.enum(['clone', 'workspace', 'zip-archive', 'current-repo']).optional(), targetId: z.string().max(128).optional() }),
  z.object({ op: z.literal('supabase_list_projects') }),
  z.object({ op: z.literal('supabase_list_functions'), projectRef: z.string().min(12).max(32) }),
  z.object({ op: z.literal('supabase_list_secrets'), projectRef: z.string().min(12).max(32) }),
  z.object({
    op: z.literal('supabase_set_secret'),
    projectRef: z.string().min(12).max(32),
    name: z.string().min(2).max(64),
    value: z.string().min(1).max(8192),
  }),
  z.object({
    op: z.literal('supabase_delete_secret'),
    projectRef: z.string().min(12).max(32),
    name: z.string().min(2).max(64),
  }),
  z.object({ op: z.literal('github_status') }),
  z.object({ op: z.literal('github_list_repos'), limit: z.number().int().min(1).max(100).optional() }),
  z.object({ op: z.literal('github_create_repo'), name: z.string().min(1).max(100), description: z.string().max(300).optional(), homepage: z.string().max(300).optional(), private: z.boolean().optional(), autoInit: z.boolean().optional() }),
  z.object({ op: z.literal('github_update_repo'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), description: z.string().max(300).optional(), homepage: z.string().max(300).optional(), private: z.boolean().optional(), topics: z.array(z.string().max(50)).max(20).optional() }),
  z.object({ op: z.literal('github_inspect_repo'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), branch: z.string().max(160).optional() }),
  z.object({ op: z.literal('github_list_collaborators'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), limit: z.number().int().min(1).max(100).optional() }),
  z.object({ op: z.literal('github_read_file'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), path: z.string().min(1).max(300), branch: z.string().max(160).optional() }),
  z.object({ op: z.literal('github_write_file'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), path: z.string().min(1).max(300), content: z.string().max(250_000), message: z.string().min(1).max(300), branch: z.string().max(160).optional() }),
  z.object({ op: z.literal('github_delete_file'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), path: z.string().min(1).max(300), message: z.string().max(300).optional(), branch: z.string().max(160).optional() }),
  z.object({ op: z.literal('github_batch_commit'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), branch: z.string().max(160).optional(), message: z.string().min(1).max(300), files: z.array(z.object({ path: z.string().min(1).max(300), content: z.string().max(250_000) })).min(1).max(40) }),
  z.object({ op: z.literal('github_list_branches'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), limit: z.number().int().min(1).max(100).optional() }),
  z.object({ op: z.literal('github_create_branch'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), newBranch: z.string().min(1).max(160), baseBranch: z.string().max(160).optional() }),
  z.object({ op: z.literal('github_list_commits'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), branch: z.string().max(160).optional(), limit: z.number().int().min(1).max(50).optional() }),
  z.object({ op: z.literal('github_get_commit'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), sha: z.string().min(1).max(120) }),
  z.object({ op: z.literal('github_compare_refs'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), baseRef: z.string().min(1).max(160), headRef: z.string().min(1).max(160) }),
  z.object({ op: z.literal('github_search_code'), query: z.string().min(1).max(200), owner: z.string().max(100).optional(), repo: z.string().max(100).optional(), limit: z.number().int().min(1).max(30).optional() }),
  z.object({ op: z.literal('github_list_gists'), limit: z.number().int().min(1).max(50).optional() }),
  z.object({ op: z.literal('github_get_gist'), gistId: z.string().min(6).max(64) }),
  z.object({ op: z.literal('github_create_gist'), description: z.string().max(200).optional(), public: z.boolean().optional(), gistFiles: z.record(z.string(), z.string().max(100_000)) }),
  z.object({ op: z.literal('github_list_issues'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), state: z.enum(['open', 'closed', 'all']).optional(), limit: z.number().int().min(1).max(100).optional() }),
  z.object({ op: z.literal('github_get_issue'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), issueNumber: z.number().int().min(1) }),
  z.object({ op: z.literal('github_create_issue'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), title: z.string().min(1).max(250), body: z.string().max(32_000).optional(), labels: z.array(z.string().max(60)).max(10).optional(), assignees: z.array(z.string().max(60)).max(10).optional(), milestone: z.number().int().min(1).optional() }),
  z.object({ op: z.literal('github_update_issue'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), issueNumber: z.number().int().min(1), title: z.string().max(250).optional(), body: z.string().max(32_000).optional(), state: z.enum(['open', 'closed']).optional(), labels: z.array(z.string().max(60)).max(10).optional(), assignees: z.array(z.string().max(60)).max(10).optional(), milestone: z.number().int().min(1).optional() }),
  z.object({ op: z.literal('github_list_issue_comments'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), issueNumber: z.number().int().min(1), limit: z.number().int().min(1).max(100).optional() }),
  z.object({ op: z.literal('github_comment_issue'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), issueNumber: z.number().int().min(1), body: z.string().min(1).max(32_000) }),
  z.object({ op: z.literal('github_list_labels'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), limit: z.number().int().min(1).max(100).optional() }),
  z.object({ op: z.literal('github_create_label'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), name: z.string().min(1).max(50), color: z.string().min(6).max(7).optional(), description: z.string().max(100).optional() }),
  z.object({ op: z.literal('github_list_milestones'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), state: z.enum(['open', 'closed', 'all']).optional(), limit: z.number().int().min(1).max(100).optional() }),
  z.object({ op: z.literal('github_create_milestone'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), title: z.string().min(1).max(150), description: z.string().max(1000).optional(), dueOn: z.string().max(40).optional() }),
  z.object({ op: z.literal('github_list_pulls'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), state: z.enum(['open', 'closed', 'all']).optional(), limit: z.number().int().min(1).max(100).optional() }),
  z.object({ op: z.literal('github_get_pull'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), pullNumber: z.number().int().min(1) }),
  z.object({ op: z.literal('github_list_pull_files'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), pullNumber: z.number().int().min(1) }),
  z.object({ op: z.literal('github_create_pull_request'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), title: z.string().min(1).max(250), newBranch: z.string().min(1).max(160), baseBranch: z.string().max(160).optional(), body: z.string().max(32_000).optional() }),
  z.object({ op: z.literal('github_update_pull'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), pullNumber: z.number().int().min(1), title: z.string().max(250).optional(), body: z.string().max(32_000).optional(), state: z.enum(['open', 'closed']).optional() }),
  z.object({ op: z.literal('github_review_pull'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), pullNumber: z.number().int().min(1), reviewEvent: z.enum(['COMMENT', 'APPROVE', 'REQUEST_CHANGES']).optional(), body: z.string().max(16_000).optional() }),
  z.object({ op: z.literal('github_merge_pull'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), pullNumber: z.number().int().min(1), mergeMethod: z.enum(['merge', 'squash', 'rebase']).optional(), title: z.string().max(200).optional() }),
  z.object({ op: z.literal('github_list_releases'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), limit: z.number().int().min(1).max(30).optional() }),
  z.object({ op: z.literal('github_create_release'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), tagName: z.string().min(1).max(80), title: z.string().max(150).optional(), body: z.string().max(32_000).optional(), draft: z.boolean().optional(), prerelease: z.boolean().optional(), branch: z.string().max(160).optional() }),
  z.object({ op: z.literal('github_bootstrap_runner'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), branch: z.string().max(160).optional() }),
  z.object({ op: z.literal('github_list_workflows'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100) }),
  z.object({ op: z.literal('github_trigger_workflow'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), workflowId: z.string().max(120).optional(), branch: z.string().max(160).optional(), inputs: z.record(z.string(), z.string().max(2000)).optional() }),
  z.object({ op: z.literal('github_list_workflow_runs'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), limit: z.number().int().min(1).max(30).optional() }),
  z.object({ op: z.literal('github_get_workflow_run'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), runId: z.number().int().min(1) }),
  z.object({ op: z.literal('github_get_workflow_logs'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), runId: z.number().int().min(1) }),
  z.object({ op: z.literal('github_cancel_workflow_run'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), runId: z.number().int().min(1) }),
  z.object({ op: z.literal('github_rerun_workflow_run'), owner: z.string().min(1).max(100), repo: z.string().min(1).max(100), runId: z.number().int().min(1) }),
]);

const platformOpsBlockSchema = z.object({
  ops: z.array(platformOpSchema).max(25),
});

const PLATFORM_OPS_FENCE_RE = /```(?:json:platform-ops|platform-ops)\s*\n([\s\S]*?)```/i;

export async function parseAndExecutePlatformOps(params: {
  ownerId: string;
  projectId: string;
  rawReply: string;
}): Promise<{
  cleanedReply: string;
  results: PlatformOpResult[];
  dynamicActions: DynamicResponseAction[];
  touchedWorkspaceFiles: string[];
}> {
  const match = PLATFORM_OPS_FENCE_RE.exec(params.rawReply);
  if (!match) {
    return {
      cleanedReply: params.rawReply,
      results: [],
      dynamicActions: [],
      touchedWorkspaceFiles: [],
    };
  }

  let cleanedReply = params.rawReply.replace(PLATFORM_OPS_FENCE_RE, '').trim();
  const results: PlatformOpResult[] = [];
  const dynamicActions: DynamicResponseAction[] = [];
  const touchedFiles = new Set<string>();
  const secretsToRedact: string[] = [];

  let parsedPayload: z.infer<typeof platformOpsBlockSchema>;
  try {
    const validated = platformOpsBlockSchema.safeParse(JSON.parse(match[1].trim()));
    if (!validated.success) {
      return {
        cleanedReply,
        results: [{ op: 'parse', ok: false, label: 'Invalid action block', detail: 'Schema validation failed; skipped safely.' }],
        dynamicActions: [],
        touchedWorkspaceFiles: [],
      };
    }
    parsedPayload = validated.data;
  } catch {
    return {
      cleanedReply,
      results: [{ op: 'parse', ok: false, label: 'Invalid action JSON', detail: 'Could not parse json:platform-ops; skipped safely.' }],
      dynamicActions: [],
      touchedWorkspaceFiles: [],
    };
  }

  for (const op of parsedPayload.ops) {
    if (op.op === 'workspace_write') {
      const r = await writeWorkspaceFile(params.ownerId, params.projectId, op.path, op.content);
      if (r.ok) {
        touchedFiles.add(r.path);
        results.push({ op: op.op, ok: true, label: `${r.created ? 'Created' : 'Updated'} ${r.path}`, detail: `${r.lines} lines`, linesAdded: r.linesAdded, linesRemoved: r.linesRemoved });
      } else {
        results.push({ op: op.op, ok: false, label: `Write ${op.path}`, detail: r.error });
      }
    } else if (op.op === 'workspace_patch') {
      const r = await patchWorkspaceFile(params.ownerId, params.projectId, op.path, op);
      if (r.ok) {
        touchedFiles.add(r.path);
        results.push({ op: op.op, ok: true, label: `Patched ${r.path}`, detail: r.mode, linesAdded: r.linesAdded, linesRemoved: r.linesRemoved });
      } else {
        results.push({ op: op.op, ok: false, label: `Patch ${op.path}`, detail: r.error });
      }
    } else if (op.op === 'workspace_rename') {
      const r = await renameWorkspaceFile(params.ownerId, params.projectId, op.from, op.to);
      results.push(r.ok ? { op: op.op, ok: true, label: `Renamed ${r.from} → ${r.to}`, detail: 'OK' } : { op: op.op, ok: false, label: `Rename ${op.from}`, detail: r.error });
    } else if (op.op === 'workspace_delete') {
      const r = await deleteWorkspaceFile(params.ownerId, params.projectId, op.path);
      results.push(r.ok ? { op: op.op, ok: true, label: `Deleted ${r.path}`, detail: 'OK' } : { op: op.op, ok: false, label: `Delete ${op.path}`, detail: r.error });
    } else if (op.op === 'workspace_lint') {
      const file = await readWorkspaceFile(params.ownerId, params.projectId, op.path);
      if ('error' in file) {
        results.push({ op: op.op, ok: false, label: `Lint ${op.path}`, detail: file.error });
      } else {
        const rep = await lintCodeContent({ filePath: op.path, content: file.content, startLine: op.startLine, endLine: op.endLine });
        results.push({ op: op.op, ok: rep.ok, label: `Lint ${rep.path}`, detail: `${rep.errorCount} errors, ${rep.warningCount} warnings` });
      }
    } else if (op.op === 'workspace_sync_zip') {
      const r = await syncZipArchiveToWorkspace(params.ownerId, params.projectId, op.archiveId);
      results.push(r.ok ? { op: op.op, ok: true, label: `Synced ${r.archiveName}`, detail: `${r.syncedText} text + ${r.syncedBinary} binary` } : { op: op.op, ok: false, label: 'Sync ZIP', detail: r.error });
    } else if (op.op === 'static_build') {
      const rec = await runStaticBuild({ ownerId: params.ownerId, projectId: params.projectId, entryPoint: op.entryPoint });
      const s = toPublicBuildSummary(rec);
      results.push({
        op: op.op,
        ok: s.status === 'succeeded',
        label: `Static build (${s.status})`,
        detail: s.status === 'succeeded' ? `${s.outputs.length} files · ${s.durationMs}ms` : s.errors[0]?.message || 'Build failed',
      });
      if (s.status === 'succeeded' && s.previewUrl && s.downloadUrl) {
        dynamicActions.push(
          { id: makeId('act'), kind: 'open_preview', label: 'Open Live Preview', url: s.previewUrl, buildId: s.buildId, variant: 'primary' },
          { id: makeId('act'), kind: 'download', label: 'Download Build ZIP', url: s.downloadUrl, filename: `static-build-${s.buildId.slice(4, 12)}.zip`, variant: 'secondary' },
        );
      }
    } else if (op.op === 'terminal_run') {
      const r = await runSandboxCommand({ ownerId: params.ownerId, projectId: params.projectId, command: op.command, timeoutMs: 60_000 });
      results.push({
        op: op.op,
        ok: r.exitCode === 0,
        label: `$ ${op.command}`,
        detail: `exit ${r.exitCode ?? 'null'} · ${r.durationMs}ms`,
      });
    } else if (op.op === 'terminal_env') {
      const env = await probeRuntimeEnvironment(params.ownerId, params.projectId);
      const installed = env.tools.filter((t) => t.installed).map((t) => t.name).join(', ');
      results.push({
        op: op.op,
        ok: true,
        label: 'Runtime environment probed',
        detail: `Installed: ${installed || 'none'} (root=${env.isRoot})`,
      });
    } else if (op.op === 'terminal_install') {
      const r = await runPackageInstall({ ownerId: params.ownerId, projectId: params.projectId, ecosystem: op.ecosystem, packageName: op.package, timeoutMs: 90_000 });
      results.push({
        op: op.op,
        ok: r.exitCode === 0,
        label: `${op.ecosystem} install ${op.package}`,
        detail: `exit ${r.exitCode ?? 'null'} · ${r.durationMs}ms`,
      });
    } else if (op.op === 'secret_set') {
      secretsToRedact.push(op.value);
      const r = upsertOwnerSecret({ ownerId: params.ownerId, name: op.name, value: op.value, scope: op.scope, description: op.description });
      results.push(r.ok ? { op: op.op, ok: true, label: `Saved secret ${r.secret.name}`, detail: `${r.secret.storageMode} · ${r.secret.maskedPreview}` } : { op: op.op, ok: false, label: `Save secret ${op.name}`, detail: r.error });
    } else if (op.op === 'secret_delete') {
      const target = listOwnerSecrets(params.ownerId).find((s) => s.name === op.name.trim().toUpperCase());
      const ok = target ? deleteOwnerSecret(params.ownerId, target.id) : false;
      results.push({ op: op.op, ok, label: `Delete secret ${op.name.toUpperCase()}`, detail: ok ? 'Deleted' : 'Not found' });
    } else if (op.op === 'api_probe') {
      const r = await probeCustomPublicApi({ url: op.url, method: op.method, body: op.body });
      results.push({ op: op.op, ok: r.ok, label: `${r.method} ${r.url}`, detail: r.error || `HTTP ${r.statusCode} · ${r.latencyMs}ms` });
    } else if (op.op === 'backend_status') {
      const s = await getRealBackendStatus(params.ownerId);
      results.push({ op: op.op, ok: s.endpoints.every((e) => e.reachable), label: 'Backend status', detail: s.endpoints.map((e) => `${e.name}: ${e.statusCode ?? 'ERR'}`).join(', ') });
    } else if (op.op === 'deploy_inspect') {
      const r = await inspectDeploymentReadiness({ source: op.source || 'workspace', ownerId: params.ownerId, projectId: params.projectId });
      results.push({ op: op.op, ok: true, label: `Deploy check (${r.source})`, detail: `${r.framework} · ${r.targets.filter((t) => t.detected).length} target(s)` });
    } else if (op.op === 'git_clone') {
      try {
        const rec = await clonePublicGitHubRepo({ ownerId: params.ownerId, repoUrl: op.repoUrl, branch: op.branch });
        const pub = toPublicCloneSummary(rec);
        results.push({ op: op.op, ok: true, label: `Cloned ${pub.repoOwner}/${pub.repoName}`, detail: `${pub.architecture.primaryFramework} · ${pub.fileCount} files` });
        dynamicActions.push({ id: makeId('act'), kind: 'download', label: 'Download Repo ZIP', url: pub.downloadZipUrl, filename: `${pub.repoName}-optimized.zip`, variant: 'primary' });
      } catch (err) {
        results.push({ op: op.op, ok: false, label: 'Git clone', detail: err instanceof Error ? err.message : 'Failed' });
      }
    } else if (op.op === 'git_diff') {
      const r = await getClonedRepoGitDiff(op.cloneId, params.ownerId);
      results.push(r.ok ? { op: op.op, ok: true, label: `Git diff (${r.filesChanged} changed)`, detail: r.status || 'Clean' } : { op: op.op, ok: false, label: 'Git diff', detail: r.error });
    } else if (op.op === 'seo_implement') {
      try {
        const r = await applyAutonomousSeoFixes({
          target: op.target,
          ownerId: params.ownerId,
          targetId: op.targetId,
          canonicalUrl: op.canonicalUrl,
          siteName: op.siteName,
          description: op.description,
          htmlPath: op.htmlPath,
        });
        results.push({ op: op.op, ok: true, label: `Applied SEO fixes (${r.filesModified.length} files)`, detail: r.filesModified.join(', ') || 'No changes needed' });
        if (op.target === 'clone') {
          dynamicActions.push({ id: makeId('act'), kind: 'download', label: 'Download Optimized ZIP', url: `/api/git/${encodeURIComponent(op.targetId)}/export`, filename: 'seo-optimized.zip', variant: 'primary' });
        }
      } catch (err) {
        results.push({ op: op.op, ok: false, label: 'SEO implement', detail: err instanceof Error ? err.message : 'Failed' });
      }
    } else if (op.op === 'firebase_audit') {
      try {
        const r = await auditFirebaseHostingConfig({ source: op.source || 'current-repo', ownerId: params.ownerId, targetId: op.targetId });
        results.push({ op: op.op, ok: true, label: 'Firebase audit', detail: `${r.issues.length} issue(s)` });
      } catch (err) {
        results.push({ op: op.op, ok: false, label: 'Firebase audit', detail: err instanceof Error ? err.message : 'Failed' });
      }
    } else if (op.op === 'supabase_audit') {
      try {
        const r = await auditSupabaseProjectSource({ source: op.source || 'current-repo', ownerId: params.ownerId, targetId: op.targetId });
        results.push({ op: op.op, ok: true, label: 'Supabase audit', detail: `${r.tablesWithRls.length}/${r.tablesDetected.length} RLS` });
      } catch (err) {
        results.push({ op: op.op, ok: false, label: 'Supabase audit', detail: err instanceof Error ? err.message : 'Failed' });
      }
    } else if (op.op === 'env_audit') {
      try {
        const r = await auditEnvironmentAndSecrets({ source: op.source || 'current-repo', ownerId: params.ownerId, targetId: op.targetId });
        results.push({ op: op.op, ok: true, label: 'Env audit', detail: `${r.variables.length} vars · ${r.potentialSecretLeaks.length} alerts` });
      } catch (err) {
        results.push({ op: op.op, ok: false, label: 'Env audit', detail: err instanceof Error ? err.message : 'Failed' });
      }
    } else if (op.op === 'supabase_list_projects') {
      const r = await listSupabaseProjects(params.ownerId);
      results.push(r.ok ? { op: op.op, ok: true, label: 'Supabase projects', detail: `${Array.isArray(r.data) ? r.data.length : 0} found` } : { op: op.op, ok: false, label: 'Supabase projects', detail: r.error });
    } else if (op.op === 'supabase_list_functions') {
      const r = await listSupabaseFunctions(params.ownerId, op.projectRef);
      results.push(r.ok ? { op: op.op, ok: true, label: 'Supabase functions', detail: `${Array.isArray(r.data) ? r.data.length : 0} deployed` } : { op: op.op, ok: false, label: 'Supabase functions', detail: r.error });
    } else if (op.op === 'supabase_list_secrets') {
      const r = await listSupabaseSecrets(params.ownerId, op.projectRef);
      results.push(r.ok ? { op: op.op, ok: true, label: 'Supabase secrets', detail: `${Array.isArray(r.data) ? r.data.length : 0} names` } : { op: op.op, ok: false, label: 'Supabase secrets', detail: r.error });
    } else if (op.op === 'supabase_set_secret') {
      secretsToRedact.push(op.value);
      const r = await setSupabaseSecrets(params.ownerId, op.projectRef, [{ name: op.name, value: op.value }]);
      results.push(r.ok ? { op: op.op, ok: true, label: `Set Supabase ${op.name}`, detail: 'Updated' } : { op: op.op, ok: false, label: `Set Supabase ${op.name}`, detail: r.error });
    } else if (op.op === 'supabase_delete_secret') {
      const r = await deleteSupabaseSecrets(params.ownerId, op.projectRef, [op.name]);
      results.push(r.ok ? { op: op.op, ok: true, label: `Delete Supabase ${op.name}`, detail: 'Deleted' } : { op: op.op, ok: false, label: `Delete Supabase ${op.name}`, detail: r.error });
    } else if (op.op.startsWith('github_')) {
      const action = op.op.replace(/^github_/, '') as Parameters<typeof callGitHubEdgeFunction>[0]['action'];
      const { op: _opName, ...rest } = op;
      const r = await callGitHubEdgeFunction({ action, ...rest });
      if (r.ok && r.data) {
        if (op.op === 'github_status') {
          results.push({ op: op.op, ok: true, label: `GitHub @${String(r.data.login || '')}`, detail: `scopes: ${Array.isArray(r.data.scopes) ? (r.data.scopes as string[]).join(', ') || 'fine-grained' : 'n/a'}` });
        } else if (op.op === 'github_list_repos') {
          const repos = Array.isArray(r.data.repos) ? (r.data.repos as Array<{ fullName: string; private: boolean }>) : [];
          results.push({ op: op.op, ok: true, label: `GitHub repos (${repos.length})`, detail: repos.slice(0, 8).map((x) => `${x.fullName} (${x.private ? 'private' : 'public'})`).join(', ') || 'none' });
        } else if (op.op === 'github_create_repo') {
          results.push({ op: op.op, ok: true, label: `Created repo ${String(r.data.fullName || op.name)}`, detail: `${r.data.private ? 'private' : 'public'} · ${String(r.data.htmlUrl || '')}` });
        } else if (op.op === 'github_read_file') {
          const content = String(r.data.content || '');
          const baseName = op.path.split('/').pop() || op.path;
          results.push({ op: op.op, ok: true, label: `Read ${op.owner}/${op.repo}:${op.path}`, detail: `${content.length} chars` });
          dynamicActions.push({ id: makeId('act'), kind: 'view_code', label: `View ${baseName}`, path: op.path, contentPreview: content.slice(0, 100_000), variant: 'secondary' });
        } else if (op.op === 'github_write_file') {
          results.push({ op: op.op, ok: true, label: `Committed ${op.path}`, detail: `${String(r.data.commitSha || '')} on ${String(r.data.branch || 'default')}` });
        } else if (op.op === 'github_delete_file') {
          results.push({ op: op.op, ok: true, label: `Deleted ${op.path}`, detail: `commit ${String(r.data.commitSha || '')}` });
        } else if (op.op === 'github_batch_commit') {
          const count = Array.isArray(r.data.filesCommitted) ? r.data.filesCommitted.length : op.files.length;
          results.push({ op: op.op, ok: true, label: `Batch commit (${count} files)`, detail: `${String(r.data.commitSha || '')} on ${String(r.data.branch || 'default')}` });
        } else if (op.op === 'github_create_branch') {
          results.push({ op: op.op, ok: true, label: `Created branch ${op.newBranch}`, detail: `from ${String(r.data.baseBranch || 'default')}` });
        } else if (op.op === 'github_bootstrap_runner') {
          results.push({ op: op.op, ok: true, label: 'Installed cloud runner workflow', detail: `${String(r.data.workflowPath || '')} · ${String(r.data.commitSha || '')}` });
        } else if (op.op === 'github_trigger_workflow') {
          results.push({ op: op.op, ok: true, label: `Triggered ${String(r.data.workflowId || 'workflow')}`, detail: `ref ${String(r.data.ref || 'main')}` });
        } else if (op.op === 'github_get_workflow_logs') {
          const logs = Array.isArray(r.data.logs) ? (r.data.logs as Array<{ file: string; content: string }>) : [];
          const combined = logs.map((l) => `=== ${l.file} ===\n${l.content}`).join('\n\n');
          results.push({ op: op.op, ok: true, label: `Workflow #${op.runId} logs`, detail: `${logs.length} log file(s)` });
          if (combined) dynamicActions.push({ id: makeId('act'), kind: 'view_code', label: `View Run #${op.runId} Logs`, path: `run-${op.runId}.log`, contentPreview: combined.slice(0, 100_000), variant: 'primary' });
        } else if (op.op === 'github_create_gist') {
          results.push({ op: op.op, ok: true, label: `Created gist ${String(r.data.id || '')}`, detail: String(r.data.htmlUrl || '') });
        } else if (op.op === 'github_create_issue') {
          results.push({ op: op.op, ok: true, label: `Created issue #${String(r.data.number || '')}`, detail: op.title });
        } else if (op.op === 'github_create_pull_request') {
          results.push({ op: op.op, ok: true, label: `Opened PR #${String(r.data.number || '')}`, detail: op.title });
        } else if (op.op === 'github_merge_pull') {
          results.push({ op: op.op, ok: true, label: `Merged PR #${op.pullNumber}`, detail: `${String(r.data.sha || '')}` });
        } else if (op.op === 'github_create_release') {
          results.push({ op: op.op, ok: true, label: `Released ${String(r.data.tagName || op.tagName)}`, detail: String(r.data.htmlUrl || '') });
        } else {
          results.push({ op: op.op, ok: true, label: op.op, detail: 'Completed via GitHub Edge Function' });
        }
      } else {
        results.push({ op: op.op, ok: false, label: op.op, detail: r.error || 'GitHub Edge Function failed.' });
      }
    }
  }

  for (const filePath of touchedFiles) {
    const baseName = filePath.split('/').pop() || filePath;
    dynamicActions.push(
      {
        id: makeId('act'),
        kind: 'view_code',
        label: `View ${baseName}`,
        path: filePath,
        variant: 'secondary',
      },
      {
        id: makeId('act'),
        kind: 'download',
        label: baseName,
        url: `/api/workspace/file/download?projectId=${encodeURIComponent(params.projectId)}&path=${encodeURIComponent(filePath)}`,
        filename: baseName,
        variant: 'secondary',
      },
    );
  }

  // Redact any raw secret values passed in secret_set ops
  cleanedReply = redactSecretsInText(cleanedReply);
  for (const s of secretsToRedact) {
    if (s.length >= 6) {
      cleanedReply = cleanedReply.split(s).join('[REDACTED_SECRET]');
    }
  }

  const fallbackSummary =
    results.length > 0
      ? results.map((r) => `- **${r.ok ? 'OK' : 'Failed'}** · ${r.label}${r.detail ? ` — ${r.detail}` : ''}`).join('\n')
      : params.rawReply;

  return {
    cleanedReply: cleanedReply || fallbackSummary,
    results,
    dynamicActions,
    touchedWorkspaceFiles: Array.from(touchedFiles),
  };
}
