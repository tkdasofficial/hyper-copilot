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

  // Public Supabase project identifiers and Edge Function endpoints
  SUPABASE_PROJECT_REF: 'hrdxnbijbsohtsgkxsww',
  SUPABASE_URL: 'https://hrdxnbijbsohtsgkxsww.supabase.co',
  SUPABASE_CHAT_FUNCTION_URL: 'https://hrdxnbijbsohtsgkxsww.supabase.co/functions/v1/chat',
  SUPABASE_FILE_FUNCTION_URL: 'https://hrdxnbijbsohtsgkxsww.supabase.co/functions/v1/file-processor',
  SUPABASE_GITHUB_FUNCTION_URL: 'https://hrdxnbijbsohtsgkxsww.supabase.co/functions/v1/github',
  SUPABASE_GITHUB_COORDINATOR_URL: 'https://hrdxnbijbsohtsgkxsww.supabase.co/functions/v1/github-coordinator',
  SUPABASE_AUTH_BRIDGE_URL: 'https://hrdxnbijbsohtsgkxsww.supabase.co/functions/v1/auth-bridge',

  // Public auth redirect domain and OAuth callback paths (non-secret)
  AUTH_REDIRECT_DOMAIN: 'https://hypercopilot.web.app',
  AUTH_CALLBACK_PATHS: {
    github: '/auth/github/callback',
    google: '/auth/google/callback',
  },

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
  SUPABASE_FILE_FUNCTION_URL,
  SUPABASE_GITHUB_FUNCTION_URL,
  SUPABASE_GITHUB_COORDINATOR_URL,
  SUPABASE_AUTH_BRIDGE_URL,
  AUTH_REDIRECT_DOMAIN,
  AUTH_CALLBACK_PATHS,
  GEMINI_MODEL_FAST,
  GEMINI_MODEL_GENERAL,
  GEMINI_MODEL_DEEP,
} = PUBLIC_CONFIG;

export default PUBLIC_CONFIG;
