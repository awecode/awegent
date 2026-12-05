import { createVertex } from "@ai-sdk/google-vertex/edge";
import { createAI } from "agents/models/ai-sdk";
import { type ModelMessage, type ToolSet, generateText, isStepCount, tool, wrapLanguageModel } from "ai";
import { z } from "zod";
import { config } from "./active-config.ts";

export interface LlmTarget {
  model: string;
  location: string;
}

/**
 * Gemini on Vertex AI, sent through AI Gateway via the AI binding.
 *
 * The Vertex provider only builds the request. The `ai()` wrapper swaps its
 * fetch for one that sends the request to the gateway's google-vertex-ai
 * endpoint, and the gateway signs it with the service account key stored on
 * the gateway (BYOK). The placeholder apiKey stops the provider from trying to
 * create a Google token itself.
 */
export function vertexModel(
  env: Env,
  target: LlmTarget,
  limits: { requestTimeoutMs: number; maxAttempts: 1 | 2 | 3 | 4 | 5 } = { requestTimeoutMs: gatewayOptions().requestTimeoutMs, maxAttempts: gatewayOptions().retries.maxAttempts },
) {
  return gateway(env)(vertexProvider(env, target.location)(target.model), {
    ...gatewayOptions(),
    requestTimeoutMs: limits.requestTimeoutMs,
    retries: { ...gatewayOptions().retries, maxAttempts: limits.maxAttempts },
  });
}

/** The Vertex provider, also for its built-in tools (Google Search, URL context). */
export function vertexProvider(env: Env, location: string) {
  const host = location === "global" ? "aiplatform.googleapis.com" : `${location}-aiplatform.googleapis.com`;
  return createVertex({
    apiKey: "set-on-ai-gateway",
    baseURL: `https://${host}/v1/projects/${env.NUXT_AI_VERTEX_PROJECT_ID}/locations/${location}/publishers/google`,
    headers: { "x-goog-user-project": env.NUXT_AI_VERTEX_PROJECT_ID },
  });
}

// Vertex calls occasionally take 45 to 60 s instead of the usual 2 to 7 s. The gateway
// cancels a slow call and retries it, so one slow call does not hold up a reply.
function gatewayOptions() {
  return {
    requestTimeoutMs: config.replies.callTimeoutSeconds * 1000,
    retries: { maxAttempts: config.replies.callAttempts, retryDelayMs: 500, backoff: "constant" },
  } as const;
}

function gateway(env: Env) {
  return createAI({ binding: env.AI, gateway: env.NUXT_AI_GATEWAY_ID });
}

/**
 * The model for an id from the NUXT_AI_*_MODEL vars:
 * - "gemini-3.8-flash": Gemini on Vertex (see vertexModel).
 * - "<provider>/<model>", for example "anthropic/claude-sonnet-5-5" or "openai/gpt-5.5":
 *   AI Gateway's model catalog. The gateway pays the provider with Unified Billing credits,
 *   or with the provider key stored on the gateway (BYOK), so no key lives in the Worker.
 * - "@cf/...": a Workers AI model.
 */
export function languageModel(env: Env, modelId: string, location = env.NUXT_AI_VERTEX_LOCATION) {
  return modelId.includes("/")
    ? gateway(env)(modelId as `${string}/${string}`, gatewayOptions())
    : vertexModel(env, { model: modelId, location });
}

type Model = Parameters<typeof wrapLanguageModel>[0]["model"];

/**
 * The model, with each call redone on the fallback model when the model is out of capacity or
 * too slow (see isOverloaded). Per call, so a reply that already ran tools carries on from where
 * it was instead of failing or starting over.
 */
export function withFallback(model: Model, fallbackModel: Model | null, onFallback: (error: unknown) => void) {
  if (!fallbackModel) return model;
  const fallback = wrapLanguageModel({ model: fallbackModel, middleware: [] });
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: "v4",
      wrapGenerate: async ({ doGenerate, params }) => {
        try {
          return await doGenerate();
        } catch (error) {
          if (!isOverloaded(error)) throw error;
          onFallback(error);
          return fallback.doGenerate(params);
        }
      },
    },
  });
}

/**
 * True when the model is out of capacity: Vertex answers 429 ("Resource exhausted") when its
 * shared capacity for a model is used up, and 503 when overloaded. AI Gateway answers 504
 * ("Provider request timeout") when every try took too long. The error may be wrapped in the
 * AI SDK's RetryError.
 */
export function isOverloaded(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e && depth < 4; depth++) {
    const { statusCode, message, lastError, cause } = e as { statusCode?: number; message?: string; lastError?: unknown; cause?: unknown };
    if ([429, 503, 504].includes(statusCode ?? 0) || /resource exhausted|overloaded|provider request timeout/i.test(message ?? "")) return true;
    e = lastError ?? cause;
  }
  return false;
}

/** Provider options that set Gemini's thinking level ("vertex" for the Vertex provider, "google" as fallback). Other models ignore them. */
export function thinkingOptions(level: "low" | "medium" | "high") {
  const thinkingConfig = { thinkingLevel: level };
  return { vertex: { thinkingConfig }, google: { thinkingConfig } };
}

/** Told to the model when a reply used up its steps without an answer. */
export const OUT_OF_STEPS_NOTE =
  "(No more tool calls are possible. Answer now from what the tools returned above. If that is not enough, say what you found and what is missing, and ask one short question that would let you finish.)";

/**
 * One more call, with tools off, for a reply that used up its steps without text: the model answers
 * from the tool results it already has (`soFar`, the first run's response messages) instead of the
 * reply failing. The tools stay defined but inactive, so the earlier tool calls stay valid; a second
 * step lets the model answer if it still calls a tool, which only marks that call invalid.
 */
export function answerWithoutTools(
  run: Pick<Parameters<typeof generateText>[0], "model" | "instructions" | "providerOptions"> & {
    messages: ModelMessage[];
    tools: ToolSet;
    timeoutMs: number;
  },
  soFar: ModelMessage[],
) {
  return generateText({
    model: run.model,
    instructions: run.instructions,
    messages: [...run.messages, ...soFar, { role: "user", content: OUT_OF_STEPS_NOTE }],
    tools: run.tools,
    activeTools: [],
    providerOptions: run.providerOptions,
    maxRetries: 0,
    timeout: { totalMs: run.timeoutMs },
    stopWhen: isStepCount(2),
  });
}

/**
 * Milestone 0 check: one plain call and one call that must use a tool.
 * Returns what happened instead of throwing, so it can be read in a browser.
 */
export async function checkLlm(env: Env, target: LlmTarget) {
  const model = languageModel(env, target.model, target.location);
  const report: Record<string, unknown> = { target, gateway: env.NUXT_AI_GATEWAY_ID, project: env.NUXT_AI_VERTEX_PROJECT_ID };

  try {
    const started = Date.now();
    const plain = await generateText({ model, prompt: "Reply with exactly: pong" });
    report.plain = { ok: true, text: plain.text, ms: Date.now() - started, usage: plain.usage };
  } catch (error) {
    report.plain = { ok: false, error: describeError(error) };
  }

  try {
    const started = Date.now();
    let toolInput: unknown;
    const withTool = await generateText({
      model,
      prompt: "What is 1234 multiplied by 5678? Use the multiply tool, then state the result.",
      tools: {
        multiply: tool({
          description: "Multiply two integers.",
          inputSchema: z.object({ a: z.number(), b: z.number() }),
          execute: async ({ a, b }) => {
            toolInput = { a, b };
            return a * b;
          },
        }),
      },
      stopWhen: isStepCount(3),
    });
    report.tools = {
      ok: toolInput !== undefined,
      toolInput,
      text: withTool.text,
      steps: withTool.steps.length,
      ms: Date.now() - started,
    };
  } catch (error) {
    report.tools = { ok: false, error: describeError(error) };
  }

  return report;
}

/** The parts of an error worth logging: Workers logs show only the stack of an Error object. */
export function describeError(error: unknown) {
  if (error instanceof Error) {
    const extra = error as Error & { statusCode?: number; responseBody?: string; url?: string };
    return { name: error.name, message: error.message, status: extra.statusCode, body: extra.responseBody, url: extra.url };
  }
  return { message: String(error) };
}
