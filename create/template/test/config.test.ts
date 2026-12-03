import { describe, expect, it } from "vitest";
import config from "../awegent.config.ts";

describe("config", () => {
  it("only lists group chat ids, each in one company", () => {
    const chatIds = Object.values(config.companies).flatMap((company) => Object.keys(company.groups));
    for (const chatId of chatIds) expect(chatId).toMatch(/^-\d+$/);
    expect(new Set(chatIds).size).toBe(chatIds.length);
  });
});
