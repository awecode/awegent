import { describe, expect, it } from "vitest";
import {
  addsBot,
  botIdFromToken,
  attachmentOf,
  mentionsBot,
  messageText,
  shouldReply,
  sendRetry,
  splitMessage,
  TelegramError,
  type TelegramMessage,
} from "../src/telegram.ts";

const bot = { id: 999, username: "awegent_bot" };

function message(overrides: Partial<TelegramMessage> = {}): TelegramMessage {
  return {
    message_id: 1,
    from: { id: 1, is_bot: false, first_name: "Asha" },
    chat: { id: -100, type: "supergroup", title: "Founders" },
    date: 1_700_000_000,
    text: "hello",
    ...overrides,
  };
}

describe("botIdFromToken", () => {
  it("reads the id before the colon", () => {
    expect(botIdFromToken("123456:ABC-def")).toBe(123456);
  });
  it("rejects a malformed token", () => {
    expect(() => botIdFromToken("nope")).toThrow();
  });
});

describe("mentionsBot", () => {
  it("matches an @mention entity, ignoring case", () => {
    const text = "hey @Awegent_Bot what's up";
    expect(mentionsBot(message({ text, entities: [{ type: "mention", offset: 4, length: 12 }] }), bot.username)).toBe(true);
  });
  it("ignores mentions of other users", () => {
    const text = "hey @someone";
    expect(mentionsBot(message({ text, entities: [{ type: "mention", offset: 4, length: 8 }] }), bot.username)).toBe(false);
  });
  it("matches a command addressed to the bot", () => {
    const text = "/ask@awegent_bot status?";
    expect(mentionsBot(message({ text, entities: [{ type: "bot_command", offset: 0, length: 16 }] }), bot.username)).toBe(true);
  });
  it("does not match the username as plain text without an entity", () => {
    expect(mentionsBot(message({ text: "@awegent_bot" }), bot.username)).toBe(false);
  });
  it("uses UTF-16 offsets, so emoji before the mention still match", () => {
    const text = "😀 @awegent_bot hi";
    expect(mentionsBot(message({ text, entities: [{ type: "mention", offset: 3, length: 12 }] }), bot.username)).toBe(true);
  });
});

describe("shouldReply", () => {
  const mention = message({ text: "@awegent_bot hi", entities: [{ type: "mention", offset: 0, length: 12 }] });
  const replyToBot = message({ reply_to_message: message({ message_id: 0, from: { id: 999, is_bot: true, first_name: "awegent" } }) });

  it("replies to a mention when configured", () => {
    expect(shouldReply(mention, bot, ["mention"])).toBe(true);
  });
  it("replies to a reply to the bot when configured", () => {
    expect(shouldReply(replyToBot, bot, ["reply"])).toBe(true);
    expect(shouldReply(replyToBot, bot, ["mention"])).toBe(false);
  });
  it("stays quiet on ordinary messages", () => {
    expect(shouldReply(message(), bot, ["mention", "reply"])).toBe(false);
  });
  it("never replies to other bots", () => {
    const fromBot = { ...mention, from: { id: 5, is_bot: true, first_name: "Other" } };
    expect(shouldReply(fromBot, bot, ["mention", "reply"])).toBe(false);
  });
});

describe("splitMessage", () => {
  it("keeps short text as one chunk", () => {
    expect(splitMessage("hi")).toEqual(["hi"]);
  });
  it("splits on line breaks and keeps every chunk within the limit", () => {
    const text = Array.from({ length: 10 }, (_, i) => `line ${i} ${"x".repeat(20)}`).join("\n");
    const chunks = splitMessage(text, 64);
    expect(chunks.every((c) => c.length <= 64)).toBe(true);
    expect(chunks.join("\n")).toBe(text);
  });
  it("hard-cuts text with no spaces", () => {
    const chunks = splitMessage("a".repeat(150), 64);
    expect(chunks.map((c) => c.length)).toEqual([64, 64, 22]);
  });
});

describe("addsBot", () => {
  it("is true when the bot is among the new members", () => {
    const added = message({ text: undefined, new_chat_members: [{ id: 999, is_bot: true, first_name: "Bot", username: "Awegent_Bot" }] });
    expect(addsBot(added, bot.username)).toBe(true);
  });
  it("is true when a group is created with the bot in it", () => {
    expect(addsBot(message({ text: undefined, group_chat_created: true }), bot.username)).toBe(true);
  });
  it("is false for people joining", () => {
    expect(addsBot(message({ new_chat_members: [{ id: 5, is_bot: false, first_name: "Ravi" }] }), bot.username)).toBe(false);
  });
});

describe("photos", () => {
  const base = { message_id: 1, chat: { id: -1, type: "group" as const }, date: 0 };
  const sizes = [
    { file_id: "small", width: 90, height: 60 },
    { file_id: "medium", width: 1280, height: 853 },
    { file_id: "large", width: 2560, height: 1706 },
  ];

  it("picks the largest photo size that fits", () => {
    expect(attachmentOf({ ...base, photo: sizes }, 1280)).toEqual({ fileId: "medium", kind: "photo" });
    expect(attachmentOf({ ...base, photo: sizes }, 50)).toEqual({ fileId: "small", kind: "photo" });
  });

  it("accepts images and PDFs sent as files and ignores other files", () => {
    expect(attachmentOf({ ...base, document: { file_id: "png", mime_type: "image/png" } }, 1280)).toEqual({ fileId: "png", kind: "photo" });
    expect(attachmentOf({ ...base, document: { file_id: "pdf", mime_type: "application/pdf" } }, 1280)).toEqual({ fileId: "pdf", kind: "pdf" });
    expect(attachmentOf({ ...base, document: { file_id: "doc", mime_type: "application/msword" } }, 1280)).toBeNull();
    expect(attachmentOf({ ...base, text: "hi" }, 1280)).toBeNull();
  });

  it("reads the caption and finds a mention in it", () => {
    const message: TelegramMessage = {
      ...base,
      photo: sizes,
      caption: "@acme_os_bot what is this?",
      caption_entities: [{ type: "mention", offset: 0, length: 12 }],
    };
    expect(messageText(message)).toBe("@acme_os_bot what is this?");
    expect(mentionsBot(message, "acme_os_bot")).toBe(true);
  });
});

describe("sendRetry", () => {
  const options = { quickAttempts: 6, laterRetryMinutes: [5, 15, 60] };
  const serverError = new TelegramError("sendMessage", 502, "Bad Gateway");

  it("retries quickly first, doubling the wait", () => {
    expect(sendRetry(serverError, 1, 0, options)).toEqual({ kind: "wait", ms: 1000 });
    expect(sendRetry(new TypeError("fetch failed"), 3, 0, options)).toEqual({ kind: "wait", ms: 4000 });
  });

  it("waits as long as a rate limit asks, at most 30 s", () => {
    expect(sendRetry(new TelegramError("sendMessage", 429, "Too Many Requests", 7), 1, 0, options)).toEqual({ kind: "wait", ms: 7000 });
    expect(sendRetry(new TelegramError("sendMessage", 429, "Too Many Requests", 300), 1, 0, options)).toEqual({ kind: "wait", ms: 30_000 });
  });

  it("then tries later, then gives up", () => {
    expect(sendRetry(serverError, 6, 0, options)).toEqual({ kind: "later", minutes: 5 });
    expect(sendRetry(serverError, 6, 2, options)).toEqual({ kind: "later", minutes: 60 });
    expect(sendRetry(serverError, 6, 3, options)).toEqual({ kind: "drop", reason: "gave up" });
  });

  it("drops what Telegram refuses outright", () => {
    expect(sendRetry(new TelegramError("sendMessage", 403, "Forbidden: bot was kicked"), 1, 0, options)).toEqual({ kind: "drop", reason: "refused" });
    expect(sendRetry(new TelegramError("sendMessage", 400, "Bad Request: chat not found"), 1, 0, options)).toEqual({ kind: "drop", reason: "refused" });
  });
});
