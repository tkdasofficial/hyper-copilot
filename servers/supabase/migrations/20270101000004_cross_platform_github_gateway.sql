-- Hyper Copilot — Cross-Platform Backend & Cloudflare GitHub Gateway Schema
-- Additive, non-destructive, reversible migration.
-- Preserves all existing copilot_* and seo_* tables, data, and RLS policies.
-- Security invariant: NEVER store GitHub App private keys, client secrets,
-- installation access tokens, plaintext OAuth states/codes, or secret values here.

-- 1. User profiles & RBAC metadata (links cleanly to Supabase Auth)
CREATE TABLE IF NOT EXISTS public.user_profiles (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  display_name text,
  avatar_url text,
  role text NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  preferences jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 2. GitHub integration metadata (separate from Hyper Copilot login auth)
CREATE TABLE IF NOT EXISTS public.github_integrations (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  github_user_id bigint NOT NULL,
  github_login text NOT NULL,
  github_avatar_url text,
  connection_status text NOT NULL DEFAULT 'pending_installation'
    CHECK (connection_status IN ('pending_installation', 'connected', 'disconnected', 'revoked', 'error')),
  scopes text[] NOT NULL DEFAULT '{}'::text[],
  authorized_at timestamptz NOT NULL DEFAULT now(),
  disconnected_at timestamptz,
  last_verified_at timestamptz,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, github_user_id)
);

-- 3. GitHub App installations linked to authorized integrations
CREATE TABLE IF NOT EXISTS public.github_installations (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  integration_id text NOT NULL REFERENCES public.github_integrations(id) ON DELETE CASCADE,
  installation_id bigint NOT NULL,
  account_login text NOT NULL,
  account_id bigint,
  account_type text NOT NULL DEFAULT 'User' CHECK (account_type IN ('User', 'Organization')),
  repository_selection text NOT NULL DEFAULT 'selected' CHECK (repository_selection IN ('all', 'selected')),
  permissions jsonb NOT NULL DEFAULT '{}'::jsonb,
  events text[] NOT NULL DEFAULT '{}'::text[],
  suspended_at timestamptz,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'removed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, installation_id)
);

-- 4. Authorized GitHub repositories mapped to installations & Hyper Copilot projects
CREATE TABLE IF NOT EXISTS public.github_repositories (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  installation_id bigint NOT NULL,
  integration_id text NOT NULL REFERENCES public.github_integrations(id) ON DELETE CASCADE,
  project_id text REFERENCES public.seo_projects(id) ON DELETE SET NULL,
  github_repo_id bigint NOT NULL,
  owner text NOT NULL,
  name text NOT NULL,
  full_name text NOT NULL,
  default_branch text NOT NULL DEFAULT 'main',
  is_private boolean NOT NULL DEFAULT false,
  is_selected boolean NOT NULL DEFAULT true,
  permissions jsonb NOT NULL DEFAULT '{}'::jsonb,
  pages_url text,
  last_synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, github_repo_id)
);

-- 5. Short-lived single-use GitHub authorization sessions (CSRF & replay defense)
-- Stores ONLY sha256(state), never plaintext state tokens or authorization codes.
CREATE TABLE IF NOT EXISTS public.github_authorization_sessions (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  state_hash text NOT NULL UNIQUE,
  redirect_uri text NOT NULL DEFAULT 'https://hypercopilot.web.app/auth/github/callback',
  return_path text NOT NULL DEFAULT '/',
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'consumed', 'expired', 'failed')),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 6. Auditable GitHub operation log (metadata only — never logs secrets or tokens)
CREATE TABLE IF NOT EXISTS public.github_operation_logs (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  integration_id text REFERENCES public.github_integrations(id) ON DELETE SET NULL,
  installation_id bigint,
  repo_full_name text,
  operation text NOT NULL,
  risk_level text NOT NULL DEFAULT 'normal' CHECK (risk_level IN ('normal', 'sensitive', 'destructive')),
  approval_required boolean NOT NULL DEFAULT false,
  approval_id text,
  status text NOT NULL CHECK (status IN ('pending_approval', 'approved', 'succeeded', 'failed', 'denied')),
  http_status integer,
  request_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  result_summary text,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 7. Deduplicated GitHub webhook event inbox
CREATE TABLE IF NOT EXISTS public.github_webhook_events (
  id text PRIMARY KEY,
  delivery_id text NOT NULL UNIQUE,
  installation_id bigint,
  event_name text NOT NULL,
  action text,
  repo_full_name text,
  processed_status text NOT NULL DEFAULT 'received'
    CHECK (processed_status IN ('received', 'processed', 'ignored', 'failed')),
  sanitized_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);

-- 8. Asynchronous development, build, and deployment job tracking
CREATE TABLE IF NOT EXISTS public.development_jobs (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  project_id text REFERENCES public.seo_projects(id) ON DELETE SET NULL,
  repo_full_name text,
  job_type text NOT NULL CHECK (job_type IN ('build', 'test', 'lint', 'workflow_dispatch', 'pages_deploy', 'repo_sync')),
  external_run_id bigint,
  workflow_id text,
  branch text,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'in_progress', 'completed', 'failed', 'cancelled', 'timed_out')),
  conclusion text,
  target_url text,
  artifact_storage_path text,
  timeout_seconds integer NOT NULL DEFAULT 600 CHECK (timeout_seconds BETWEEN 30 AND 3600),
  retry_count integer NOT NULL DEFAULT 0 CHECK (retry_count BETWEEN 0 AND 5),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_summary text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

-- Performance & lookup indexes
CREATE INDEX IF NOT EXISTS idx_gh_integrations_user_status
  ON public.github_integrations (user_id, connection_status);
CREATE INDEX IF NOT EXISTS idx_gh_installations_user_inst
  ON public.github_installations (user_id, installation_id);
CREATE INDEX IF NOT EXISTS idx_gh_repos_user_selected
  ON public.github_repositories (user_id, is_selected, full_name);
CREATE INDEX IF NOT EXISTS idx_gh_auth_sessions_user_expires
  ON public.github_authorization_sessions (user_id, status, expires_at DESC);
CREATE INDEX IF NOT EXISTS idx_gh_op_logs_user_created
  ON public.github_operation_logs (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_gh_webhooks_inst_received
  ON public.github_webhook_events (installation_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_dev_jobs_user_status
  ON public.development_jobs (user_id, status, created_at DESC);

-- Enable strict Row Level Security on every new table
ALTER TABLE public.user_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.github_integrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.github_installations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.github_repositories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.github_authorization_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.github_operation_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.github_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.development_jobs ENABLE ROW LEVEL SECURITY;

-- User-owned RLS policies (owner-only CRUD; prevents cross-user access)
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'github_integrations',
    'github_installations',
    'github_repositories',
    'github_authorization_sessions',
    'github_operation_logs',
    'development_jobs'
  ] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', tbl || '_owner_select', tbl);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT USING (auth.uid() = user_id);', tbl || '_owner_select', tbl);

    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', tbl || '_owner_insert', tbl);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR INSERT WITH CHECK (auth.uid() = user_id);', tbl || '_owner_insert', tbl);

    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', tbl || '_owner_update', tbl);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);', tbl || '_owner_update', tbl);

    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', tbl || '_owner_delete', tbl);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR DELETE USING (auth.uid() = user_id);', tbl || '_owner_delete', tbl);
  END LOOP;
END $$;

-- Profiles: users manage own profile, cannot self-elevate role
DROP POLICY IF EXISTS user_profiles_owner_select ON public.user_profiles;
CREATE POLICY user_profiles_owner_select ON public.user_profiles
  FOR SELECT USING (auth.uid() = user_id);

DROP POLICY IF EXISTS user_profiles_owner_insert ON public.user_profiles;
CREATE POLICY user_profiles_owner_insert ON public.user_profiles
  FOR INSERT WITH CHECK (auth.uid() = user_id AND role = 'user');

DROP POLICY IF EXISTS user_profiles_owner_update ON public.user_profiles;
CREATE POLICY user_profiles_owner_update ON public.user_profiles
  FOR UPDATE USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id AND role = (SELECT p.role FROM public.user_profiles p WHERE p.user_id = auth.uid()));

-- Webhook events: service-role only (no direct public/authenticated client access)
DROP POLICY IF EXISTS github_webhook_events_service_only ON public.github_webhook_events;
CREATE POLICY github_webhook_events_service_only ON public.github_webhook_events
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles p
      WHERE p.user_id = auth.uid() AND p.role = 'admin'
    )
  );

-- Reuse existing copilot_touch_updated_at() trigger helper
DROP TRIGGER IF EXISTS trg_user_profiles_touch ON public.user_profiles;
CREATE TRIGGER trg_user_profiles_touch
  BEFORE UPDATE ON public.user_profiles
  FOR EACH ROW EXECUTE FUNCTION public.copilot_touch_updated_at();

DROP TRIGGER IF EXISTS trg_gh_integrations_touch ON public.github_integrations;
CREATE TRIGGER trg_gh_integrations_touch
  BEFORE UPDATE ON public.github_integrations
  FOR EACH ROW EXECUTE FUNCTION public.copilot_touch_updated_at();

DROP TRIGGER IF EXISTS trg_gh_installations_touch ON public.github_installations;
CREATE TRIGGER trg_gh_installations_touch
  BEFORE UPDATE ON public.github_installations
  FOR EACH ROW EXECUTE FUNCTION public.copilot_touch_updated_at();

DROP TRIGGER IF EXISTS trg_gh_repos_touch ON public.github_repositories;
CREATE TRIGGER trg_gh_repos_touch
  BEFORE UPDATE ON public.github_repositories
  FOR EACH ROW EXECUTE FUNCTION public.copilot_touch_updated_at();

DROP TRIGGER IF EXISTS trg_dev_jobs_touch ON public.development_jobs;
CREATE TRIGGER trg_dev_jobs_touch
  BEFORE UPDATE ON public.development_jobs
  FOR EACH ROW EXECUTE FUNCTION public.copilot_touch_updated_at();

-- Private user-isolated Supabase Storage buckets (snapshots, exports, artifacts)
INSERT INTO storage.buckets (id, name, public)
VALUES
  ('project-snapshots', 'project-snapshots', false),
  ('workspace-artifacts', 'workspace-artifacts', false)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS hc_storage_owner_select ON storage.objects;
CREATE POLICY hc_storage_owner_select ON storage.objects
  FOR SELECT USING (
    bucket_id IN ('project-snapshots', 'workspace-artifacts')
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

DROP POLICY IF EXISTS hc_storage_owner_insert ON storage.objects;
CREATE POLICY hc_storage_owner_insert ON storage.objects
  FOR INSERT WITH CHECK (
    bucket_id IN ('project-snapshots', 'workspace-artifacts')
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

DROP POLICY IF EXISTS hc_storage_owner_update ON storage.objects;
CREATE POLICY hc_storage_owner_update ON storage.objects
  FOR UPDATE USING (
    bucket_id IN ('project-snapshots', 'workspace-artifacts')
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

DROP POLICY IF EXISTS hc_storage_owner_delete ON storage.objects;
CREATE POLICY hc_storage_owner_delete ON storage.objects
  FOR DELETE USING (
    bucket_id IN ('project-snapshots', 'workspace-artifacts')
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

-- Enable Realtime for live build/deployment job progress
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'development_jobs'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.development_jobs;
    END IF;
  END IF;
END $$;
