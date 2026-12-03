import { describe, expect, it } from "vitest";
import type { StoredMessage } from "../src/db.ts";
import { extractionPrompt, formatMemories, validChanges, type Memory } from "../src/memory.ts";

const memory = (id: number, content: string): Memory => ({
  id,
  group_id: "telegram:-100",
  kind: "fact",
  content,
  source: "extraction",
  created_at: 0,
  updated_at: 0,
  embedded_at: null,
});

describe("formatMemories", () => {
  it("prints one line per memory with id and kind", () => {
    expect(formatMemories([memory(3, "Asha leads sales."), { ...memory(7, "Launch is 1 March."), kind: "decision" }])).toBe(
      "#3 [fact] Asha leads sales.\n#7 [decision] Launch is 1 March.",
    );
  });
});

describe("validChanges", () => {
  it("drops updates and removals for ids the model was not shown, and blank content", () => {
    const result = validChanges(
      {
        add: [{ kind: "todo", content: "  Ravi sends the deck by 10 Nov.  " }, { kind: "fact", content: "   " }],
        update: [
          { id: 1, kind: "fact", content: "Asha leads sales and marketing." },
          { id: 99, kind: "fact", content: "invented id" },
        ],
        remove: [{ id: 2 }, { id: 42 }],
      },
      new Set([1, 2]),
    );
    expect(result).toEqual({
      add: [{ kind: "todo", content: "Ravi sends the deck by 10 Nov." }],
      update: [{ id: 1, kind: "fact", content: "Asha leads sales and marketing." }],
      remove: [{ id: 2 }],
    });
  });
});

describe("extractionPrompt", () => {
  it("shows existing memories and timestamped messages", () => {
    const message: StoredMessage = {
      id: 1,
      group_id: "telegram:-100",
      platform_message_id: "1",
      sender_id: "1",
      sender_name: "Asha",
      is_bot: 0,
      text: "Let's launch on 1 March",
      reply_to_platform_message_id: null,
      sent_at: Date.UTC(2026, 10, 6, 12, 0),
    };
    expect(extractionPrompt([], [message], "UTC")).toBe(
      "Existing memories:\n(none)\n\nNew messages:\n[2026-11-06 12:00] Asha: Let's launch on 1 March",
    );
  });
});
