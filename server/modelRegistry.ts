import { GoogleGenAI } from '@google/genai';
import { PUBLIC_CONFIG } from '../servers/supabase/config/index.ts';

export type ModelTier = 'fast' | 'general' | 'deep';

export interface ModelSpec {
  tier: ModelTier;
  id: string;
  label: string;
  description: string;
  thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high';
  supportsGrounding: boolean;
}

export const MODEL_REGISTRY: Record<ModelTier, ModelSpec> = {
  fast: {
    tier: 'fast',
    id: process.env.GEMINI_MODEL_FAST || PUBLIC_CONFIG.GEMINI_MODEL_FAST,
    label: 'Fast (Economical)',
    description: 'Low-latency model for quick extraction, alt-text suggestions, and summaries.',
    thinkingLevel: 'minimal',
    supportsGrounding: true,
  },
  general: {
    tier: 'general',
    id: process.env.GEMINI_MODEL_GENERAL || PUBLIC_CONFIG.GEMINI_MODEL_GENERAL,
    label: 'General + Grounding',
    description: 'Strongest free-tier model with balanced reasoning, fast replies, and grounding support.',
    thinkingLevel: 'low',
    supportsGrounding: true,
  },
  deep: {
    tier: 'deep',
    id: process.env.GEMINI_MODEL_DEEP || PUBLIC_CONFIG.GEMINI_MODEL_DEEP,
    label: 'Deep Analysis',
    description: 'Balanced deeper reasoning for technical audits, root-cause diagnosis, and architecture planning.',
    thinkingLevel: 'medium',
    supportsGrounding: true,
  },
};

export const MODEL_FALLBACK_ORDER: Record<ModelTier, string[]> = {
  fast: [MODEL_REGISTRY.fast.id, MODEL_REGISTRY.general.id],
  general: [MODEL_REGISTRY.general.id, MODEL_REGISTRY.fast.id],
  deep: [MODEL_REGISTRY.deep.id, MODEL_REGISTRY.general.id, MODEL_REGISTRY.fast.id],
};

let clientInstance: GoogleGenAI | null = null;

export function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in the server environment.');
  }
  if (!clientInstance) {
    clientInstance = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
      },
    });
  }
  return clientInstance;
}

export function isGeminiConfigured(): boolean {
  return Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  retries = 2,
  baseDelayMs = 600,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const message = err instanceof Error ? err.message : String(err);
      const isQuotaError =
        message.includes('429') ||
        message.includes('exceeded your current quota') ||
        message.includes('RESOURCE_EXHAUSTED');
      const isRetryable =
        !isQuotaError &&
        (message.includes('503') ||
          message.includes('500') ||
          message.includes('UNAVAILABLE'));
      if (!isRetryable || attempt === retries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, baseDelayMs * Math.pow(2, attempt)));
    }
  }
  throw lastError;
}

export interface GroundedSource {
  url: string;
  title?: string;
  type: 'web' | 'maps';
  reviewSnippets?: unknown[];
}

export function extractGroundedSources(interaction: any): GroundedSource[] {
  const byUrl = new Map<string, GroundedSource>();
  for (const step of interaction?.steps ?? []) {
    if (step.type === 'google_maps_result') {
      for (const res of step.result ?? []) {
        for (const place of res.places ?? []) {
          if (place.url && !byUrl.has(place.url)) {
            byUrl.set(place.url, {
              url: place.url,
              title: place.name || place.url,
              type: 'maps',
              reviewSnippets: place.review_snippets,
            });
          }
        }
      }
    } else if (step.type === 'model_output') {
      for (const block of step.content ?? []) {
        if (block.type === 'text') {
          for (const ann of block.annotations ?? []) {
            if (ann.type === 'place_citation' && ann.url && !byUrl.has(ann.url)) {
              byUrl.set(ann.url, {
                url: ann.url,
                title: ann.name || ann.url,
                type: 'maps',
                reviewSnippets: ann.review_snippets,
              });
            } else if (ann.type === 'url_citation' && ann.url && !byUrl.has(ann.url)) {
              byUrl.set(ann.url, {
                url: ann.url,
                title: ann.title || ann.url,
                type: 'web',
              });
            }
          }
        }
      }
    }
  }
  return Array.from(byUrl.values());
}
