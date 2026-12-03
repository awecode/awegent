// Memory search by meaning. D1 holds the memories (source of truth); Vectorize holds one
// vector per memory, in a namespace per group, so groups never search each other's memories.
import { getMemoriesByIds, listMemories, listMemoriesOfKind, type Memory } from "./memory.ts";

/** Multilingual (one index for every language the group writes in), 1024 dimensions, matching the Vectorize index. */
const EMBEDDING_MODEL = "@cf/baai/bge-m3";
/** Texts per embedding call. */
const EMBED_BATCH = 50;
/** Characters of chat used as the search query. */
const MAX_QUERY_CHARS = 2000;

export function vectorId(memoryId: number): string {
  return `memory:${memoryId}`;
}

function memoryIdFromVector(id: string): number | null {
  const match = /^memory:(\d+)$/.exec(id);
  return match ? Number(match[1]) : null;
}

/** The text that gets embedded for a memory. */
export function embeddingText(memory: Pick<Memory, "kind" | "content">): string {
  return `${memory.kind}: ${memory.content}`;
}

export async function embed(ai: Ai, texts: string[]): Promise<number[][]> {
  const output = (await ai.run(EMBEDDING_MODEL, { text: texts, truncate_inputs: true })) as { data?: number[][] };
  if (!output.data || output.data.length !== texts.length) throw new Error("Embedding returned no vectors");
  return output.data;
}

/**
 * Embeds memories whose current content has no vector yet (new or edited ones).
 * Marks each as embedded only if it did not change meanwhile.
 */
export async function syncMemoryVectors(env: Env, groupId: string, limit = 200): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM memories WHERE group_id = ?1 AND (embedded_at IS NULL OR embedded_at < updated_at)
     ORDER BY updated_at LIMIT ?2`,
  )
    .bind(groupId, limit)
    .all<Memory>();
  for (let i = 0; i < results.length; i += EMBED_BATCH) {
    const batch = results.slice(i, i + EMBED_BATCH);
    const vectors = await embed(env.AI, batch.map(embeddingText));
    await env.VECTORIZE.upsert(
      batch.map((m, j) => ({ id: vectorId(m.id), values: vectors[j]!, namespace: groupId, metadata: { kind: m.kind } })),
    );
    await env.DB.batch(
      batch.map((m) =>
        env.DB.prepare("UPDATE memories SET embedded_at = ?1 WHERE id = ?2 AND updated_at = ?1").bind(m.updated_at, m.id),
      ),
    );
  }
  return results.length;
}

/** Best effort: a leftover vector is harmless, because results are looked up in D1. */
export async function deleteMemoryVectors(env: Env, memoryIds: number[]): Promise<void> {
  if (memoryIds.length === 0) return;
  try {
    await env.VECTORIZE.deleteByIds(memoryIds.map(vectorId));
  } catch (error) {
    console.error("Vectorize delete failed", error);
  }
}

/** Ids of this group's memories closest in meaning to the query, best first. */
export async function searchMemoryIds(env: Env, groupId: string, query: string, topK: number): Promise<number[]> {
  const text = query.trim().slice(-MAX_QUERY_CHARS);
  if (text === "" || topK <= 0) return [];
  const [vector] = await embed(env.AI, [text]);
  const { matches } = await env.VECTORIZE.query(vector!, { topK, namespace: groupId });
  return matches.map((m) => memoryIdFromVector(m.id)).filter((id): id is number => id !== null);
}

/** Memories found by meaning, in search order. Stale vector ids (deleted memories) are skipped. */
export async function searchMemories(env: Env, groupId: string, query: string, topK: number): Promise<Memory[]> {
  const ids = await searchMemoryIds(env, groupId, query, topK);
  const byId = new Map((await getMemoriesByIds(env.DB, groupId, ids)).map((m) => [m.id, m]));
  return ids.map((id) => byId.get(id)).filter((m): m is Memory => m !== undefined);
}

/** Joins memory lists without duplicates, newest update first. */
export function mergeMemories(...lists: Memory[][]): Memory[] {
  const byId = new Map<number, Memory>();
  for (const list of lists) for (const m of list) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) => b.updated_at - a.updated_at || b.id - a.id);
}

/**
 * The memories one prompt gets: the most recently updated ones, open to-dos, and the ones
 * closest in meaning to `query`. If search fails, the recent ones still go in.
 */
export async function selectMemories(
  env: Env,
  groupId: string,
  query: string,
  counts: { recent: number; relevant: number },
): Promise<Memory[]> {
  const [recent, todos] = await Promise.all([
    listMemories(env.DB, groupId, counts.recent),
    listMemoriesOfKind(env.DB, groupId, "todo", counts.recent),
  ]);
  let relevant: Memory[] = [];
  try {
    relevant = await searchMemories(env, groupId, query, counts.relevant);
  } catch (error) {
    console.error("Memory search failed; using recent memories only", error);
  }
  return mergeMemories(recent, todos, relevant);
}

/** Search query from chat: the last few messages, newest last. */
export function chatQuery(messages: Array<{ sender_name: string; text: string }>, count = 5): string {
  return messages
    .slice(-count)
    .map((m) => `${m.sender_name}: ${m.text}`)
    .join("\n");
}
