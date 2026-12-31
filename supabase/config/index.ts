/**
 * Public (non-secret) configuration for Hyper Copilot.
 *
 * IMPORTANT: Never store API keys, access tokens, passwords, or private
 * credentials in this file. Private secrets (such as GEMINI_API_KEY and
 * SECRET_VAULT_KEY) live strictly in server/Supabase Secrets.
 */
export const PUBLIC_CONFIG = {
  APP_NAME: 'Hyper Copilot',
  APP_SLUG: 'hyper-copilot',
  DEFAULT_PORT: 3000,

  // Public Supabase project identifiers and Edge Function endpoint
  SUPABASE_PROJECT_REF: 'hrdxnbijbsohtsgkxsww',
  SUPABASE_URL: 'https://hrdxnbijbsohtsgkxsww.supabase.co',
  SUPABASE_CHAT_FUNCTION_URL: 'https://hrdxnbijbsohtsgkxsww.supabase.co/functions/v1/chat',

  // Public Firebase project identifiers
  FIREBASE_PROJECT_ID: 'consummate-booth-rs7sz',
  FIREBASE_FIRESTORE_DATABASE_ID: 'ai-studio-a8dd08a0-a304-4d63-8a5b-0a049990a956',

  // Free-tier Gemini model defaults
  GEMINI_MODEL_FAST: 'gemini-3.5-flash-lite',
  GEMINI_MODEL_GENERAL: 'gemini-helium',
  GEMINI_MODEL_DEEP: 'gemini-helium',
} as const;

export const {
  APP_NAME,
  APP_SLUG,
  DEFAULT_PORT,
  SUPABASE_PROJECT_REF,
  SUPABASE_URL,
  SUPABASE_CHAT_FUNCTION_URL,
  FIREBASE_PROJECT_ID,
  FIREBASE_FIRESTORE_DATABASE_ID,
  GEMINI_MODEL_FAST,
  GEMINI_MODEL_GENERAL,
  GEMINI_MODEL_DEEP,
} = PUBLIC_CONFIG;

export default PUBLIC_CONFIG;
