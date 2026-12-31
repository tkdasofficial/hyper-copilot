// Hyper Copilot — Supabase Edge Function for Gemini AI Orchestration & Response Generation
// Supports: chat | summarize_achievement | final_report | explain_error
// Reads GEMINI_API_KEY strictly from Supabase Secrets (Deno.env). Never exposes keys.

type ModelTier = 'fast' | 'general' | 'deep';
type EdgeAction = 'chat' | 'summarize_achievement' | 'final_report' | 'explain_error';

interface HistoryMessage {
  role: 'user' | 'assistant';
  content: string;
}

interface ProjectContext {
  name?: string;
  websiteUrl?: string;
  repoUrl?: string;
  autonomyLevel?: number;
  lastHealthScore?: number | null;
}

interface AchievementSummaryInput {
  category: string;
  title: string;
  complexity: string;
  styleInstruction: string;
  metrics: Record<string, string | number>;
  evidence: Record<string, unknown>;
}

interface ChatRequestPayload {
  action: EdgeAction;
  prompt: string;
  history?: HistoryMessage[];
  systemInstruction?: string;
  projectContext?: ProjectContext;
  toolContext?: string;
  achievement?: AchievementSummaryInput;
  tier?: ModelTier;
  useSearchGrounding?: boolean;
  useMapsGrounding?: boolean;
  location?: { latitude: number; longitude: number };
}

interface GroundedSource {
  url: string;
  title?: string;
  type: 'web' | 'maps';
  reviewSnippets?: unknown[];
}

interface ModelAttempt {
  model: string;
  thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high';
}

const GEMINI_INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const REQUEST_TIMEOUT_MS = 45_000;

// Free-tier (0-cost) model routing:
// - gemini-helium: strongest reliable free-tier model with thinking_level + grounding
// - gemini-3.5-flash-lite: ultra-fast, lowest-cost model for summaries and fallback
const FREE_TIER_CANDIDATES: Record<ModelTier, ModelAttempt[]> = {
  fast: [
    { model: 'gemini-3.5-flash-lite', thinkingLevel: 'minimal' },
    { model: 'gemini-helium', thinkingLevel: 'low' },
  ],
  general: [
    { model: 'gemini-helium', thinkingLevel: 'low' },
    { model: 'gemini-3.5-flash-lite', thinkingLevel: 'minimal' },
  ],
  deep: [
    { model: 'gemini-helium', thinkingLevel: 'medium' },
    { model: 'gemini-3.5-flash-lite', thinkingLevel: 'minimal' },
  ],
};

// Lightweight per-isolate rate limiter to protect free-tier quota
const ipBuckets = new Map<string, { count: number; resetAt: number }>();
const RATE_LIMIT_MAX = 60;
const RATE_LIMIT_WINDOW_MS = 60_000;

function checkRateLimit(req: Request): boolean {
  const forwarded = req.headers.get('x-forwarded-for') || '';
  const ip = forwarded.split(',')[0]?.trim() || 'unknown';
  const now = Date.now();
  const bucket = ipBuckets.get(ip);
  if (!bucket || now > bucket.resetAt) {
    ipBuckets.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return true;
  }
  if (bucket.count >= RATE_LIMIT_MAX) {
    return false;
  }
  bucket.count += 1;
  return true;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function sanitizeText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function parseRequestPayload(raw: unknown): { ok: true; data: ChatRequestPayload } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }
  const obj = raw as Record<string, unknown>;
  const actionRaw = obj.action;
  const action: EdgeAction =
    actionRaw === 'summarize_achievement' ||
    actionRaw === 'final_report' ||
    actionRaw === 'explain_error'
      ? actionRaw
      : 'chat';

  const prompt = sanitizeText(obj.prompt, 16000);
  if (!prompt && action !== 'summarize_achievement') {
    return { ok: false, error: 'A non-empty prompt is required.' };
  }

  const tierRaw = obj.tier;
  const defaultTier: ModelTier =
    action === 'summarize_achievement' || action === 'explain_error'
      ? 'fast'
      : action === 'final_report'
        ? 'general'
        : 'general';
  const tier: ModelTier =
    tierRaw === 'fast' || tierRaw === 'general' || tierRaw === 'deep' ? tierRaw : defaultTier;

  const history: HistoryMessage[] = [];
  if (Array.isArray(obj.history)) {
    for (const item of obj.history.slice(-12)) {
      if (!item || typeof item !== 'object') continue;
      const role = (item as Record<string, unknown>).role;
      const content = sanitizeText((item as Record<string, unknown>).content, 4000);
      if ((role === 'user' || role === 'assistant') && content) {
        history.push({ role, content });
      }
    }
  }

  let projectContext: ProjectContext | undefined;
  if (obj.projectContext && typeof obj.projectContext === 'object' && !Array.isArray(obj.projectContext)) {
    const pc = obj.projectContext as Record<string, unknown>;
    projectContext = {
      name: sanitizeText(pc.name, 120) || undefined,
      websiteUrl: sanitizeText(pc.websiteUrl, 500) || undefined,
      repoUrl: sanitizeText(pc.repoUrl, 500) || undefined,
      autonomyLevel:
        typeof pc.autonomyLevel === 'number' && Number.isFinite(pc.autonomyLevel)
          ? Math.min(5, Math.max(1, Math.round(pc.autonomyLevel)))
          : undefined,
      lastHealthScore:
        typeof pc.lastHealthScore === 'number' && Number.isFinite(pc.lastHealthScore)
          ? Math.min(100, Math.max(0, pc.lastHealthScore))
          : null,
    };
  }

  let achievement: AchievementSummaryInput | undefined;
  if (obj.achievement && typeof obj.achievement === 'object' && !Array.isArray(obj.achievement)) {
    const a = obj.achievement as Record<string, unknown>;
    const rawMetrics = (a.metrics && typeof a.metrics === 'object' ? a.metrics : {}) as Record<string, unknown>;
    const metrics: Record<string, string | number> = {};
    for (const [k, v] of Object.entries(rawMetrics).slice(0, 16)) {
      if (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))) {
        metrics[k.slice(0, 60)] = typeof v === 'string' ? v.slice(0, 200) : v;
      }
    }
    const evidence = (a.evidence && typeof a.evidence === 'object' && !Array.isArray(a.evidence)
      ? a.evidence
      : {}) as Record<string, unknown>;
    achievement = {
      category: sanitizeText(a.category, 60) || 'general',
      title: sanitizeText(a.title, 200) || 'Milestone completed',
      complexity: sanitizeText(a.complexity, 40) || 'normal',
      styleInstruction: sanitizeText(a.styleInstruction, 300) || 'Write 2–3 concise sentences.',
      metrics,
      evidence,
    };
  }

  let location: { latitude: number; longitude: number } | undefined;
  if (obj.location && typeof obj.location === 'object' && !Array.isArray(obj.location)) {
    const loc = obj.location as Record<string, unknown>;
    const lat = Number(loc.latitude);
    const lng = Number(loc.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
      location = { latitude: lat, longitude: lng };
    }
  }

  return {
    ok: true,
    data: {
      action,
      prompt: prompt || (achievement ? achievement.title : 'Task update'),
      history,
      systemInstruction: sanitizeText(obj.systemInstruction, 6000) || undefined,
      projectContext,
      toolContext: sanitizeText(obj.toolContext, 60000) || undefined,
      achievement,
      tier,
      useSearchGrounding: obj.useSearchGrounding === true,
      useMapsGrounding: obj.useMapsGrounding === true,
      location,
    },
  };
}

function buildSystemInstruction(payload: ChatRequestPayload): string {
  if (payload.systemInstruction) {
    return payload.systemInstruction;
  }

  if (payload.action === 'summarize_achievement') {
    return `You are Hyper Copilot communicating a single verified milestone inside an ongoing chat conversation.
Rules:
- Report ONLY what is verified in the provided metrics and evidence. NEVER invent numbers, search volumes, fixes, or future claims.
- ${payload.achievement?.styleInstruction || 'Write 2–3 natural sentences summarizing the achievement.'}
- Do NOT write a generic greeting, do NOT include internal system states/IDs/JSON keys, and do NOT list future workflow checklists.
- Keep tone calm, direct, informative, and conversational. Use concise bullets only when metrics or issue counts benefit from scannability.`;
  }

  if (payload.action === 'explain_error') {
    return `You are Hyper Copilot honestly reporting an execution failure or recovery outcome.
Rules:
- Explain what happened in 2–3 plain, clear sentences based strictly on the provided error evidence.
- Never claim something succeeded if it failed. Never expose secrets, stack traces, or internal system IDs.
- Briefly note whether recovery succeeded or what the user can try next.`;
  }

  const pc = payload.projectContext;
  const ctxLines = [
    `Project Name: ${pc?.name || 'Active Project'}`,
    pc?.websiteUrl ? `Target Website: ${pc.websiteUrl}` : '',
    pc?.repoUrl ? `Linked Repository: ${pc.repoUrl}` : '',
    `Autonomy Level: Level ${pc?.autonomyLevel ?? 2} (1=Research, 2=Recommend, 3=Prepare Changes, 4=Apply & Test, 5=Authorized Deploy)`,
    pc?.lastHealthScore != null
      ? `Latest Hyper Copilot Heuristic Health Score: ${pc.lastHealthScore}/100`
      : '',
  ].filter(Boolean);

  if (payload.action === 'final_report') {
    return `You are Hyper Copilot delivering the final report after completing an autonomous multi-stage task.

Context:
${ctxLines.join('\n')}

Rules:
- Synthesize ALL verified live evidence gathered during the task into a clear, comprehensive final answer.
- Adapt headings and structure to the actual task (SEO audit, domain diagnostics, codebase inspection, research, archive editing, or engineering). Only include sections supported by actual evidence.
- When the prompt includes an Uploaded ZIP Archive, carefully read the provided file tree, static findings, and actual file contents. Cite exact file paths, line numbers, symbols, and real content. NEVER claim you read omitted files.
- When the prompt enables archive file operations and the user asks to create, edit, patch, rename, delete, repack into a ZIP, or provide downloadable individual files, include a single fenced \`\`\`json:archive-ops block containing the exact operations to execute on the backend archive.
- NEVER invent metrics, search volumes, CPC, traffic numbers, files modified, tests passed, or deployments that did not happen.
- Clearly label heuristic scores as Hyper Copilot heuristic estimates, and clearly note any failed checks, limitations, or items requiring explicit human approval.
- Do NOT expose internal chain-of-thought or system event IDs.`;
  }

  return `You are Hyper Copilot, a senior autonomous website intelligence, SEO research, and full-stack engineering agent.

Context:
${ctxLines.join('\n')}

Operating Rules:
1. Be honest and evidence-backed. NEVER invent search volume, keyword difficulty, CPC, traffic numbers, or official Google ranking scores. Clearly label heuristic scores and model-generated estimates.
2. When live tool output (website crawl, DNS/TLS diagnostics, GitHub repo inspection, or extracted ZIP archive files) is provided, base your answer strictly on that actual output.
3. When the prompt enables archive file operations, emit a valid \`\`\`json:archive-ops block only when the user asks to create, modify, patch, rename, delete, repack, or download archive files.
4. Require explicit user approval before recommending destructive edits, production deployments, DNS changes, or credential operations.
5. Format responses clearly with concise Markdown headings, bullet lists, tables, and fenced code blocks when helpful. Never expose internal chain-of-thought.`;
}

function buildInputText(payload: ChatRequestPayload): string {
  if (payload.action === 'summarize_achievement' && payload.achievement) {
    const evText = JSON.stringify(payload.achievement.evidence).slice(0, 6000);
    const metricsText = JSON.stringify(payload.achievement.metrics);
    return `User Task: ${payload.prompt}
Completed Achievement: ${payload.achievement.title}
Category: ${payload.achievement.category}
Verified Metrics: ${metricsText}
Verified Evidence: ${evText}

Write the conversational achievement message now.`;
  }

  const parts: string[] = [];
  if (payload.history && payload.history.length > 0 && payload.action === 'chat') {
    const historySnippet = payload.history
      .slice(-10)
      .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.slice(0, 1200)}`)
      .join('\n\n');
    parts.push(`Previous conversation context:\n${historySnippet}`);
  }
  if (payload.toolContext) {
    parts.push(`Verified live tool output gathered for this request:\n${payload.toolContext}`);
  }
  parts.push(`Current User Request:\n${payload.prompt}`);
  return parts.join('\n\n');
}

function extractOutputText(interaction: Record<string, unknown>): string {
  if (typeof interaction.output_text === 'string' && interaction.output_text.trim().length > 0) {
    return interaction.output_text;
  }
  const steps = Array.isArray(interaction.steps) ? interaction.steps : [];
  const chunks: string[] = [];
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const s = step as Record<string, unknown>;
    if (s.type === 'model_output' && Array.isArray(s.content)) {
      for (const block of s.content) {
        if (block && typeof block === 'object') {
          const b = block as Record<string, unknown>;
          if (b.type === 'text' && typeof b.text === 'string') {
            chunks.push(b.text);
          }
        }
      }
    }
  }
  return chunks.join('').trim();
}

function extractGroundedSources(interaction: Record<string, unknown>): GroundedSource[] {
  const byUrl = new Map<string, GroundedSource>();
  const steps = Array.isArray(interaction.steps) ? interaction.steps : [];
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const s = step as Record<string, unknown>;
    if (s.type === 'google_maps_result' && Array.isArray(s.result)) {
      for (const res of s.result) {
        if (!res || typeof res !== 'object') continue;
        const places = (res as Record<string, unknown>).places;
        if (!Array.isArray(places)) continue;
        for (const place of places) {
          if (!place || typeof place !== 'object') continue;
          const p = place as Record<string, unknown>;
          if (typeof p.url === 'string' && p.url && !byUrl.has(p.url)) {
            byUrl.set(p.url, {
              url: p.url,
              title: typeof p.name === 'string' ? p.name : p.url,
              type: 'maps',
              reviewSnippets: Array.isArray(p.review_snippets) ? p.review_snippets : undefined,
            });
          }
        }
      }
    } else if (s.type === 'model_output' && Array.isArray(s.content)) {
      for (const block of s.content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type !== 'text' || !Array.isArray(b.annotations)) continue;
        for (const ann of b.annotations) {
          if (!ann || typeof ann !== 'object') continue;
          const a = ann as Record<string, unknown>;
          if (a.type === 'place_citation' && typeof a.url === 'string' && a.url && !byUrl.has(a.url)) {
            byUrl.set(a.url, {
              url: a.url,
              title: typeof a.name === 'string' ? a.name : a.url,
              type: 'maps',
              reviewSnippets: Array.isArray(a.review_snippets) ? a.review_snippets : undefined,
            });
          } else if (a.type === 'url_citation' && typeof a.url === 'string' && a.url && !byUrl.has(a.url)) {
            byUrl.set(a.url, {
              url: a.url,
              title: typeof a.title === 'string' ? a.title : a.url,
              type: 'web',
            });
          }
        }
      }
    }
  }
  return Array.from(byUrl.values());
}

async function callGeminiInteraction(
  apiKey: string,
  attempt: ModelAttempt,
  inputText: string,
  systemInstruction: string,
  tools: Array<Record<string, unknown>>,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: number; message: string }> {
  const body: Record<string, unknown> = {
    model: attempt.model,
    input: inputText,
    system_instruction: systemInstruction,
    store: false,
  };
  if (attempt.thinkingLevel) {
    body.generation_config = { thinking_level: attempt.thinkingLevel };
  }
  if (tools.length > 0) {
    body.tools = tools;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(GEMINI_INTERACTIONS_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
        'User-Agent': 'aistudio-build',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text.slice(0, 600) };
    }

    if (!res.ok) {
      const errObj = parsed.error as Record<string, unknown> | undefined;
      const msg =
        (typeof errObj?.message === 'string' && errObj.message) ||
        (typeof parsed.message === 'string' && parsed.message) ||
        `Gemini API returned HTTP ${res.status}`;
      return { ok: false, status: res.status, message: msg };
    }

    return { ok: true, data: parsed };
  } catch (err) {
    const message =
      err instanceof Error
        ? err.name === 'AbortError'
          ? 'Gemini API request timed out.'
          : err.message
        : 'Network error calling Gemini API.';
    return { ok: false, status: 504, message };
  } finally {
    clearTimeout(timeout);
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204 });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed. Use POST.' }, 405);
  }

  if (!checkRateLimit(req)) {
    return jsonResponse({ error: 'Rate limit exceeded. Please wait a minute and retry.' }, 429);
  }

  const apiKey = Deno.env.get('GEMINI_API_KEY')?.trim();
  if (!apiKey) {
    return jsonResponse(
      { error: 'GEMINI_API_KEY is not set in Supabase Edge Function secrets.' },
      503,
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400);
  }

  const parsed = parseRequestPayload(rawBody);
  if (!parsed.ok) {
    return jsonResponse({ error: parsed.error }, 400);
  }

  const payload = parsed.data;
  const tier: ModelTier = payload.tier || 'general';
  const systemInstruction = buildSystemInstruction(payload);
  const inputText = buildInputText(payload);

  // Google Maps and Google Search cannot be combined in the same interaction call.
  const tools: Array<Record<string, unknown>> = [];
  if (payload.action === 'chat' || payload.action === 'final_report') {
    if (payload.useMapsGrounding) {
      const mapsTool: Record<string, unknown> = { type: 'google_maps' };
      if (payload.location) {
        mapsTool.latitude = payload.location.latitude;
        mapsTool.longitude = payload.location.longitude;
      }
      tools.push(mapsTool);
    } else if (payload.useSearchGrounding) {
      tools.push({ type: 'google_search' });
    }
  }

  const candidates = FREE_TIER_CANDIDATES[tier];
  let lastError = 'Gemini API request failed.';
  let lastStatus = 502;
  let fallbackNote = '';

  for (const attempt of candidates) {
    let result = await callGeminiInteraction(apiKey, attempt, inputText, systemInstruction, tools);

    // One quick retry on transient upstream server errors
    if (!result.ok && (result.status === 500 || result.status === 503 || result.status === 504)) {
      await new Promise((r) => setTimeout(r, 500));
      result = await callGeminiInteraction(apiKey, attempt, inputText, systemInstruction, tools);
    }

    // If grounding caused a quota/429/unsupported error on the free plan, retry cleanly without grounding.
    if (!result.ok && tools.length > 0 && (result.status === 429 || result.status === 400 || result.status === 403)) {
      const retryNoTools = await callGeminiInteraction(apiKey, attempt, inputText, systemInstruction, []);
      if (retryNoTools.ok) {
        result = retryNoTools;
        fallbackNote =
          'Note: Live Google Search/Maps grounding is unavailable on the current free-tier quota. This reply was generated directly by the model and any live Hyper Copilot tool output.';
      }
    }

    if (result.ok) {
      const rawReply = extractOutputText(result.data);
      const reply = rawReply
        ? fallbackNote && payload.action !== 'summarize_achievement'
          ? `> ${fallbackNote}\n\n${rawReply}`
          : rawReply
        : 'The model completed the request but returned no text output.';
      const sources = extractGroundedSources(result.data);
      return jsonResponse({
        action: payload.action,
        reply,
        modelUsed: attempt.model,
        tier,
        sources,
        ...(fallbackNote ? { fallbackNote } : {}),
      });
    }

    lastError = result.message;
    lastStatus = result.status;

    // Never mask invalid API key errors with fallback loops
    if (result.status === 401 || (result.status === 400 && /API_KEY_INVALID|invalid api key/i.test(result.message))) {
      break;
    }
  }

  return jsonResponse(
    {
      error: lastError,
      upstreamStatus: lastStatus,
    },
    lastStatus === 429 ? 429 : lastStatus >= 400 && lastStatus < 500 ? lastStatus : 502,
  );
});
