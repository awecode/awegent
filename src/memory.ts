import { generateText, Output, type LanguageModel } from "ai";
import { z } from "zod";
import type { StoredMessage } from "./db.ts";
import { formatTime } from "./prompt.ts";

export const MEMORY_KINDS = ["fact", "decision", "preference", "todo"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export interface Memory {
  id: number;
  group_id: string;
  kind: MemoryKind;
  content: string;
  source: string;
  created_at: number;
  updated_at: number;
  /** When this content was embedded into Vectorize (null: not yet). */
  embedded_at: number | null;
}

// ---------- Storage ----------

/** Most recently updated memories first. */
export async function listMemories(db: D1Database, groupId: string, limit: number): Promise<Memory[]> {
  const { results } = await db
    .prepare("SELECT * FROM memories WHERE group_id = ?1 ORDER BY updated_at DESC, id DESC LIMIT ?2")
    .bind(groupId, limit)
    .all<Memory>();
  return results;
}

/** Most recently updated memories of one kind, for example open to-dos. */
export async function listMemoriesOfKind(db: D1Database, groupId: string, kind: MemoryKind, limit: number): Promise<Memory[]> {
  const { results } = await db
    .prepare("SELECT * FROM memories WHERE group_id = ?1 AND kind = ?2 ORDER BY updated_at DESC, id DESC LIMIT ?3")
    .bind(groupId, kind, limit)
    .all<Memory>();
  return results;
}

export async function getMemoriesByIds(db: D1Database, groupId: string, ids: number[]): Promise<Memory[]> {
  if (ids.length === 0) return [];
  const placeholders = ids.map((_, i) => `?${i + 2}`).join(", ");
  const { results } = await db
    .prepare(`SELECT * FROM memories WHERE group_id = ?1 AND id IN (${placeholders})`)
    .bind(groupId, ...ids)
    .all<Memory>();
  return results;
}

export async function addMemory(
  db: D1Database,
  memory: { groupId: string; kind: MemoryKind; content: string; source: "extraction" | "tool" },
): Promise<number> {
  const now = Date.now();
  const row = await db
    .prepare(
      `INSERT INTO memories (group_id, kind, content, source, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?5) RETURNING id`,
    )
    .bind(memory.groupId, memory.kind, memory.content, memory.source, now)
    .first<{ id: number }>();
  return row!.id;
}

/** Deletes memories of this group only. Returns the ids that were deleted. */
export async function forgetMemories(db: D1Database, groupId: string, ids: number[]): Promise<number[]> {
  if (ids.length === 0) return [];
  const placeholders = ids.map((_, i) => `?${i + 2}`).join(", ");
  const { results } = await db
    .prepare(`DELETE FROM memories WHERE group_id = ?1 AND id IN (${placeholders}) RETURNING id`)
    .bind(groupId, ...ids)
    .all<{ id: number }>();
  return results.map((row) => row.id);
}

// ---------- Prompt formatting ----------

/** One line per memory, for example "#12 [decision] Launch moved to March." */
export function formatMemories(memories: Memory[]): string {
  return memories.map((m) => `#${m.id} [${m.kind}] ${m.content}`).join("\n");
}

// ---------- Extraction ----------

const extractionSchema = z.object({
  add: z
    .array(z.object({ kind: z.enum(MEMORY_KINDS), content: z.string() }))
    .describe("New things worth remembering."),
  update: z
    .array(z.object({ id: z.number().int(), kind: z.enum(MEMORY_KINDS), content: z.string() }))
    .describe("Existing memories whose content changed. Use the existing id."),
  remove: z
    .array(z.object({ id: z.number().int() }))
    .describe("Existing memories that are now wrong or done (for example a finished to-do)."),
});

export type MemoryChanges = z.infer<typeof extractionSchema>;

export function extractionInstructions(options: { botName: string; timeZone: string; now: number }): string {
  return [
    `You maintain the long-term memory of ${options.botName}, an assistant in a group chat.`,
    `Current time: ${formatTime(options.now, options.timeZone)} (${options.timeZone}).`,
    "You get the existing memories and new chat messages. Return only changes.",
    "Remember things useful weeks later: facts about the group, its people and work; decisions; preferences; to-dos with owners and dates.",
    "Skip small talk, greetings, jokes, and anything only relevant right now.",
    "Write each memory as one standalone sentence that names the people involved. Turn relative dates (\"tomorrow\", \"next week\") into absolute dates using the message time.",
    "Prefer updating an existing memory over adding a near-duplicate. Remove memories the new messages show are wrong or finished.",
    `Do not store requests to remember or forget something, or what ${options.botName} said about its own memory: those are handled separately.`,
    "If nothing is worth remembering, return empty lists.",
  ].join("\n");
}

export function extractionPrompt(memories: Memory[], messages: StoredMessage[], timeZone: string): string {
  const lines = messages.map((m) => `[${formatTime(m.sent_at, timeZone)}] ${m.sender_name}: ${m.text}`);
  return [
    "Existing memories:",
    memories.length > 0 ? formatMemories(memories) : "(none)",
    "",
    "New messages:",
    ...lines,
  ].join("\n");
}

/** Drops changes that point at memories the model was not shown (or that do not exist). */
export function validChanges(changes: MemoryChanges, knownIds: ReadonlySet<number>): MemoryChanges {
  const clean = (s: string) => s.trim();
  return {
    add: changes.add.filter((a) => clean(a.content) !== "").map((a) => ({ ...a, content: clean(a.content) })),
    update: changes.update
      .filter((u) => knownIds.has(u.id) && clean(u.content) !== "")
      .map((u) => ({ ...u, content: clean(u.content) })),
    remove: changes.remove.filter((r) => knownIds.has(r.id)),
  };
}

export async function proposeMemoryChanges(
  model: LanguageModel,
  input: { botName: string; timeZone: string; memories: Memory[]; messages: StoredMessage[] },
): Promise<MemoryChanges> {
  const { output } = await generateText({
    model,
    instructions: extractionInstructions({ botName: input.botName, timeZone: input.timeZone, now: Date.now() }),
    prompt: extractionPrompt(input.memories, input.messages, input.timeZone),
    output: Output.object({ schema: extractionSchema }),
  });
  return validChanges(output, new Set(input.memories.map((m) => m.id)));
}

/** Applies changes and moves the group's cursor in one D1 batch, so a crash cannot apply them twice. */
export async function applyMemoryChanges(
  db: D1Database,
  groupId: string,
  changes: MemoryChanges,
  cursor: number,
): Promise<void> {
  const now = Date.now();
  const statements = [
    ...changes.add.map((a) =>
      db
        .prepare(
          `INSERT INTO memories (group_id, kind, content, source, created_at, updated_at)
           VALUES (?1, ?2, ?3, 'extraction', ?4, ?4)`,
        )
        .bind(groupId, a.kind, a.content, now),
    ),
    ...changes.update.map((u) =>
      db
        .prepare("UPDATE memories SET kind = ?1, content = ?2, updated_at = ?3 WHERE group_id = ?4 AND id = ?5")
        .bind(u.kind, u.content, now, groupId, u.id),
    ),
    ...changes.remove.map((r) => db.prepare("DELETE FROM memories WHERE group_id = ?1 AND id = ?2").bind(groupId, r.id)),
    db.prepare("UPDATE groups SET memory_cursor = ?1 WHERE id = ?2").bind(cursor, groupId),
  ];
  await db.batch(statements);
}
