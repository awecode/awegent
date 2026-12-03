import { describe, expect, it } from "vitest";
import type { StoredMessage } from "../src/db.ts";
import { appendUserNote, buildConversation, formatTime, mediaTypeOf } from "../src/prompt.ts";

let nextId = 1;
function stored(sender: string, text: string, isBot = false, sentAt = Date.UTC(2026, 10, 6, 12, 0)): StoredMessage {
  const id = nextId++;
  return {
    id,
    group_id: "telegram:-100",
    platform_message_id: String(id),
    sender_id: sender,
    sender_name: sender,
    is_bot: isBot ? 1 : 0,
    text,
    reply_to_platform_message_id: null,
    sent_at: sentAt,
  };
}

describe("formatTime", () => {
  it("shows Kathmandu time (UTC+5:45)", () => {
    expect(formatTime(Date.UTC(2026, 10, 6, 12, 0), "Asia/Kathmandu")).toBe("2026-11-06 17:45");
  });
});

describe("buildConversation", () => {
  it("merges consecutive people into one user turn and maps the bot to assistant", () => {
    const result = buildConversation(
      [stored("Asha", "hi"), stored("Ravi", "@bot status?"), stored("awegent", "All good.", true), stored("Asha", "thanks")],
      "UTC",
    );
    expect(result).toEqual([
      { role: "user", content: "[2026-11-06 12:00] Asha: hi\n[2026-11-06 12:00] Ravi: @bot status?" },
      { role: "assistant", content: "All good." },
      { role: "user", content: "[2026-11-06 12:00] Asha: thanks" },
    ]);
  });

  it("drops bot messages before the first user turn", () => {
    const result = buildConversation([stored("awegent", "earlier reply", true), stored("Asha", "hello")], "UTC");
    expect(result).toEqual([{ role: "user", content: "[2026-11-06 12:00] Asha: hello" }]);
  });

  it("joins a reply split into several messages into one assistant turn", () => {
    const result = buildConversation(
      [stored("Asha", "long answer please"), stored("awegent", "part 1", true), stored("awegent", "part 2", true)],
      "UTC",
    );
    expect(result[1]).toEqual({ role: "assistant", content: "part 1\npart 2" });
  });

  it("shortens the bot's long earlier messages", () => {
    const result = buildConversation([stored("Asha", "report?"), stored("awegent", "x".repeat(20), true)], "UTC", 10);
    expect(result[1]).toEqual({ role: "assistant", content: `${"x".repeat(10)}…` });
  });

  it("shows which message a reply refers to", () => {
    const apology = { ...stored("awegent", "Sorry, I couldn't reply just now.", true), platform_message_id: "272" };
    const question = { ...stored("Gita", "What happened here?"), reply_to_platform_message_id: "272" };
    const result = buildConversation([question], "UTC", Infinity, new Map([["272", apology]]));
    expect(result[0]!.content).toBe(
      '[2026-11-06 12:00] Gita (replying to you: "Sorry, I couldn\'t reply just now."): What happened here?',
    );
  });
});

describe("images in the conversation", () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const png = { data: bytes, mediaType: "image/png" };

  it("puts an image right after the line that posted it", () => {
    const photo = stored("Asha", "[photo] receipt");
    const ask = stored("Ravi", "@bot how much is it?");
    const result = buildConversation([photo, ask], "UTC", Infinity, new Map(), new Map([[photo.platform_message_id, png]]));
    expect(result).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "[2026-11-06 12:00] Asha: [photo] receipt" },
          { type: "image", image: bytes, mediaType: "image/png" },
          { type: "text", text: "[2026-11-06 12:00] Ravi: @bot how much is it?" },
        ],
      },
    ]);
    expect(appendUserNote(result, "due").at(-1)).toMatchObject({ content: [{}, {}, {}, { type: "text", text: "due" }] });
  });

  it("attaches an older replied-to photo once, after the reply", () => {
    const old = stored("Asha", "[photo]");
    const ask = { ...stored("Ravi", "@bot what is this?"), reply_to_platform_message_id: old.platform_message_id };
    const result = buildConversation(
      [ask],
      "UTC",
      Infinity,
      new Map([[old.platform_message_id, old]]),
      new Map([[old.platform_message_id, png]]),
    );
    expect(result[0]!.content).toEqual([
      { type: "text", text: '[2026-11-06 12:00] Ravi (replying to Asha: "[photo]"): @bot what is this?' },
      { type: "image", image: bytes, mediaType: "image/png" },
    ]);
  });
});

describe("numbered files in the conversation", () => {
  it("shows the message number of a posted photo or PDF", () => {
    const photo = { ...stored("Asha", "[photo] cover"), image_file_id: "f1" };
    const pdf = { ...stored("Asha", "[pdf] programme"), image_file_id: "f2" };
    const pdfBytes = new Uint8Array([9]);
    const result = buildConversation([photo, pdf], "UTC", Infinity, new Map(), new Map([[pdf.platform_message_id, { data: pdfBytes, mediaType: "application/pdf" }]]));
    expect(result[0]!.content).toEqual([
      { type: "text", text: `[2026-11-06 12:00] Asha: [photo #${photo.platform_message_id}] cover\n[2026-11-06 12:00] Asha: [pdf #${pdf.platform_message_id}] programme` },
      { type: "file", data: pdfBytes, mediaType: "application/pdf" },
    ]);
  });

  it("reads the media type from the Telegram file path", () => {
    expect(mediaTypeOf("documents/file_2.pdf")).toBe("application/pdf");
    expect(mediaTypeOf("photos/file_1.jpg")).toBe("image/jpeg");
    expect(mediaTypeOf("documents/file_3.PNG")).toBe("image/png");
  });
});
