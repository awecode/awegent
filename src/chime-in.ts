// Decides how the bot reacts to messages that do not @mention it. The model is
// NUXT_AI_CHIME_IN_MODEL: a Workers AI Clef id ("@cf/cloudflare/clef-flash"), Cloudflare's
// decision model, or any other model id that languageModel in llm.ts accepts (Gemini by default).
//
// Compared 2026-11-07 on 13 sample conversations, some in a language written in Latin letters:
// gemini-3.5-flash-lite 12/13 at about 1.5 s; clef-flash 11/13 (varied between runs) at about
// 0.3 s, and it ignored a sales question in that language. So Gemini is the default.
import { generateText, Output } from "ai";
import { z } from "zod";
import type { StoredMessage } from "./db.ts";
import { languageModel } from "./llm.ts";
import { formatTime } from "./prompt.ts";

export type ChimeInAction = "answer" | "proactive" | "quiet";

export interface ChimeInDecision {
  action: ChimeInAction;
  /** Clef's confidence in the chosen action, 0 to 1. */
  confidence: number;
}

/** The options Clef chooses between, with the rules for each. */
export const ACTION_CRITERIA: Record<ChimeInAction, string> = {
  answer:
    "The latest messages ask a question or make a request that is not clearly meant only for one specific person: " +
    "a question to the group or to nobody in particular, a request for data, numbers, a lookup, a reminder, or a summary, in any language. " +
    "A bare topic with no verb (\"sales forecast\", \"Q3 sales report\", \"today's orders\") is such a request. " +
    "Also an instruction about the assistant's own work, even without its name: stopping, pausing, resuming, or changing a report or scheduled task it posts.",
  proactive:
    "Nobody asked, but the assistant has something clearly useful to add: a remembered decision or fact that contradicts or " +
    "completes what was just said, or a concrete next step it can do, such as offering a reminder for a deadline that was just agreed.",
  quiet:
    "The members are talking among themselves (discussion, opinions, banter, coordination between them), or the question is " +
    "clearly directed at another person by name. Also choose this when unsure between proactive and quiet.",
};

export type ChimeInCompany = { name: string; description: string; languageNote: string };

/** The situation Clef reads: who the assistant is, what it remembers, and the recent chat. */
export function chimeInState(botName: string, company: ChimeInCompany, memories: string, recent: StoredMessage[], timeZone: string) {
  return {
    assistant: `${botName}, the assistant in a group chat at ${company.name}, ${company.description}. It can look up the company database, its memory of the group, the group's files, and scheduled tasks.`,
    ...(company.languageNote ? { language_note: `${company.languageNote} Judge the meaning, not the language.` } : {}),
    memories: memories || "(none)",
    recent_chat_newest_last: recent.map(
      (m) => `[${formatTime(m.sent_at, timeZone)}] ${m.is_bot ? botName : m.sender_name}: ${m.text}`,
    ),
  };
}

interface ClefChoiceAnswer {
  type: "choice";
  choice: string;
  confidence: number;
  probabilities: Record<string, number>;
}

type ChimeInInput = { botName: string; company: ChimeInCompany; timeZone: string; memories: string; recent: StoredMessage[] };

/** `modelId` is a Workers AI Clef id ("@cf/cloudflare/clef-flash") or any id languageModel accepts ("gemini-3.5-flash-lite", "anthropic/claude-haiku-5-5"). */
export function decideChimeIn(env: Env, modelId: string, input: ChimeInInput): Promise<ChimeInDecision> {
  return modelId.startsWith("@cf/") ? decideWithClef(env.AI, modelId, input) : decideWithModel(env, modelId, input);
}

export function chimeInQuestion(botName: string): string {
  return `How should ${botName} react to the latest messages? Nobody @mentioned it.`;
}

async function decideWithModel(env: Env, modelId: string, input: ChimeInInput): Promise<ChimeInDecision> {
  const { output } = await generateText({
    model: languageModel(env, modelId),
    instructions: [
      chimeInQuestion(input.botName),
      "Pick one action:",
      ...Object.entries(ACTION_CRITERIA).map(([action, rule]) => `- ${action}: ${rule}`),
    ].join("\n"),
    prompt: JSON.stringify(chimeInState(input.botName, input.company, input.memories, input.recent, input.timeZone)),
    output: Output.object({ schema: z.object({ action: z.enum(["answer", "proactive", "quiet"]) }) }),
  });
  return { action: output.action, confidence: 1 };
}

async function decideWithClef(ai: Ai, modelId: string, input: ChimeInInput): Promise<ChimeInDecision> {
  const body = {
    // Clef wants its short name ("clef-flash") in the body as well.
    model: modelId.split("/").pop(),
    state: chimeInState(input.botName, input.company, input.memories, input.recent, input.timeZone),
    questions: {
      action: {
        type: "choice",
        instructions: chimeInQuestion(input.botName),
        criteria: ACTION_CRITERIA,
      },
    },
  };
  // Clef is newer than the generated Workers AI types, so the call is typed by hand.
  const clef = ai as unknown as { run(model: string, body: unknown): Promise<{ answers: { action: ClefChoiceAnswer } }> };
  const { answers } = await clef.run(modelId, body);
  const action = answers.action.choice as ChimeInAction;
  if (!(action in ACTION_CRITERIA)) throw new Error(`Unexpected Clef choice: ${answers.action.choice}`);
  return { action, confidence: answers.action.confidence };
}
