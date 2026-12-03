import { describe, expect, it } from "vitest";
import { ACTION_CRITERIA, chimeInState } from "../src/chime-in.ts";
import { SKIP_REPLY, buildInstructions } from "../src/prompt.ts";
import config, { acme } from "./fixtures/config.ts";

describe("chimeInState", () => {
  const company = { name: "Acme", description: "a bakery", languageNote: "" };
  it("lists recent chat with the bot's own messages under its name", () => {
    const state = chimeInState("Acme OS", company, "", [
      { id: 1, group_id: "g", platform_message_id: "1", sender_id: "1", sender_name: "Asha", is_bot: 0, text: "hi", reply_to_platform_message_id: null, sent_at: Date.UTC(2026, 10, 7, 6, 15) },
      { id: 2, group_id: "g", platform_message_id: "2", sender_id: "9", sender_name: "x", is_bot: 1, text: "hello", reply_to_platform_message_id: null, sent_at: Date.UTC(2026, 10, 7, 6, 16) },
    ], "Asia/Kathmandu");
    expect(state.memories).toBe("(none)");
    expect(state.recent_chat_newest_last).toEqual(["[2026-11-07 12:00] Asha: hi", "[2026-11-07 12:01] Acme OS: hello"]);
  });
  it("names the company and adds the language note only when there is one", () => {
    expect(chimeInState("Acme OS", company, "", [], "UTC")).not.toHaveProperty("language_note");
    const state = chimeInState("Acme OS", { ...company, languageNote: "Messages may be in French." }, "", [], "UTC");
    expect(state.assistant).toContain("at Acme, a bakery.");
    expect(state.language_note).toBe("Messages may be in French. Judge the meaning, not the language.");
  });
  it("offers exactly three actions", () => {
    expect(Object.keys(ACTION_CRITERIA).sort()).toEqual(["answer", "proactive", "quiet"]);
  });
});

describe("proactive replies", () => {
  it("tell the model to reply SKIP when there is nothing useful", () => {
    const text = buildInstructions(config, acme, acme.assistants.cofounders, {
      groupTitle: "Founders",
      botUsername: "bot",
      now: 0,
      memories: "",
      tasks: "",
      unaddressed: { action: "proactive" },
    });
    expect(text).toContain(`reply with exactly ${SKIP_REPLY}`);
  });
});

describe("always mode", () => {
  it("tells the model it answers every message, skipping only acknowledgements", () => {
    const text = buildInstructions(config, acme, acme.assistants.cofounders, {
      groupTitle: "Shop",
      botUsername: "bot",
      now: 0,
      memories: "",
      tasks: "",
      unaddressed: { action: "always" },
    });
    expect(text).toContain("in this group you answer every message");
    expect(text).toContain(`reply with exactly ${SKIP_REPLY}`);
    expect(text).not.toContain("Nobody asked you");
  });
});

describe("tools in the prompt", () => {
  const context = { groupTitle: "g", botUsername: "bot", now: 0, memories: "", tasks: "" };

  it("describes only the tools the assistant has", () => {
    const all = buildInstructions(config, acme, acme.assistants.cofounders, context);
    expect(all).toContain("your memory below, the company database, and the group's files.");
    expect(all).toContain("query_database");
    expect(all).toContain("create_task");

    const bare = buildInstructions(config, acme, { ...acme.assistants.cofounders, tools: [], knowledge: "" }, context);
    expect(bare).toContain("check what you have: your memory below.");
    for (const name of ["query_database", "create_task", "send_chart", "list_files"]) expect(bare).not.toContain(name);
  });
});
