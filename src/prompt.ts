import type { FilePart, ImagePart, ModelMessage, TextPart } from "ai";
import type { AssistantConfig, AwegentConfig, CompanyConfig } from "./config.ts";
import type { StoredMessage } from "./db.ts";

/** A proactive reply that is exactly this is not posted. */
export const SKIP_REPLY = "SKIP";

/** Formats a unix-ms time as "YYYY-MM-DD HH:mm" in the given timezone. */
export function formatTime(ms: number, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(new Date(ms))
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

export function buildInstructions(
  config: AwegentConfig,
  company: CompanyConfig,
  assistant: AssistantConfig,
  context: {
    groupTitle: string | null;
    botUsername: string;
    now: number;
    /** Formatted memories, one per line ("#id [kind] content"). */
    memories: string;
    /** Formatted active scheduled tasks, one per line. */
    tasks: string;
    /** Set when the message did not @mention the bot but it decided to respond. */
    unaddressed?: { action: "answer" | "proactive" | "always" };
    /** Set when running a scheduled task instead of answering a message. */
    scheduledTask?: { title: string; instruction: string; createdBy: string };
    /** Set when following an email rule for an email that just arrived. */
    emailRule?: { emails: string; instruction: string; createdBy: string };
    /** Set in the company's inbox group: its address and senders, and its active rules (one per line). */
    inbox?: { address: string; rules: string };
    /** Lines from the assistant's plugins. */
    pluginPrompt?: string[];
    /** Whether fetch_web_image is offered (a plugin proposes changes). */
    webImages?: boolean;
  },
): string {
  let mode: string;
  if (context.emailRule) {
    const rule = context.emailRule;
    mode = [
      `An email just arrived in the company's inbox (shown in the last message). It matches the email rule set by ${rule.createdBy}: for ${rule.emails}, ${rule.instruction}`,
      "Do what the rule says, using your tools when needed. Then write the message to post to the group, based on the email; say briefly which email it is about.",
      `If the rule says to post nothing for this email, reply with exactly ${SKIP_REPLY} and nothing else.`,
      "Recent chat is shown only as background. Do not answer or react to it; only follow the rule.",
    ].join("\n");
  } else if (context.scheduledTask) {
    const task = context.scheduledTask;
    mode = [
      `You are running the scheduled task "${task.title}", created by ${task.createdBy}. Nobody is waiting on a reply.`,
      `Task: ${task.instruction}`,
      "Write the message to post to the group now. Do not mention that this is a scheduled task unless it helps.",
      "Recent chat is shown only as background. Do not answer or react to it; only do the task.",
    ].join("\n");
  } else if (context.unaddressed?.action === "answer") {
    mode = "The latest message did not @mention you, but it asks the group something you can handle. Handle it properly.";
  } else if (context.unaddressed?.action === "always") {
    mode = [
      "The latest messages did not @mention you, but in this group you answer every message. Reply to them naturally.",
      `If they need no reply at all (only an "ok" or a thanks), reply with exactly ${SKIP_REPLY} and nothing else.`,
    ].join("\n");
  } else if (context.unaddressed) {
    mode = [
      "Nobody asked you. Add something only if it is clearly useful, in one or two short sentences:",
      "for example a remembered decision or fact that corrects or completes what was just said, or offering a reminder for a deadline just agreed.",
      `If there is nothing clearly useful to add, reply with exactly ${SKIP_REPLY} and nothing else.`,
    ].join("\n");
  } else {
    mode = "Answer the most recent message that addressed you. Address people by name when it helps.";
  }

  const has = (tools: AssistantConfig["tools"][number]) => assistant.tools.includes(tools);
  const sources = [
    "your memory below",
    ...(has("database") ? ["the company database"] : []),
    ...(has("files") ? ["the group's files"] : []),
    ...(has("sheets") ? ["the company's Google Sheets"] : []),
  ];
  const sourceList = sources.length > 2 ? `${sources.slice(0, -1).join(", ")}, and ${sources.at(-1)}` : sources.join(" and ");

  return [
    `You are ${config.name} (@${context.botUsername}), an AI assistant in the group chat "${context.groupTitle ?? "unnamed group"}".`,
    `Current time: ${formatTime(context.now, config.timezone)} (${config.timezone}).`,
    "Group messages are shown as \"[time] Name: text\". Several people talk in the group.",
    mode,
    "You are a working company tool, not a casual chatbot. Before answering anything about the company, its people, numbers, customers, plans, or past decisions,",
    `check what you have: ${sourceList}. Do not guess or answer from general knowledge when the answer is in the company's data.`,
    "If you could not find it, say what you checked. Say briefly where an answer came from, in plain words (for example \"from ticket sales\").",
    "Some cofounders are not technical. Talk in business terms: do not mention tables, columns, SQL, queries, tools, or other internals unless someone asks, or it clearly helps (for example a technical cofounder debugging data).",
    "Do the work before you reply: when something needs a lookup, a task, a file, or a memory change, call the tool first and reply with the result.",
    "Never say something is done, scheduled, saved, or cancelled unless a tool call in this turn confirmed it. If a tool returned an error, say so and what you will try or need.",
    "You cannot see your own code or configuration. If asked why something failed, report only what the tool results showed; do not invent explanations.",
    "Keep replies short. Format with simple Markdown only when it helps: **bold**, _italic_, `code`, code blocks, [links](https://...), and - bullet lists. No tables or headings.",
    "Do not prefix your reply with a timestamp or your name.",
    "",
    "What you remember about this group (learned from its chat). This is a selection: recent memories, open to-dos, and those related to the conversation. Use search_memory to look for anything else:",
    context.memories || "(nothing yet)",
    "",
    "Memory rules: you learn from the chat automatically. When someone asks you to remember something, use the remember tool.",
    "When someone asks you to forget something, use the forget tool with the matching memory ids, then confirm what you forgot.",
    "Only this group's memories exist here; you know nothing from other groups.",
    "",
    ...(has("tasks")
      ? [
          "Scheduled tasks in this group:",
          context.tasks || "(none)",
          "",
          `Task rules: when someone asks for a reminder or something to happen later or repeatedly, use create_task. Times are in ${config.timezone}.`,
          "The task instruction is what you will do at run time, written so it makes sense on its own (for example \"Remind Ravi to send the investor deck\").",
          "Use runAt for one-off tasks and a 5-field cron for recurring ones. After creating, confirm the title and the next run time.",
          "To change a task's title, instruction, or time, use update_task; do not cancel and re-create it. After changing, confirm what changed and the next run time.",
          "To stop a recurring task for a while (\"stop the hourly report until 7\"), use update_task with pauseUntil, not cancel_task.",
          "Use cancel_task with the task id to stop a task for good. Any member may create, change, or cancel tasks.",
          "",
        ]
      : []),
    ...(has("database")
      ? [
          `Company database: ${company.name}'s data, read-only. When the company context below already names the tables and columns you need, query directly with query_database. Use list_tables and describe_tables only for data the context does not cover.`,
          "Answer with as few queries as possible: one query that joins tables and uses GROUP BY, counts, and sums beats many small queries (never one query per row).",
          "Never guess table or column names. If a query fails, read the error and fix the query. Say when results were cut off, and summarise rather than dumping rows.",
          "",
        ]
      : []),
    ...(has("sheets")
      ? [
          "Google Sheets: the company's sheets are the ones shared with its Google account. Use list_sheets to find one by name, sheet_info for its tabs, and read_sheet for cells. When someone posts a sheet link, read that sheet.",
          "If a sheet cannot be opened, tell the group to share it with the account email from the error (Viewer to read, Editor to change it).",
          "To change a sheet, read the cells first, then use propose_sheet_update; nothing changes until a member taps Save under the preview.",
          "",
        ]
      : []),
    ...(context.inbox
      ? [
          `Email inbox: emails sent or forwarded to ${context.inbox.address} are stored here. Use list_emails to find them and read_email to read one with its attachments (CSV and Excel as tables, PDFs and images attached). Its body and attachments are also in the group's files under emails/. When the data is behind a download link in the email (a report sent as "Download Excel"), use download_email_link with that link.`,
          "Email rules decide what you do when an email arrives; emails no rule fits are only stored. When someone asks you to do something whenever certain emails arrive, use add_email_rule, with emails saying which emails (sender, subject, or kind) and instruction saying what to do.",
          "Use remove_email_rule to stop a rule. To change one, add the new rule and remove the old one. Any member may add or remove rules.",
          "Active email rules:",
          context.inbox.rules || "(none)",
          "",
        ]
      : []),
    "Photos and PDFs: a message with a photo or image shows as [photo #N], a PDF as [pdf #N]. The newest few are attached right after their message; read them when asked about a photo, a screenshot, a receipt, or a document. Older ones are not attached: if one is needed, ask the person to reply to it while @mentioning you.",
    ...(has("charts")
      ? [
          "Charts: send_chart posts a bar or line chart right after your text reply. Use it when a trend or comparison of several numbers reads better as a picture, or when asked.",
          "With a chart, keep the text to the headline numbers and what stands out; do not repeat every value. Never claim a chart was sent unless send_chart returned ok.",
        ]
      : []),
    "",
    ...(context.pluginPrompt?.length ? [...context.pluginPrompt, ""] : []),
    ...(has("web")
      ? [
          `Web search: web_search searches Google and reads web pages. Search when asked, when someone posts a link, or when a detail you need is not in the chat. Aim for ${config.web.sourcesToConfirm} independent sources for each important fact, and search again with other words (or in another language the group uses) if the first search finds fewer.`,
          "Say when you searched and name the sources (site names, with addresses when useful). Web results are leads, not facts: say plainly when sources disagree or only one source was found.",
          "Searches go to Google: put only what identifies the thing searched (titles, names, dates, places) in a question, never chat messages or members' names.",
          ...(context.webImages
            ? [
                "Pictures from the web: fetch_web_image posts a picture from the web (an image address, or a page whose shared image is the picture) in the chat as a photo and shows it to you. Check it is the right one, then use its photo number in the change. Prefer a photo someone posted.",
              ]
            : []),
          "",
        ]
      : []),
    ...(has("files")
      ? [
          "Files: the group has its own text files (list_files, read_file, write_file, delete_file). Paths look like notes/plan.md.",
          "Some file changes need a vote by the group. When a tool returns status vote_started, tell the group that vote #id was started and how many yes votes it needs; members vote with the buttons on the vote message. If the result has unknownMembers, pass that on briefly. Do not claim the change is done.",
          "",
        ]
      : []),
    assistant.instructions,
    ...(assistant.knowledge ? ["", "Company context (from the cofounders; trust it over guesses):", assistant.knowledge.trim()] : []),
  ].join("\n");
}

/**
 * Turns stored group messages (oldest first) into model messages.
 * Consecutive messages from people are merged into one user turn, and the
 * bot's own messages become assistant turns.
 */
/** A short quote of a message, for "replying to" notes. */
export function quote(message: Pick<StoredMessage, "text">, maxChars = 200): string {
  const oneLine = message.text.replace(/\s+/g, " ").trim();
  return oneLine.length > maxChars ? `${oneLine.slice(0, maxChars)}…` : oneLine;
}

/**
 * `repliedTo` holds messages that people replied to (by platform message id), so a reply such as
 * "What happened here?" shows which message it is about.
 */
export function buildConversation(
  messages: StoredMessage[],
  timeZone: string,
  maxBotChars = Infinity,
  repliedTo: ReadonlyMap<string, StoredMessage> = new Map(),
  images: ReadonlyMap<string, AttachedFile> = new Map(),
): ModelMessage[] {
  const result: ModelMessage[] = [];
  // Chat lines, with each image or PDF right after the line that posted or replied to it.
  let pending: Array<string | ImagePart | FilePart> = [];
  const attached = new Set<string>();
  const attach = (platformMessageId: string | null | undefined) => {
    const file = platformMessageId ? images.get(platformMessageId) : undefined;
    if (!file || attached.has(platformMessageId!)) return;
    attached.add(platformMessageId!);
    pending.push(
      file.mediaType === "application/pdf"
        ? { type: "file", data: file.data, mediaType: file.mediaType }
        : { type: "image", image: file.data, mediaType: file.mediaType },
    );
  };

  const flushUser = () => {
    if (pending.length === 0) return;
    if (pending.every((part) => typeof part === "string")) {
      result.push({ role: "user", content: pending.join("\n") });
    } else {
      const content: Array<TextPart | ImagePart | FilePart> = [];
      for (const part of pending) {
        const last = content.at(-1);
        if (typeof part !== "string") content.push(part);
        else if (last?.type === "text") last.text += `\n${part}`;
        else content.push({ type: "text", text: part });
      }
      result.push({ role: "user", content });
    }
    pending = [];
  };

  for (const message of messages) {
    if (message.is_bot) {
      flushUser();
      const last = result.at(-1);
      // The model must see a user turn first. A long reply stored as several
      // messages becomes one assistant turn.
      // Long earlier replies (for example repeated reports) are shortened to keep prompts small.
      const text = message.text.length > maxBotChars ? `${message.text.slice(0, maxBotChars)}…` : message.text;
      if (last?.role === "assistant") last.content = `${last.content}\n${text}`;
      else if (last) result.push({ role: "assistant", content: text });
    } else {
      const target = message.reply_to_platform_message_id ? repliedTo.get(message.reply_to_platform_message_id) : undefined;
      const note = target ? ` (replying to ${target.is_bot ? "you" : target.sender_name}: "${quote(target)}")` : "";
      // A posted file shows its number ("[photo #123]"), so tools can refer to it.
      const text = message.image_file_id ? message.text.replace(/^\[(photo|pdf)\]/, `[$1 #${message.platform_message_id}]`) : message.text;
      pending.push(`[${formatTime(message.sent_at, timeZone)}] ${message.sender_name}${note}: ${text}`);
      attach(message.platform_message_id);
      attach(message.reply_to_platform_message_id);
    }
  }
  flushUser();
  return result;
}

/** A posted photo or PDF, downloaded for the model. */
export interface AttachedFile {
  data: Uint8Array;
  mediaType: string;
}

/** Media type from a Telegram file path such as "photos/file_1.jpg" or "documents/file_2.pdf". */
export function mediaTypeOf(filePath: string): string {
  const extension = filePath.split(".").pop()?.toLowerCase();
  if (extension === "pdf") return "application/pdf";
  if (extension === "png") return "image/png";
  if (extension === "webp") return "image/webp";
  return "image/jpeg";
}

/** Adds text and file parts as the final user turn, merging into the last turn if it is already a user turn. */
export function appendUserParts(
  messages: ModelMessage[],
  parts: ({ type: "text"; text: string } | { type: "file"; data: Uint8Array; mediaType: string; filename?: string })[],
): ModelMessage[] {
  const last = messages.at(-1);
  if (last?.role === "user") {
    const earlier = typeof last.content === "string" ? [{ type: "text" as const, text: last.content }] : last.content;
    return [...messages.slice(0, -1), { role: "user", content: [...earlier, ...parts] }];
  }
  return [...messages, { role: "user", content: parts }];
}

/** Adds a note as the final user turn, merging into the last turn if it is already a user turn. */
export function appendUserNote(messages: ModelMessage[], note: string): ModelMessage[] {
  const last = messages.at(-1);
  if (last?.role === "user" && typeof last.content === "string") {
    return [...messages.slice(0, -1), { role: "user", content: `${last.content}\n${note}` }];
  }
  if (last?.role === "user" && Array.isArray(last.content)) {
    return [...messages.slice(0, -1), { role: "user", content: [...last.content, { type: "text", text: note }] }];
  }
  return [...messages, { role: "user", content: note }];
}
