-- Hyper Copilot — Autonomous SEO Intelligence & Website Engineering Engine Schema
-- Additive, non-destructive migration preserving all existing tables, data, and RLS policies.
-- NOTE: Never store raw secret values, PATs, or service-role keys in these tables.

CREATE TABLE IF NOT EXISTS public.seo_projects (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  name text NOT NULL,
  website_url text,
  primary_framework text,
  rendering_strategy text,
  autonomy_level integer NOT NULL DEFAULT 2 CHECK (autonomy_level BETWEEN 1 AND 5),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.seo_repo_connections (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES public.seo_projects(id) ON DELETE CASCADE,
  mode text NOT NULL CHECK (mode IN ('git_clone', 'github_pat')),
  repo_url text NOT NULL,
  repo_owner text NOT NULL,
  repo_name text NOT NULL,
  default_branch text NOT NULL DEFAULT 'main',
  last_commit_sha text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.seo_crawls (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  project_id text REFERENCES public.seo_projects(id) ON DELETE SET NULL,
  target_url text NOT NULL,
  pages_crawled integer NOT NULL DEFAULT 0,
  sitemap_found boolean NOT NULL DEFAULT false,
  robots_found boolean NOT NULL DEFAULT false,
  overall_heuristic_score integer CHECK (overall_heuristic_score BETWEEN 0 AND 100),
  summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE TABLE IF NOT EXISTS public.seo_crawled_pages (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  crawl_id text NOT NULL REFERENCES public.seo_crawls(id) ON DELETE CASCADE,
  url text NOT NULL,
  final_url text,
  status_code integer,
  title text,
  meta_description text,
  canonical_url text,
  word_count integer NOT NULL DEFAULT 0,
  response_time_ms integer,
  structured_data_types text[] NOT NULL DEFAULT '{}'::text[],
  extracted_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.seo_issues (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  crawl_id text NOT NULL REFERENCES public.seo_crawls(id) ON DELETE CASCADE,
  severity text NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
  category text NOT NULL,
  title text NOT NULL,
  affected_url text,
  evidence text,
  recommended_solution text,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'verified', 'partially_verified', 'ignored')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.seo_strategies (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  project_id text REFERENCES public.seo_projects(id) ON DELETE CASCADE,
  target_url text NOT NULL,
  summary text,
  roadmap jsonb NOT NULL DEFAULT '{}'::jsonb,
  keyword_map jsonb NOT NULL DEFAULT '[]'::jsonb,
  competitor_gaps jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.seo_implementation_tasks (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  project_id text REFERENCES public.seo_projects(id) ON DELETE CASCADE,
  title text NOT NULL,
  category text NOT NULL,
  priority text NOT NULL CHECK (priority IN ('Critical', 'High', 'Medium', 'Low')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'blocked', 'verified', 'failed')),
  dependencies text[] NOT NULL DEFAULT '{}'::text[],
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.seo_code_changes (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  project_id text REFERENCES public.seo_projects(id) ON DELETE CASCADE,
  affected_files text[] NOT NULL DEFAULT '{}'::text[],
  change_summary text NOT NULL,
  diff_preview text,
  validation_status text NOT NULL DEFAULT 'not_tested'
    CHECK (validation_status IN ('verified', 'partially_verified', 'failed', 'not_tested', 'external_verification_required')),
  before_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  after_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.seo_env_configs (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  project_id text REFERENCES public.seo_projects(id) ON DELETE CASCADE,
  environment text NOT NULL CHECK (environment IN ('development', 'testing', 'staging', 'production')),
  variable_name text NOT NULL,
  category text NOT NULL,
  is_configured boolean NOT NULL DEFAULT false,
  secret_ref_note text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, environment, variable_name)
);

CREATE TABLE IF NOT EXISTS public.seo_monitoring_snapshots (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  project_id text REFERENCES public.seo_projects(id) ON DELETE SET NULL,
  target_url text NOT NULL,
  source text NOT NULL CHECK (source IN ('crawl', 'google_search_console', 'ga4')),
  metrics jsonb NOT NULL DEFAULT '{}'::jsonb,
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.seo_reports (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  project_id text REFERENCES public.seo_projects(id) ON DELETE SET NULL,
  report_type text NOT NULL CHECK (report_type IN ('audit', 'strategy', 'implementation', 'search_performance')),
  format text NOT NULL CHECK (format IN ('markdown', 'json', 'csv')),
  storage_path text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_seo_projects_user ON public.seo_projects (user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_seo_crawls_user_url ON public.seo_crawls (user_id, target_url, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_seo_crawled_pages_crawl ON public.seo_crawled_pages (crawl_id);
CREATE INDEX IF NOT EXISTS idx_seo_issues_crawl_sev ON public.seo_issues (crawl_id, severity);
CREATE INDEX IF NOT EXISTS idx_seo_tasks_project_status ON public.seo_implementation_tasks (project_id, status);
CREATE INDEX IF NOT EXISTS idx_seo_monitoring_user_url ON public.seo_monitoring_snapshots (user_id, target_url, recorded_at DESC);

-- Enable strict owner-scoped RLS across all new SEO tables
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'seo_projects',
    'seo_repo_connections',
    'seo_crawls',
    'seo_crawled_pages',
    'seo_issues',
    'seo_strategies',
    'seo_implementation_tasks',
    'seo_code_changes',
    'seo_env_configs',
    'seo_monitoring_snapshots',
    'seo_reports'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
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

-- Reuse existing copilot_touch_updated_at() trigger function
DROP TRIGGER IF EXISTS trg_seo_projects_touch ON public.seo_projects;
CREATE TRIGGER trg_seo_projects_touch BEFORE UPDATE ON public.seo_projects FOR EACH ROW EXECUTE FUNCTION public.copilot_touch_updated_at();

DROP TRIGGER IF EXISTS trg_seo_repo_conn_touch ON public.seo_repo_connections;
CREATE TRIGGER trg_seo_repo_conn_touch BEFORE UPDATE ON public.seo_repo_connections FOR EACH ROW EXECUTE FUNCTION public.copilot_touch_updated_at();

DROP TRIGGER IF EXISTS trg_seo_tasks_touch ON public.seo_implementation_tasks;
CREATE TRIGGER trg_seo_tasks_touch BEFORE UPDATE ON public.seo_implementation_tasks FOR EACH ROW EXECUTE FUNCTION public.copilot_touch_updated_at();
