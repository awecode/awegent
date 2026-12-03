import { describe, expect, it } from "vitest";
import config from "../awegent.config.ts";

describe("config", () => {
  it("only lists group chat ids", () => {
    for (const chatId of Object.keys(config.groups)) expect(chatId).toMatch(/^-\d+$/);
  });
});
