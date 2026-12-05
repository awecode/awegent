import { APICallError, RetryError, generateText, isStepCount, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { OUT_OF_STEPS_NOTE, answerWithoutTools, isOverloaded, withFallback } from "../src/llm";

const callError = (statusCode: number, message: string) =>
  new APICallError({ message, url: "https://x", requestBodyValues: {}, statusCode, isRetryable: true });

describe("isOverloaded", () => {
  it("spots Vertex out of capacity, also inside a RetryError", () => {
    expect(isOverloaded(callError(429, "Resource exhausted. Please try again later."))).toBe(true);
    expect(isOverloaded(new RetryError({ message: "failed", reason: "maxRetriesExceeded", errors: [callError(429, "x")] }))).toBe(true);
    expect(isOverloaded(new Error("Resource exhausted. Please try again later."))).toBe(true);
    expect(isOverloaded(callError(504, "Provider request timeout"))).toBe(true);
  });

  it("ignores other failures", () => {
    expect(isOverloaded(callError(400, "Invalid argument"))).toBe(false);
    expect(isOverloaded(new Error("timeout"))).toBe(false);
    expect(isOverloaded(null)).toBe(false);
  });
});

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
const answer = (text: string) => ({
  content: [{ type: "text" as const, text }],
  finishReason: { unified: "stop" as const, raw: "stop" },
  usage,
  warnings: [],
});

describe("withFallback", () => {
  it("redoes only the failed step on the fallback model, so tools that already ran are not repeated", async () => {
    let step = 0;
    const main = new MockLanguageModelV4({
      doGenerate: async () => {
        step += 1;
        if (step === 1) {
          return {
            content: [{ type: "tool-call", toolCallId: "1", toolName: "count", input: "{}" }],
            finishReason: { unified: "tool-calls", raw: "tool-calls" },
            usage,
            warnings: [],
          };
        }
        throw callError(504, "Provider request timeout");
      },
    });
    const fallback = new MockLanguageModelV4({ doGenerate: answer("from fallback") });
    let toolRuns = 0;
    const fellBack: unknown[] = [];

    const result = await generateText({
      model: withFallback(main, fallback, (error) => fellBack.push(error)),
      prompt: "count",
      tools: { count: tool({ inputSchema: z.object({}), execute: async () => ++toolRuns }) },
      stopWhen: isStepCount(5),
      maxRetries: 0,
    });

    expect(result.text).toBe("from fallback");
    expect(toolRuns).toBe(1);
    expect(fellBack).toHaveLength(1);
    expect(fallback.doGenerateCalls).toHaveLength(1);
  });

  it("does not hide other errors", async () => {
    const main = new MockLanguageModelV4({ doGenerate: async () => { throw callError(400, "Invalid argument"); } });
    const fallback = new MockLanguageModelV4({ doGenerate: answer("unused") });
    await expect(generateText({ model: withFallback(main, fallback, () => {}), prompt: "x", maxRetries: 0 })).rejects.toThrow("Invalid argument");
    expect(fallback.doGenerateCalls).toHaveLength(0);
  });
});

describe("answerWithoutTools", () => {
  const toolCall = (id: string) => ({
    content: [{ type: "tool-call" as const, toolCallId: id, toolName: "lookup", input: "{}" }],
    finishReason: { unified: "tool-calls" as const, raw: "tool-calls" },
    usage,
    warnings: [],
  });

  it("answers from the tool results a reply already has, with tools off", async () => {
    let calls = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => (++calls <= 2 ? toolCall(String(calls)) : answer("1 used, 39 unused")),
    });
    const tools = { lookup: tool({ inputSchema: z.object({}), execute: async () => ({ used: 1, unused: 39 }) }) };
    const messages = [{ role: "user" as const, content: "How many of these tickets are used?" }];

    const first = await generateText({ model, messages, tools, stopWhen: isStepCount(2), maxRetries: 0 });
    expect(first.text).toBe("");

    const final = await answerWithoutTools({ model, messages, tools, timeoutMs: 10_000 }, first.response.messages);
    expect(final.text).toBe("1 used, 39 unused");
    const last = model.doGenerateCalls.at(-1)!;
    expect(last.tools ?? []).toHaveLength(0);
    const prompt = JSON.stringify(last.prompt);
    expect(prompt).toContain("unused");
    expect(prompt).toContain(OUT_OF_STEPS_NOTE.slice(1, 40));
  });

  it("still answers when the model calls a tool anyway", async () => {
    let calls = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => (++calls === 1 ? toolCall("x") : answer("Which event are these tickets for?")),
    });
    const tools = { lookup: tool({ inputSchema: z.object({}), execute: async () => 1 }) };

    const final = await answerWithoutTools({ model, messages: [{ role: "user", content: "x" }], tools, timeoutMs: 10_000 }, []);
    expect(final.text).toBe("Which event are these tickets for?");
  });
});
