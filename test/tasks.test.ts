import { describe, expect, it } from "vitest";
import { appendUserNote } from "../src/prompt.ts";
import { describeTask, nextCronRun, planTaskUpdate, resolveSchedule, retryTime, type Task } from "../src/tasks.ts";
import { parseLocalDateTime } from "../src/time.ts";

const KTM = "Asia/Kathmandu";
// Friday 6 Nov 2026, 12:00 Kathmandu = 06:15 UTC.
const now = Date.UTC(2026, 10, 6, 6, 15);
const opts = { timeZone: KTM, now, minIntervalMinutes: 15 };

describe("parseLocalDateTime", () => {
  it("reads local time in the zone", () => {
    expect(new Date(parseLocalDateTime("2026-11-07 09:00", KTM)!).toISOString()).toBe("2026-11-07T03:15:00.000Z");
  });
  it("rejects dates that do not exist and bad formats", () => {
    expect(parseLocalDateTime("2026-02-30 09:00", KTM)).toBeNull();
    expect(parseLocalDateTime("7 Nov 9am", KTM)).toBeNull();
  });
});

describe("resolveSchedule", () => {
  it("accepts a future one-off time", () => {
    expect(resolveSchedule({ runAt: "2026-11-07 09:00", cron: null }, opts)).toEqual({
      ok: true,
      kind: "once",
      runAt: Date.UTC(2026, 10, 7, 3, 15),
      nextRunAt: Date.UTC(2026, 10, 7, 3, 15),
    });
  });

  it("rejects a past one-off time and says what time it is", () => {
    const result = resolveSchedule({ runAt: "2026-11-06 11:00" }, opts);
    expect(result).toMatchObject({ ok: false });
    expect(!result.ok && result.error).toContain("2026-11-06 12:00");
  });

  it("needs exactly one of runAt or cron", () => {
    expect(resolveSchedule({}, opts).ok).toBe(false);
    expect(resolveSchedule({ runAt: "2026-11-07 09:00", cron: "0 9 * * 1" }, opts).ok).toBe(false);
  });

  it("finds the next recurring run in local time", () => {
    // Every Monday 09:00 Kathmandu: next is Monday 9 Nov, 03:15 UTC.
    expect(resolveSchedule({ cron: "0 9 * * 1" }, opts)).toEqual({
      ok: true,
      kind: "recurring",
      cron: "0 9 * * 1",
      nextRunAt: Date.UTC(2026, 10, 9, 3, 15),
    });
  });

  it("keeps the local weekday when it is a different day in UTC", () => {
    // Monday 02:00 Kathmandu is Sunday 20:15 UTC.
    expect(new Date(nextCronRun("0 2 * * 1", KTM, now)!).toISOString()).toBe("2026-11-08T20:15:00.000Z");
  });

  it("rejects too-frequent, 6-field, and invalid crons", () => {
    expect(resolveSchedule({ cron: "*/5 * * * *" }, opts).ok).toBe(false);
    expect(resolveSchedule({ cron: "0 0 9 * * 1" }, opts).ok).toBe(false);
    expect(resolveSchedule({ cron: "99 9 * * 1" }, opts).ok).toBe(false);
    expect(resolveSchedule({ cron: "*/15 * * * *" }, opts).ok).toBe(true);
  });
});

describe("describeTask", () => {
  it("shows id, title, schedule, next run, and creator", () => {
    const task: Task = {
      id: 4,
      group_id: "telegram:-100",
      title: "Metrics review",
      instruction: "Ask everyone for their weekly numbers.",
      cron: "0 9 * * 1",
      run_at: null,
      timezone: KTM,
      next_run_at: Date.UTC(2026, 10, 9, 3, 15),
      schedule_id: "s1",
      status: "active",
      created_by_id: "1",
      created_by_name: "Asha",
      created_at: 0,
      updated_at: 0,
      last_run_at: null,
    };
    expect(describeTask(task)).toBe(
      '#4 "Metrics review" (recurring, cron "0 9 * * 1", next run 2026-11-09 09:00, created by Asha): Ask everyone for their weekly numbers.',
    );
  });
});

describe("appendUserNote", () => {
  it("adds a user turn after an assistant turn", () => {
    expect(appendUserNote([{ role: "assistant", content: "hi" }], "due")).toEqual([
      { role: "assistant", content: "hi" },
      { role: "user", content: "due" },
    ]);
  });
  it("merges into a trailing user turn", () => {
    expect(appendUserNote([{ role: "user", content: "a" }], "due")).toEqual([{ role: "user", content: "a\ndue" }]);
  });
});

describe("retryTime", () => {
  const tz = "Asia/Kathmandu";
  // 2026-11-16 09:00 in Kathmandu (UTC+5:45).
  const dueAt = Date.UTC(2026, 10, 16, 3, 15);
  const now = dueAt + 43_000;

  it("retries a daily task a few minutes later", () => {
    expect(retryTime({ cron: "0 9 * * *", timezone: tz }, dueAt, now, 5)).toBe(now + 5 * 60_000);
  });

  it("retries a one-off task", () => {
    expect(retryTime({ cron: null, timezone: tz }, dueAt, now, 5)).toBe(now + 5 * 60_000);
  });

  it("does not retry tasks that run hourly or more often", () => {
    expect(retryTime({ cron: "0 * * * *", timezone: tz }, dueAt, now, 5)).toBeNull();
    expect(retryTime({ cron: "*/10 * * * *", timezone: tz }, dueAt, now, 5)).toBeNull();
  });

  it("does not retry when the retry would land after the next run", () => {
    // Every 2 hours: a 3-hour retry delay would pass the next run.
    expect(retryTime({ cron: "0 */2 * * *", timezone: tz }, dueAt, now, 180)).toBeNull();
  });

  it("does not retry when retries are off", () => {
    expect(retryTime({ cron: "0 9 * * *", timezone: tz }, dueAt, now, 0)).toBeNull();
  });
});

describe("planTaskUpdate", () => {
  const none = { title: null, instruction: null, runAt: null, cron: null };

  it("changes only the text and keeps the schedule", () => {
    expect(planTaskUpdate({ ...none, title: " Weekly review ", instruction: "" }, opts)).toEqual({
      ok: true,
      title: "Weekly review",
      instruction: null,
      schedule: null,
    });
  });

  it("moves a task to a new one-off time", () => {
    expect(planTaskUpdate({ ...none, runAt: "2026-11-07 09:00" }, opts)).toMatchObject({
      ok: true,
      schedule: { kind: "once", nextRunAt: Date.UTC(2026, 10, 7, 3, 15) },
    });
  });

  it("turns a task into a recurring one", () => {
    expect(planTaskUpdate({ ...none, cron: "0 9 * * 1" }, opts)).toMatchObject({
      ok: true,
      schedule: { kind: "recurring", cron: "0 9 * * 1" },
    });
  });

  it("pauses a recurring task: the first run at or after pauseUntil goes ahead", () => {
    const paused = { ...opts, currentCron: "0 * * * *" };
    expect(planTaskUpdate({ ...none, pauseUntil: "2026-11-07 07:00" }, paused)).toMatchObject({
      ok: true,
      schedule: { kind: "recurring", cron: "0 * * * *", nextRunAt: Date.UTC(2026, 10, 7, 1, 15) },
    });
    expect(planTaskUpdate({ ...none, pauseUntil: "2026-11-07 07:30" }, paused)).toMatchObject({
      schedule: { nextRunAt: Date.UTC(2026, 10, 7, 2, 15) },
    });
  });

  it("refuses pauseUntil for a one-off task, in the past, or with runAt", () => {
    expect(planTaskUpdate({ ...none, pauseUntil: "2026-11-07 07:00" }, opts)).toMatchObject({ ok: false });
    const paused = { ...opts, currentCron: "0 * * * *" };
    expect(planTaskUpdate({ ...none, pauseUntil: "2026-11-06 11:00" }, paused)).toMatchObject({ ok: false });
    expect(planTaskUpdate({ ...none, pauseUntil: "2026-11-07 07:00", runAt: "2026-11-07 09:00" }, paused)).toMatchObject({ ok: false });
  });

  it("refuses an empty change, a past time, or both kinds of time", () => {
    expect(planTaskUpdate(none, opts)).toMatchObject({ ok: false });
    expect(planTaskUpdate({ ...none, runAt: "2026-11-06 11:00" }, opts)).toMatchObject({ ok: false });
    expect(planTaskUpdate({ ...none, runAt: "2026-11-07 09:00", cron: "0 9 * * *" }, opts)).toMatchObject({ ok: false });
  });
});
