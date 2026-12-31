-- Hyper Copilot — Autonomous Chat-First Orchestration Schema
-- Implements persistent conversations, messages, tasks, internal execution events,
-- verified achievements, checkpoints, and tool executions with strict RLS & Realtime.

-- 1. Conversations
CREATE TABLE IF NOT EXISTS public.copilot_conversations (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  title text NOT NULL DEFAULT 'New conversation',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_copilot_conversations_user_updated
  ON public.copilot_conversations (user_id, updated_at DESC);

-- 2. Tasks (durable autonomous execution records)
CREATE TABLE IF NOT EXISTS public.copilot_tasks (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  conversation_id text NOT NULL REFERENCES public.copilot_conversations(id) ON DELETE CASCADE,
  original_request text NOT NULL,
  execution_status text NOT NULL DEFAULT 'REQUEST_RECEIVED'
    CHECK (execution_status IN (
      'REQUEST_RECEIVED',
      'REQUEST_ANALYSIS',
      'TASK_INITIALIZATION',
      'EXECUTION',
      'ACHIEVEMENT_DETECTED',
      'PROGRESS_RESPONSE_GENERATION',
      'CONTINUED_EXECUTION',
      'APPROVAL_REQUIRED',
      'ERROR_RECOVERY',
      'FINALIZATION',
      'COMPLETED',
      'FAILED',
      'CANCELLED'
    )),
  current_checkpoint text,
  autonomy_level integer NOT NULL DEFAULT 2 CHECK (autonomy_level BETWEEN 1 AND 5),
  result_summary text,
  error_info jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_copilot_tasks_user_conv
  ON public.copilot_tasks (user_id, conversation_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_copilot_tasks_status
  ON public.copilot_tasks (execution_status, updated_at DESC);

-- 3. Messages (Layer B — user-facing conversational messages)
CREATE TABLE IF NOT EXISTS public.copilot_messages (
  id text PRIMARY KEY,
  conversation_id text NOT NULL REFERENCES public.copilot_conversations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  task_id text REFERENCES public.copilot_tasks(id) ON DELETE SET NULL,
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  content text NOT NULL,
  message_type text NOT NULL DEFAULT 'normal'
    CHECK (message_type IN (
      'normal',
      'initial_ack',
      'achievement',
      'error_recovery',
      'approval_request',
      'final_report'
    )),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_copilot_messages_conv_created
  ON public.copilot_messages (conversation_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_copilot_messages_task
  ON public.copilot_messages (task_id, created_at ASC);

-- 4. Execution Events (Layer A — internal structured records, separate from chat prose)
CREATE TABLE IF NOT EXISTS public.copilot_execution_events (
  id text PRIMARY KEY,
  task_id text NOT NULL REFERENCES public.copilot_tasks(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  event_type text NOT NULL,
  actor text NOT NULL,
  execution_status text NOT NULL CHECK (execution_status IN ('started', 'completed', 'failed', 'recovered', 'skipped')),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  evidence_ref text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_copilot_exec_events_task_created
  ON public.copilot_execution_events (task_id, created_at ASC);

-- 5. Verified Achievements (deduplicated per task via unique dedupe_key)
CREATE TABLE IF NOT EXISTS public.copilot_achievements (
  id text PRIMARY KEY,
  task_id text NOT NULL REFERENCES public.copilot_tasks(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  dedupe_key text NOT NULL,
  category text NOT NULL,
  title text NOT NULL,
  summary_content text NOT NULL,
  supporting_event_ids text[] NOT NULL DEFAULT '{}'::text[],
  verification_status text NOT NULL DEFAULT 'verified' CHECK (verification_status IN ('verified', 'partial', 'failed')),
  message_id text REFERENCES public.copilot_messages(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (task_id, dedupe_key)
);

CREATE INDEX IF NOT EXISTS idx_copilot_achievements_task
  ON public.copilot_achievements (task_id, created_at ASC);

-- 6. Task Checkpoints (resumable durable state)
CREATE TABLE IF NOT EXISTS public.copilot_task_checkpoints (
  id text PRIMARY KEY,
  task_id text NOT NULL REFERENCES public.copilot_tasks(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  checkpoint_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  progress_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_copilot_checkpoints_task_created
  ON public.copilot_task_checkpoints (task_id, created_at DESC);

-- 7. Tool Executions
CREATE TABLE IF NOT EXISTS public.copilot_tool_executions (
  id text PRIMARY KEY,
  task_id text NOT NULL REFERENCES public.copilot_tasks(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  tool_id text NOT NULL,
  input_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  output_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  execution_status text NOT NULL CHECK (execution_status IN ('running', 'completed', 'failed', 'cancelled')),
  error_details text,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_copilot_tool_execs_task
  ON public.copilot_tool_executions (task_id, started_at ASC);

-- Enable Row Level Security (strict multi-user isolation)
ALTER TABLE public.copilot_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.copilot_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.copilot_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.copilot_execution_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.copilot_achievements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.copilot_task_checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.copilot_tool_executions ENABLE ROW LEVEL SECURITY;

-- Policies: Users can strictly access and manage only their own rows
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'copilot_conversations',
    'copilot_tasks',
    'copilot_messages',
    'copilot_execution_events',
    'copilot_achievements',
    'copilot_task_checkpoints',
    'copilot_tool_executions'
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

-- Automatically update updated_at on conversations and tasks
CREATE OR REPLACE FUNCTION public.copilot_touch_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_copilot_conversations_touch ON public.copilot_conversations;
CREATE TRIGGER trg_copilot_conversations_touch
  BEFORE UPDATE ON public.copilot_conversations
  FOR EACH ROW EXECUTE FUNCTION public.copilot_touch_updated_at();

DROP TRIGGER IF EXISTS trg_copilot_tasks_touch ON public.copilot_tasks;
CREATE TRIGGER trg_copilot_tasks_touch
  BEFORE UPDATE ON public.copilot_tasks
  FOR EACH ROW EXECUTE FUNCTION public.copilot_touch_updated_at();

-- Enable Supabase Realtime for live conversational message & task status sync
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'copilot_messages'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.copilot_messages;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'copilot_tasks'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.copilot_tasks;
    END IF;
  END IF;
END $$;
