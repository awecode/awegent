// Company email inboxes. Cloudflare Email Routing sends mail for a company's address to the
// Worker; it is checked against the company's senders, stored in its inbox group (D1 row, body and
// attachments as files in the group's folder), and handled there by the rules members set.
import PostalMime, { type Email } from "postal-mime";
import type { EmailConfig } from "./config.ts";
import { groupPrefix } from "./files.ts";
import { readXlsx, sheetsToText } from "./xlsx.ts";

/** Most characters of a body kept in D1 and shown to the model. */
export const MAX_EMAIL_TEXT = 60_000;
/** Most characters of a CSV or Excel attachment shown to the model. */
export const MAX_TABLE_TEXT = 60_000;
/** Largest PDF or image attachment handed to the model. */
export const MAX_MODEL_FILE_BYTES = 15 * 1024 * 1024;

/** Gmail sends this when someone adds the inbox as a forwarding address; its link must be opened. */
export const GMAIL_FORWARDING_SENDER = "forwarding-noreply@google.com";

export interface StoredAttachment {
  name: string;
  /** In the group's folder, for example "emails/2026-12-03-1a2b3c4d/report.xlsx". */
  path: string;
  mediaType: string;
  bytes: number;
}

export interface StoredEmail {
  id: number;
  group_id: string;
  message_id: string;
  from_address: string;
  from_name: string;
  subject: string;
  sent_at: number;
  received_at: number;
  text: string;
  attachments: string;
  folder: string;
  status: "new" | "handled" | "failed";
  rule_ids: string | null;
}

export interface EmailRule {
  id: number;
  group_id: string;
  emails: string;
  instruction: string;
  status: "active" | "removed";
  created_by_id: string;
  created_by_name: string;
  created_at: number;
  updated_at: number;
}

// ---------- Checking the sender ----------

/** What Cloudflare found when the mail arrived, from its (ARC-)Authentication-Results header. */
export interface AuthResults {
  spf: boolean;
  dmarc: boolean;
  /** False when the mail had no such header, so only Cloudflare's own SPF-or-DKIM check applies. */
  known: boolean;
}

export function authResults(headers: { key: string; value: string }[]): AuthResults {
  const lines = headers
    .filter((h) => h.key === "arc-authentication-results" || h.key === "authentication-results")
    .map((h) => h.value.toLowerCase())
    // Only Cloudflare's own verdict counts; a sender can write any header it likes.
    .filter((value) => value.includes("mx.cloudflare.net"));
  return {
    spf: lines.some((line) => /\bspf=pass\b/.test(line)),
    dmarc: lines.some((line) => /\bdmarc=pass\b/.test(line)),
    known: lines.length > 0,
  };
}

/** "Name+tag@Example.com" to "name@example.com". */
export function cleanAddress(address: string): string {
  return address.trim().toLowerCase().replace(/\+[^@]*@/, "@");
}

/** Whether an address is listed: exactly, or by its domain ("@example.com"). */
export function senderListed(address: string, senders: string[]): boolean {
  const clean = cleanAddress(address);
  const domain = clean.slice(clean.lastIndexOf("@"));
  return senders.some((sender) => {
    const entry = sender.trim().toLowerCase();
    return entry.startsWith("@") ? domain === entry : clean === entry;
  });
}

/**
 * Whether the company accepts the mail. The envelope sender counts when SPF passed for it, and
 * the From header when DMARC passed. Without Cloudflare's results (an older routing setup), the
 * envelope sender counts alone: Cloudflare still rejects mail that fails both SPF and DKIM.
 */
export function senderAllowed(envelopeFrom: string, headerFrom: string, auth: AuthResults, senders: string[]): boolean {
  if (!auth.known) return senderListed(envelopeFrom, senders);
  return (auth.spf && senderListed(envelopeFrom, senders)) || (auth.dmarc && senderListed(headerFrom, senders));
}

/** Gmail's "confirm forwarding" mail, checked by DMARC (or SPF when Cloudflare gave no results). */
export function isGmailForwardingConfirmation(envelopeFrom: string, headerFrom: string, auth: AuthResults): boolean {
  if (cleanAddress(headerFrom) !== GMAIL_FORWARDING_SENDER) return false;
  return auth.known ? auth.dmarc : cleanAddress(envelopeFrom).endsWith("@google.com");
}

// ---------- Parsing and storing ----------

export async function parseEmail(raw: ReadableStream<Uint8Array> | ArrayBuffer | string): Promise<Email> {
  return PostalMime.parse(raw, { attachmentEncoding: "arraybuffer" });
}

export function fromOf(email: Email): { address: string; name: string } {
  const from = email.from;
  if (from && "address" in from && from.address) return { address: from.address, name: from.name || from.address };
  return { address: "", name: "" };
}

/** The body as plain text: the text part, else the HTML with its tags removed. */
export function bodyText(email: Email): string {
  const text = email.text?.trim() ? email.text : htmlToText(email.html ?? "");
  const clean = text.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return clean.length > MAX_EMAIL_TEXT ? `${clean.slice(0, MAX_EMAIL_TEXT)}\n(cut at ${MAX_EMAIL_TEXT} characters)` : clean;
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|table)>/gi, "\n")
    .replace(/<\/t[dh]>/gi, "\t")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n");
}

/** A safe file name from an attachment's name. */
export function attachmentFileName(name: string | null, index: number, mediaType: string): string {
  const base = (name ?? "").replace(/[/\\\u0000-\u001f]/g, "_").replace(/^\.+/, "").trim().slice(0, 120);
  if (base) return base;
  const extension = mediaType.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "bin";
  return `attachment-${index + 1}.${extension}`;
}

/** The email's folder in the group's files, for example "emails/2026-12-03-1a2b3c4d". */
export async function emailFolder(messageId: string, receivedAt: number): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(messageId)));
  const hash = [...digest.slice(0, 4)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `emails/${new Date(receivedAt).toISOString().slice(0, 10)}-${hash}`;
}

/**
 * Stores an accepted email in the group: its body (as email.md) and attachments in R2, and a row
 * in D1. Returns the row id, or null when this email (by Message-ID) was stored before.
 */
export async function storeEmail(env: Env, groupId: string, email: Email, receivedAt: number): Promise<number | null> {
  const from = fromOf(email);
  const subject = email.subject?.trim() || "(no subject)";
  const sentAt = email.date ? Date.parse(email.date) || receivedAt : receivedAt;
  const messageId = email.messageId?.trim() || `${from.address}|${subject}|${sentAt}`;
  const existing = await env.DB.prepare("SELECT id FROM emails WHERE group_id = ?1 AND message_id = ?2")
    .bind(groupId, messageId)
    .first<{ id: number }>();
  if (existing) return null;

  const folder = await emailFolder(messageId, receivedAt);
  const text = bodyText(email);
  const attachments: StoredAttachment[] = [];
  const used = new Set<string>(["email.md"]);
  for (const [index, attachment] of email.attachments.entries()) {
    const bytes = attachment.content instanceof ArrayBuffer ? new Uint8Array(attachment.content) : new TextEncoder().encode(String(attachment.content));
    let name = attachmentFileName(attachment.filename, index, attachment.mimeType);
    while (used.has(name)) name = `${index + 1}-${name}`;
    used.add(name);
    const path = `${folder}/${name}`;
    await env.R2.put(groupPrefix(groupId) + path, bytes, { httpMetadata: { contentType: attachment.mimeType } });
    attachments.push({ name, path, mediaType: mediaTypeFor(name, attachment.mimeType), bytes: bytes.byteLength });
  }
  const header = [
    `# ${subject}`,
    "",
    `From: ${from.name} <${from.address}>`,
    `Date: ${new Date(sentAt).toISOString()}`,
    ...(attachments.length ? [`Attachments: ${attachments.map((a) => a.name).join(", ")}`] : []),
    "",
  ].join("\n");
  await env.R2.put(groupPrefix(groupId) + `${folder}/email.md`, `${header}\n${text}\n`, {
    httpMetadata: { contentType: "text/markdown; charset=utf-8" },
  });

  const result = await env.DB.prepare(
    `INSERT OR IGNORE INTO emails
       (group_id, message_id, from_address, from_name, subject, sent_at, received_at, text, attachments, folder, status)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'new')`,
  )
    .bind(groupId, messageId, from.address, from.name, subject, sentAt, receivedAt, text, JSON.stringify(attachments), folder)
    .run();
  return result.meta.changes > 0 ? result.meta.last_row_id : null;
}

/** The media type to treat a file as: from its extension when the sender gave a generic one. */
export function mediaTypeFor(name: string, given: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".csv")) return "text/csv";
  if (lower.endsWith(".xlsx")) return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  return given || "application/octet-stream";
}

// ---------- Showing an email to the model ----------

export type EmailModelPart =
  | { type: "text"; text: string }
  | { type: "file"; data: Uint8Array; mediaType: string; filename?: string };

/**
 * The email as model input: a text part with the headers, body, and any CSV or Excel tables, then
 * each PDF and image as a file part. Other attachments are listed by name only.
 */
export async function emailForModel(bucket: R2Bucket, email: StoredEmail): Promise<EmailModelPart[]> {
  const attachments = JSON.parse(email.attachments) as StoredAttachment[];
  const lines = [
    `Email #${email.id}, received ${new Date(email.received_at).toISOString()}`,
    `From: ${email.from_name} <${email.from_address}>`,
    `Subject: ${email.subject}`,
    `Files: ${email.folder}/ in the group's files`,
    "",
    email.text || "(no text)",
  ];
  const files: EmailModelPart[] = [];
  for (const attachment of attachments) {
    const shown = await attachmentForModel(bucket, email.group_id, attachment);
    lines.push("", ...shown.lines);
    if (shown.file) files.push(shown.file);
  }
  return [{ type: "text", text: lines.join("\n") }, ...files];
}

/** One stored attachment for the model: lines of text (a table, or why it cannot be read), and a file part for PDFs and images. */
export async function attachmentForModel(
  bucket: R2Bucket,
  groupId: string,
  attachment: StoredAttachment,
): Promise<{ lines: string[]; file?: EmailModelPart }> {
  const kind = attachmentKind(attachment);
  if (kind === "other") return { lines: [`Attachment ${attachment.name} (${attachment.mediaType}, ${attachment.bytes} bytes): not readable here.`] };
  if (kind === "file" && attachment.bytes > MAX_MODEL_FILE_BYTES) return { lines: [`Attachment ${attachment.name}: too large to read (${attachment.bytes} bytes).`] };
  const object = await bucket.get(groupPrefix(groupId) + attachment.path);
  if (!object) return { lines: [`Attachment ${attachment.name}: missing from the files.`] };
  const bytes = new Uint8Array(await object.arrayBuffer());
  if (kind === "file") {
    return {
      lines: [`Attachment ${attachment.name}: attached below.`],
      file: { type: "file", data: bytes, mediaType: attachment.mediaType, filename: attachment.name },
    };
  }
  return { lines: [`Attachment ${attachment.name}:`, await tableText(attachment, bytes)] };
}

// ---------- Files behind links ----------

/** Largest file downloaded from a link in an email. */
export const MAX_LINK_BYTES = 20 * 1024 * 1024;

/** The http(s) links in an email's text, in order, without duplicates. */
export function linksIn(text: string): string[] {
  const found = text.match(/https?:\/\/[^\s<>"')\]]+/g) ?? [];
  return [...new Set(found.map((link) => link.replace(/[.,;:!?*]+$/, "")))];
}

/**
 * A file linked from an email, for reports sent as "download" links. Follows redirects; when the
 * link ends on a web page whose address carries the real file's address (as Ticketmaster's
 * download page does, in `targetUrl`), fetches that. Throws with a reason when it is no file.
 */
export async function downloadLinkedFile(url: string, fetcher: typeof fetch = fetch): Promise<{ name: string; mediaType: string; bytes: Uint8Array }> {
  let response = await fetcher(url, { redirect: "follow" });
  if (!response.ok) throw new Error(`The link answered ${response.status}${response.status === 403 || response.status === 404 ? " (it may have expired)" : ""}.`);
  if (contentTypeOf(response) === "text/html") {
    const page = new URL(response.url || url);
    const inner = [...page.searchParams.values()].find((value) => /^https?:\/\//.test(value));
    if (!inner) throw new Error("The link opens a web page, not a file (it may need a login).");
    response = await fetcher(inner, { redirect: "follow" });
    if (!response.ok) throw new Error(`The file link answered ${response.status} (it may have expired).`);
    if (contentTypeOf(response) === "text/html") throw new Error("The link opens a web page, not a file (it may need a login).");
    // The page's own name for the file (Ticketmaster passes it as fileName), else the response's.
    return readDownload(response, page.searchParams.get("fileName") ?? undefined);
  }
  return readDownload(response);
}

function contentTypeOf(response: Response): string {
  return (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
}

async function readDownload(response: Response, name?: string): Promise<{ name: string; mediaType: string; bytes: Uint8Array }> {
  const length = Number(response.headers.get("content-length") ?? 0);
  if (length > MAX_LINK_BYTES) throw new Error(`The file is too large (${length} bytes).`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > MAX_LINK_BYTES) throw new Error(`The file is too large (${bytes.byteLength} bytes).`);
  const disposition = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(response.headers.get("content-disposition") ?? "")?.[1];
  const fromPath = decodeURIComponent(new URL(response.url || "https://x/file").pathname.split("/").pop() ?? "");
  const chosen = name || (disposition ? decodeURIComponent(disposition) : "") || fromPath || "download";
  const mediaType = contentTypeOf(response) || "application/octet-stream";
  return { name: attachmentFileName(chosen, 0, mediaType), mediaType: mediaTypeFor(chosen, mediaType), bytes };
}

/** Stores a downloaded file with the email's attachments. Returns the new attachment. */
export async function addEmailAttachment(
  env: Env,
  email: StoredEmail,
  file: { name: string; mediaType: string; bytes: Uint8Array },
): Promise<StoredAttachment> {
  const attachments = JSON.parse(email.attachments) as StoredAttachment[];
  let name = file.name;
  const used = new Set(["email.md", ...attachments.map((a) => a.name)]);
  for (let n = 2; used.has(name); n++) name = `${n}-${file.name}`;
  const attachment: StoredAttachment = { name, path: `${email.folder}/${name}`, mediaType: file.mediaType, bytes: file.bytes.byteLength };
  await env.R2.put(groupPrefix(email.group_id) + attachment.path, file.bytes, { httpMetadata: { contentType: file.mediaType } });
  await env.DB.prepare("UPDATE emails SET attachments = ?2 WHERE id = ?1").bind(email.id, JSON.stringify([...attachments, attachment])).run();
  return attachment;
}

function attachmentKind(attachment: StoredAttachment): "table" | "file" | "other" {
  const type = attachment.mediaType;
  if (type === "text/csv" || type.endsWith("spreadsheetml.sheet") || type.startsWith("text/plain")) return "table";
  if (type === "application/pdf" || /^image\/(png|jpeg|webp|gif)$/.test(type)) return "file";
  return "other";
}

async function tableText(attachment: StoredAttachment, bytes: Uint8Array): Promise<string> {
  if (attachment.mediaType.endsWith("spreadsheetml.sheet")) {
    try {
      return sheetsToText(await readXlsx(bytes), MAX_TABLE_TEXT);
    } catch (error) {
      return `(could not read this Excel file: ${error instanceof Error ? error.message : String(error)})`;
    }
  }
  const text = new TextDecoder().decode(bytes);
  return text.length > MAX_TABLE_TEXT ? `${text.slice(0, MAX_TABLE_TEXT)}\n(cut at ${MAX_TABLE_TEXT} characters)` : text;
}

// ---------- D1 ----------

/** Makes sure the inbox group has a row (emails reference it), without touching an existing one. */
export async function ensureGroupRow(db: D1Database, groupId: string, chatId: string): Promise<void> {
  const now = Date.now();
  await db
    .prepare("INSERT OR IGNORE INTO groups (id, platform, platform_chat_id, title, created_at, updated_at) VALUES (?1, 'telegram', ?2, NULL, ?3, ?3)")
    .bind(groupId, chatId, now)
    .run();
}

export async function getEmail(db: D1Database, groupId: string, id: number): Promise<StoredEmail | null> {
  return db.prepare("SELECT * FROM emails WHERE group_id = ?1 AND id = ?2").bind(groupId, id).first<StoredEmail>();
}

/** The latest emails, newest first, optionally only those whose sender, subject, or body has `search`. */
export async function listEmails(db: D1Database, groupId: string, search: string, limit: number): Promise<StoredEmail[]> {
  const like = `%${search.trim().replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const { results } = await db
    .prepare(
      `SELECT * FROM emails WHERE group_id = ?1
         AND (?2 = '%%' OR from_address LIKE ?2 ESCAPE '\\' OR from_name LIKE ?2 ESCAPE '\\'
              OR subject LIKE ?2 ESCAPE '\\' OR text LIKE ?2 ESCAPE '\\')
       ORDER BY received_at DESC, id DESC LIMIT ?3`,
    )
    .bind(groupId, like, limit)
    .all<StoredEmail>();
  return results;
}

export async function setEmailStatus(db: D1Database, id: number, status: StoredEmail["status"], ruleIds: number[]): Promise<void> {
  await db.prepare("UPDATE emails SET status = ?2, rule_ids = ?3 WHERE id = ?1").bind(id, status, JSON.stringify(ruleIds)).run();
}

export async function listEmailRules(db: D1Database, groupId: string): Promise<EmailRule[]> {
  const { results } = await db
    .prepare("SELECT * FROM email_rules WHERE group_id = ?1 AND status = 'active' ORDER BY id")
    .bind(groupId)
    .all<EmailRule>();
  return results;
}

export async function addEmailRule(
  db: D1Database,
  rule: { groupId: string; emails: string; instruction: string; createdById: string; createdByName: string },
): Promise<number> {
  const now = Date.now();
  const result = await db
    .prepare(
      `INSERT INTO email_rules (group_id, emails, instruction, status, created_by_id, created_by_name, created_at, updated_at)
       VALUES (?1, ?2, ?3, 'active', ?4, ?5, ?6, ?6)`,
    )
    .bind(rule.groupId, rule.emails, rule.instruction, rule.createdById, rule.createdByName, now)
    .run();
  return result.meta.last_row_id;
}

/** Removes an active rule. Returns false when the group has no such rule. */
export async function removeEmailRule(db: D1Database, groupId: string, id: number): Promise<boolean> {
  const result = await db
    .prepare("UPDATE email_rules SET status = 'removed', updated_at = ?3 WHERE group_id = ?1 AND id = ?2 AND status = 'active'")
    .bind(groupId, id, Date.now())
    .run();
  return result.meta.changes > 0;
}

export function describeEmailRule(rule: EmailRule): string {
  return `#${rule.id} for ${rule.emails}: ${rule.instruction} (set by ${rule.created_by_name})`;
}

/** The inbox's address and senders, for the prompt. */
export function describeInbox(email: EmailConfig): string {
  return `${email.address} (accepts mail from ${email.senders.join(", ")})`;
}
