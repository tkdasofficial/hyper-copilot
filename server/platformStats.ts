export interface RuntimeMetricsSnapshot {
  capturedAt: string;
  source: 'in-memory-runtime';
  honestNotice: string;
  process: {
    nodeVersion: string;
    uptimeSeconds: number;
    rssMb: number;
    heapUsedMb: number;
  };
  tasks: {
    totalRecorded: number;
    completed: number;
    failed: number;
    cancelled: number;
    inProgress: number;
    averageDurationMs: number | null;
    totalToolEvents: number;
    failedToolEvents: number;
    totalAchievements: number;
  };
}

export interface TaskMetricInput {
  status: string;
  createdAt: string;
  completedAt?: string;
  events: Array<{ status: string }>;
  achievementsCount: number;
}

export function buildRuntimeMetricsSnapshot(tasks: TaskMetricInput[]): RuntimeMetricsSnapshot {
  let completed = 0;
  let failed = 0;
  let cancelled = 0;
  let inProgress = 0;
  let totalToolEvents = 0;
  let failedToolEvents = 0;
  let totalAchievements = 0;
  const durations: number[] = [];

  for (const t of tasks) {
    if (t.status === 'COMPLETED') completed += 1;
    else if (t.status === 'FAILED') failed += 1;
    else if (t.status === 'CANCELLED') cancelled += 1;
    else inProgress += 1;

    totalToolEvents += t.events.length;
    failedToolEvents += t.events.filter((e) => e.status === 'failed').length;
    totalAchievements += t.achievementsCount;

    if (t.completedAt) {
      const ms = new Date(t.completedAt).getTime() - new Date(t.createdAt).getTime();
      if (Number.isFinite(ms) && ms >= 0) {
        durations.push(ms);
      }
    }
  }

  const averageDurationMs =
    durations.length > 0
      ? Math.round(durations.reduce((sum, d) => sum + d, 0) / durations.length)
      : null;

  const mem = process.memoryUsage();
  return {
    capturedAt: new Date().toISOString(),
    source: 'in-memory-runtime',
    honestNotice:
      'Counts reflect real executions recorded since the last server restart (max 100 retained tasks in memory). Zero fabricated analytics.',
    process: {
      nodeVersion: process.version,
      uptimeSeconds: Math.floor(process.uptime()),
      rssMb: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
      heapUsedMb: Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10,
    },
    tasks: {
      totalRecorded: tasks.length,
      completed,
      failed,
      cancelled,
      inProgress,
      averageDurationMs,
      totalToolEvents,
      failedToolEvents,
      totalAchievements,
    },
  };
}
