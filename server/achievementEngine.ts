/**
 * Achievement Detection & Execution Lifecycle Engine
 *
 * Separates Layer A (internal structured execution events) from
 * Layer B (meaningful, verified, deduplicated user-facing achievements).
 *
 * Core invariant: NEVER emit fabricated, unverified, or duplicate achievements.
 */

export type OrchestrationState =
  | 'REQUEST_RECEIVED'
  | 'REQUEST_ANALYSIS'
  | 'TASK_INITIALIZATION'
  | 'EXECUTION'
  | 'ACHIEVEMENT_DETECTED'
  | 'PROGRESS_RESPONSE_GENERATION'
  | 'CONTINUED_EXECUTION'
  | 'APPROVAL_REQUIRED'
  | 'ERROR_RECOVERY'
  | 'FINALIZATION'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export type AchievementCategory =
  | 'research'
  | 'website_intelligence'
  | 'code_engineering'
  | 'testing'
  | 'devops'
  | 'general';

export type AchievementComplexity =
  | 'small'
  | 'normal'
  | 'complex'
  | 'significant'
  | 'error'
  | 'milestone';

export interface ExecutionEventRecord {
  id: string;
  taskId: string;
  eventType:
    | 'crawl_completed'
    | 'domain_diagnosed'
    | 'repo_inspected'
    | 'sandbox_executed'
    | 'research_completed'
    | 'tool_failed'
    | 'recovery_succeeded'
    | 'approval_gated';
  actor: string;
  status: 'completed' | 'failed' | 'recovered';
  evidence: Record<string, unknown>;
  durationMs: number;
  createdAt: string;
}

export interface AchievementCandidate {
  dedupeKey: string;
  category: AchievementCategory;
  title: string;
  complexity: AchievementComplexity;
  verificationStatus: 'verified' | 'partial' | 'failed';
  supportingEventIds: string[];
  evidenceSummary: Record<string, unknown>;
  metrics: Record<string, string | number>;
}

export interface TaskIntentAnalysis {
  isMultiStage: boolean;
  requiresWebsiteCrawl: boolean;
  requiresDomainDiagnosis: boolean;
  requiresRepoInspection: boolean;
  requiresZipAnalysis: boolean;
  requiresSandboxCheck: boolean;
  requiresResearch: boolean;
  requestsDeploymentOrDestructiveAction: boolean;
  extractedWebsiteUrl: string | null;
  extractedGitHubUrl: string | null;
  extractedDomain: string | null;
  sandboxCommand: string | null;
  selectedAgents: string[];
}

function extractFirstGitHubUrl(text: string): string | null {
  const match = text.match(/https?:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/i);
  if (match) return match[0].replace(/[.,;!?)]+$/, '');
  const shorthand = text.match(/\b(?:repo|repository)\s+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\b/i);
  if (shorthand) return `https://github.com/${shorthand[1]}`;
  return null;
}

function extractFirstWebsiteUrl(text: string): string | null {
  const match = text.match(/https?:\/\/[^\s"'<>]+/i);
  if (!match) return null;
  const cleaned = match[0].replace(/[.,;!?)]+$/, '');
  if (/^https?:\/\/github\.com\//i.test(cleaned)) return null;
  return cleaned;
}

function extractDomainCandidate(text: string): string | null {
  const m = text.match(/\b([a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|app|ai|co|xyz|me))\b/i);
  if (!m) return null;
  const domain = m[1].toLowerCase();
  if (domain === 'github.com' || domain === 'robots.txt' || domain === 'sitemap.xml' || domain === 'package.json') {
    return null;
  }
  return domain;
}

function extractSafeSandboxCommand(text: string): string | null {
  const lower = text.toLowerCase();
  if (/\bnode\s+version\b|\bnode\s+-v\b/.test(lower)) return 'node -v';
  if (/\bpython\s+version\b|\bpython3?\s+--version\b/.test(lower)) return 'python3 --version';
  if (/\b(list|inspect)\s+files?\b|\bsandbox\b|\bls\b/.test(lower)) return 'ls';
  return null;
}

/**
 * Analyze a user request to decide whether it is a simple conversational question
 * (zero artificial progress messages!) or a multi-stage autonomous task.
 */
export function analyzeTaskIntent(
  prompt: string,
  options?: {
    projectWebsiteUrl?: string;
    projectRepoUrl?: string;
    useSearchGrounding?: boolean;
    useMapsGrounding?: boolean;
    autonomyLevel?: number;
    hasZipArchive?: boolean;
  },
): TaskIntentAnalysis {
  const lower = prompt.toLowerCase();
  const extractedGitHubUrl = extractFirstGitHubUrl(prompt);
  const explicitWebUrl = extractFirstWebsiteUrl(prompt);
  const extractedDomain = explicitWebUrl ? null : extractDomainCandidate(prompt);

  const webTarget =
    explicitWebUrl ||
    (extractedDomain ? `https://${extractedDomain}` : null) ||
    (options?.projectWebsiteUrl && /\b(my site|my website|this site|the website|our site)\b/.test(lower)
      ? options.projectWebsiteUrl
      : null);

  const wantsDeployOrDestructive =
    /\b(deploy\s+to\s+(?:firebase|vercel|production|prod|netlify|cloud)|delete\s+(?:all|database|table|production|files)|drop\s+table|force\s+push|publish\s+to\s+production)\b/i.test(
      prompt,
    );

  const hasWebAction = /\b(crawl|audit|seo|scan|inspect|check|analy[sz]e|diagnos|health|performance)\b/.test(lower);
  const hasDiagAction = /\b(dns|tls|ssl|cert|certificate|headers?|robots\.txt|sitemap|diagnos)\b/.test(lower);
  const hasRepoAction =
    Boolean(extractedGitHubUrl) &&
    /\b(inspect|analy[sz]e|audit|review|check|repo|repository|code|codebase|structure|files|bugs?|errors?)\b/.test(
      lower,
    );
  const hasProjectRepoAction =
    !extractedGitHubUrl &&
    Boolean(options?.projectRepoUrl) &&
    /\b(my repo|our repo|codebase|source code|project files)\b/.test(lower);

  const sandboxCommand =
    /\b(sandbox|terminal|shell|node\s+version|node\s+-v|python3?\s+--version)\b/.test(lower)
      ? extractSafeSandboxCommand(prompt)
      : null;

  const requiresDomainDiagnosis = Boolean(webTarget && (hasDiagAction || (hasWebAction && /\b(audit|full|complete)\b/.test(lower))));
  const requiresWebsiteCrawl = Boolean(webTarget && (hasWebAction || explicitWebUrl) && !/^\s*what\s+is\b/.test(lower));
  const requiresRepoInspection = hasRepoAction || hasProjectRepoAction;
  const requiresZipAnalysis = Boolean(options?.hasZipArchive);
  const requiresSandboxCheck = Boolean(sandboxCommand);

  const requiresResearch =
    Boolean(options?.useSearchGrounding || options?.useMapsGrounding) ||
    /\b(research\s+(?:multiple|competitors|the\s+current|serp|sources|landscape)|compare\s+(?:positioning|competitors|leading)|keyword\s+(?:gaps|research|clusters)|serp\s+landscape)\b/.test(
      lower,
    );

  const selectedAgents: string[] = [];
  if (requiresDomainDiagnosis) selectedAgents.push('Website Discovery Agent');
  if (requiresWebsiteCrawl) {
    selectedAgents.push('Website Crawler Agent');
    selectedAgents.push('Technical SEO Agent');
  }
  if (requiresRepoInspection || requiresZipAnalysis) selectedAgents.push('Codebase Intelligence Agent');
  if (requiresSandboxCheck) selectedAgents.push('Terminal Execution Agent');
  if (requiresResearch) selectedAgents.push('Web Research Agent');
  if (wantsDeployOrDestructive) selectedAgents.push('Deployment Agent');

  const toolCount =
    (requiresDomainDiagnosis ? 1 : 0) +
    (requiresWebsiteCrawl ? 1 : 0) +
    (requiresRepoInspection ? 1 : 0) +
    (requiresZipAnalysis ? 1 : 0) +
    (requiresSandboxCheck ? 1 : 0) +
    (requiresResearch ? 1 : 0);

  const isMultiStage =
    toolCount >= 1 ||
    (wantsDeployOrDestructive && Boolean(webTarget || extractedGitHubUrl));

  return {
    isMultiStage,
    requiresWebsiteCrawl,
    requiresDomainDiagnosis,
    requiresRepoInspection,
    requiresZipAnalysis,
    requiresSandboxCheck,
    requiresResearch,
    requestsDeploymentOrDestructiveAction: wantsDeployOrDestructive,
    extractedWebsiteUrl: webTarget,
    extractedGitHubUrl: extractedGitHubUrl || (hasProjectRepoAction ? options?.projectRepoUrl || null : null),
    extractedDomain,
    sandboxCommand,
    selectedAgents: selectedAgents.length > 0 ? ['Master Orchestrator Agent', ...selectedAgents] : ['Master Orchestrator Agent'],
  };
}

/**
 * Evaluate a completed Layer-A execution event and return a verified,
 * evidence-backed Layer-B achievement candidate (or null if trivial/duplicate/unverified).
 */
export function detectAchievementFromEvent(
  event: ExecutionEventRecord,
  emittedKeys: Set<string>,
): AchievementCandidate | null {
  if (!event.evidence || typeof event.evidence !== 'object') {
    return null;
  }

  let candidate: AchievementCandidate | null = null;

  switch (event.eventType) {
    case 'domain_diagnosed': {
      if (event.status !== 'completed' && event.status !== 'recovered') return null;
      const domain = String(event.evidence.domain || event.evidence.url || '').trim();
      if (!domain) return null;
      const aCount = Number(event.evidence.aRecords ?? 0);
      const mxCount = Number(event.evidence.mxRecords ?? 0);
      const statusCode = event.evidence.statusCode != null ? String(event.evidence.statusCode) : 'n/a';
      const tlsValid = Boolean(event.evidence.tlsAuthorized);
      candidate = {
        dedupeKey: `domain_diagnosed:${domain.toLowerCase()}`,
        category: 'website_intelligence',
        title: `Domain & security diagnostics completed for ${domain}`,
        complexity: 'normal',
        verificationStatus: 'verified',
        supportingEventIds: [event.id],
        evidenceSummary: event.evidence,
        metrics: {
          domain,
          httpStatus: statusCode,
          aRecords: aCount,
          mxRecords: mxCount,
          tlsStatus: tlsValid ? 'Valid' : 'Unverified',
        },
      };
      break;
    }

    case 'crawl_completed': {
      if (event.status !== 'completed' && event.status !== 'recovered') return null;
      const pagesCrawled = Number(event.evidence.pagesCrawled ?? 0);
      if (pagesCrawled <= 0) return null;
      const targetUrl = String(event.evidence.targetUrl || '').trim();
      const overallScore = Number(event.evidence.overallScore ?? 0);
      const issueCount = Number(event.evidence.issueCount ?? 0);
      const criticalCount = Number(event.evidence.criticalCount ?? 0);
      const highCount = Number(event.evidence.highCount ?? 0);
      candidate = {
        dedupeKey: `crawl_completed:${targetUrl.toLowerCase()}`,
        category: 'website_intelligence',
        title: `Technical SEO audit completed (${pagesCrawled} page${pagesCrawled === 1 ? '' : 's'})`,
        complexity: issueCount >= 4 ? 'significant' : 'normal',
        verificationStatus: 'verified',
        supportingEventIds: [event.id],
        evidenceSummary: event.evidence,
        metrics: {
          pagesCrawled,
          heuristicHealthScore: `${overallScore}/100`,
          totalIssues: issueCount,
          criticalIssues: criticalCount,
          highIssues: highCount,
        },
      };
      break;
    }

    case 'repo_inspected': {
      if (event.status !== 'completed' && event.status !== 'recovered') return null;
      const repo = String(event.evidence.repo || '').trim();
      const fileCount = Number(event.evidence.fileCount ?? 0);
      if (!repo || fileCount <= 0) return null;
      candidate = {
        dedupeKey: `repo_inspected:${repo.toLowerCase()}`,
        category: 'code_engineering',
        title: `Codebase analysis completed for ${repo}`,
        complexity: 'complex',
        verificationStatus: 'verified',
        supportingEventIds: [event.id],
        evidenceSummary: event.evidence,
        metrics: {
          repository: repo,
          framework: String(event.evidence.framework || 'Unknown'),
          filesIndexed: fileCount,
          securityFindings: Number(event.evidence.securityFindingsCount ?? 0),
          seoFindings: Number(event.evidence.seoFindingsCount ?? 0),
        },
      };
      break;
    }

    case 'sandbox_executed': {
      if (event.status !== 'completed') return null;
      const cmd = String(event.evidence.command || '').trim();
      if (!cmd) return null;
      candidate = {
        dedupeKey: `sandbox_executed:${cmd}`,
        category: 'testing',
        title: `Sandbox verification completed (${cmd})`,
        complexity: 'small',
        verificationStatus: 'verified',
        supportingEventIds: [event.id],
        evidenceSummary: event.evidence,
        metrics: {
          command: cmd,
          exitCode: Number(event.evidence.exitCode ?? 0),
          durationMs: event.durationMs,
        },
      };
      break;
    }

    case 'research_completed': {
      if (event.status !== 'completed' && event.status !== 'recovered') return null;
      const query = String(event.evidence.query || '').trim();
      const sourceCount = Number(event.evidence.sourceCount ?? 0);
      if (!query) return null;
      candidate = {
        dedupeKey: `research_completed:${query.toLowerCase().slice(0, 80)}`,
        category: 'research',
        title:
          sourceCount > 0
            ? `Research completed with ${sourceCount} verified source${sourceCount === 1 ? '' : 's'}`
            : 'Research analysis completed',
        complexity: sourceCount >= 3 ? 'significant' : 'normal',
        verificationStatus: sourceCount > 0 ? 'verified' : 'partial',
        supportingEventIds: [event.id],
        evidenceSummary: event.evidence,
        metrics: {
          query,
          verifiedSources: sourceCount,
        },
      };
      break;
    }

    case 'recovery_succeeded': {
      const action = String(event.evidence.action || 'operation').trim();
      candidate = {
        dedupeKey: `recovery_succeeded:${action.toLowerCase()}`,
        category: 'general',
        title: `Recovered from temporary issue during ${action}`,
        complexity: 'error',
        verificationStatus: 'verified',
        supportingEventIds: [event.id],
        evidenceSummary: event.evidence,
        metrics: {
          recoveredAction: action,
        },
      };
      break;
    }

    case 'tool_failed': {
      const tool = String(event.evidence.tool || event.actor || 'tool').trim();
      const errorMsg = String(event.evidence.error || 'Unknown error').trim();
      candidate = {
        dedupeKey: `tool_failed:${tool}:${errorMsg.slice(0, 48)}`,
        category: 'general',
        title: `Issue encountered during ${tool}`,
        complexity: 'error',
        verificationStatus: 'failed',
        supportingEventIds: [event.id],
        evidenceSummary: event.evidence,
        metrics: {
          tool,
        },
      };
      break;
    }

    case 'approval_gated':
    default:
      return null;
  }

  if (!candidate || emittedKeys.has(candidate.dedupeKey)) {
    return null;
  }
  emittedKeys.add(candidate.dedupeKey);
  return candidate;
}

/**
 * Determine response length guidance for dynamic Gemini progress summary generation.
 */
export function getSummaryStyleInstruction(complexity: AchievementComplexity): string {
  switch (complexity) {
    case 'small':
      return 'Write 1–2 concise natural sentences summarizing what succeeded.';
    case 'normal':
      return 'Write 2–3 natural sentences highlighting the real findings and why they matter.';
    case 'complex':
    case 'significant':
      return 'Write a short natural paragraph followed by 2–4 concise bullet points with actual verified metrics.';
    case 'error':
      return 'Write 2–3 clear, honest sentences explaining what failed or recovered and what remains intact.';
    case 'milestone':
      return 'Write a structured, concise milestone summary grounded strictly in the provided metrics.';
  }
}

/**
 * Build a concise initial conversational acknowledgement for a multi-stage task.
 * Never lists rigid numbered checklists or exposes internal state names.
 */
export function buildInitialAcknowledgement(intent: TaskIntentAnalysis): string {
  const parts: string[] = [];
  if (intent.requiresDomainDiagnosis && intent.requiresWebsiteCrawl) {
    parts.push('inspect the domain, DNS/TLS setup, and crawl accessible pages for technical SEO issues');
  } else if (intent.requiresDomainDiagnosis) {
    parts.push('check the domain DNS records, TLS certificate, and HTTP security headers');
  } else if (intent.requiresWebsiteCrawl) {
    parts.push('crawl the accessible pages and run a technical SEO audit');
  }
  if (intent.requiresRepoInspection) {
    parts.push('analyze the repository structure and review key findings');
  }
  if (intent.requiresZipAnalysis) {
    parts.push('read the extracted archive files, analyze the structure, and prepare your summary or debugging findings');
  }
  if (intent.requiresSandboxCheck) {
    parts.push('run a safe sandbox verification check');
  }
  if (intent.requiresResearch) {
    parts.push('gather research findings and verify available sources');
  }
  if (parts.length === 0) {
    return 'I’m reviewing your request now and will share verified updates as meaningful results come in.';
  }
  const joined =
    parts.length === 1
      ? parts[0]
      : `${parts.slice(0, -1).join(', ')}, and ${parts[parts.length - 1]}`;
  const deployNote = intent.requestsDeploymentOrDestructiveAction
    ? ' I will pause for your explicit confirmation before any deployment or destructive action.'
    : '';
  return `I’ll ${joined}.${deployNote}`;
}
