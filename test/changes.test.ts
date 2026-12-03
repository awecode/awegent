import { describe, expect, it } from "vitest";
import { type Choice, accountFor, changeKeyboard, choiceRows, cropProblem, openChoices, parseChangeData, trimFor } from "../src/changes.ts";
import { evidenceLines } from "../src/evidence.ts";

describe("proposed changes", () => {
  it("finds the account by Telegram id or username", () => {
    const staff = { "@gita_k": "g@x.com", "123": "b@x.com" };
    expect(accountFor(staff, { id: 5, username: "Gita_K" })).toBe("g@x.com");
    expect(accountFor(staff, { id: 123 })).toBe("b@x.com");
    expect(accountFor(staff, { id: 6, username: "someone" })).toBeNull();
  });
  it("reads the button data", () => {
    expect(parseChangeData("th:12:save")).toEqual({ changeId: 12, choice: "save" });
    expect(parseChangeData("vote:12:yes")).toBeNull();
  });
  it("shows a button per value until picked, and reads the taps back", () => {
    const choices: Choice[] = [{ field: "start", label: "Date", options: [{ value: "2026-10-14", sources: [] }, { value: "2026-10-15", sources: [] }] }];
    expect(choiceRows(7, choices)).toEqual([
      [
        { text: "Date: 2026-10-14", callback_data: "th:7:c0.0" },
        { text: "Date: 2026-10-15", callback_data: "th:7:c0.1" },
      ],
    ]);
    expect(changeKeyboard(7, choices).inline_keyboard).toHaveLength(2);
    const picked = [{ ...choices[0]!, picked: { value: "2026-10-14", by: "Bikram" } }];
    expect(choiceRows(7, picked)).toEqual([]);
    expect(openChoices({ choices: picked })).toEqual([]);
    expect(openChoices({})).toEqual([]);
    expect(evidenceLines({ sources: [], choices: picked }, 2)).toContain("Date 2026-10-14: picked by Bikram");
    expect(parseChangeData("th:7:c0.1")).toEqual({ changeId: 7, choice: "pick", field: 0, option: 1 });
    expect(parseChangeData("th:7:save")).toEqual({ changeId: 7, choice: "save" });
    expect(parseChangeData("th:7:c0")).toBeNull();
  });
});

describe("cropping", () => {
  it("turns a 0 to 1000 box into the fraction cut from each edge", () => {
    expect(trimFor({ top: 0, left: 0, bottom: 1000, right: 874 })).toEqual({ top: 0, left: 0, bottom: 0, right: 0.126 });
    expect(trimFor({ top: 1, left: 2, bottom: 999, right: 998 })).toBeNull(); // practically the whole photo
    expect(trimFor(null)).toBeNull();
  });

  it("refuses boxes outside the photo or too small", () => {
    expect(cropProblem({ top: 100, left: 50, bottom: 900, right: 950 })).toBeNull();
    expect(cropProblem({ top: -5, left: 0, bottom: 900, right: 900 })).toContain("between 0 and 1000");
    expect(cropProblem({ top: 500, left: 0, bottom: 550, right: 900 })).toContain("too small");
  });
});
