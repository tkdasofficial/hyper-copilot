/**
 * Public (non-secret) configuration for Cloudflare.
 *
 * IMPORTANT: Never hardcode private credentials (such as Global API Keys,
 * API tokens, or Origin CA keys) in this file or any repository file.
 * Read private Cloudflare credentials strictly from server-side runtime
 * secrets (process.env.CLOUDFLARE_GLOBAL_API_KEY or
 * process.env.CLOUDFLARE_API_TOKEN).
 */
export const CLOUDFLARE_CONFIG = {
  PROVIDER: 'cloudflare',
  ACCOUNT_ID: '2229b10f66bdf3be281ea9338c76b1c2',
  API_BASE_URL: 'https://api.cloudflare.com/client/v4',
  ACCOUNT_API_BASE_URL: 'https://api.cloudflare.com/client/v4/accounts/2229b10f66bdf3be281ea9338c76b1c2',
  WORKERS_SUBDOMAIN: 'hyper-copilot',
  GATEWAY_URL: 'https://hyper-copilot-github-gateway.hyper-copilot.workers.dev',
  GITHUB_CALLBACK_URL: 'https://hypercopilot.web.app/auth/github/callback',
  GATEWAY_ROUTES: {
    health: '/health',
    oauthExchange: '/internal/oauth/exchange',
    execute: '/internal/github/execute',
    webhooks: '/webhooks/github',
  },
} as const;

export const {
  PROVIDER: CLOUDFLARE_PROVIDER,
  ACCOUNT_ID: CLOUDFLARE_ACCOUNT_ID,
  API_BASE_URL: CLOUDFLARE_API_BASE_URL,
  ACCOUNT_API_BASE_URL: CLOUDFLARE_ACCOUNT_API_BASE_URL,
  WORKERS_SUBDOMAIN: CLOUDFLARE_WORKERS_SUBDOMAIN,
  GATEWAY_URL: CLOUDFLARE_GATEWAY_URL,
  GITHUB_CALLBACK_URL: CLOUDFLARE_GITHUB_CALLBACK_URL,
  GATEWAY_ROUTES: CLOUDFLARE_GATEWAY_ROUTES,
} = CLOUDFLARE_CONFIG;

export default CLOUDFLARE_CONFIG;
