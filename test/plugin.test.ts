import { describe, expect, it } from "vitest";
import type { ChangeKind } from "../src/changes.ts";
import { changeKindsOf, definePlugin } from "../src/plugin.ts";
import { buildInstructions } from "../src/prompt.ts";
import config, { acme } from "./fixtures/config.ts";

const kind = {} as ChangeKind;

describe("plugins", () => {
  it("collects change kinds and refuses a key used twice", () => {
    const a = definePlugin({ name: "a", changeKinds: { book: kind } });
    const b = definePlugin({ name: "b", changeKinds: { event: kind } });
    expect(Object.keys(changeKindsOf([a, b, definePlugin({ name: "c" })]))).toEqual(["book", "event"]);
    expect(() => changeKindsOf([a, definePlugin({ name: "d", changeKinds: { book: kind } })])).toThrow('"book" is defined by two plugins');
  });

  it("puts plugin lines and the web picture rule in the system prompt", () => {
    const context = { groupTitle: "Ops", botUsername: "bot", now: 0, memories: "", tasks: "" };
    const text = buildInstructions(config, acme, acme.assistants.operations, { ...context, pluginPrompt: ["PLUGIN LINE"], webImages: true });
    expect(text).toContain("PLUGIN LINE");
    expect(text).toContain("fetch_web_image");
    const plain = buildInstructions(config, acme, acme.assistants.cofounders, context);
    expect(plain).not.toContain("fetch_web_image");
  });
});
