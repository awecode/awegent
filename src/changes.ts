// Changes to an outside system (for example a store's catalog) that the assistant proposes and a
// member confirms: a preview with Save and Cancel buttons, value buttons for fields whose sources
// disagree, and the D1 record (table `changes`, migration 0008) kept as the audit log.
//
// What a change is and how it is made comes from a ChangeKind; this module and the agent only run
// the flow: store, preview, pick, claim, save, expire.

import type pg from "pg";
import { z } from "zod";
import type { AttachedFile } from "./prompt.ts";

// ---------- Kinds ----------

/** A posted photo a change uses (a cover, a poster), with where to cut it. */
export interface ChangePhoto {
  /** The photo's message number from its [photo #N] line. */
  photo: number;
  crop: CropBox;
  /** What it is, for example "Front cover". */
  label: string;
}

/** What the kind's save gets: who to act as, and the posted photos cut as the preview showed them. */
export interface SaveContext {
  env: Env;
  /** The account the member who tapped Save is linked to (the company's `changeAccounts`). */
  actAs: string;
  photo(photoMessageId: number, crop: CropBox): Promise<AttachedFile>;
}

/** What the kind's preview gets. */
export interface PreviewContext {
  /** The member who asked for the change. */
  requestedBy: string;
  /** Reads the company database (read-only). */
  client: pg.Client;
  /** config.web.sourcesToConfirm: sources that must agree before a value is shown as confirmed. */
  sourcesToConfirm: number;
}

/** One kind of change, for example a book or an event in a store's catalog. */
export interface ChangeKind<C = any> {
  /** The preview text shown above the buttons. */
  preview(change: C, context: PreviewContext): Promise<string>;
  /** The photos the change uses; the preview shows those that get cropped. */
  photos(change: C): ChangePhoto[];
  /** The change with a value picked by button put in `field`. Throws when it does not fit. */
  withChoice(change: C, field: string, value: string): C;
  /**
   * Makes the change. `record` is kept in D1; `summary` follows "Saved by <name>: " under the
   * preview, for example "book #12 as a draft. https://...".
   */
  save(change: C, context: SaveContext): Promise<{ record: unknown; summary: string }>;
  /**
   * Any group member may tap Save, not only members in `changeAccounts`. For kinds that act as
   * the company itself (for example a sheet change made with the company's service account).
   */
  anyMemberMaySave?: boolean;
}

// ---------- Who may save ----------

/**
 * The account a Telegram user saves as, from the company's `changeAccounts`, whose keys are a
 * Telegram user id ("123456789") or a username ("@someone", any case).
 */
export function accountFor(accounts: Record<string, string>, user: { id: number; username?: string }): string | null {
  for (const [key, account] of Object.entries(accounts)) {
    if (key === String(user.id)) return account;
    if (key.startsWith("@") && user.username && key.slice(1).toLowerCase() === user.username.toLowerCase()) return account;
  }
  return null;
}

// ---------- Choices (fields whose sources disagree) ----------

export const sourceList = z
  .array(z.string())
  .describe('Where the value came from: web addresses from web_search, or "photo #N", "pdf #N", "message #N" for things posted in the chat.');

export const choicesSchema = z
  .array(
    z.object({
      field: z
        .string()
        .describe('The change field the picked value goes into, for example "start", "venue", "publicationYear", "editions.0.mrp", "editions.0.isbn".'),
      label: z.string().describe('The field as the preview shows it, for example "Price".'),
      options: z.array(z.object({ value: z.string(), sources: sourceList })).describe("2 to 4 different values, each with its sources."),
    }),
  )
  .describe(
    "Fields where sources disagree. Leave the field itself empty (null); the group picks one value with a button before saving. Empty when nothing conflicts.",
  );

export type Choice = z.infer<typeof choicesSchema>[number] & { picked?: { value: string; by: string } };

export function openChoices(change: { choices?: Choice[] }): Choice[] {
  return (change.choices ?? []).filter((choice) => !choice.picked);
}

// ---------- Buttons ----------

// "th:" is the prefix previews have always used; changing it would break previews already posted.
const BUTTON_PREFIX = "th";

/** Buttons for the open choices: one row per field, one button per value. */
export function choiceRows(changeId: number, choices: Choice[]) {
  return choices.flatMap((choice, index) =>
    choice.picked
      ? []
      : [
          choice.options.map((option, optionIndex) => ({
            text: `${choice.label}: ${option.value}`.slice(0, 60),
            callback_data: `${BUTTON_PREFIX}:${changeId}:c${index}.${optionIndex}`,
          })),
        ],
  );
}

/** Save and Cancel, with a row of value buttons above for each field whose sources disagree. */
export function changeKeyboard(changeId: number, choices: Choice[] = []) {
  return {
    inline_keyboard: [
      ...choiceRows(changeId, choices),
      [
        { text: "💾 Save", callback_data: `${BUTTON_PREFIX}:${changeId}:save` },
        { text: "✖️ Cancel", callback_data: `${BUTTON_PREFIX}:${changeId}:cancel` },
      ],
    ],
  };
}

export type ChangeButton =
  | { changeId: number; choice: "save" | "cancel" }
  | { changeId: number; choice: "pick"; field: number; option: number };

export function parseChangeData(data: string | undefined): ChangeButton | null {
  const match = new RegExp(`^${BUTTON_PREFIX}:(\\d+):(save|cancel|c(\\d+)\\.(\\d+))$`).exec(data ?? "");
  if (!match) return null;
  const changeId = Number(match[1]);
  if (match[3] !== undefined) return { changeId, choice: "pick", field: Number(match[3]), option: Number(match[4]) };
  return { changeId, choice: match[2] as "save" | "cancel" };
}

// ---------- Cropping photos ----------

export const cropSchema = z
  .object({
    top: z.number(),
    left: z.number(),
    bottom: z.number(),
    right: z.number(),
  })
  .nullable()
  .describe(
    "Where the cover or poster is inside the photo, as for object detection: top, left, bottom, right on a 0 to 1000 scale of the photo's height and width. " +
      "Leave out background, frames, hands, and table. Null when it already fills the photo.",
  );

export type CropBox = z.infer<typeof cropSchema>;

/** A crop box that is outside the photo or too small to be a cover. */
export function cropProblem(box: CropBox): string | null {
  if (box === null) return null;
  const { top, left, bottom, right } = box;
  if ([top, left, bottom, right].some((v) => v < 0 || v > 1000)) return "Crop values must be between 0 and 1000.";
  if (bottom - top < 100 || right - left < 100) return "The crop box is too small: top must be well above bottom, and left well left of right.";
  return null;
}

/** The Images binding's trim: the fraction removed from each edge. Null when nothing is cut. */
export function trimFor(box: CropBox): { top: number; left: number; bottom: number; right: number } | null {
  if (box === null) return null;
  const trim = { top: box.top / 1000, left: box.left / 1000, bottom: 1 - box.bottom / 1000, right: 1 - box.right / 1000 };
  return Object.values(trim).every((v) => v < 0.005) ? null : trim;
}

// ---------- Storage ----------

export type ChangeStatus = "pending" | "saving" | "saved" | "failed" | "cancelled" | "expired";

export interface StoredChange {
  id: number;
  group_id: string;
  /** The ChangeKind's key, for example "book". */
  kind: string;
  /** JSON of the change, as the kind defines it. */
  change: string;
  preview: string;
  requested_by_id: string;
  requested_by_name: string;
  status: ChangeStatus;
  result: string | null;
  preview_message_id: string | null;
  decided_by_id: string | null;
  decided_by_name: string | null;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
}

export async function insertChange(
  db: D1Database,
  change: {
    groupId: string;
    kind: string;
    change: unknown;
    preview: string;
    requestedBy: { id: string; name: string };
    expiresAt: number;
  },
): Promise<number> {
  const row = await db
    .prepare(
      `INSERT INTO changes (group_id, kind, change, preview, requested_by_id, requested_by_name, status, created_at, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', ?7, ?8) RETURNING id`,
    )
    .bind(
      change.groupId,
      change.kind,
      JSON.stringify(change.change),
      change.preview,
      change.requestedBy.id,
      change.requestedBy.name,
      Date.now(),
      change.expiresAt,
    )
    .first<{ id: number }>();
  return row!.id;
}

export function getChange(db: D1Database, groupId: string, id: number): Promise<StoredChange | null> {
  return db.prepare("SELECT * FROM changes WHERE group_id = ?1 AND id = ?2").bind(groupId, id).first<StoredChange>();
}

export async function setPreviewMessageId(db: D1Database, id: number, messageId: string): Promise<void> {
  await db.prepare("UPDATE changes SET preview_message_id = ?1 WHERE id = ?2").bind(messageId, id).run();
}

/**
 * Moves a pending, unexpired change to `status` ("saving" when someone taps Save, "cancelled"
 * on Cancel). Returns false when it was not pending any more, so two taps cannot both win.
 */
export async function claimChange(
  db: D1Database,
  id: number,
  status: "saving" | "cancelled",
  by: { id: string; name: string },
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE changes SET status = ?1, decided_by_id = ?2, decided_by_name = ?3, decided_at = ?4
       WHERE id = ?5 AND status = 'pending' AND expires_at > ?4`,
    )
    .bind(status, by.id, by.name, Date.now(), id)
    .run();
  return result.meta.changes > 0;
}

/** Replaces a pending change and its preview (a value was picked). False when it is no longer pending. */
export async function updatePendingChange(db: D1Database, id: number, change: unknown, preview: string): Promise<boolean> {
  const result = await db
    .prepare("UPDATE changes SET change = ?1, preview = ?2 WHERE id = ?3 AND status = 'pending' AND expires_at > ?4")
    .bind(JSON.stringify(change), preview, id, Date.now())
    .run();
  return result.meta.changes > 0;
}

/** Records how a save ended. */
export async function finishChange(db: D1Database, id: number, status: "saved" | "failed", result: string): Promise<void> {
  await db.prepare("UPDATE changes SET status = ?1, result = ?2 WHERE id = ?3").bind(status, result, id).run();
}

/** Marks pending changes past their time as expired. Returns them, so their buttons can be removed. */
export async function expireChanges(db: D1Database, groupId: string): Promise<StoredChange[]> {
  const { results } = await db
    .prepare("UPDATE changes SET status = 'expired' WHERE group_id = ?1 AND status = 'pending' AND expires_at <= ?2 RETURNING *")
    .bind(groupId, Date.now())
    .all<StoredChange>();
  return results;
}

/** What a tap on a change button finds when the change is no longer waiting. */
export function changeStatusText(change: StoredChange): string {
  if (change.status === "pending" && change.expires_at <= Date.now()) return "This preview has expired.";
  return {
    pending: "Still waiting.",
    saving: "Already being saved.",
    saved: "Already saved.",
    failed: "Saving failed; ask again.",
    cancelled: "Already cancelled.",
    expired: "This preview has expired.",
  }[change.status];
}
