import {
  extractGroundedSources,
  getGeminiClient,
  isGeminiConfigured,
  MODEL_FALLBACK_ORDER,
  MODEL_REGISTRY,
  withRetry,
  type GroundedSource,
  type ModelTier,
} from './modelRegistry.ts';
import { crawlWebsite, diagnoseDomain } from './crawler.ts';
import { inspectPublicGitHubRepo } from './github.ts';
import { runSandboxCommand } from './sandboxRunner.ts';

export interface AgentActivityEvent {
  id: string;
  timestamp: string;
  tool: string;
  label: string;
  status: 'completed' | 'failed';
  detail: string;
  durationMs: number;
}

export interface AgentRunResult {
  reply: string;
  modelUsed: string;
  tier: ModelTier;
  events: AgentActivityEvent[];
  sources: GroundedSource[];
  structuredArtifacts?: {
    crawlSummary?: unknown;
    domainDiagnostics?: unknown;
    repoInspection?: unknown;
  };
}

const AGENT_TOOLS = [
  {
    type: 'function' as const,
    name: 'crawl_website',
    description: 'Crawl a public website URL respecting robots.txt and run a technical, on-page, image, content, and security SEO audit.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public http/https website URL to crawl and audit.' },
        maxPages: { type: 'number', description: 'Maximum pages to crawl (1 to 10).' },
      },
      required: ['url'],
    },
  },
  {
    type: 'function' as const,
    name: 'diagnose_domain',
    description: 'Inspect DNS records (A, AAAA, MX, NS, TXT, CNAME), TLS/SSL certificate validity, HTTP headers, robots.txt, and sitemap for a domain.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public website URL or domain.' },
      },
      required: ['url'],
    },
  },
  {
    type: 'function' as const,
    name: 'inspect_github_repo',
    description: 'Inspect a public GitHub repository structure, dependencies, detected framework, SEO files, and basic security findings without requiring credentials.',
    parameters: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Public GitHub URL or owner/repo.' },
      },
      required: ['repo'],
    },
  },
  {
    type: 'function' as const,
    name: 'run_sandbox_command',
    description: 'Run a safe allowlisted command (e.g. node -v, python3 --version, ls, cat) inside the isolated project sandbox workspace.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Single allowlisted shell command without pipes or chaining.' },
      },
      required: ['command'],
    },
  },
];

export async function runMasterAgent(params: {
  prompt: string;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  projectContext?: {
    name?: string;
    websiteUrl?: string;
    repoUrl?: string;
    autonomyLevel?: number;
    lastHealthScore?: number | null;
  };
  tier?: ModelTier;
  useSearchGrounding?: boolean;
  useMapsGrounding?: boolean;
  location?: { latitude: number; longitude: number };
  ownerId: string;
  projectId: string;
}): Promise<AgentRunResult> {
  if (!isGeminiConfigured()) {
    throw new Error('GEMINI_API_KEY is not configured in Settings > Secrets.');
  }

  const ai = getGeminiClient();
  const tier: ModelTier = params.tier || 'general';
  const modelSpec = MODEL_REGISTRY[tier];
  const candidateModels = MODEL_FALLBACK_ORDER[tier];
  const events: AgentActivityEvent[] = [];
  const structuredArtifacts: AgentRunResult['structuredArtifacts'] = {};

  const ctxLines = [
    `Project Name: ${params.projectContext?.name || 'Active Project'}`,
    params.projectContext?.websiteUrl ? `Target Website: ${params.projectContext.websiteUrl}` : '',
    params.projectContext?.repoUrl ? `Linked Repository: ${params.projectContext.repoUrl}` : '',
    `Autonomy Level: Level ${params.projectContext?.autonomyLevel ?? 2} (1=Research, 2=Recommend, 3=Prepare Changes, 4=Apply & Test, 5=Authorized Deploy)`,
    params.projectContext?.lastHealthScore != null
      ? `Latest Hyper Copilot Heuristic Health Score: ${params.projectContext.lastHealthScore}/100`
      : '',
  ].filter(Boolean);

  const systemInstruction = `You are Hyper Copilot, a senior autonomous website intelligence, SEO research, and full-stack engineering agent.

Context:
${ctxLines.join('\n')}

Operating Rules:
1. Be honest and evidence-backed. NEVER invent search volume, keyword difficulty, CPC, traffic numbers, or official Google ranking scores. Clearly label heuristic scores and model-generated estimates.
2. When the user asks to audit, crawl, inspect headers/DNS/TLS, inspect a public GitHub repo, or run a safe sandbox command, call the provided tools and base your answer strictly on the actual tool output returned.
3. Require explicit user approval before recommending destructive edits, production deployments, DNS changes, or credential operations.
4. Format responses clearly with concise Markdown headings, bullet lists, tables, and fenced code blocks when helpful.`;

  const historySnippet = (params.history ?? [])
    .slice(-8)
    .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.slice(0, 1200)}`)
    .join('\n\n');

  const combinedInput = historySnippet
    ? `Previous conversation context:\n${historySnippet}\n\nCurrent User Request:\n${params.prompt}`
    : params.prompt;

  // NOTE: google_maps cannot be combined with google_search or url_context in the same request.
  const tools: any[] = [];
  if (params.useMapsGrounding) {
    const mapsTool: Record<string, unknown> = { type: 'google_maps' };
    if (params.location) {
      mapsTool.latitude = params.location.latitude;
      mapsTool.longitude = params.location.longitude;
    }
    tools.push(mapsTool);
  } else {
    if (params.useSearchGrounding === true) {
      tools.push({ type: 'google_search' });
    }
    tools.push(...AGENT_TOOLS);
  }

  let usedModel = candidateModels[0];
  let interaction: any;
  let lastErr: unknown;
  let groundingFallbackNote = '';

  const buildPayload = (modelId: string, toolList: any[]) => {
    const requestPayload: Record<string, unknown> = {
      model: modelId,
      input: combinedInput,
      system_instruction: systemInstruction,
      tools: toolList,
      store: true,
    };
    if (modelSpec.thinkingLevel && !modelId.includes('flash-lite')) {
      requestPayload.generation_config = { thinking_level: modelSpec.thinkingLevel };
    } else if (modelSpec.thinkingLevel === 'minimal' && modelId.includes('flash-lite')) {
      requestPayload.generation_config = { thinking_level: 'minimal' };
    }
    return requestPayload;
  };

  for (const modelId of candidateModels) {
    usedModel = modelId;
    try {
      interaction = await withRetry(() => ai.interactions.create(buildPayload(modelId, tools) as any), 1);
      break;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isGroundingQuota =
        (params.useSearchGrounding || params.useMapsGrounding) &&
        (msg.includes('429') || msg.includes('exceeded your current quota') || msg.includes('RESOURCE_EXHAUSTED'));
      if (isGroundingQuota) {
        try {
          interaction = await ai.interactions.create(buildPayload(modelId, AGENT_TOOLS) as any);
          groundingFallbackNote =
            'Note: Live Google Search/Maps grounding is currently unavailable due to API quota limits. This response uses Hyper Copilot’s model and live crawling/inspection tools instead.';
          break;
        } catch (fallbackErr) {
          lastErr = fallbackErr;
        }
      }
    }
  }

  if (!interaction) {
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  const allSources: GroundedSource[] = [...extractGroundedSources(interaction)];

  // Execute tool calling continuation turns (max 3 rounds)
  for (let round = 0; round < 3; round++) {
    const functionCalls = (interaction.steps ?? []).filter(
      (step: any) => step.type === 'function_call',
    );
    if (functionCalls.length === 0) break;

    const resultSteps = await Promise.all(
      functionCalls.map(async (call: any) => {
        const t0 = Date.now();
        let output: unknown;
        let status: 'completed' | 'failed' = 'completed';
        let label = call.name;
        let detail = '';

        try {
          const args = call.arguments || {};
          if (call.name === 'crawl_website') {
            label = `Crawling ${args.url}`;
            const crawl = await crawlWebsite({
              url: String(args.url),
              maxPages: Math.min(10, Math.max(1, Number(args.maxPages || 5))),
              maxDepth: 2,
              delayMs: 200,
              respectRobots: true,
            });
            structuredArtifacts.crawlSummary = crawl;
            detail = `${crawl.pages.length} page(s) crawled · Health ${crawl.audit.scores.overall}/100 · ${crawl.audit.issues.length} issue(s)`;
            output = {
              targetUrl: crawl.targetUrl,
              pagesCrawled: crawl.pages.length,
              robotsFound: crawl.robots.found,
              sitemapUrl: crawl.sitemapUrl,
              scores: crawl.audit.scores,
              issueCounts: crawl.audit.counts,
              topIssues: crawl.audit.issues.slice(0, 12),
              pages: crawl.pages.map((p) => ({
                url: p.finalUrl,
                statusCode: p.statusCode,
                title: p.title,
                metaDescriptionLength: p.metaDescriptionLength,
                h1Count: p.h1.length,
                wordCount: p.wordCount,
                imageCount: p.images.length,
                missingAltCount: p.images.filter((i) => !i.hasAlt).length,
                structuredDataTypes: p.structuredDataTypes,
                responseTimeMs: p.responseTimeMs,
              })),
            };
          } else if (call.name === 'diagnose_domain') {
            label = `Diagnosing domain ${args.url}`;
            const diag = await diagnoseDomain(String(args.url));
            structuredArtifacts.domainDiagnostics = diag;
            detail = `HTTP ${diag.statusCode ?? 'err'} · A:${diag.dnsRecords.a.length} MX:${diag.dnsRecords.mx.length} · TLS ${diag.tlsInfo?.authorized ? 'valid' : 'unverified'}`;
            output = diag;
          } else if (call.name === 'inspect_github_repo') {
            label = `Inspecting GitHub ${args.repo}`;
            const repoData = await inspectPublicGitHubRepo(String(args.repo));
            structuredArtifacts.repoInspection = repoData;
            detail = `${repoData.detectedFramework} · ${repoData.files.length} files indexed`;
            output = {
              ...repoData,
              files: repoData.files.slice(0, 120),
            };
          } else if (call.name === 'run_sandbox_command') {
            label = `Sandbox: ${args.command}`;
            const execRes = await runSandboxCommand({
              ownerId: params.ownerId,
              projectId: params.projectId,
              command: String(args.command),
            });
            detail = `Exit ${execRes.exitCode ?? 'null'} · ${execRes.durationMs}ms`;
            status = execRes.exitCode === 0 ? 'completed' : 'failed';
            output = execRes;
          } else {
            status = 'failed';
            detail = `Unknown tool: ${call.name}`;
            output = { error: detail };
          }
        } catch (err) {
          status = 'failed';
          detail = err instanceof Error ? err.message : String(err);
          output = { error: detail };
        }

        events.push({
          id: `evt-${events.length + 1}-${Date.now()}`,
          timestamp: new Date().toISOString(),
          tool: call.name,
          label,
          status,
          detail,
          durationMs: Date.now() - t0,
        });

        return {
          type: 'function_result' as const,
          call_id: call.id,
          name: call.name,
          result: JSON.stringify(output),
        };
      }),
    );

    interaction = await withRetry(
      () =>
        ai.interactions.create({
          model: usedModel,
          previous_interaction_id: interaction.id,
          input: resultSteps,
          system_instruction: systemInstruction,
          tools: groundingFallbackNote ? AGENT_TOOLS : tools,
          store: true,
        } as any),
      1,
    );
    allSources.push(...extractGroundedSources(interaction));
  }

  // Deduplicate grounded sources
  const seenUrls = new Set<string>();
  const dedupedSources = allSources.filter((s) => {
    if (seenUrls.has(s.url)) return false;
    seenUrls.add(s.url);
    return true;
  });

  const rawReply =
    interaction.output_text ||
    'The agent completed tool execution but returned no trailing text summary.';
  const reply = groundingFallbackNote ? `> ${groundingFallbackNote}\n\n${rawReply}` : rawReply;

  return {
    reply,
    modelUsed: usedModel,
    tier,
    events,
    sources: dedupedSources,
    structuredArtifacts,
  };
}
