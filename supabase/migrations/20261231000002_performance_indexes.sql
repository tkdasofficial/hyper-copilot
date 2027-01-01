-- Non-destructive additive indexes for faster per-user metrics and task queries.
-- Preserves all existing tables, data, constraints, and RLS policies.

CREATE INDEX IF NOT EXISTS idx_copilot_tasks_user_status
  ON public.copilot_tasks (user_id, execution_status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_copilot_tool_execs_user_started
  ON public.copilot_tool_executions (user_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_copilot_achievements_user_created
  ON public.copilot_achievements (user_id, created_at DESC);
