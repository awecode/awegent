// Minimal Telegram Bot API client and helpers. Only the fields awegent uses are typed.

export interface TelegramUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
}

export interface TelegramChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
  title?: string;
}

export interface TelegramMessageEntity {
  type: string;
  offset: number;
  length: number;
}

export interface TelegramPhotoSize {
  file_id: string;
  width: number;
  height: number;
  file_size?: number;
}

export interface TelegramDocument {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  /** Unix time in seconds. */
  date: number;
  text?: string;
  entities?: TelegramMessageEntity[];
  /** The text under a photo or file. Telegram sends it instead of `text`. */
  caption?: string;
  caption_entities?: TelegramMessageEntity[];
  /** The same photo in several sizes, smallest first. */
  photo?: TelegramPhotoSize[];
  /** A file, for example a screenshot sent uncompressed. */
  document?: TelegramDocument;
  reply_to_message?: TelegramMessage;
  /** Service message: people added to the group. */
  new_chat_members?: TelegramUser[];
  /** Service message: someone left or was removed. */
  left_chat_member?: TelegramUser;
  /** Service message: the group was just created (its first members, the bot included, get no new_chat_members). */
  group_chat_created?: true;
}

/** A tap on an inline keyboard button. */
export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface InlineKeyboard {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
}

export interface BotIdentity {
  id: number;
  username: string;
}

/** Telegram's limit for one text message, in UTF-16 code units. */
export const MAX_MESSAGE_LENGTH = 4096;

/** Telegram's limit for a photo caption. */
export const MAX_CAPTION_LENGTH = 1024;

/** Chunk size for model text, leaving room for the HTML tags added when formatting. */
export const MAX_CHUNK_LENGTH = 3500;

/** A failed Bot API call, with the HTTP status and, for rate limits, how long Telegram asks to wait. */
export class TelegramError extends Error {
  constructor(
    method: string,
    readonly status: number,
    description: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(`Telegram ${method} failed (${status}): ${description}`);
    this.name = "TelegramError";
  }
}

/**
 * True when sending again cannot help: a bad request, a wrong token, or the bot was removed from
 * the chat. Rate limits (429), Telegram server errors, and network failures are worth retrying.
 */
export function isPermanentSendError(error: unknown): boolean {
  return error instanceof TelegramError && [400, 401, 403, 404].includes(error.status);
}

export type SendRetry =
  | { kind: "drop"; reason: "refused" | "gave up" }
  | { kind: "wait"; ms: number }
  | { kind: "later"; minutes: number };

/**
 * What to do after a failed send: wait and try again now (up to `quickAttempts` tries, 1, 2, 4,
 * 8 ... seconds apart, or as long as Telegram asks), then try later after each of
 * `laterRetryMinutes`, then give up. Sends Telegram refuses outright are dropped at once.
 */
export function sendRetry(
  error: unknown,
  attempt: number,
  lateAttempt: number,
  options: { quickAttempts: number; laterRetryMinutes: readonly number[] },
): SendRetry {
  if (isPermanentSendError(error)) return { kind: "drop", reason: "refused" };
  if (attempt < options.quickAttempts) {
    const asked = error instanceof TelegramError ? error.retryAfterSeconds : undefined;
    return { kind: "wait", ms: Math.min(30_000, asked !== undefined ? asked * 1000 : 1000 * 2 ** (attempt - 1)) };
  }
  const minutes = options.laterRetryMinutes[lateAttempt];
  return minutes === undefined ? { kind: "drop", reason: "gave up" } : { kind: "later", minutes };
}

/** Telegram's error when formatted text has a problem; the message can be sent as plain text instead. */
export function isFormattingError(error: unknown): boolean {
  return error instanceof Error && /can't parse entities|message is too long/i.test(error.message);
}

/** The bot id is the number before the colon in its token. */
export function botIdFromToken(token: string): number {
  const id = Number(token.split(":")[0]);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error("NUXT_TELEGRAM_BOT_TOKEN is not in the expected <id>:<secret> format");
  }
  return id;
}

/** The message text, or the caption of a photo or file. */
export function messageText(message: TelegramMessage): string {
  return message.text ?? message.caption ?? "";
}

/** A file in a message that the model can read. */
export interface Attachment {
  fileId: string;
  kind: "photo" | "pdf";
}

/**
 * The readable file in the message: a photo, in the largest size whose longer side is at most
 * `maxSide` pixels, an image sent as a file, or a PDF. Null when there is none.
 */
export function attachmentOf(message: TelegramMessage, maxSide: number): Attachment | null {
  const sizes = message.photo ?? [];
  if (sizes.length > 0) {
    const fitting = sizes.filter((size) => Math.max(size.width, size.height) <= maxSide);
    return { fileId: (fitting.at(-1) ?? sizes[0]!).file_id, kind: "photo" };
  }
  const document = message.document;
  if (document?.mime_type?.startsWith("image/")) return { fileId: document.file_id, kind: "photo" };
  if (document?.mime_type === "application/pdf") return { fileId: document.file_id, kind: "pdf" };
  return null;
}

export function isGroupChat(chat: TelegramChat): boolean {
  return chat.type === "group" || chat.type === "supergroup";
}

export function displayName(user: TelegramUser): string {
  return [user.first_name, user.last_name].filter(Boolean).join(" ");
}

/** True when the message @mentions the bot, including commands like /ask@bot. */
export function mentionsBot(message: TelegramMessage, botUsername: string): boolean {
  const text = messageText(message);
  const target = `@${botUsername}`.toLowerCase();
  return (message.entities ?? message.caption_entities ?? []).some((entity) => {
    const part = text.slice(entity.offset, entity.offset + entity.length).toLowerCase();
    if (entity.type === "mention") return part === target;
    if (entity.type === "bot_command") return part.endsWith(target);
    return false;
  });
}

/** True when the message is the bot being added to the chat, or the chat being created with the bot in it. */
export function addsBot(message: TelegramMessage, botUsername: string): boolean {
  if (message.group_chat_created) return true;
  return (message.new_chat_members ?? []).some((user) => user.is_bot && user.username?.toLowerCase() === botUsername.toLowerCase());
}

export function repliesToBot(message: TelegramMessage, botId: number): boolean {
  return message.reply_to_message?.from?.id === botId;
}

export function shouldReply(
  message: TelegramMessage,
  bot: BotIdentity,
  replyOn: ReadonlyArray<"mention" | "reply">,
): boolean {
  if (message.from?.is_bot) return false;
  if (replyOn.includes("mention") && mentionsBot(message, bot.username)) return true;
  if (replyOn.includes("reply") && repliesToBot(message, bot.id)) return true;
  return false;
}

/** Splits text into chunks Telegram accepts, preferring line breaks, then spaces. */
export function splitMessage(text: string, max = MAX_MESSAGE_LENGTH): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let cut = window.lastIndexOf("\n");
    if (cut < max / 2) cut = window.lastIndexOf(" ");
    if (cut < max / 2) cut = max;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

export class TelegramApi {
  constructor(private readonly token: string) {}

  async call<T>(method: string, body: Record<string, unknown>): Promise<T> {
    const response = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return this.result<T>(method, response);
  }

  private async result<T>(method: string, response: Response): Promise<T> {
    const data = (await response.json().catch(() => ({ ok: false }))) as {
      ok: boolean;
      result?: T;
      description?: string;
      parameters?: { retry_after?: number };
    };
    if (!data.ok) {
      throw new TelegramError(method, response.status, data.description ?? "unknown error", data.parameters?.retry_after);
    }
    return data.result as T;
  }

  sendMessage(
    chatId: number | string,
    text: string,
    options: { replyToMessageId?: number; keyboard?: InlineKeyboard; html?: boolean } = {},
  ) {
    return this.call<TelegramMessage>("sendMessage", {
      chat_id: chatId,
      text,
      ...(options.replyToMessageId === undefined
        ? {}
        : { reply_parameters: { message_id: options.replyToMessageId, allow_sending_without_reply: true } }),
      ...(options.keyboard === undefined ? {} : { reply_markup: options.keyboard }),
      ...(options.html ? { parse_mode: "HTML", link_preview_options: { is_disabled: true } } : {}),
    });
  }

  /** Sends an image as a photo (multipart upload). Telegram allows a caption of up to 1024 characters. */
  async sendPhoto(
    chatId: number | string,
    image: Uint8Array,
    options: { caption?: string; replyToMessageId?: number; keyboard?: InlineKeyboard; html?: boolean; mediaType?: string } = {},
  ) {
    const form = new FormData();
    const mediaType = options.mediaType ?? "image/png";
    form.append("chat_id", String(chatId));
    form.append("photo", new Blob([image], { type: mediaType }), mediaType === "image/png" ? "image.png" : "image.jpg");
    if (options.caption) form.append("caption", options.caption.slice(0, MAX_CAPTION_LENGTH));
    if (options.html) form.append("parse_mode", "HTML");
    if (options.keyboard) form.append("reply_markup", JSON.stringify(options.keyboard));
    if (options.replyToMessageId !== undefined) {
      form.append("reply_parameters", JSON.stringify({ message_id: options.replyToMessageId, allow_sending_without_reply: true }));
    }
    const response = await fetch(`https://api.telegram.org/bot${this.token}/sendPhoto`, { method: "POST", body: form });
    return this.result<TelegramMessage>("sendPhoto", response);
  }

  /** Shows "<bot> is typing..." in the chat for about 5 seconds, or until the bot sends a message. */
  sendTyping(chatId: number | string) {
    return this.call<boolean>("sendChatAction", { chat_id: chatId, action: "typing" });
  }

  /** Replaces a photo's caption. Leaving out the keyboard removes the buttons. */
  editMessageCaption(chatId: number | string, messageId: number | string, caption: string, keyboard?: InlineKeyboard) {
    return this.call<unknown>("editMessageCaption", {
      chat_id: chatId,
      message_id: Number(messageId),
      caption: caption.slice(0, MAX_CAPTION_LENGTH),
      ...(keyboard === undefined ? {} : { reply_markup: keyboard }),
    });
  }

  /** Replaces a message's text. Leaving out the keyboard removes the buttons. */
  editMessageText(chatId: number | string, messageId: number | string, text: string, keyboard?: InlineKeyboard) {
    return this.call<unknown>("editMessageText", {
      chat_id: chatId,
      message_id: Number(messageId),
      text,
      link_preview_options: { is_disabled: true },
      ...(keyboard === undefined ? {} : { reply_markup: keyboard }),
    });
  }

  /** Shows a short notice to the person who tapped a button. */
  answerCallbackQuery(callbackQueryId: string, text: string) {
    return this.call<boolean>("answerCallbackQuery", { callback_query_id: callbackQueryId, text });
  }

  getFile(fileId: string) {
    return this.call<{ file_id: string; file_size?: number; file_path?: string }>("getFile", { file_id: fileId });
  }

  /** Downloads a file found with getFile. */
  async downloadFile(filePath: string): Promise<Uint8Array> {
    const response = await fetch(`https://api.telegram.org/file/bot${this.token}/${filePath}`);
    if (!response.ok) throw new Error(`Telegram file download failed (${response.status})`);
    return new Uint8Array(await response.arrayBuffer());
  }

  /** Everyone in the chat, bots included. */
  getChatMemberCount(chatId: number | string) {
    return this.call<number>("getChatMemberCount", { chat_id: chatId });
  }

  getChatAdministrators(chatId: number | string) {
    return this.call<Array<{ user: TelegramUser; status: string }>>("getChatAdministrators", { chat_id: chatId });
  }

  getMe() {
    return this.call<TelegramUser>("getMe", {});
  }

  setWebhook(url: string, secretToken: string) {
    return this.call<boolean>("setWebhook", {
      url,
      secret_token: secretToken,
      allowed_updates: ["message", "callback_query"],
    });
  }

  getWebhookInfo() {
    return this.call<Record<string, unknown>>("getWebhookInfo", {});
  }
}
