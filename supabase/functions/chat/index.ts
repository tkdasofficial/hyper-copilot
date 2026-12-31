// Hyper Copilot — Supabase Edge Function for free-tier Gemini AI chat
// Reads GEMINI_API_KEY strictly from Supabase Secrets (Deno.env). Never exposes keys.

type ModelTier = 'fast' | 'general' | 'deep';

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

interface ChatRequestPayload {
  prompt: string;
  history?: HistoryMessage[];
  systemInstruction?: string;
  projectContext?: ProjectContext;
  toolContext?: string;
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
// - gemini-3.5-flash-lite: ultra-fast, lowest-cost fallback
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
const RATE_LIMIT_MAX = 40;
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
  const prompt = sanitizeText(obj.prompt, 8000);
  if (!prompt) {
    return { ok: false, error: 'A non-empty prompt is required.' };
  }

  const tierRaw = obj.tier;
  const tier: ModelTier =
    tierRaw === 'fast' || tierRaw === 'general' || tierRaw === 'deep' ? tierRaw : 'general';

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
      prompt,
      history,
      systemInstruction: sanitizeText(obj.systemInstruction, 6000) || undefined,
      projectContext,
      toolContext: sanitizeText(obj.toolContext, 24000) || undefined,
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

  return `You are Hyper Copilot, a senior autonomous website intelligence, SEO research, and full-stack engineering agent.

Context:
${ctxLines.join('\n')}

Operating Rules:
1. Be honest and evidence-backed. NEVER invent search volume, keyword difficulty, CPC, traffic numbers, or official Google ranking scores. Clearly label heuristic scores and model-generated estimates.
2. When live tool output (website crawl, DNS/TLS diagnostics, or GitHub repo inspection) is provided in the prompt, base your answer strictly on that actual output.
3. Require explicit user approval before recommending destructive edits, production deployments, DNS changes, or credential operations.
4. Format responses clearly with concise Markdown headings, bullet lists, tables, and fenced code blocks when helpful.`;
}

function buildInputText(payload: ChatRequestPayload): string {
  const parts: string[] = [];
  if (payload.history && payload.history.length > 0) {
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
        ? fallbackNote
          ? `> ${fallbackNote}\n\n${rawReply}`
          : rawReply
        : 'The model completed the request but returned no text output.';
      const sources = extractGroundedSources(result.data);
      return jsonResponse({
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
