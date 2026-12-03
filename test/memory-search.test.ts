import { describe, expect, it } from "vitest";
import type { Memory } from "../src/memory.ts";
import { chatQuery, embeddingText, mergeMemories, vectorId } from "../src/memory-search.ts";

const memory = (id: number, updated_at: number): Memory => ({
  id,
  group_id: "telegram:-100",
  kind: "fact",
  content: `memory ${id}`,
  source: "extraction",
  created_at: 0,
  updated_at,
  embedded_at: null,
});

describe("mergeMemories", () => {
  it("removes duplicates and orders by newest update", () => {
    const merged = mergeMemories([memory(1, 10), memory(2, 30)], [memory(2, 30), memory(3, 20)]);
    expect(merged.map((m) => m.id)).toEqual([2, 3, 1]);
  });
});

describe("chatQuery", () => {
  it("uses the last messages with sender names", () => {
    const messages = ["a", "b", "c"].map((text, i) => ({ sender_name: `P${i}`, text }));
    expect(chatQuery(messages, 2)).toBe("P1: b\nP2: c");
  });
});

describe("vector ids and text", () => {
  it("prefixes ids and includes the kind in the embedded text", () => {
    expect(vectorId(42)).toBe("memory:42");
    expect(embeddingText({ kind: "decision", content: "Launch on 1 March." })).toBe("decision: Launch on 1 March.");
  });
});
