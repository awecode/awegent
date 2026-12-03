// D1 queries for the agent's own database.

export interface StoredMessage {
  id: number;
  group_id: string;
  platform_message_id: string;
  sender_id: string;
  sender_name: string;
  is_bot: number;
  text: string;
  reply_to_platform_message_id: string | null;
  sent_at: number;
  /** Telegram file id of a posted photo or image. */
  image_file_id?: string | null;
}

export interface NewMessage {
  groupId: string;
  platformMessageId: string;
  senderId: string;
  senderName: string;
  isBot: boolean;
  text: string;
  replyToPlatformMessageId: string | null;
  sentAt: number;
  imageFileId?: string | null;
}

export async function upsertGroup(
  db: D1Database,
  group: { id: string; platform: string; platformChatId: string; title: string | null },
): Promise<void> {
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO groups (id, platform, platform_chat_id, title, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?5)
       ON CONFLICT (id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at
       WHERE groups.title IS NOT excluded.title`,
    )
    .bind(group.id, group.platform, group.platformChatId, group.title, now)
    .run();
}

export async function getGroupTitle(db: D1Database, groupId: string): Promise<string | null> {
  const row = await db.prepare("SELECT title FROM groups WHERE id = ?1").bind(groupId).first<{ title: string | null }>();
  return row?.title ?? null;
}

/** Inserts a message. Returns false when it was already stored (a webhook retry). */
export async function insertMessage(db: D1Database, message: NewMessage): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT OR IGNORE INTO messages
         (group_id, platform_message_id, sender_id, sender_name, is_bot, text,
          reply_to_platform_message_id, sent_at, created_at, image_file_id)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
    )
    .bind(
      message.groupId,
      message.platformMessageId,
      message.senderId,
      message.senderName,
      message.isBot ? 1 : 0,
      message.text,
      message.replyToPlatformMessageId,
      message.sentAt,
      Date.now(),
      message.imageFileId ?? null,
    )
    .run();
  return result.meta.changes > 0;
}

/** Rewrites a stored message, for example a preview the bot edited after Save. */
export async function updateMessageText(db: D1Database, groupId: string, platformMessageId: string, text: string): Promise<void> {
  await db
    .prepare("UPDATE messages SET text = ?1 WHERE group_id = ?2 AND platform_message_id = ?3")
    .bind(text, groupId, platformMessageId)
    .run();
}

export async function getMessage(
  db: D1Database,
  groupId: string,
  platformMessageId: string,
): Promise<StoredMessage | null> {
  return db
    .prepare("SELECT * FROM messages WHERE group_id = ?1 AND platform_message_id = ?2")
    .bind(groupId, platformMessageId)
    .first<StoredMessage>();
}

/** The latest `limit` messages up to and including `upToId`, oldest first. */
export async function getRecentMessages(
  db: D1Database,
  groupId: string,
  upToId: number,
  limit: number,
): Promise<StoredMessage[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM (
         SELECT * FROM messages WHERE group_id = ?1 AND id <= ?2 ORDER BY id DESC LIMIT ?3
       ) ORDER BY id ASC`,
    )
    .bind(groupId, upToId, limit)
    .all<StoredMessage>();
  return results;
}

export async function hasBotReply(db: D1Database, groupId: string, platformMessageId: string): Promise<boolean> {
  const row = await db
    .prepare(
      "SELECT 1 AS found FROM messages WHERE group_id = ?1 AND is_bot = 1 AND reply_to_platform_message_id = ?2 LIMIT 1",
    )
    .bind(groupId, platformMessageId)
    .first();
  return row !== null;
}

export interface StoredGroup {
  id: string;
  platform: string;
  platform_chat_id: string;
  title: string | null;
  memory_cursor: number;
  retention_month: string | null;
}

export async function getGroup(db: D1Database, groupId: string): Promise<StoredGroup | null> {
  return db.prepare("SELECT * FROM groups WHERE id = ?1").bind(groupId).first<StoredGroup>();
}

/** Messages with id greater than `afterId`, oldest first. */
export async function getMessagesAfter(
  db: D1Database,
  groupId: string,
  afterId: number,
  limit: number,
): Promise<StoredMessage[]> {
  const { results } = await db
    .prepare("SELECT * FROM messages WHERE group_id = ?1 AND id > ?2 ORDER BY id ASC LIMIT ?3")
    .bind(groupId, afterId, limit)
    .all<StoredMessage>();
  return results;
}

export async function getLatestMessageId(db: D1Database, groupId: string): Promise<number> {
  const row = await db
    .prepare("SELECT MAX(id) AS id FROM messages WHERE group_id = ?1")
    .bind(groupId)
    .first<{ id: number | null }>();
  return row?.id ?? 0;
}

/**
 * Deletes messages sent before `before`, but only those already turned into
 * memories (id <= cursor), so nothing is lost before it is learned from.
 */
export async function deleteMessagesBefore(
  db: D1Database,
  groupId: string,
  before: number,
  cursor: number,
): Promise<number> {
  const result = await db
    .prepare("DELETE FROM messages WHERE group_id = ?1 AND sent_at < ?2 AND id <= ?3")
    .bind(groupId, before, cursor)
    .run();
  return result.meta.changes;
}

export async function countMessagesBetween(db: D1Database, groupId: string, from: number, until: number): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM messages WHERE group_id = ?1 AND sent_at >= ?2 AND sent_at < ?3")
    .bind(groupId, from, until)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export async function setRetentionMonth(db: D1Database, groupId: string, month: string): Promise<void> {
  await db.prepare("UPDATE groups SET retention_month = ?1 WHERE id = ?2").bind(month, groupId).run();
}
