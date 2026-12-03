import { describe, expect, it } from "vitest";
import { assistantForChat } from "../src/assistants.ts";
import config from "./fixtures/config.ts";

describe("assistantForChat", () => {
  it("finds the assistant of a listed group", () => {
    expect(assistantForChat(-1001)).toBe(config.assistants.cofounders);
    expect(assistantForChat("-1001")).toBe(config.assistants.cofounders);
  });

  it("refuses groups that are not listed", () => {
    expect(assistantForChat(-1)).toBeNull();
    expect(assistantForChat("constructor")).toBeNull();
    expect(assistantForChat("toString")).toBeNull();
  });
});
