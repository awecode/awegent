import { Cron } from "croner";
import { formatTime } from "./prompt.ts";
import { parseLocalDateTime } from "./time.ts";

export interface Task {
  id: number;
  group_id: string;
  title: string;
  instruction: string;
  /** Recurring tasks: 5-field cron, read in `timezone`. */
  cron: string | null;
  /** One-off tasks: when to run (unix ms). */
  run_at: number | null;
  timezone: string;
  /** Null once a task is done or cancelled. */
  next_run_at: number | null;
  /** Agents SDK schedule that wakes the agent for the next run. */
  schedule_id: string | null;
  status: "active" | "done" | "cancelled";
  created_by_id: string;
  created_by_name: string;
  created_at: number;
  updated_at: number;
  last_run_at: number | null;
}

// ---------- Schedule rules ----------

/** Next run strictly after `after`, or null when a cron has no future runs. */
export function nextCronRun(cron: string, timeZone: string, after: number): number | null {
  return new Cron(cron, { timezone: timeZone, paused: true }).nextRun(new Date(after))?.getTime() ?? null;
}

/** True for recurring tasks whose next run comes within an hour: a failed run is skipped, not retried or reported. */
export function isFrequent(task: Pick<Task, "cron" | "timezone">, dueAt: number): boolean {
  if (!task.cron) return false;
  const next = nextCronRun(task.cron, task.timezone, dueAt);
  return next !== null && next - dueAt <= 3_600_000;
}

/** When to retry a failed run, or null: retries are off, the task is frequent, or the retry would land after the next run. */
export function retryTime(
  task: Pick<Task, "cron" | "timezone">,
  dueAt: number,
  now: number,
  retryAfterMinutes: number,
): number | null {
  if (retryAfterMinutes <= 0 || isFrequent(task, dueAt)) return null;
  const at = now + retryAfterMinutes * 60_000;
  const next = task.cron ? nextCronRun(task.cron, task.timezone, dueAt) : null;
  return next !== null && at >= next ? null : at;
}

export type ScheduleInput = { runAt?: string | null; cron?: string | null };

export type ResolvedSchedule =
  | { ok: true; kind: "once"; runAt: number; nextRunAt: number }
  | { ok: true; kind: "recurring"; cron: string; nextRunAt: number }
  | { ok: false; error: string };

/** Checks what the model asked for and works out the first run. Errors are written for the model to fix. */
export function resolveSchedule(
  input: ScheduleInput,
  options: { timeZone: string; now: number; minIntervalMinutes: number },
): ResolvedSchedule {
  const runAt = input.runAt?.trim() || null;
  const cron = input.cron?.trim().replace(/\s+/g, " ") || null;
  if ((runAt === null) === (cron === null)) {
    return { ok: false, error: "Give exactly one of runAt (one-off) or cron (recurring)." };
  }

  if (runAt !== null) {
    const ms = parseLocalDateTime(runAt, options.timeZone);
    if (ms === null) return { ok: false, error: `runAt must be a real date and time as "YYYY-MM-DD HH:mm", got "${runAt}".` };
    if (ms <= options.now) {
      return { ok: false, error: `runAt ${runAt} is in the past. It is now ${formatTime(options.now, options.timeZone)}.` };
    }
    return { ok: true, kind: "once", runAt: ms, nextRunAt: ms };
  }

  if (cron!.split(" ").length !== 5) {
    return { ok: false, error: `cron must have 5 fields (minute hour day month weekday), got "${cron}".` };
  }
  let runs: Date[];
  try {
    runs = new Cron(cron!, { timezone: options.timeZone, paused: true }).nextRuns(3, new Date(options.now));
  } catch (error) {
    return { ok: false, error: `Invalid cron "${cron}": ${error instanceof Error ? error.message : String(error)}` };
  }
  if (runs.length === 0) return { ok: false, error: `cron "${cron}" never runs.` };
  const minGap = options.minIntervalMinutes * 60_000;
  for (let i = 1; i < runs.length; i++) {
    if (runs[i]!.getTime() - runs[i - 1]!.getTime() < minGap) {
      return { ok: false, error: `cron "${cron}" runs more often than every ${options.minIntervalMinutes} minutes.` };
    }
  }
  return { ok: true, kind: "recurring", cron: cron!, nextRunAt: runs[0]!.getTime() };
}

export type TaskUpdateInput = {
  title: string | null;
  instruction: string | null;
  runAt: string | null;
  cron: string | null;
  /** Recurring tasks: skip runs before this local "YYYY-MM-DD HH:mm"; the first run at or after it goes ahead. */
  pauseUntil?: string | null;
};

export type TaskUpdatePlan =
  | {
      ok: true;
      title: string | null;
      instruction: string | null;
      /** Set when the time changes; then the old wake-up is replaced. */
      schedule: Extract<ResolvedSchedule, { ok: true }> | null;
    }
  | { ok: false; error: string };

/**
 * Checks a change to a task. Null fields stay as they are. A new runAt or cron replaces the
 * schedule, so a one-off can become recurring and the other way round. pauseUntil keeps a
 * recurring task (its `currentCron`, or the new cron) but skips its runs until that time.
 */
export function planTaskUpdate(
  input: TaskUpdateInput,
  options: { timeZone: string; now: number; minIntervalMinutes: number; currentCron?: string | null },
): TaskUpdatePlan {
  const title = input.title?.trim() || null;
  const instruction = input.instruction?.trim() || null;
  const runAt = input.runAt?.trim() || null;
  const cron = input.cron?.trim() || null;
  const pauseUntil = input.pauseUntil?.trim() || null;
  if (!title && !instruction && !runAt && !cron && !pauseUntil) {
    return { ok: false, error: "Nothing to change: give a new title, instruction, runAt, cron, or pauseUntil." };
  }
  if (!runAt && !cron && !pauseUntil) return { ok: true, title, instruction, schedule: null };
  if (pauseUntil && runAt) return { ok: false, error: "Give pauseUntil or runAt, not both. A one-off task is moved with runAt." };
  const recurringCron = cron ?? options.currentCron ?? null;
  if (pauseUntil && !recurringCron) {
    return { ok: false, error: "pauseUntil is for recurring tasks. Move a one-off task with runAt instead." };
  }
  const schedule = resolveSchedule({ runAt, cron: runAt ? cron : recurringCron }, options);
  if (!schedule.ok) return schedule;
  if (!pauseUntil || schedule.kind !== "recurring") return { ok: true, title, instruction, schedule };

  const until = parseLocalDateTime(pauseUntil, options.timeZone);
  if (until === null) return { ok: false, error: `pauseUntil must be a real date and time as "YYYY-MM-DD HH:mm", got "${pauseUntil}".` };
  if (until <= options.now) {
    return { ok: false, error: `pauseUntil ${pauseUntil} is in the past. It is now ${formatTime(options.now, options.timeZone)}.` };
  }
  const nextRunAt = nextCronRun(schedule.cron, options.timeZone, until - 1);
  if (nextRunAt === null) return { ok: false, error: `cron "${schedule.cron}" has no run after ${pauseUntil}.` };
  return { ok: true, title, instruction, schedule: { ...schedule, nextRunAt } };
}

/** One line per task, for the model. */
export function describeTask(task: Task): string {
  const when = task.cron ? `recurring, cron "${task.cron}"` : "one-off";
  const next = task.next_run_at === null ? "no next run" : `next run ${formatTime(task.next_run_at, task.timezone)}`;
  return `#${task.id} "${task.title}" (${when}, ${next}, created by ${task.created_by_name}): ${task.instruction}`;
}

// ---------- Storage ----------

export async function insertTask(
  db: D1Database,
  task: {
    groupId: string;
    title: string;
    instruction: string;
    cron: string | null;
    runAt: number | null;
    timeZone: string;
    nextRunAt: number;
    createdById: string;
    createdByName: string;
  },
): Promise<number> {
  const now = Date.now();
  const row = await db
    .prepare(
      `INSERT INTO tasks (group_id, title, instruction, cron, run_at, timezone, next_run_at, status,
                          created_by_id, created_by_name, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'active', ?8, ?9, ?10, ?10) RETURNING id`,
    )
    .bind(
      task.groupId,
      task.title,
      task.instruction,
      task.cron,
      task.runAt,
      task.timeZone,
      task.nextRunAt,
      task.createdById,
      task.createdByName,
      now,
    )
    .first<{ id: number }>();
  return row!.id;
}

export async function getTask(db: D1Database, groupId: string, id: number): Promise<Task | null> {
  return db.prepare("SELECT * FROM tasks WHERE group_id = ?1 AND id = ?2").bind(groupId, id).first<Task>();
}

export async function listActiveTasks(db: D1Database, groupId: string): Promise<Task[]> {
  const { results } = await db
    .prepare("SELECT * FROM tasks WHERE group_id = ?1 AND status = 'active' ORDER BY next_run_at ASC")
    .bind(groupId)
    .all<Task>();
  return results;
}

/** Saves a task's title, instruction, and schedule kind. The next run is set by setTaskSchedule. */
export async function updateTaskDetails(
  db: D1Database,
  id: number,
  fields: { title: string; instruction: string; cron: string | null; runAt: number | null },
): Promise<void> {
  await db
    .prepare("UPDATE tasks SET title = ?1, instruction = ?2, cron = ?3, run_at = ?4, updated_at = ?5 WHERE id = ?6")
    .bind(fields.title, fields.instruction, fields.cron, fields.runAt, Date.now(), id)
    .run();
}

export async function setTaskSchedule(
  db: D1Database,
  id: number,
  fields: { nextRunAt: number | null; scheduleId: string | null; status?: Task["status"]; lastRunAt?: number },
): Promise<void> {
  await db
    .prepare(
      `UPDATE tasks SET next_run_at = ?1, schedule_id = ?2, status = COALESCE(?3, status),
                        last_run_at = COALESCE(?4, last_run_at), updated_at = ?5
       WHERE id = ?6`,
    )
    .bind(fields.nextRunAt, fields.scheduleId, fields.status ?? null, fields.lastRunAt ?? null, Date.now(), id)
    .run();
}
