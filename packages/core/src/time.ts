// Timezone helpers built on Intl, so they work for any IANA timezone.

export interface LocalParts {
  year: number;
  /** 1-12 */
  month: number;
  day: number;
  hour: number;
  minute: number;
}

export function localParts(ms: number, timeZone: string): LocalParts {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      hourCycle: "h23",
    })
      .formatToParts(new Date(ms))
      .map((part) => [part.type, Number(part.value)]),
  );
  return { year: parts.year!, month: parts.month!, day: parts.day!, hour: parts.hour!, minute: parts.minute! };
}

/** Unix ms of a local wall-clock time. Fields may overflow (month 13 = next January). */
export function zonedTimeToUtc(
  local: { year: number; month: number; day: number; hour?: number; minute?: number },
  timeZone: string,
): number {
  const guess = Date.UTC(local.year, local.month - 1, local.day, local.hour ?? 0, local.minute ?? 0);
  // Shift by the zone's offset, then once more in case the offset differs at the result.
  const result = guess - offsetAt(guess, timeZone);
  return guess - offsetAt(result, timeZone);
}

/** Unix ms of local midnight on the 1st of the given month. Month may overflow (13 = next January). */
export function monthStart(year: number, month: number, timeZone: string): number {
  return zonedTimeToUtc({ year, month, day: 1 }, timeZone);
}

/** Parses "YYYY-MM-DD HH:mm" as local time in the zone. Returns null if malformed or not a real date. */
export function parseLocalDateTime(text: string, timeZone: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(text.trim());
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number) as [number, number, number, number, number];
  const ms = zonedTimeToUtc({ year, month, day, hour, minute }, timeZone);
  const back = localParts(ms, timeZone);
  // Rejects 2026-02-30 and similar, which Date.UTC would silently roll over.
  if (back.year !== year || back.month !== month || back.day !== day || back.minute !== minute) return null;
  return ms;
}

function offsetAt(ms: number, timeZone: string): number {
  const p = localParts(ms, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return asUtc - Math.floor(ms / 60_000) * 60_000;
}

export function monthKey(year: number, month: number): string {
  const d = new Date(Date.UTC(year, month - 1, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function monthName(year: number, month: number): string {
  return new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" }).format(
    new Date(Date.UTC(year, month - 1, 1)),
  );
}

export interface RetentionPlan {
  /** "YYYY-MM" of the current local month; the run is recorded under it. */
  runMonth: string;
  /** Messages sent before this time are deleted now. */
  deleteBefore: number;
  /** Messages sent in [warnFrom, warnUntil) are deleted at the next run. */
  warnFrom: number;
  warnUntil: number;
  /** For the warning text, for example "September 2026". */
  warnMonthName: string;
  /** For the warning text, for example "1 December 2026". */
  nextRunDate: string;
}

/**
 * Monthly cleanup plan, or null if it should not run now. It runs once per
 * local month, on or after `runAtHour` of the 1st.
 *
 * With keepMonths = 3, the run on 1 November deletes August and earlier and
 * warns that September will be deleted on 1 December.
 */
export function retentionPlan(
  now: number,
  options: { timeZone: string; keepMonths: number; runAtHour: number; lastRunMonth: string | null },
): RetentionPlan | null {
  const local = localParts(now, options.timeZone);
  const runMonth = monthKey(local.year, local.month);
  if (runMonth === options.lastRunMonth) return null;
  if (local.day === 1 && local.hour < options.runAtHour) return null;

  // The current month and the (keepMonths - 1) before it are kept.
  const firstKept = local.month - (options.keepMonths - 1);
  const next = new Date(Date.UTC(local.year, local.month, 1));
  return {
    runMonth,
    deleteBefore: monthStart(local.year, firstKept, options.timeZone),
    warnFrom: monthStart(local.year, firstKept, options.timeZone),
    warnUntil: monthStart(local.year, firstKept + 1, options.timeZone),
    warnMonthName: monthName(local.year, firstKept),
    nextRunDate: `1 ${monthName(next.getUTCFullYear(), next.getUTCMonth() + 1)}`,
  };
}
