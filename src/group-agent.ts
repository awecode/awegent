import { Agent } from "agents";
import { Output, generateText, isStepCount, tool, type ToolSet } from "ai";
import { z } from "zod";
import type { AssistantConfig, ChimeInMode, CompanyConfig } from "./config.ts";
import { config } from "./active-config.ts";
import {
  type Proposal,
  type ProposalAction,
  type Voter,
  castVote,
  closeProposal,
  getProposal,
  insertProposal,
  listMembers,
  listOpenProposals,
  listVotes,
  parseVoteData,
  renderProposal,
  requiredYes,
  setProposalResult,
  setVoteMessageId,
  tally,
  unknownMembersNote,
  upsertMember,
  voteKeyboard,
} from "./approvals.ts";
import { changeKindOf, databaseUrl, googleKeyOf, hasTools, pluginsOf, proposesChanges, setupForChat } from "./companies.ts";
import {
  SHEET_CHANGE_KIND,
  type SheetChange,
  appendRows,
  fitSheetRows,
  listSheets,
  readRange,
  sheetChangePreview,
  sheetChangeProblem,
  sheetInfo,
  spreadsheetId,
  updateRange,
} from "./sheets.ts";
import {
  type ChangeButton,
  type ChangeKind,
  type Choice,
  type CropBox,
  type StoredChange,
  accountFor,
  changeKeyboard,
  changeStatusText,
  claimChange,
  expireChanges,
  finishChange,
  getChange,
  insertChange,
  openChoices,
  parseChangeData,
  setPreviewMessageId,
  trimFor,
  updatePendingChange,
} from "./changes.ts";
import { fetchWebImage, hostOf, searchWeb } from "./web.ts";
import { type ChartSpec, chartProblem, chartSchema, renderChartSvg } from "./chart.ts";
import { svgToPng } from "./chart-png.ts";
import { decideChimeIn } from "./chime-in.ts";
import {
  type EmailModelPart,
  type EmailRule,
  type StoredAttachment,
  addEmailAttachment,
  addEmailRule,
  attachmentForModel,
  describeEmailRule,
  downloadLinkedFile,
  linksIn,
  describeInbox,
  emailForModel,
  getEmail,
  listEmailRules,
  listEmails,
  removeEmailRule,
  setEmailStatus,
} from "./email.ts";
import {
  cleanFilePath,
  createTextFile,
  deleteFile,
  fileEtag,
  listFiles,
  readTextFile,
  replaceTextFile,
} from "./files.ts";
import {
  type StoredMessage,
  countMessagesBetween,
  deleteMessagesBefore,
  getGroup,
  getLatestMessageId,
  getMessage,
  getMessagesAfter,
  getRecentMessages,
  hasBotReply,
  insertMessage,
  setRetentionMonth,
  updateMessageText,
  upsertGroup,
} from "./db.ts";
import { answerWithoutTools, describeError, languageModel, thinkingOptions, withFallback } from "./llm.ts";
import {
  chatQuery,
  deleteMemoryVectors,
  searchMemories,
  selectMemories,
  syncMemoryVectors,
} from "./memory-search.ts";
import { escapeHtml, markdownToTelegramHtml } from "./markdown.ts";
import type pg from "pg";
import { type TableInfo, describeTables, filterTables, listTables, runCodeQuery, runReadQuery, withClient } from "./postgres.ts";
import {
  MEMORY_KINDS,
  addMemory,
  applyMemoryChanges,
  forgetMemories,
  formatMemories,
  listMemories,
  proposeMemoryChanges,
} from "./memory.ts";
import {
  type AttachedFile,
  SKIP_REPLY,
  appendUserNote,
  appendUserParts,
  buildConversation,
  buildInstructions,
  formatTime,
  mediaTypeOf,
} from "./prompt.ts";
import {
  type Task,
  describeTask,
  getTask,
  isFrequent,
  insertTask,
  listActiveTasks,
  nextCronRun,
  planTaskUpdate,
  type TaskUpdateInput,
  updateTaskDetails,
  resolveSchedule,
  retryTime,
  setTaskSchedule,
} from "./tasks.ts";
import {
  type BotIdentity,
  type TelegramCallbackQuery,
  type TelegramMessage,
  TelegramApi,
  MAX_CHUNK_LENGTH,
  botIdFromToken,
  displayName,
  attachmentOf,
  isFormattingError,
  MAX_CAPTION_LENGTH,
  sendRetry,
  messageText,
  shouldReply,
  splitMessage,
  type InlineKeyboard,
} from "./telegram.ts";
import { retentionPlan } from "./time.ts";

export function telegramGroupId(chatId: number | string): string {
  return `telegram:${chatId}`;
}

/** An email tool's result as model input: its text and files, or the error. */
function emailPartsOutput(output: { ok: true; parts: EmailModelPart[] } | { ok: false; error: string; parts: EmailModelPart[] }) {
  if (!output.ok) return { type: "error-text" as const, value: output.error };
  return {
    type: "content" as const,
    value: output.parts.map((part) =>
      part.type === "text"
        ? { type: "text" as const, text: part.text }
        : { type: "file" as const, data: { type: "data" as const, data: part.data }, mediaType: part.mediaType, filename: part.filename },
    ),
  };
}

function chatIdOf(groupId: string): string {
  return groupId.slice("telegram:".length);
}

interface GroupState {
  /** Pending chime-in check, replaced by every new message. */
  chimeInScheduleId?: string;
  /** Last unasked (proactive) message, for the cooldown. */
  lastChimeInAt?: number;
  /** Chime-in mode a member set from the chat; replaces the config's until set back to "default". */
  chimeInMode?: ChimeInMode;
}

interface ReplyPayload {
  chatId: number;
  platformMessageId: string;
  /** Set when the message did not @mention the bot but the chime-in check decided to respond, or the mode is "always". */
  unaddressed?: { action: "answer" | "proactive" | "always" };
}

interface SendPayload {
  chatId: number | string;
  text: string;
  replyToPlatformMessageId?: string;
  /** Set on later retries (see deliver). */
  lateAttempt?: number;
}

interface TaskRunPayload {
  taskId: number;
  /** Set on the one retry after a failed run. */
  retry?: boolean;
}

interface ChartPayload {
  chatId: number | string;
  chart: ChartSpec;
  replyToPlatformMessageId?: string;
  lateAttempt?: number;
}

interface VoteMessagePayload {
  proposalId: number;
  lateAttempt?: number;
}

/** Stands in for a database client when the company has none; any use fails with a clear message. */
const NO_DATABASE = new Proxy({} as pg.Client, {
  get() {
    throw new Error("This company has no database.");
  },
});

/** Charts one reply may post. */
const MAX_CHARTS_PER_REPLY = 3;

/** Change previews one reply may post. */
const MAX_CHANGES_PER_REPLY = 5;

interface ChangePreviewPayload {
  changeId: number;
  chatId: number | string;
  replyToPlatformMessageId?: string;
  /** The reply's own text, shown above the preview so the reply and preview are one message. */
  note?: string;
  lateAttempt?: number;
}

/** A reply text longer than this is posted on its own instead of above the preview. */
const MAX_PREVIEW_NOTE = 600;

interface ApplyChangePayload {
  changeId: number;
  /** The account (the company's `changeAccounts`) of the member who tapped Save. */
  actAs: string;
}

/** Telegram sends are retried for about a minute before giving up. */
// Sends retry in deliver(), not in the queue: a queue retry after the message went out but the
// D1 write failed would post it twice.
const NO_QUEUE_RETRY = { maxAttempts: 1 };

/** Quick tries of one send before falling back to later retries (1, 2, 4, 8, 16 s apart). */
const QUICK_SEND_ATTEMPTS = 6;

/** Messages turned into memories per model call. */
const EXTRACTION_BATCH = 200;

/** One instance per group chat. Its name is the group id, for example "telegram:-100123". */
export class GroupAgent extends Agent<Env, GroupState> {
  initialState: GroupState = {};

  async onStart(): Promise<void> {
    // Same arguments every time, so this does not create duplicates.
    await this.scheduleEvery(config.memory.extractEveryMinutes * 60, "maintain");
  }

  private get bot(): BotIdentity {
    return { id: botIdFromToken(this.env.NUXT_TELEGRAM_BOT_TOKEN), username: this.env.NUXT_TELEGRAM_BOT_USERNAME };
  }

  /**
   * This group's assistant from awegent.config.ts. Null when the group is no longer listed there:
   * then it does nothing, even for tasks it scheduled earlier.
   */
  private get assistant(): AssistantConfig | null {
    return setupForChat(chatIdOf(this.name))?.assistant ?? null;
  }

  /** When the bot speaks unmentioned here: the mode set from the chat, else the config's. "mentions" when unlisted. */
  private get chimeInMode(): ChimeInMode {
    const setup = setupForChat(chatIdOf(this.name));
    if (!setup) return "mentions";
    return this.state.chimeInMode ?? setup.chimeIn;
  }

  /**
   * This group's company. Everything the group's tools reach (database, plugins, Save accounts)
   * comes from it. Throws when the group is no longer listed; callers have checked the assistant first.
   */
  private get company(): CompanyConfig {
    const setup = setupForChat(chatIdOf(this.name));
    if (!setup) throw new Error(`Group ${this.name} is not listed by any company.`);
    return setup.company;
  }

  /** A kind of change from this group's company's plugins, or the core's sheet change. */
  private changeKind(key: string): ChangeKind | undefined {
    if (key === SHEET_CHANGE_KIND && this.company.googleServiceAccount) return this.sheetChangeKind();
    return changeKindOf(this.company, key);
  }

  /**
   * The tools an assistant has. `requester` is the member being answered; scheduled task runs
   * have none and get read-only tools (no task changes, no file writes).
   */
  private toolsFor(assistant: AssistantConfig, charts: ChartSpec[], requester: Voter | null, changes: number[] = []): ToolSet {
    const has = (tools: AssistantConfig["tools"][number]) => hasTools(assistant, tools);
    return {
      ...this.memoryTools(),
      ...(has("tasks") && requester ? this.taskTools(requester) : {}),
      ...(has("files") ? (requester ? this.fileTools(requester) : this.fileReadTools()) : {}),
      ...(has("database") ? this.databaseTools() : {}),
      ...(has("sheets") ? this.sheetsTools(requester, changes) : {}),
      ...(has("charts") ? this.chartTools(charts) : {}),
      ...(has("web") ? this.webTools(proposesChanges(this.company, assistant) && requester !== null) : {}),
      ...this.pluginReadTools(assistant),
      ...(requester ? this.pluginTools(assistant, requester, changes) : {}),
      ...(requester ? this.chimeInTools() : {}),
      ...(this.isInbox ? this.emailTools(requester) : {}),
    };
  }

  /** The model, with each call that finds it out of capacity or too slow redone on the fallback model. */
  private model(modelId = this.assistant?.model ?? this.env.NUXT_AI_MODEL, purpose = "reply") {
    const fallback = this.fallbackModelId(modelId);
    return withFallback(languageModel(this.env, modelId), fallback ? languageModel(this.env, fallback) : null, (error) =>
      console.warn(JSON.stringify({ event: "model-fallback", group: this.name, model: fallback, for: purpose, error: describeError(error) })),
    );
  }

  /** NUXT_AI_FALLBACK_MODEL, or null when it is empty or the same as the model that failed. */
  private fallbackModelId(failedModelId = this.assistant?.model ?? this.env.NUXT_AI_MODEL): string | null {
    const fallback = this.env.NUXT_AI_FALLBACK_MODEL;
    return fallback && fallback !== failedModelId ? fallback : null;
  }

  // ---------- Incoming messages ----------

  /** Stores an incoming group message, then queues a reply or a chime-in check. */
  async receiveTelegramMessage(message: TelegramMessage): Promise<void> {
    if (!message.from) return;
    const groupId = this.name;

    await upsertGroup(this.env.DB, {
      id: groupId,
      platform: "telegram",
      platformChatId: String(message.chat.id),
      title: message.chat.title ?? null,
    });
    await this.trackMembers(message);
    const caption = messageText(message);
    const attachment = config.context.imagesInPrompt > 0 ? attachmentOf(message, config.context.imageMaxSide) : null;
    if (!caption && !attachment) return;

    const isNew = await insertMessage(this.env.DB, {
      groupId,
      platformMessageId: String(message.message_id),
      senderId: String(message.from.id),
      senderName: displayName(message.from),
      isBot: message.from.is_bot,
      // "[photo]" or "[pdf]" keeps the file visible in every place that reads stored text (memory, chime-in).
      text: attachment ? `[${attachment.kind}]${caption ? ` ${caption}` : ""}` : caption,
      replyToPlatformMessageId: message.reply_to_message ? String(message.reply_to_message.message_id) : null,
      sentAt: message.date * 1000,
      imageFileId: attachment?.fileId ?? null,
    });
    if (!isNew || message.from.is_bot) return;

    const payload: ReplyPayload = { chatId: message.chat.id, platformMessageId: String(message.message_id) };
    if (shouldReply(message, this.bot, config.channels.telegram.replyOn)) {
      await this.cancelChimeIn();
      await this.queue("reply", payload, { id: `reply:${payload.platformMessageId}` });
    } else if (this.chimeInMode !== "mentions") {
      await this.cancelChimeIn();
      const schedule = await this.schedule(config.chimeIn.waitSeconds, "considerChimeIn", payload);
      this.setState({ ...this.state, chimeInScheduleId: schedule.id });
    }
  }

  /** Keeps the member list current: senders, people who join, and people who leave. Bots are skipped. */
  private async trackMembers(message: TelegramMessage): Promise<void> {
    const groupId = this.name;
    const people = [
      ...(message.from ? [{ user: message.from, status: "member" as const }] : []),
      ...(message.new_chat_members ?? []).map((user) => ({ user, status: "member" as const })),
      ...(message.left_chat_member ? [{ user: message.left_chat_member, status: "left" as const }] : []),
    ];
    for (const { user, status } of people) {
      if (user.is_bot) continue;
      await upsertMember(this.env.DB, { groupId, userId: String(user.id), name: displayName(user), status });
    }
  }

  /** A tap on a vote button. */
  async receiveTelegramCallback(query: TelegramCallbackQuery): Promise<void> {
    const telegram = new TelegramApi(this.env.NUXT_TELEGRAM_BOT_TOKEN);
    const answer = (text: string) =>
      telegram.answerCallbackQuery(query.id, text).catch((error) => console.error("answerCallbackQuery failed", error));

    const changeButton = parseChangeData(query.data);
    if (changeButton) return this.receiveChangeButton(query, changeButton, answer);

    const parsed = parseVoteData(query.data);
    if (!parsed) return void (await answer("Unknown button."));
    const proposal = await getProposal(this.env.DB, this.name, parsed.proposalId);
    if (!proposal) return void (await answer("This vote no longer exists."));
    if (proposal.status !== "open") return void (await answer("This vote is closed."));
    if (Date.now() >= proposal.expires_at) {
      await answer("This vote has expired.");
      return this.expireProposal(proposal);
    }
    const voters = JSON.parse(proposal.voters) as Voter[];
    const voter = voters.find((v) => v.id === String(query.from.id));
    if (!voter) return void (await answer("Only group members at the time of the request can vote."));

    await castVote(this.env.DB, proposal.id, voter, parsed.vote);
    await answer(parsed.vote === "yes" ? "You voted to approve." : "You voted to reject.");
    await this.settleProposal(proposal.id);
  }

  // ---------- Replies ----------

  /**
   * Queue callback: answers one stored message. It only generates the text;
   * sending is queued separately, so a failed send never calls the model again.
   */
  async reply(payload: ReplyPayload): Promise<void> {
    const groupId = this.name;
    if (await hasBotReply(this.env.DB, groupId, payload.platformMessageId)) return;

    const trigger = await getMessage(this.env.DB, groupId, payload.platformMessageId);
    const assistant = this.assistant;
    if (!trigger || !assistant) return;

    let text: string;
    const charts: ChartSpec[] = [];
    const changes: number[] = [];
    try {
      text = await this.whileTyping(payload.chatId, () => this.generate({
        assistant,
        upToMessageId: trigger.id,
        unaddressed: payload.unaddressed,
        tools: this.toolsFor(assistant, charts, { id: trigger.sender_id, name: trigger.sender_name }, changes),
      }));
    } catch (error) {
      console.error("LLM call failed", describeError(error));
      if (payload.unaddressed && payload.unaddressed.action !== "answer") return; // Nobody asked, so stay quiet.
      text = "Sorry, I couldn't reply just now. Please try again in a moment.";
      charts.length = 0;
      changes.length = 0; // Their previews are never posted and expire unsaved.
    }

    // Unasked, the model may conclude there is nothing worth adding.
    if (payload.unaddressed && payload.unaddressed.action !== "answer" && text.trim() === SKIP_REPLY) return;
    await this.postAnswer(payload.chatId, text, charts, changes, payload.platformMessageId, { replyToPlatformMessageId: payload.platformMessageId });
  }

  /** Posts a generated answer: its text, charts, and change previews. `key` keeps retried sends from repeating. */
  private async postAnswer(
    chatId: number | string,
    text: string,
    charts: ChartSpec[],
    changes: number[],
    key: string,
    options: { replyToPlatformMessageId?: string } = {},
  ): Promise<void> {
    // With change previews, a short reply goes on top of the first preview: one message, not two.
    const note = changes.length > 0 && text.trim().length <= MAX_PREVIEW_NOTE ? text.trim() : "";
    if (!note && text.trim()) await this.post(chatId, text, options.replyToPlatformMessageId ? options : { key });
    await this.postCharts(chatId, charts, key, options);
    for (const [index, changeId] of changes.entries()) {
      const preview: ChangePreviewPayload = {
        changeId,
        chatId,
        ...options,
        ...(index === 0 && note ? { note } : {}),
      };
      await this.queue("sendChangePreview", preview, { id: `change-preview:${changeId}`, retry: NO_QUEUE_RETRY });
    }
  }

  /**
   * Shows "<bot> is typing..." until `work` finishes. Telegram clears the status after
   * about 5 seconds, so it is refreshed every 4. Failures here never affect the reply.
   */
  private async whileTyping<T>(chatId: number | string, work: () => Promise<T>): Promise<T> {
    const telegram = new TelegramApi(this.env.NUXT_TELEGRAM_BOT_TOKEN);
    const ping = () => void telegram.sendTyping(chatId).catch(() => {});
    ping();
    const timer = setInterval(ping, 4000);
    try {
      return await work();
    } finally {
      clearInterval(timer);
    }
  }

  /** Messages that people in `history` replied to, looked up in D1 when older than the history. */
  private async repliedToMessages(history: StoredMessage[]): Promise<Map<string, StoredMessage>> {
    const known = new Map(history.map((m) => [m.platform_message_id, m]));
    const result = new Map<string, StoredMessage>();
    for (const message of history) {
      const id = message.reply_to_platform_message_id;
      if (!id || result.has(id)) continue;
      const target = known.get(id) ?? (await getMessage(this.env.DB, this.name, id));
      if (target) result.set(id, target);
    }
    return result;
  }

  /**
   * Fetches the newest posted images among `messages` from Telegram, keyed by platform message id.
   * An image that cannot be fetched or is too large is left out, so the reply still goes ahead.
   */
  private async loadImages(messages: StoredMessage[]): Promise<Map<string, AttachedFile>> {
    const withImages = new Map<string, StoredMessage>();
    for (const m of messages) if (!m.is_bot && m.image_file_id) withImages.set(m.platform_message_id, m);
    const newest = [...withImages.values()].sort((a, b) => b.sent_at - a.sent_at).slice(0, config.context.imagesInPrompt);
    const images = new Map<string, AttachedFile>();
    await Promise.all(
      newest.map(async (m) => {
        try {
          const file = await this.downloadTelegramFile(m.image_file_id!);
          if (file) images.set(m.platform_message_id, file);
        } catch (error) {
          console.warn("Could not load image", m.platform_message_id, error);
        }
      }),
    );
    return images;
  }

  /** A posted photo or PDF from Telegram, or null when it is larger than `context.imageMaxBytes`. */
  private async downloadTelegramFile(fileId: string): Promise<AttachedFile | null> {
    const telegram = new TelegramApi(this.env.NUXT_TELEGRAM_BOT_TOKEN);
    const file = await telegram.getFile(fileId);
    if (!file.file_path || (file.file_size ?? 0) > config.context.imageMaxBytes) return null;
    return { data: await telegram.downloadFile(file.file_path), mediaType: mediaTypeOf(file.file_path) };
  }

  /** Runs the model with the group's recent chat, memories, and tasks. Returns the text to post. */
  private async generate(options: {
    assistant: AssistantConfig;
    upToMessageId: number;
    tools: ToolSet;
    unaddressed?: { action: "answer" | "proactive" | "always" };
    scheduledTask?: { title: string; instruction: string; createdBy: string };
    /** Set when following an email rule: the rule and the email as model input. */
    emailRule?: { rule: EmailRule; email: EmailModelPart[] };
    /** Runs on this model instead of the assistant's (a task's retry uses the fallback model). */
    modelId?: string;
  }): Promise<string> {
    // Task and email rule runs see recent chat only as background.
    const background = options.scheduledTask ?? options.emailRule;
    const groupId = this.name;
    const [allHistory, group, tasks] = await Promise.all([
      getRecentMessages(this.env.DB, groupId, options.upToMessageId, config.context.recentMessages),
      getGroup(this.env.DB, groupId),
      listActiveTasks(this.env.DB, groupId),
    ]);
    // Task runs see only the last few human messages, as background, so they neither bloat the
    // prompt with earlier reports nor answer the chat.
    const history = background
      ? allHistory.filter((m) => !m.is_bot).slice(-config.context.taskRunMessages)
      : allHistory;
    const emailText = options.emailRule?.email.flatMap((part) => (part.type === "text" ? [part.text.slice(0, 2000)] : [])) ?? [];
    const memoryQuery = [chatQuery(history), options.scheduledTask?.instruction ?? options.emailRule?.rule.instruction ?? "", ...emailText].join("\n");
    const memories = await this.selectMemories(memoryQuery);

    const repliedTo = await this.repliedToMessages(history);
    let messages = buildConversation(
      history,
      config.timezone,
      config.context.maxBotMessageChars,
      repliedTo,
      background ? new Map() : await this.loadImages([...history, ...repliedTo.values()]),
    );
    // A task may run in a quiet group or after a bot message; the model needs a final user turn.
    if (options.scheduledTask) {
      messages = appendUserNote(messages, `(Scheduled task "${options.scheduledTask.title}" is due now.)`);
    }
    if (options.emailRule) {
      messages = appendUserParts(messages, [{ type: "text", text: "(An email arrived in the company's inbox:)" }, ...options.emailRule.email]);
    }

    const startedAt = Date.now();
    const model = this.model(options.modelId);
    const instructions = buildInstructions(config, this.company, options.assistant, {
      groupTitle: group?.title ?? null,
      botUsername: this.bot.username,
      now: Date.now(),
      memories: formatMemories(memories),
      tasks: tasks.map(describeTask).join("\n"),
      unaddressed: options.unaddressed,
      scheduledTask: options.scheduledTask,
      emailRule: options.emailRule
        ? { emails: options.emailRule.rule.emails, instruction: options.emailRule.rule.instruction, createdBy: options.emailRule.rule.created_by_name }
        : undefined,
      inbox: await this.inboxPrompt(),
      pluginPrompt: pluginsOf(this.company, options.assistant).flatMap(
        (plugin) =>
          plugin.prompt?.({
            has: (tools) => hasTools(options.assistant, tools),
            sourcesToConfirm: config.web.sourcesToConfirm,
          }) ?? [],
      ),
      webImages: proposesChanges(this.company, options.assistant),
    });
    const providerOptions = thinkingOptions(config.replies.thinkingLevel);
    const result = await generateText({
      model,
      instructions,
      messages,
      tools: options.tools,
      providerOptions,
      // AI Gateway already retries each call (llm.ts), so no second layer of retries here,
      // and a hard limit so a bad spell at Vertex cannot hold a reply for minutes.
      maxRetries: 0,
      timeout: { totalMs: config.replies.maxSeconds * 1000 },
      stopWhen: isStepCount(config.replies.maxSteps),
      // The last allowed step, or any step once time is running short, gets no tools, so the model
      // ends with an answer instead of stopping mid-way with no text. The tools are removed rather
      // than forbidden with toolChoice "none": Gemini sometimes calls a tool anyway, and with "none"
      // the AI SDK fails the whole reply (morning brief, 2026-11-16). With no tools, such a call is
      // only marked invalid; on the last step there is no next step, so answerWithoutTools below
      // asks once more.
      prepareStep: ({ stepNumber }) =>
        stepNumber >= config.replies.maxSteps - 1 || Date.now() - startedAt > config.replies.answerAfterSeconds * 1000
          ? { activeTools: [] }
          : undefined,
    });

    const toolCalls = result.steps.flatMap((step) => step.toolCalls.map((call) => call.toolName));
    // Tools report problems as { ok: false, error }; logging them shows why a reply needed many steps.
    const toolErrors = result.steps.flatMap((step) =>
      step.toolResults.flatMap((r) => {
        const out = r.output as { ok?: boolean; error?: string } | undefined;
        return out?.ok === false ? [`${r.toolName}: ${String(out.error).slice(0, 160)}`] : [];
      }),
    );
    console.log(
      JSON.stringify({
        event: "generate",
        group: groupId,
        ms: Date.now() - startedAt,
        steps: result.steps.length,
        finishReason: result.finishReason,
        toolCalls,
        toolErrors,
      }),
    );
    const text = result.text.trim();
    if (text) return text;
    console.error("Model returned no text", { group: groupId, steps: result.steps.length, toolCalls });
    if (toolCalls.length > 0) {
      try {
        const final = await answerWithoutTools(
          { model, instructions, messages, tools: options.tools, providerOptions, timeoutMs: config.replies.maxSeconds * 1000 },
          result.response.messages,
        );
        const finalText = final.text.trim();
        console.log(JSON.stringify({ event: "answer-without-tools", group: groupId, answered: Boolean(finalText), steps: final.steps.length }));
        if (finalText) return finalText;
      } catch (error) {
        console.error("Answer without tools failed", describeError(error));
      }
    }
    return toolCalls.length > 0
      ? `I couldn't finish that. I got as far as: ${[...new Set(toolCalls)].join(", ")}. Please ask again, or break it into smaller steps.`
      : "I couldn't produce an answer to that. Please try rephrasing.";
  }

  private memoryTools() {
    const db = this.env.DB;
    const groupId = this.name;
    return {
      remember: tool({
        description: "Save something to this group's long-term memory.",
        inputSchema: z.object({
          kind: z.enum(MEMORY_KINDS),
          content: z.string().describe("One standalone sentence that names the people involved."),
        }),
        execute: async ({ kind, content }) => {
          const id = await addMemory(db, { groupId, kind, content, source: "tool" });
          await this.syncVectors();
          return { id };
        },
      }),
      forget: tool({
        description: "Delete memories from this group's long-term memory by id.",
        inputSchema: z.object({ ids: z.array(z.number().int()).describe("Memory ids, from the #id in your memory list or search_memory.") }),
        execute: async ({ ids }) => {
          const forgotten = await forgetMemories(db, groupId, ids);
          await deleteMemoryVectors(this.env, forgotten);
          return { forgotten };
        },
      }),
      search_memory: tool({
        description:
          "Search this group's long-term memory by meaning. Your prompt only shows recent and related memories; use this to look further back or for a specific topic.",
        inputSchema: z.object({ query: z.string().describe('What to look for, for example "printing vendor decision".') }),
        execute: async ({ query }) => {
          try {
            const found = await searchMemories(this.env, groupId, query, 20);
            return { ok: true, memories: formatMemories(found) || "(nothing found)" };
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        },
      }),
    };
  }

  /** Recent memories, open to-dos, and the memories closest in meaning to `query`. */
  private selectMemories(query: string) {
    return selectMemories(this.env, this.name, query, {
      recent: config.memory.recentInPrompt,
      relevant: config.memory.relevantInPrompt,
    });
  }

  /** Embeds new or edited memories. Failures are retried by maintenance, so they never block a reply. */
  private async syncVectors(): Promise<void> {
    try {
      await syncMemoryVectors(this.env, this.name);
    } catch (error) {
      console.error("Memory vector sync failed; maintenance will retry", error);
    }
  }

  // ---------- Scheduled tasks ----------

  private taskTools(requester: { id: string; name: string }) {
    const tz = config.timezone;
    return {
      create_task: tool({
        description:
          "Schedule a one-off or recurring task for this group. At run time you get the instruction and post the result to the group.",
        inputSchema: z.object({
          title: z.string().describe("Short label, for example \"Weekly metrics review\"."),
          instruction: z.string().describe("What to do at run time, understandable on its own."),
          runAt: z.string().nullable().describe(`One-off: local time "YYYY-MM-DD HH:mm" in ${tz}. Null for recurring.`),
          cron: z
            .string()
            .nullable()
            .describe(`Recurring: 5-field cron "minute hour day-of-month month day-of-week" in ${tz}. Null for one-off.`),
        }),
        execute: async (input) => this.createTask(input, requester),
      }),
      list_tasks: tool({
        description: "List this group's active scheduled tasks.",
        inputSchema: z.object({}),
        execute: async () => ({ tasks: (await listActiveTasks(this.env.DB, this.name)).map(describeTask) }),
      }),
      update_task: tool({
        description:
          "Change one of this group's scheduled tasks: its title, instruction, or time, or pause a recurring task until a time. Use this instead of cancelling and re-creating. Leave unchanged fields null.",
        inputSchema: z.object({
          id: z.number().int().describe("Task id, from the #id in the task list."),
          title: z.string().nullable().describe("New title, or null to keep it."),
          instruction: z.string().nullable().describe("New instruction, written in full, or null to keep it."),
          runAt: z
            .string()
            .nullable()
            .describe(`New one-off time: local "YYYY-MM-DD HH:mm" in ${tz}. Makes the task one-off. Null to keep the time.`),
          cron: z
            .string()
            .nullable()
            .describe(`New recurring schedule: 5-field cron in ${tz}. Makes the task recurring. Null to keep the time.`),
          pauseUntil: z
            .string()
            .nullable()
            .describe(`Recurring tasks: skip runs until this local "YYYY-MM-DD HH:mm" in ${tz}; the first run at or after it goes ahead. Null for no pause.`),
        }),
        execute: async ({ id, ...input }) => this.updateTask(id, input),
      }),
      cancel_task: tool({
        description: "Cancel one of this group's scheduled tasks by id.",
        inputSchema: z.object({ id: z.number().int().describe("Task id, from the #id in the task list.") }),
        execute: async ({ id }) => this.cancelTask(id),
      }),
    };
  }

  private async createTask(
    input: { title: string; instruction: string; runAt: string | null; cron: string | null },
    requester: { id: string; name: string },
  ) {
    const groupId = this.name;
    const active = await listActiveTasks(this.env.DB, groupId);
    if (active.length >= config.tasks.maxActivePerGroup) {
      return { ok: false, error: `This group already has ${active.length} active tasks, the maximum. Cancel one first.` };
    }
    const schedule = resolveSchedule(input, {
      timeZone: config.timezone,
      now: Date.now(),
      minIntervalMinutes: config.tasks.minIntervalMinutes,
    });
    if (!schedule.ok) return { ok: false, error: schedule.error };

    const id = await insertTask(this.env.DB, {
      groupId,
      title: input.title.trim(),
      instruction: input.instruction.trim(),
      cron: schedule.kind === "recurring" ? schedule.cron : null,
      runAt: schedule.kind === "once" ? schedule.runAt : null,
      timeZone: config.timezone,
      nextRunAt: schedule.nextRunAt,
      createdById: requester.id,
      createdByName: requester.name,
    });
    await this.scheduleTaskRun(id, schedule.nextRunAt);
    return { ok: true, id, nextRun: formatTime(schedule.nextRunAt, config.timezone) };
  }

  private async updateTask(id: number, input: TaskUpdateInput) {
    const task = await getTask(this.env.DB, this.name, id);
    if (!task || task.status !== "active") return { ok: false, error: `No active task #${id} in this group.` };
    const plan = planTaskUpdate(input, {
      timeZone: config.timezone,
      now: Date.now(),
      minIntervalMinutes: config.tasks.minIntervalMinutes,
      currentCron: task.cron,
    });
    if (!plan.ok) return { ok: false, error: plan.error };

    const schedule = plan.schedule;
    await updateTaskDetails(this.env.DB, id, {
      title: plan.title ?? task.title,
      instruction: plan.instruction ?? task.instruction,
      cron: schedule ? (schedule.kind === "recurring" ? schedule.cron : null) : task.cron,
      runAt: schedule ? (schedule.kind === "once" ? schedule.runAt : null) : task.run_at,
    });
    if (schedule) {
      if (task.schedule_id) await this.cancelSchedule(task.schedule_id);
      await this.scheduleTaskRun(id, schedule.nextRunAt);
    }
    const updated = await getTask(this.env.DB, this.name, id);
    return { ok: true, task: describeTask(updated!) };
  }

  private async cancelTask(id: number) {
    const task = await getTask(this.env.DB, this.name, id);
    if (!task || task.status !== "active") return { ok: false, error: `No active task #${id} in this group.` };
    if (task.schedule_id) await this.cancelSchedule(task.schedule_id);
    await setTaskSchedule(this.env.DB, id, { nextRunAt: null, scheduleId: null, status: "cancelled" });
    return { ok: true, cancelled: describeTask(task) };
  }

  /** Wakes the agent at `at` to run the task, and records the schedule on the task. */
  private async scheduleTaskRun(taskId: number, at: number, retry = false): Promise<void> {
    const payload: TaskRunPayload = retry ? { taskId, retry } : { taskId };
    const schedule = await this.schedule(new Date(Math.max(at, Date.now())), "runTask", payload);
    await setTaskSchedule(this.env.DB, taskId, { nextRunAt: at, scheduleId: schedule.id });
  }

  /** Schedule callback: runs a task, posts the result, and books the next run (or a retry after a failure). */
  async runTask(payload: TaskRunPayload): Promise<void> {
    const groupId = this.name;
    const [task, group] = await Promise.all([getTask(this.env.DB, groupId, payload.taskId), getGroup(this.env.DB, groupId)]);
    const assistant = this.assistant;
    if (!task || !group || !assistant || task.status !== "active" || task.next_run_at === null) return;
    // A leftover wake-up for a run that already happened (the task moved on).
    if (task.next_run_at > Date.now() + 60_000) return;
    const dueAt = task.next_run_at;

    let text: string | null;
    const charts: ChartSpec[] = [];
    try {
      const upToMessageId = await getLatestMessageId(this.env.DB, groupId);
      text = await this.whileTyping(group.platform_chat_id, () => this.generate({
        assistant,
        upToMessageId,
        // Task runs may read files and the database, but not create tasks or change files.
        tools: this.toolsFor(assistant, charts, null),
        scheduledTask: { title: task.title, instruction: task.instruction, createdBy: task.created_by_name },
        // The retry after a failed run uses the fallback model, in case the main one is out of capacity.
        ...(payload.retry && this.env.NUXT_AI_FALLBACK_MODEL ? { modelId: this.env.NUXT_AI_FALLBACK_MODEL } : {}),
      }));
    } catch (error) {
      console.error("Task run failed", {
        task: task.id,
        retry: payload.retry ?? false,
        error: error instanceof Error ? error.message : String(error),
      });
      // Try once more a few minutes later before telling the group. Usually the AI service was slow for a moment.
      const retryAt = payload.retry ? null : retryTime(task, dueAt, Date.now(), config.tasks.retryAfterMinutes);
      if (retryAt !== null) {
        await this.scheduleTaskRun(task.id, retryAt, true);
        return;
      }
      text = this.taskFailureText(task, dueAt);
      charts.length = 0;
    }
    if (text) await this.post(group.platform_chat_id, text, { key: `task:${task.id}:${dueAt}` });
    await this.postCharts(group.platform_chat_id, charts, `task:${task.id}:${dueAt}`);

    const now = Date.now();
    const next = task.cron ? nextCronRun(task.cron, task.timezone, Math.max(now, dueAt)) : null;
    if (next === null) {
      await setTaskSchedule(this.env.DB, task.id, { nextRunAt: null, scheduleId: null, status: "done", lastRunAt: now });
    } else {
      await setTaskSchedule(this.env.DB, task.id, { nextRunAt: next, scheduleId: null, lastRunAt: now });
      await this.scheduleTaskRun(task.id, next);
    }
  }

  /**
   * What to post when a task run fails. One-off reminders still go out as a plain reminder.
   * Frequent recurring tasks (hourly or more often) skip quietly, since the next run comes soon;
   * slower ones (for example the daily brief) say it failed.
   */
  private taskFailureText(task: Task, dueAt: number): string | null {
    if (!task.cron) return `Reminder: ${task.title}`;
    if (isFrequent(task, dueAt)) return null;
    return `I couldn't put together "${task.title}" this time (the AI service was slow or failing). It will run again on schedule.`;
  }

  /** Re-books active tasks whose wake-up is missing, for example after a crash mid-update. */
  private async repairTaskSchedules(): Promise<void> {
    for (const task of await listActiveTasks(this.env.DB, this.name)) {
      if (task.next_run_at === null) continue;
      if (task.schedule_id && (await this.getScheduleById(task.schedule_id))) continue;
      await this.scheduleTaskRun(task.id, task.next_run_at);
    }
  }

  /**
   * Queues text for the group, one queue item per Telegram-sized chunk. Each
   * chunk is retried on its own, so a failed send never re-sends earlier chunks.
   */
  private async post(
    chatId: number | string,
    text: string,
    options: { replyToPlatformMessageId?: string; key?: string } = {},
  ): Promise<void> {
    const { replyToPlatformMessageId } = options;
    // Same key, same queue ids: queuing the same post twice replaces it instead of sending twice.
    const key = options.key ?? replyToPlatformMessageId ?? crypto.randomUUID();
    for (const [index, chunk] of splitMessage(text, MAX_CHUNK_LENGTH).entries()) {
      const payload: SendPayload = { chatId, text: chunk, replyToPlatformMessageId };
      await this.queue("sendChunk", payload, { id: `send:${key}:${index}`, retry: NO_QUEUE_RETRY });
    }
  }

  /**
   * Runs one Telegram send for a queue or schedule callback. Short failures are retried in place;
   * the queue waits meanwhile, so messages stay in order. If Telegram is still failing, the same
   * callback is scheduled again after each of `laterRetryMinutes`, then the message is dropped.
   * Messages Telegram refuses outright are dropped at once. Returns null when nothing was sent now.
   */
  private async deliver<T>(
    callback: "sendChunk" | "sendChart" | "sendVoteMessage" | "sendChangePreview",
    payload: { lateAttempt?: number },
    send: () => Promise<T>,
  ): Promise<T | null> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await send();
      } catch (error) {
        const late = payload.lateAttempt ?? 0;
        const next = sendRetry(error, attempt, late, {
          quickAttempts: QUICK_SEND_ATTEMPTS,
          laterRetryMinutes: config.channels.telegram.laterRetryMinutes,
        });
        if (next.kind === "wait") {
          await new Promise((resolve) => setTimeout(resolve, next.ms));
          continue;
        }
        if (next.kind === "drop") {
          console.error(`${callback}: message dropped (${next.reason})`, error);
          return null;
        }
        console.warn(`${callback}: Telegram is failing, trying again in ${next.minutes} min`, error);
        await this.schedule(next.minutes * 60, callback, { ...payload, lateAttempt: late + 1 });
        return null;
      }
    }
  }

  /** Queue callback: sends one chunk (Markdown shown as Telegram formatting) and stores it as a bot message. */
  async sendChunk(payload: SendPayload): Promise<void> {
    const telegram = new TelegramApi(this.env.NUXT_TELEGRAM_BOT_TOKEN);
    const { replyToPlatformMessageId } = payload;
    const replyToMessageId = replyToPlatformMessageId === undefined ? undefined : Number(replyToPlatformMessageId);
    const sent = await this.deliver("sendChunk", payload, async () => {
      try {
        return await telegram.sendMessage(payload.chatId, markdownToTelegramHtml(payload.text), { replyToMessageId, html: true });
      } catch (error) {
        if (!isFormattingError(error)) throw error;
        // Telegram rejected the formatting: send the same text unformatted rather than lose it.
        console.error("Formatted send failed, sending plain text", error);
        return telegram.sendMessage(payload.chatId, payload.text, { replyToMessageId });
      }
    });
    if (!sent) return;
    await insertMessage(this.env.DB, {
      groupId: this.name,
      platformMessageId: String(sent.message_id),
      senderId: String(this.bot.id),
      senderName: config.name,
      isBot: true,
      text: payload.text,
      replyToPlatformMessageId: replyToPlatformMessageId ?? null,
      sentAt: sent.date * 1000,
    });
  }

  // ---------- Charts ----------

  /** The send_chart tool. Charts are collected in `charts` and posted after the text reply. */
  private chartTools(charts: ChartSpec[]) {
    return {
      send_chart: tool({
        description:
          "Post a bar or line chart to the group, after your text reply. Use it when a trend or comparison is clearer as a picture " +
          "(for example tickets sold per day, or sales by ticket type), or when asked for a chart. Use numbers from your query results only.",
        inputSchema: chartSchema,
        execute: async (chart) => {
          if (charts.length >= MAX_CHARTS_PER_REPLY) return { ok: false, error: `At most ${MAX_CHARTS_PER_REPLY} charts per reply.` };
          const problem = chartProblem(chart);
          if (problem) return { ok: false, error: problem };
          renderChartSvg(chart); // Throws now, while the model can still react, rather than at send time.
          charts.push(chart);
          return { ok: true, status: "will be posted right after your text reply" };
        },
      }),
    };
  }

  private async postCharts(
    chatId: number | string,
    charts: ChartSpec[],
    key: string,
    options: { replyToPlatformMessageId?: string } = {},
  ): Promise<void> {
    for (const [index, chart] of charts.entries()) {
      const payload: ChartPayload = { chatId, chart, replyToPlatformMessageId: options.replyToPlatformMessageId };
      await this.queue("sendChart", payload, { id: `chart:${key}:${index}`, retry: NO_QUEUE_RETRY });
    }
  }

  /** Queue callback: draws one chart as a PNG, sends it as a photo, and stores a note of it as a bot message. */
  async sendChart(payload: ChartPayload): Promise<void> {
    let png: Uint8Array;
    try {
      png = await svgToPng(renderChartSvg(payload.chart));
    } catch (error) {
      // Drawing fails the same way every time, so retrying would not help.
      console.error("Chart rendering failed", { title: payload.chart.title, error });
      return;
    }
    const { replyToPlatformMessageId } = payload;
    const sent = await this.deliver("sendChart", payload, () =>
      new TelegramApi(this.env.NUXT_TELEGRAM_BOT_TOKEN).sendPhoto(payload.chatId, png, {
        replyToMessageId: replyToPlatformMessageId === undefined ? undefined : Number(replyToPlatformMessageId),
      }),
    );
    if (!sent) return;
    await insertMessage(this.env.DB, {
      groupId: this.name,
      platformMessageId: String(sent.message_id),
      senderId: String(this.bot.id),
      senderName: config.name,
      isBot: true,
      text: `(chart: ${payload.chart.title})`,
      replyToPlatformMessageId: replyToPlatformMessageId ?? null,
      sentAt: sent.date * 1000,
    });
  }

  // ---------- Google Sheets (the company's own service account) ----------

  /** Find and read sheets; with a requester, also propose a change saved with a button. */
  private sheetsTools(requester: Voter | null, changes: number[]): ToolSet {
    const sheetInput = z.string().describe("The sheet's link (https://docs.google.com/spreadsheets/d/...) or id.");
    const failed = (error: unknown) => ({ ok: false, error: error instanceof Error ? error.message : String(error) });
    const idOf = (sheet: string) => {
      const id = spreadsheetId(sheet);
      if (!id) throw new Error("That is not a Google Sheets link or id.");
      return id;
    };
    return {
      list_sheets: tool({
        description: "List the Google Sheets shared with this company's account, most recently changed first.",
        inputSchema: z.object({ search: z.string().describe("Words in the sheet's name. Empty for all.") }),
        execute: async ({ search }) => {
          try {
            const key = googleKeyOf(this.env, this.company);
            return { ok: true, account: key.client_email, sheets: await listSheets(key, search) };
          } catch (error) {
            return failed(error);
          }
        },
      }),
      sheet_info: tool({
        description: "A sheet's title and its tabs with their sizes. Use before read_sheet to find the right tab.",
        inputSchema: z.object({ sheet: sheetInput }),
        execute: async ({ sheet }) => {
          try {
            return { ok: true, ...(await sheetInfo(googleKeyOf(this.env, this.company), idOf(sheet))) };
          } catch (error) {
            return failed(error);
          }
        },
      }),
      read_sheet: tool({
        description: "Read cell values (as shown in the sheet) from a tab or an A1 range of a Google Sheet.",
        inputSchema: z.object({
          sheet: sheetInput,
          range: z.string().describe('A tab name ("Sales") or an A1 range with the tab ("Sales!A1:H100").'),
        }),
        execute: async ({ sheet, range }) => {
          try {
            const values = await readRange(googleKeyOf(this.env, this.company), idOf(sheet), range);
            return { ok: true, range, ...fitSheetRows(values) };
          } catch (error) {
            return failed(error);
          }
        },
      }),
      ...(requester
        ? {
            propose_sheet_update: tool({
              description:
                "Propose writing to a Google Sheet. Nothing changes until a member taps Save under the preview. " +
                'mode "update" overwrites the range with the values; mode "append" adds the values as new rows after the table in the range (a tab name). ' +
                "Read the cells first, so the values line up with the columns.",
              inputSchema: z.object({
                sheet: sheetInput,
                mode: z.enum(["update", "append"]),
                range: z.string().describe('For update, the exact A1 range with the tab ("Sales!B5:D5"); for append, the tab name.'),
                values: z.array(z.array(z.string())).describe("Rows of cell values, as you would type them (numbers, dates, formulas)."),
                note: z.string().describe("One line on what the change is for."),
              }),
              execute: async (change) => this.proposeChange(SHEET_CHANGE_KIND, change, requester, changes),
            }),
          }
        : {}),
    };
  }

  /** The sheet change kind for this group's company: previews read the current cells; Save writes them. */
  private sheetChangeKind(): ChangeKind<SheetChange> {
    const key = () => googleKeyOf(this.env, this.company);
    return {
      anyMemberMaySave: true,
      preview: async (change) => {
        const problem = sheetChangeProblem(change);
        if (problem) throw new Error(problem);
        const id = spreadsheetId(change.sheet)!;
        const info = await sheetInfo(key(), id);
        const current = change.mode === "update" ? await readRange(key(), id, change.range) : null;
        return sheetChangePreview(change, info.title, current);
      },
      photos: () => [],
      withChoice: () => {
        throw new Error("Sheet changes have no choices.");
      },
      save: async (change) => {
        const id = spreadsheetId(change.sheet)!;
        const write = change.mode === "update" ? updateRange : appendRows;
        const result = await write(key(), id, change.range, change.values);
        return { record: result, summary: `${result.updatedCells} cells in ${result.updatedRange}. https://docs.google.com/spreadsheets/d/${id}` };
      },
    };
  }

  // ---------- Company database (Postgres, read-only) ----------

  private databaseTools() {
    const pgConfig = config.data.postgres;
    const off = { ok: false, error: "Reading the company database is turned off." };
    return {
      list_tables: tool({
        description: "List tables in the company database (Postgres), with approximate row counts. Filter by words in the name.",
        inputSchema: z.object({
          search: z.string().describe('Words to match in table names, for example "order invoice". Empty for all tables.'),
        }),
        execute: async ({ search }) => {
          if (pgConfig.read === "nobody") return off;
          let tables = filterTables(await this.cachedTableList(), search);
          // A table added since the list was cached would be missing, so a search that finds nothing reads it again.
          if (tables.length === 0 && search.trim()) tables = filterTables(await this.cachedTableList(true), search);
          return { ok: true, count: tables.length, tables: tables.map((t) => `${t.name} (~${t.approxRows} rows)`) };
        },
      }),
      describe_tables: tool({
        description: "Show columns and foreign keys of company database tables. Use before writing a query.",
        inputSchema: z.object({ tables: z.array(z.string()).describe("Exact table names, at most 10.") }),
        execute: async ({ tables }) => {
          if (pgConfig.read === "nobody") return off;
          return this.database(async (client) => ({ ok: true, tables: await describeTables(client, tables.slice(0, 10)) }));
        },
      }),
      query_database: tool({
        description: `Run one read-only SELECT on the company database. At most ${pgConfig.maxRows} rows come back.`,
        inputSchema: z.object({ sql: z.string().describe("One PostgreSQL SELECT (or WITH ... SELECT). Use exact names from describe_tables.") }),
        execute: async ({ sql }) => {
          if (pgConfig.read === "nobody") return off;
          return this.database(async (client) => ({
            ok: true,
            ...(await runReadQuery(client, sql, { maxRows: pgConfig.maxRows, timeoutSeconds: pgConfig.queryTimeoutSeconds })),
          }));
        },
      }),
    };
  }

  /** Runs database work, turning errors into a message the model can act on (for example a wrong column name). */
  private async database<T>(work: (client: pg.Client) => Promise<T>): Promise<T | { ok: false; error: string }> {
    try {
      return await withClient(databaseUrl(this.env, this.company), work);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // undefined_table: the cached table list may be out of date, so the next list_tables reads it again.
      if ((error as { code?: string }).code === "42P01") {
        await this.ctx.storage.delete("pgTables");
        return { ok: false, error: `${message}. The table list was refreshed; use list_tables to find the right name.` };
      }
      return { ok: false, error: message };
    }
  }

  /** Table names change rarely, so they are read at most once per `tableListCacheHours`, unless `fresh`. */
  private async cachedTableList(fresh = false): Promise<TableInfo[]> {
    const maxAgeMs = config.data.postgres.tableListCacheHours * 3_600_000;
    const cached = fresh ? undefined : await this.ctx.storage.get<{ at: number; tables: TableInfo[] }>("pgTables");
    if (cached && Date.now() - cached.at < maxAgeMs) return cached.tables;
    const tables = await withClient(databaseUrl(this.env, this.company), listTables);
    await this.ctx.storage.put("pgTables", { at: Date.now(), tables });
    return tables;
  }

  // ---------- Files (R2) ----------

  private fileReadTools() {
    const r2 = config.data.r2;
    return {
      list_files: tool({
        description: "List this group's files in a folder (empty for all).",
        inputSchema: z.object({ folder: z.string().describe('Folder such as "notes/", or "" for everything.') }),
        execute: async ({ folder }) => {
          if (r2.read === "nobody") return { ok: false, error: "Reading files is turned off." };
          return { ok: true, files: await listFiles(this.env.R2, this.name, folder) };
        },
      }),
      read_file: tool({
        description: "Read one of this group's text files.",
        inputSchema: z.object({ path: z.string().describe('Path such as "notes/plan.md".') }),
        execute: async ({ path }) => {
          if (r2.read === "nobody") return { ok: false, error: "Reading files is turned off." };
          const clean = cleanFilePath(path);
          if (!clean.ok) return clean;
          return readTextFile(this.env.R2, this.name, clean.path, r2.maxFileBytes);
        },
      }),
    };
  }

  private fileTools(requester: Voter) {
    return {
      ...this.fileReadTools(),
      write_file: tool({
        description:
          "Write a text file for this group. A new file is saved at once. Replacing an existing file may need a group vote, which this starts.",
        inputSchema: z.object({
          path: z.string().describe('Path such as "notes/plan.md".'),
          content: z.string().describe("The full file content."),
        }),
        execute: async ({ path, content }) => this.writeFile(path, content, requester),
      }),
      delete_file: tool({
        description: "Delete one of this group's files. This may need a group vote, which this starts.",
        inputSchema: z.object({ path: z.string() }),
        execute: async ({ path }) => this.deleteFileOrPropose(path, requester),
      }),
    };
  }

  private async writeFile(path: string, content: string, requester: Voter) {
    const r2 = config.data.r2;
    const clean = cleanFilePath(path);
    if (!clean.ok) return clean;
    const bytes = new TextEncoder().encode(content).byteLength;
    if (bytes > r2.maxFileBytes) return { ok: false, error: `Content is ${bytes} bytes, more than the ${r2.maxFileBytes} byte limit.` };

    const etag = await fileEtag(this.env.R2, this.name, clean.path);
    if (etag === null) {
      if (r2.upload === "nobody") return { ok: false, error: "Creating files is turned off." };
      if (r2.upload === "anyMember") {
        const created = await createTextFile(this.env.R2, this.name, clean.path, content);
        return created ? { ok: true, status: "saved", path: clean.path } : { ok: false, error: "The file appeared meanwhile. Try again." };
      }
    } else if (r2.replace === "nobody") {
      return { ok: false, error: "Replacing files is turned off." };
    } else if (r2.replace === "anyMember") {
      const replaced = await replaceTextFile(this.env.R2, this.name, clean.path, content, etag);
      return replaced ? { ok: true, status: "replaced", path: clean.path } : { ok: false, error: "The file changed meanwhile. Try again." };
    }

    const preview = content.length > 300 ? `${content.slice(0, 300)}…` : content;
    const action: ProposalAction =
      etag === null
        ? { type: "r2.create", key: clean.path, content }
        : { type: "r2.replace", key: clean.path, etag, content };
    const verb = etag === null ? "create" : "replace";
    return this.propose(action, `${verb} the file ${clean.path} with:\n${preview}`, requester);
  }

  private async deleteFileOrPropose(path: string, requester: Voter) {
    const clean = cleanFilePath(path);
    if (!clean.ok) return clean;
    const policy = config.data.r2.delete;
    if (policy === "nobody") return { ok: false, error: "Deleting files is turned off." };
    const etag = await fileEtag(this.env.R2, this.name, clean.path);
    if (etag === null) return { ok: false, error: `No file at ${clean.path}.` };
    if (policy === "anyMember") {
      const deleted = await deleteFile(this.env.R2, this.name, clean.path, etag);
      return deleted ? { ok: true, status: "deleted", path: clean.path } : { ok: false, error: "The file changed meanwhile. Try again." };
    }
    return this.propose({ type: "r2.delete", key: clean.path, etag }, `delete the file ${clean.path}`, requester);
  }

  // ---------- Votes ----------

  /** Starts a vote on an action. The requester's yes is counted when configured. */
  private async propose(action: ProposalAction, summary: string, requester: Voter) {
    const groupId = this.name;
    const group = await getGroup(this.env.DB, groupId);
    if (!group) return { ok: false, error: "Unknown group." };

    await this.refreshAdmins(group.platform_chat_id);
    await upsertMember(this.env.DB, { groupId, userId: requester.id, name: requester.name, status: "member" });
    const voters = await listMembers(this.env.DB, groupId);
    const memberCount = await new TelegramApi(this.env.NUXT_TELEGRAM_BOT_TOKEN)
      .getChatMemberCount(group.platform_chat_id)
      .catch((error) => (console.error("getChatMemberCount failed", error), null));
    const unknownMembers = unknownMembersNote(voters, memberCount);
    const needed = requiredYes(voters.length, config.approvals.threshold);

    const id = await insertProposal(this.env.DB, {
      groupId,
      action,
      summary,
      requestedBy: requester,
      voters,
      requiredYes: needed,
      expiresAt: Date.now() + config.approvals.expiresAfterHours * 3_600_000,
    });
    if (config.approvals.requesterCountsAsYes) await castVote(this.env.DB, id, requester, "yes");
    await this.queue("sendVoteMessage", { proposalId: id }, { id: `vote-message:${id}`, retry: NO_QUEUE_RETRY });
    // A one-person group, or a low threshold, may already be decided.
    await this.settleProposal(id);
    return {
      ok: true,
      status: "vote_started",
      proposalId: id,
      votesNeeded: needed,
      voters: voters.length,
      ...(unknownMembers ? { unknownMembers } : {}),
    };
  }

  /** Adds the group's admins to the member list. In a small group of admins this is everyone. */
  private async refreshAdmins(chatId: string): Promise<void> {
    try {
      const admins = await new TelegramApi(this.env.NUXT_TELEGRAM_BOT_TOKEN).getChatAdministrators(chatId);
      for (const { user } of admins) {
        if (user.is_bot) continue;
        await upsertMember(this.env.DB, { groupId: this.name, userId: String(user.id), name: displayName(user), status: "member" });
      }
    } catch (error) {
      console.error("getChatAdministrators failed; using the known member list", error);
    }
  }

  /** Queue callback: posts the vote message with its buttons. */
  async sendVoteMessage(payload: VoteMessagePayload): Promise<void> {
    const [proposal, group] = await Promise.all([
      getProposal(this.env.DB, this.name, payload.proposalId),
      getGroup(this.env.DB, this.name),
    ]);
    if (!proposal || !group || proposal.vote_message_id) return;
    const votes = await listVotes(this.env.DB, proposal.id);
    const sent = await this.deliver("sendVoteMessage", payload, () =>
      new TelegramApi(this.env.NUXT_TELEGRAM_BOT_TOKEN).sendMessage(
        group.platform_chat_id,
        renderProposal(proposal, votes, config.timezone),
        { keyboard: proposal.status === "open" ? voteKeyboard(proposal.id) : undefined },
      ),
    );
    if (!sent) return;
    await setVoteMessageId(this.env.DB, proposal.id, String(sent.message_id));
  }

  /** Runs the action once enough members approve, or closes the vote once approval is impossible. */
  private async settleProposal(proposalId: number): Promise<void> {
    const proposal = await getProposal(this.env.DB, this.name, proposalId);
    if (!proposal || proposal.status !== "open") return;
    const votes = await listVotes(this.env.DB, proposal.id);
    const { outcome } = tally(JSON.parse(proposal.voters) as Voter[], votes, proposal.required_yes);
    if (outcome === "open") return this.refreshVoteMessage(proposal.id);

    if (outcome === "rejected") {
      if (await closeProposal(this.env.DB, proposal.id, "rejected", null)) {
        await this.announce(proposal.id, `Vote #${proposal.id} was rejected. Nothing was changed.`);
      }
      return;
    }

    // Claim the proposal first, so a second vote arriving now cannot run it again.
    if (!(await closeProposal(this.env.DB, proposal.id, "executed", null))) return;
    const result = await this.executeAction(JSON.parse(proposal.action) as ProposalAction);
    await setProposalResult(this.env.DB, proposal.id, result.ok ? "executed" : "failed", result.message);
    await this.announce(proposal.id, `Vote #${proposal.id} was approved. ${result.message}`);
  }

  private async executeAction(action: ProposalAction): Promise<{ ok: boolean; message: string }> {
    try {
      switch (action.type) {
        case "r2.create":
          return (await createTextFile(this.env.R2, this.name, action.key, action.content))
            ? { ok: true, message: `Created ${action.key}.` }
            : { ok: false, message: `${action.key} was created by someone else during the vote, so it was not overwritten.` };
        case "r2.replace":
          return (await replaceTextFile(this.env.R2, this.name, action.key, action.content, action.etag))
            ? { ok: true, message: `Replaced ${action.key}.` }
            : { ok: false, message: `${action.key} changed during the vote, so it was not replaced.` };
        case "r2.delete":
          return (await deleteFile(this.env.R2, this.name, action.key, action.etag))
            ? { ok: true, message: `Deleted ${action.key}.` }
            : { ok: false, message: `${action.key} changed or was removed during the vote, so it was not deleted.` };
      }
    } catch (error) {
      console.error("Approved action failed", error);
      return { ok: false, message: "It failed with an error. Nothing may have changed." };
    }
  }

  private async expireProposal(proposal: Proposal): Promise<void> {
    if (await closeProposal(this.env.DB, proposal.id, "expired", null)) {
      await this.announce(proposal.id, `Vote #${proposal.id} expired without enough votes. Nothing was changed.`);
    }
  }

  private async expireProposals(): Promise<void> {
    for (const proposal of await listOpenProposals(this.env.DB, this.name)) {
      if (Date.now() >= proposal.expires_at) await this.expireProposal(proposal);
    }
  }

  /** Updates the vote message and posts the outcome to the group. */
  private async announce(proposalId: number, text: string): Promise<void> {
    await this.refreshVoteMessage(proposalId);
    const group = await getGroup(this.env.DB, this.name);
    if (group) await this.post(group.platform_chat_id, text, { key: `vote-outcome:${proposalId}` });
  }

  /** Rewrites the vote message with the current tally. Buttons are removed once the vote closes. */
  private async refreshVoteMessage(proposalId: number): Promise<void> {
    const [proposal, group] = await Promise.all([
      getProposal(this.env.DB, this.name, proposalId),
      getGroup(this.env.DB, this.name),
    ]);
    if (!proposal?.vote_message_id || !group) return;
    const votes = await listVotes(this.env.DB, proposal.id);
    try {
      await new TelegramApi(this.env.NUXT_TELEGRAM_BOT_TOKEN).editMessageText(
        group.platform_chat_id,
        proposal.vote_message_id,
        renderProposal(proposal, votes, config.timezone),
        proposal.status === "open" ? voteKeyboard(proposal.id) : undefined,
      );
    } catch (error) {
      // Not critical: the outcome is also posted as its own message.
      console.error("editMessageText failed", error);
    }
  }

  // ---------- Chime-in ----------

  private async cancelChimeIn(): Promise<void> {
    if (!this.state.chimeInScheduleId) return;
    await this.cancelSchedule(this.state.chimeInScheduleId);
    this.setState({ ...this.state, chimeInScheduleId: undefined });
  }

  /**
   * Schedule callback: after a short quiet period, read the latest messages that did not
   * @mention the bot and decide to answer, add something useful, or stay quiet. In "always"
   * mode it answers without deciding.
   */
  async considerChimeIn(payload: ReplyPayload): Promise<void> {
    this.setState({ ...this.state, chimeInScheduleId: undefined });
    const groupId = this.name;
    const mode = this.chimeInMode;
    if (mode === "mentions") return;

    const trigger = await getMessage(this.env.DB, groupId, payload.platformMessageId);
    // Only act on the latest message; anything newer (including a bot reply) wins.
    if (!trigger || (await getLatestMessageId(this.env.DB, groupId)) !== trigger.id) return;
    if (mode === "always") {
      await this.reply({ ...payload, unaddressed: { action: "always" } });
      return;
    }

    const recent = await getRecentMessages(this.env.DB, groupId, trigger.id, 20);
    const memories = await this.selectMemories(chatQuery(recent));

    let decision;
    try {
      decision = await decideChimeIn(this.env, this.env.NUXT_AI_CHIME_IN_MODEL, {
        botName: config.name,
        company: this.company,
        timeZone: config.timezone,
        memories: formatMemories(memories),
        recent,
      });
    } catch (error) {
      console.error("Chime-in decision failed", describeError(error));
      return;
    }
    console.log(JSON.stringify({ event: "chime-in", group: groupId, action: decision.action, confidence: decision.confidence }));
    if (decision.action === "quiet") return;
    if (decision.action === "proactive") {
      // Questions are always answered; only unasked additions are rate-limited.
      const cooldownMs = config.chimeIn.proactiveCooldownMinutes * 60_000;
      if (Date.now() - (this.state.lastChimeInAt ?? 0) < cooldownMs) return;
      this.setState({ ...this.state, lastChimeInAt: Date.now() });
    }
    await this.reply({ ...payload, unaddressed: { action: decision.action } });
  }

  // ---------- Email inbox ----------

  /** Whether this group is its company's email inbox. */
  private get isInbox(): boolean {
    const setup = setupForChat(chatIdOf(this.name));
    return setup?.company.email?.group === chatIdOf(this.name);
  }

  /** The inbox section of the prompt, in the inbox group only. */
  private async inboxPrompt(): Promise<{ address: string; rules: string } | undefined> {
    const email = this.isInbox ? this.company.email : null;
    if (!email) return undefined;
    const rules = await listEmailRules(this.env.DB, this.name);
    return { address: describeInbox(email), rules: rules.map(describeEmailRule).join("\n") };
  }

  /** Called by the Worker once an email is stored here. Handling is queued so the mail server is not kept waiting. */
  async receiveEmail(emailId: number): Promise<void> {
    await this.queue("handleEmail", { emailId }, { id: `email:${emailId}`, retry: NO_QUEUE_RETRY });
  }

  /** Called by the Worker with Gmail's "confirm forwarding" mail, whose link a member must open. */
  async postForwardingConfirmation(subject: string, text: string): Promise<void> {
    const chatId = chatIdOf(this.name);
    const body = text.length > 1500 ? `${text.slice(0, 1500)}...` : text;
    await this.post(chatId, `Gmail asks to confirm forwarding to this group's inbox. Open the confirmation link below (or enter the code in Gmail's forwarding settings).\n\n**${subject}**\n${body}`);
  }

  /**
   * Queue callback: checks a new email against the group's rules and follows each rule that fits,
   * acting as the member who set it. An email no rule fits stays stored, with nothing posted.
   */
  async handleEmail(payload: { emailId: number }): Promise<void> {
    const assistant = this.assistant;
    const email = await getEmail(this.env.DB, this.name, payload.emailId);
    if (!assistant || !email || email.status !== "new") return;
    const rules = await listEmailRules(this.env.DB, this.name);
    let matched: EmailRule[] = [];
    if (rules.length > 0) {
      try {
        matched = await this.matchEmailRules(email, rules);
      } catch (error) {
        console.error("Email rule match failed", describeError(error));
        await setEmailStatus(this.env.DB, email.id, "failed", []);
        await this.post(chatIdOf(this.name), `I couldn't check the email "${email.subject}" against the email rules (the AI service failed). It is stored as email #${email.id}.`, { key: `email:${email.id}:failed` });
        return;
      }
    }
    console.log(JSON.stringify({ event: "email", group: this.name, email: email.id, rules: rules.length, matched: matched.map((r) => r.id) }));
    const parts = matched.length > 0 ? await emailForModel(this.env.R2, email) : [];
    let failed = false;
    for (const rule of matched) {
      const charts: ChartSpec[] = [];
      const changes: number[] = [];
      const key = `email:${email.id}:rule:${rule.id}`;
      let text: string;
      try {
        text = await this.whileTyping(chatIdOf(this.name), async () => this.generate({
          assistant,
          upToMessageId: await getLatestMessageId(this.env.DB, this.name),
          // The rule acts as the member who set it: its changes are previews someone still saves.
          tools: this.toolsFor(assistant, charts, { id: rule.created_by_id, name: rule.created_by_name }, changes),
          emailRule: { rule, email: parts },
        }));
      } catch (error) {
        console.error("Email rule run failed", { email: email.id, rule: rule.id, error: describeError(error) });
        failed = true;
        await this.post(chatIdOf(this.name), `I couldn't follow email rule #${rule.id} for the email "${email.subject}" (the AI service failed). It is stored as email #${email.id}.`, { key: `${key}:failed` });
        continue;
      }
      if (text.trim() === SKIP_REPLY && changes.length === 0 && charts.length === 0) continue;
      await this.postAnswer(chatIdOf(this.name), text.trim() === SKIP_REPLY ? "" : text, charts, changes, key);
    }
    await setEmailStatus(this.env.DB, email.id, failed ? "failed" : "handled", matched.map((rule) => rule.id));
  }

  /** The rules that fit an email, decided by the model from the sender, subject, body start, and attachment names. */
  private async matchEmailRules(email: { from_name: string; from_address: string; subject: string; text: string; attachments: string }, rules: EmailRule[]): Promise<EmailRule[]> {
    const attachments = (JSON.parse(email.attachments) as StoredAttachment[]).map((a) => a.name);
    const { output } = await generateText({
      model: this.model(undefined, "email-rules"),
      instructions: [
        "An email arrived in a company's inbox. Members set rules for what to do with certain emails.",
        "Return the ids of the rules meant for this email: its sender, subject, or content is what the rule's \"for\" describes.",
        "An email may be forwarded: then judge by the original sender and content. Return no ids when no rule is meant for it.",
      ].join("\n"),
      prompt: JSON.stringify({
        email: { from: `${email.from_name} <${email.from_address}>`, subject: email.subject, attachments, body_start: email.text.slice(0, 3000) },
        rules: rules.map((rule) => ({ id: rule.id, for: rule.emails, do: rule.instruction })),
      }),
      output: Output.object({ schema: z.object({ ruleIds: z.array(z.number().int()) }) }),
      maxRetries: 0,
    });
    const wanted = new Set(output.ruleIds);
    return rules.filter((rule) => wanted.has(rule.id));
  }

  /** Emails stored in this inbox; with a requester (a member asking), also adding and removing rules. */
  private emailTools(requester: Voter | null): ToolSet {
    const db = this.env.DB;
    const groupId = this.name;
    return {
      list_emails: tool({
        description: "List emails in the company's inbox, newest first, optionally only those whose sender, subject, or body contains some text.",
        inputSchema: z.object({
          search: z.string().describe("Text to look for, or empty for all."),
          limit: z.number().int().min(1).max(50).describe("How many, at most 50."),
        }),
        execute: async ({ search, limit }) => {
          const emails = await listEmails(db, groupId, search, limit);
          return {
            ok: true,
            emails: emails.map((e) => ({
              id: e.id,
              received: formatTime(e.received_at, config.timezone),
              from: `${e.from_name} <${e.from_address}>`,
              subject: e.subject,
              attachments: (JSON.parse(e.attachments) as StoredAttachment[]).map((a) => a.name),
              rules_followed: e.rule_ids ? (JSON.parse(e.rule_ids) as number[]) : [],
            })),
          };
        },
      }),
      read_email: tool({
        description: "Read one email from the inbox by id: its text, CSV and Excel attachments as tables, and PDF and image attachments.",
        inputSchema: z.object({ id: z.number().int() }),
        execute: async ({ id }) => {
          const email = await getEmail(db, groupId, id);
          if (!email) return { ok: false as const, error: `No email #${id} in this inbox.`, parts: [] as EmailModelPart[] };
          return { ok: true as const, parts: await emailForModel(this.env.R2, email) };
        },
        toModelOutput: ({ output }) => emailPartsOutput(output),
      }),
      download_email_link: tool({
        description:
          "Download a file linked from an email in the inbox (for reports sent as a \"Download\" link instead of an attachment), " +
          "keep it with the email, and read it like an attachment. Only links that are in that email work.",
        inputSchema: z.object({ id: z.number().int().describe("The email's id."), url: z.string().describe("The link, exactly as in the email.") }),
        execute: async ({ id, url }) => {
          const email = await getEmail(db, groupId, id);
          if (!email) return { ok: false as const, error: `No email #${id} in this inbox.`, parts: [] as EmailModelPart[] };
          if (!linksIn(email.text).includes(url)) return { ok: false as const, error: `That link is not in email #${id}. Copy it exactly from the email.`, parts: [] as EmailModelPart[] };
          try {
            const attachment = await addEmailAttachment(this.env, email, await downloadLinkedFile(url));
            const shown = await attachmentForModel(this.env.R2, groupId, attachment);
            return { ok: true as const, parts: [{ type: "text" as const, text: shown.lines.join("\n") }, ...(shown.file ? [shown.file] : [])] };
          } catch (error) {
            return { ok: false as const, error: `Could not download it: ${error instanceof Error ? error.message : String(error)}`, parts: [] as EmailModelPart[] };
          }
        },
        toModelOutput: ({ output }) => emailPartsOutput(output),
      }),
      ...(requester
        ? {
            add_email_rule: tool({
              description: "Add an email rule: what to do whenever certain emails arrive in the inbox. You follow it for each new email it fits.",
              inputSchema: z.object({
                emails: z.string().describe('Which emails, by sender, subject, or kind, for example "Ticketmaster sales reports".'),
                instruction: z.string().describe('What to do with each, on its own, for example "post tickets sold by price tier and the total".'),
              }),
              execute: async ({ emails, instruction }) => {
                const id = await addEmailRule(db, { groupId, emails, instruction, createdById: requester.id, createdByName: requester.name });
                return { ok: true, id, rule: `#${id} for ${emails}: ${instruction}` };
              },
            }),
            remove_email_rule: tool({
              description: "Remove an email rule by id, so it is no longer followed.",
              inputSchema: z.object({ id: z.number().int() }),
              execute: async ({ id }) =>
                (await removeEmailRule(db, groupId, id)) ? { ok: true, removed: id } : { ok: false, error: `No active email rule #${id}.` },
            }),
          }
        : {}),
    };
  }

  /** set_chime_in_mode: members change when the bot speaks unmentioned in this group. */
  private chimeInTools() {
    const configured = setupForChat(chatIdOf(this.name))?.chimeIn ?? "mentions";
    return {
      set_chime_in_mode: tool({
        description:
          "Change when you speak in this group without being @mentioned. Use it only when a member asks. " +
          `Modes: "judgement" (you decide: answer questions to the group, stay quiet when members talk among themselves, add useful things unasked), ` +
          `"always" (answer every message, one reply per burst), "mentions" (only when @mentioned or replied to), ` +
          `"default" (back to this group's setting from the config, "${configured}"). Now: "${this.chimeInMode}".`,
        inputSchema: z.object({ mode: z.enum(["judgement", "always", "mentions", "default"]) }),
        execute: async ({ mode }) => {
          await this.cancelChimeIn();
          this.setState({ ...this.state, chimeInMode: mode === "default" ? undefined : mode });
          console.log(JSON.stringify({ event: "chime-in-mode", group: this.name, mode }));
          return { mode: this.chimeInMode };
        },
      }),
    };
  }

  // ---------- Web search ----------

  /**
   * web_search (Google Search through Gemini), and with a plugin that proposes changes fetch_web_image, which
   * posts an image from the web in the chat so it can be used as a cover or poster.
   */
  private webTools(canPostImages: boolean) {
    const timeoutSeconds = config.web.timeoutSeconds;
    return {
      web_search: tool({
        description:
          "Search the web with Google, and read web pages. Returns findings with [n] after each fact and the numbered sources (title and address). " +
          "Use it when asked, or when a field you need (an ISBN, price, page count, event detail) is not in the photos or messages. " +
          "Put the source addresses in a change's sources and choices.",
        inputSchema: z.object({
          question: z
            .string()
            .describe("What to find, with every detail that identifies it: names and titles (in each language you have), people, ids, dates, places."),
          urls: z.array(z.string()).describe("Web addresses to read, for example a link someone posted. Empty for none."),
        }),
        execute: async ({ question, urls }) => {
          const started = Date.now();
          try {
            const findings = await searchWeb(this.env, {
              question,
              urls,
              company: this.company,
              notes: this.company.researchNotes,
              sourcesToConfirm: config.web.sourcesToConfirm,
              timeoutSeconds,
            });
            console.log(JSON.stringify({ event: "web-search", group: this.name, queries: findings.queries, sources: findings.sources.length, ms: Date.now() - started }));
            return { ok: true, ...findings };
          } catch (error) {
            console.error("Web search failed", error);
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        },
      }),
      ...(canPostImages
        ? {
            fetch_web_image: tool({
              description:
                "Download a picture from the web, such as a cover or a poster, and post it in the chat as a photo. Returns its photo number, to use in a proposed change. " +
                "url is the image itself or a page about the thing (its shared image is used). Check the posted photo is the right one before using it.",
              inputSchema: z.object({
                url: z.string(),
                label: z.string().describe('What it is, for example "Front cover of The Little Prince".'),
              }),
              execute: async ({ url, label }) => {
                try {
                  return { ok: true as const, ...(await this.postWebImage(url, label)) };
                } catch (error) {
                  return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
                }
              },
              // The model sees the image, so it can check it is the right cover.
              toModelOutput: ({ output }) => {
                if (!output.ok) return { type: "json" as const, value: output };
                const { image, ...rest } = output;
                return {
                  type: "content" as const,
                  value: [
                    { type: "text" as const, text: JSON.stringify(rest) },
                    { type: "file" as const, data: { type: "data" as const, data: image.data }, mediaType: image.mediaType },
                  ],
                };
              },
            }),
          }
        : {}),
    };
  }

  /** Posts an image from the web in the chat and stores it like a member's photo. */
  private async postWebImage(url: string, label: string) {
    const image = await fetchWebImage(url, { maxBytes: config.context.imageMaxBytes, timeoutSeconds: config.web.timeoutSeconds });
    const caption = `${label}, from ${hostOf(image.url)}`;
    const telegram = new TelegramApi(this.env.NUXT_TELEGRAM_BOT_TOKEN);
    const sent = await telegram.sendPhoto(chatIdOf(this.name), image.data, { caption, mediaType: image.mediaType });
    const attachment = attachmentOf(sent, config.context.imageMaxSide);
    await insertMessage(this.env.DB, {
      groupId: this.name,
      platformMessageId: String(sent.message_id),
      senderId: String(this.bot.id),
      senderName: config.name,
      isBot: true,
      text: `[photo] ${label}, from ${image.url} (photo #${sent.message_id})`,
      replyToPlatformMessageId: null,
      sentAt: sent.date * 1000,
      imageFileId: attachment?.fileId ?? null,
    });
    return {
      photo: sent.message_id,
      from: image.url,
      note: `Posted in the chat as photo #${sent.message_id}. The image is attached: check it is the right cover before using it.`,
      image: { data: image.data, mediaType: image.mediaType },
    };
  }

  // ---------- Plugins ----------

  /** The read-only tools of the assistant's plugins, for replies and scheduled task runs. */
  private pluginReadTools(assistant: AssistantConfig): ToolSet {
    const context = { query: this.pluginQuery };
    return Object.assign({}, ...pluginsOf(this.company, assistant).map((plugin) => plugin.readTools?.(context) ?? {}));
  }

  /** A plugin's read-only query on this group's company's database (PluginReadContext.query). */
  private pluginQuery = async <Row,>(sql: string, params: unknown[] = []): Promise<Row[]> => {
    const pgConfig = config.data.postgres;
    if (pgConfig.read === "nobody") throw new Error("Reading the company database is turned off.");
    return withClient(databaseUrl(this.env, this.company), (client) =>
      runCodeQuery<Row>(client, sql, params, { timeoutSeconds: pgConfig.queryTimeoutSeconds }),
    );
  };

  /** The tools of the assistant's plugins, for a reply to `requester`. */
  private pluginTools(assistant: AssistantConfig, requester: Voter, changes: number[]): ToolSet {
    const context = {
      query: this.pluginQuery,
      proposeChange: (kind: string, change: unknown) => this.proposeChange(kind, change, requester, changes),
    };
    return Object.assign({}, ...pluginsOf(this.company, assistant).map((plugin) => plugin.tools?.(context) ?? {}));
  }

  // ---------- Proposed changes (preview, Save and Cancel; see changes.ts) ----------

  /** Every photo number must be a photo posted in this chat. */
  private async photoProblem(photos: number[]): Promise<string | null> {
    for (const photo of photos) {
      const message = await getMessage(this.env.DB, this.name, String(photo));
      if (!message?.image_file_id || !message.text.startsWith("[photo]")) {
        return `#${photo} is not a photo in this chat. Use the number from a [photo #N] line.`;
      }
    }
    return null;
  }

  /**
   * Checks the change's photos, builds its preview (the kind may check the change against the
   * database on the way), and stores it until Save. `changes` collects the ids this reply posts.
   */
  private async proposeChange(kind: string, change: unknown, requester: Voter, changes: number[]) {
    if (changes.length >= MAX_CHANGES_PER_REPLY) return { ok: false, error: `At most ${MAX_CHANGES_PER_REPLY} previews per reply.` };
    const photoProblem = await this.photoProblem(this.changeKind(kind)!.photos(change).map((p) => p.photo));
    if (photoProblem) return { ok: false, error: photoProblem };
    let text: string;
    try {
      text = await this.changePreview(kind, change, requester.name);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    const changeId = await insertChange(this.env.DB, {
      groupId: this.name,
      kind,
      change,
      preview: text,
      requestedBy: requester,
      expiresAt: Date.now() + config.changes.previewExpiresHours * 3_600_000,
    });
    changes.push(changeId);
    return { ok: true, status: "preview will be posted right after your reply", changeId, preview: text };
  }

  /** The kind's preview text, with a company database connection for its lookups when the company has a database. */
  private changePreview(kind: string, change: unknown, requestedBy: string): Promise<string> {
    const preview = (client: pg.Client) =>
      this.changeKind(kind)!.preview(change, { requestedBy, client, sourcesToConfirm: config.web.sourcesToConfirm });
    if (!this.company.database) return preview(NO_DATABASE);
    return withClient(databaseUrl(this.env, this.company), preview);
  }

  /**
   * Queue callback: posts a change preview with its Save and Cancel buttons, with the reply's
   * note on top. When the change has one cropped photo and the text fits, the photo carries it
   * as its caption, so the whole proposal is a single message.
   */
  async sendChangePreview(payload: ChangePreviewPayload): Promise<void> {
    const change = await getChange(this.env.DB, this.name, payload.changeId);
    if (!change || change.status !== "pending" || change.preview_message_id) return;
    const telegram = new TelegramApi(this.env.NUXT_TELEGRAM_BOT_TOKEN);
    const { replyToPlatformMessageId } = payload;
    const replyToMessageId = replyToPlatformMessageId === undefined ? undefined : Number(replyToPlatformMessageId);
    const keyboard = changeKeyboard(change.id, (JSON.parse(change.change) as { choices?: Choice[] }).choices ?? []);
    const plain = [payload.note, change.preview].filter(Boolean).join("\n\n");
    const html = [payload.note && markdownToTelegramHtml(payload.note), escapeHtml(change.preview)].filter(Boolean).join("\n\n");

    // Not again on a later retry, so photos are not posted twice.
    const crops = payload.lateAttempt === undefined ? await this.croppedPhotos(change) : [];
    const captioned = crops.length === 1 && html.length <= MAX_CAPTION_LENGTH ? crops[0]! : null;
    for (const crop of crops) {
      if (crop === captioned) continue;
      await telegram
        .sendPhoto(payload.chatId, crop.data, { caption: `${crop.label}, cropped from photo #${crop.photo}`, mediaType: crop.mediaType })
        .catch((error) => console.error("Could not show the cropped photo", { change: change.id, error }));
    }

    const sent = await this.deliver("sendChangePreview", payload, async () => {
      const send = (formatted: boolean) =>
        captioned
          ? telegram.sendPhoto(payload.chatId, captioned.data, {
              caption: formatted ? html : plain,
              html: formatted,
              keyboard,
              replyToMessageId,
              mediaType: captioned.mediaType,
            })
          : telegram.sendMessage(payload.chatId, formatted ? html : plain, { html: formatted, keyboard, replyToMessageId });
      try {
        return await send(true);
      } catch (error) {
        if (!isFormattingError(error)) throw error;
        return send(false);
      }
    });
    if (!sent) return;
    await setPreviewMessageId(this.env.DB, change.id, String(sent.message_id));
    await insertMessage(this.env.DB, {
      groupId: this.name,
      platformMessageId: String(sent.message_id),
      senderId: String(this.bot.id),
      senderName: config.name,
      isBot: true,
      text: `${payload.note ? `${payload.note}\n\n` : ""}(preview #${change.id}, waiting for Save) ${change.preview}`,
      replyToPlatformMessageId: replyToPlatformMessageId ?? null,
      sentAt: sent.date * 1000,
    });
  }

  /** The change's photos that get cropped, cut as they will be saved. A photo that fails is left out. */
  private async croppedPhotos(change: StoredChange) {
    const crops: Array<AttachedFile & { label: string; photo: number }> = [];
    for (const { photo, crop, label } of this.changeKind(change.kind)!.photos(JSON.parse(change.change))) {
      if (!trimFor(crop)) continue;
      try {
        crops.push({ ...(await this.croppedPhoto(photo, crop)), label, photo });
      } catch (error) {
        console.error("Could not crop the photo", { change: change.id, photo, error });
      }
    }
    return crops;
  }

  /** A tap on Save or Cancel under a change preview. Saving runs in the queue (applyChange). */
  private async receiveChangeButton(query: TelegramCallbackQuery, button: ChangeButton, answer: (text: string) => Promise<unknown>): Promise<void> {
    const change = await getChange(this.env.DB, this.name, button.changeId);
    if (!change) return void (await answer("This change no longer exists."));
    const by = { id: String(query.from.id), name: displayName(query.from) };

    if (button.choice === "pick") return this.pickChoice(change, button, by.name, answer);
    const open = openChoices(JSON.parse(change.change) as { choices?: Choice[] });
    if (button.choice === "save" && change.status === "pending" && open.length) {
      return void (await answer(`First pick a value for: ${open.map((choice) => choice.label).join(", ")}.`));
    }

    if (button.choice === "cancel") {
      if (!(await claimChange(this.env.DB, change.id, "cancelled", by))) return void (await answer(changeStatusText(change)));
      await answer("Cancelled.");
      return this.updatePreview(change, `Cancelled by ${by.name}. Nothing was changed.`);
    }

    const actAs = this.changeKind(change.kind)?.anyMemberMaySave ? by.name : accountFor(this.company.changeAccounts, query.from);
    if (!actAs) return void (await answer("Only members linked to an account can save. Ask an admin to add you."));
    if (!(await claimChange(this.env.DB, change.id, "saving", by))) return void (await answer(changeStatusText(change)));
    await answer("Saving…");
    await this.updatePreview(change, `Saving… (${by.name})`);
    const payload: ApplyChangePayload = { changeId: change.id, actAs };
    await this.queue("applyChange", payload, { id: `apply-change:${change.id}`, retry: NO_QUEUE_RETRY });
  }

  /** A tap on a value button: puts the value in the change and redraws the preview with the buttons left. */
  private async pickChoice(
    change: StoredChange,
    button: { field: number; option: number },
    by: string,
    answer: (text: string) => Promise<unknown>,
  ): Promise<void> {
    if (change.status !== "pending") return void (await answer(changeStatusText(change)));
    const current = JSON.parse(change.change) as { choices: Choice[] };
    const choice = current.choices[button.field];
    const option = choice?.options[button.option];
    if (!choice || !option) return void (await answer("Unknown button."));
    if (choice.picked) return void (await answer(`${choice.label} is already ${choice.picked.value}.`));

    let next: typeof current;
    let preview: string;
    try {
      next = this.changeKind(change.kind)!.withChoice(current, choice.field, option.value);
      next.choices[button.field] = { ...choice, picked: { value: option.value, by } };
      preview = await this.changePreview(change.kind, next, change.requested_by_name);
    } catch (error) {
      return void (await answer(error instanceof Error ? error.message.slice(0, 190) : String(error)));
    }
    if (!(await updatePendingChange(this.env.DB, change.id, next, preview))) return void (await answer("This change is no longer waiting."));
    await answer(`${choice.label}: ${option.value}`);
    await this.editPreview({ ...change, preview }, preview, changeKeyboard(change.id, next.choices), `(preview #${change.id}, waiting for Save) `);
  }

  /** Queue callback: makes a saved change through its kind, then reports the result in the chat. */
  async applyChange(payload: ApplyChangePayload): Promise<void> {
    const change = await getChange(this.env.DB, this.name, payload.changeId);
    if (!change || change.status !== "saving") return;
    const by = change.decided_by_name ?? "someone";
    try {
      const kind = this.changeKind(change.kind);
      if (!kind) throw new Error(`Changes of kind "${change.kind}" can no longer be saved.`);
      const saved = await kind.save(JSON.parse(change.change), {
        env: this.env,
        actAs: payload.actAs,
        photo: (photoMessageId, crop) => this.croppedPhoto(photoMessageId, crop),
      });
      await finishChange(this.env.DB, change.id, "saved", JSON.stringify(saved.record));
      // The preview message becomes the record; no extra message.
      await this.updatePreview(change, `Saved by ${by}: ${saved.summary}`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.error("Change failed", { change: change.id, reason });
      await finishChange(this.env.DB, change.id, "failed", reason);
      await this.updatePreview(change, `Not saved: ${reason}`);
      await this.postChangeResult(change, `Could not save preview #${change.id}: ${reason}`);
    }
  }

  /** A posted photo from the chat, cut to `crop` with Cloudflare Images (the same crop the preview showed). */
  private async croppedPhoto(photoMessageId: number, crop: CropBox): Promise<AttachedFile> {
    const message = await getMessage(this.env.DB, this.name, String(photoMessageId));
    const file = message?.image_file_id ? await this.downloadTelegramFile(message.image_file_id) : null;
    if (!file) throw new Error(`Photo #${photoMessageId} could not be loaded from Telegram.`);
    const trim = trimFor(crop);
    if (!trim) return file;
    const output = await this.env.IMAGES.input(new Blob([file.data]).stream())
      .transform({ trim })
      .output({ format: "image/jpeg", quality: 92 });
    return { data: new Uint8Array(await output.response().arrayBuffer()), mediaType: "image/jpeg" };
  }

  /** Edits a preview message: the preview, then what happened. The buttons are removed. */
  private async updatePreview(change: StoredChange, status: string): Promise<void> {
    await this.editPreview(change, `${change.preview}\n\n${status}`, undefined, `(preview #${change.id}) `);
  }

  /** Replaces a preview message's text (or caption, for a photo) and its buttons; none when `keyboard` is undefined. */
  private async editPreview(change: StoredChange, text: string, keyboard: InlineKeyboard | undefined, storedPrefix: string): Promise<void> {
    if (!change.preview_message_id) return;
    const group = await getGroup(this.env.DB, this.name);
    if (!group) return;
    const telegram = new TelegramApi(this.env.NUXT_TELEGRAM_BOT_TOKEN);
    try {
      await telegram.editMessageText(group.platform_chat_id, change.preview_message_id, text, keyboard);
    } catch (error) {
      // A preview sent as a photo has a caption, not text.
      if (!(error instanceof Error && /no text in the message/i.test(error.message))) {
        console.error("Could not update the preview", error);
      } else {
        await telegram
          .editMessageCaption(group.platform_chat_id, change.preview_message_id, text, keyboard)
          .catch((captionError) => console.error("Could not update the preview caption", captionError));
      }
    }
    // The model reads the chat from D1, so the stored preview says what happened too.
    await updateMessageText(this.env.DB, this.name, change.preview_message_id, `${storedPrefix}${text}`);
  }

  /** Posts the outcome as a reply to the preview, so the chat (and the model) sees it. */
  private async postChangeResult(change: StoredChange, text: string): Promise<void> {
    const group = await getGroup(this.env.DB, this.name);
    if (!group) return;
    await this.post(group.platform_chat_id, text, {
      replyToPlatformMessageId: change.preview_message_id ?? undefined,
      key: `change-result:${change.id}`,
    });
  }

  /** Removes the buttons from previews nobody saved in time. */
  private async expireChangePreviews(): Promise<void> {
    for (const change of await expireChanges(this.env.DB, this.name)) {
      await this.updatePreview(change, "Expired. Nothing was changed; ask again if it is still needed.");
    }
  }

  // ---------- Maintenance (every few minutes) ----------

  /** Schedule callback: repair task wake-ups, expire old votes, learn from new messages, then run the monthly cleanup when due. */
  async maintain(): Promise<void> {
    await this.repairTaskSchedules();
    await this.expireProposals();
    await this.expireChangePreviews();
    // Jobs on this object run one at a time, and extraction can take a minute when the model is
    // slow, so it runs outside the job: replies and sends queued meanwhile go out without waiting.
    if (!this.extracting) {
      this.extracting = this.extractMemories()
        .catch((error) => {
          // The cursor did not move, so the same messages are retried next time.
          console.error("Memory extraction failed", describeError(error));
        })
        .finally(() => {
          this.extracting = null;
        });
      this.ctx.waitUntil(this.extracting);
    }
    await this.syncVectors();
    await this.runRetention();
  }

  /** The memory extraction running now, so the next maintain does not start a second one. */
  private extracting: Promise<void> | null = null;

  /** Turns messages after the group's cursor into memory changes. */
  async extractMemories(): Promise<void> {
    const groupId = this.name;
    const group = await getGroup(this.env.DB, groupId);
    if (!group) return;

    let cursor = group.memory_cursor;
    for (;;) {
      const messages = await getMessagesAfter(this.env.DB, groupId, cursor, EXTRACTION_BATCH);
      if (messages.length === 0) return;

      // Recent memories plus those related to the new messages, so near-duplicates get updated instead of re-added.
      const memories = await selectMemories(this.env, groupId, chatQuery(messages, messages.length), {
        recent: config.memory.recentInPrompt,
        relevant: config.memory.relevantInPrompt * 2,
      });
      const input = { botName: config.name, timeZone: config.timezone, memories, messages };
      const changes = await proposeMemoryChanges(this.model(undefined, "memory"), input);
      cursor = messages.at(-1)!.id;
      await applyMemoryChanges(this.env.DB, groupId, changes, cursor);
      await deleteMemoryVectors(this.env, changes.remove.map((r) => r.id));
      await this.syncVectors();
      if (messages.length < EXTRACTION_BATCH) return;
    }
  }

  private async runRetention(): Promise<void> {
    const groupId = this.name;
    const group = await getGroup(this.env.DB, groupId);
    if (!group) return;

    const plan = retentionPlan(Date.now(), {
      timeZone: config.timezone,
      keepMonths: config.retention.keepMonths,
      runAtHour: config.retention.runAtHour,
      lastRunMonth: group.retention_month,
    });
    if (!plan) return;

    await deleteMessagesBefore(this.env.DB, groupId, plan.deleteBefore, group.memory_cursor);
    if ((await countMessagesBetween(this.env.DB, groupId, plan.warnFrom, plan.warnUntil)) > 0) {
      await this.post(
        group.platform_chat_id,
        `Heads up: chat messages from ${plan.warnMonthName} will be deleted on ${plan.nextRunDate}. ` +
          "What I learned from them stays in my memory.",
        { key: `retention:${plan.runMonth}` },
      );
    }
    await setRetentionMonth(this.env.DB, groupId, plan.runMonth);
  }
}
