import { describe, expect, it } from "vitest";
import { localParts, monthStart, retentionPlan } from "../src/time.ts";

const KTM = "Asia/Kathmandu"; // UTC+5:45, no daylight saving
const opts = { timeZone: KTM, keepMonths: 3, runAtHour: 9, lastRunMonth: null };

describe("monthStart", () => {
  it("is local midnight on the 1st", () => {
    // 1 Sep 2026 00:00 in Kathmandu is 31 Aug 18:15 UTC.
    expect(new Date(monthStart(2026, 9, KTM)).toISOString()).toBe("2026-08-31T18:15:00.000Z");
  });
  it("handles month overflow and daylight saving zones", () => {
    expect(monthStart(2026, 13, KTM)).toBe(monthStart(2027, 1, KTM));
    expect(monthStart(2026, 0, KTM)).toBe(monthStart(2025, 12, KTM));
    // New York is UTC-4 on 1 Apr (daylight saving) and UTC-5 on 1 Jan.
    expect(new Date(monthStart(2026, 4, "America/New_York")).toISOString()).toBe("2026-04-01T04:00:00.000Z");
    expect(new Date(monthStart(2026, 1, "America/New_York")).toISOString()).toBe("2026-01-01T05:00:00.000Z");
  });
});

describe("retentionPlan", () => {
  // 1 Nov 2026 10:00 Kathmandu = 04:15 UTC.
  const nov1At10 = Date.UTC(2026, 10, 1, 4, 15);

  it("on 1 November deletes August and earlier and warns about September", () => {
    const plan = retentionPlan(nov1At10, opts)!;
    expect(plan.runMonth).toBe("2026-11");
    expect(plan.deleteBefore).toBe(monthStart(2026, 9, KTM));
    expect(plan.warnFrom).toBe(monthStart(2026, 9, KTM));
    expect(plan.warnUntil).toBe(monthStart(2026, 10, KTM));
    expect(plan.warnMonthName).toBe("September 2026");
    expect(plan.nextRunDate).toBe("1 December 2026");
  });

  it("waits until the configured hour on the 1st", () => {
    const nov1At8 = Date.UTC(2026, 10, 1, 2, 15);
    expect(localParts(nov1At8, KTM).hour).toBe(8);
    expect(retentionPlan(nov1At8, opts)).toBeNull();
  });

  it("runs once per month, and catches up later in the month if missed", () => {
    expect(retentionPlan(nov1At10, { ...opts, lastRunMonth: "2026-11" })).toBeNull();
    const nov5 = Date.UTC(2026, 10, 5, 0, 0);
    expect(retentionPlan(nov5, { ...opts, lastRunMonth: "2026-10" })?.runMonth).toBe("2026-11");
  });

  it("crosses year boundaries", () => {
    // 1 Feb 2027 10:00 Kathmandu: keep Dec, Jan, Feb; warn about December 2026.
    const plan = retentionPlan(Date.UTC(2027, 1, 1, 4, 15), opts)!;
    expect(plan.warnMonthName).toBe("December 2026");
    expect(plan.deleteBefore).toBe(monthStart(2026, 12, KTM));
    expect(plan.nextRunDate).toBe("1 March 2027");
  });
});
