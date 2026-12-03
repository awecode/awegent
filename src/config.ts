import type { AwegentPlugin } from "./plugin.ts";

/**
 * Behavior settings for one awegent deployment.
 * Model ids and infrastructure ids (gateway, GCP project, bot username) live in wrangler vars,
 * and credentials live in wrangler secrets. Only behavior belongs here.
 */
/** Who may do an action: any group member, only after a vote, or nobody. */
export type Policy = "anyMember" | "approval" | "nobody";

/** How many yes votes a proposal needs, out of all group members. */
export type ApprovalThreshold = "majority" | "unanimous" | { count: number } | { percent: number };

/** Tools an assistant can be given. Memory (remember, forget, search) is always on. */
export type ToolGroup =
  /** Reminders and recurring jobs (create_task, cancel_task). */
  | "tasks"
  /** The group's text files. Scheduled task runs only read them. */
  | "files"
  /** The company Postgres database, read-only. */
  | "database"
  /** Bar and line charts posted as images. */
  | "charts"
  /** Google Search through Gemini (web_search); with a plugin that proposes changes, also pictures fetched from the web. */
  | "web"
  /** Google Sheets shared with the company's service account: find, read, and change them (each change saved with a button). */
  | "sheets";


/**
 * When the bot speaks without being @mentioned: "judgement" (it decides: answers questions to the
 * group, stays quiet when members talk among themselves, adds useful things unasked), "always"
 * (it answers every burst of messages), or "mentions" (only when @mentioned or replied to).
 */
export type ChimeInMode = "judgement" | "always" | "mentions";

export interface EmailConfig {
  /** The address that receives its emails, for example "nepalaya@inbox.example.com". */
  address: string;
  /** Chat id of the group (one of its `groups`) where its emails are stored and handled. */
  group: string;
  /**
   * Who may send: addresses ("someone@example.com") or whole domains ("@example.com"), matched
   * against the envelope sender or the From header. Mail from anyone else is rejected.
   */
  senders: string[];
}

/** One assistant: what it is told and what it can do. Several groups may use the same assistant. */
export interface AssistantConfig<PluginName extends string = string> {
  /** Who the assistant is and how it behaves, added to the system prompt. */
  instructions: string;
  /** Context for its groups (Markdown imported in awegent.config.ts), added to the system prompt. Empty for none. */
  knowledge: string;
  tools: ToolGroup[];
  /** Names of plugins (from the top-level `plugins`) whose tools this assistant gets. */
  plugins: PluginName[];
  /**
   * When it speaks without being @mentioned, in its groups (a group may override it in `groups`,
   * and members may change it from the chat). Timing is in the top-level `chimeIn`.
   */
  chimeIn: ChimeInMode;
  /** Model for its replies and memory, in any format llm.ts accepts. Null uses NUXT_AI_MODEL. */
  model: string | null;
}

/**
 * One company served by the deployment. Its groups, assistants, plugins, and database are its own:
 * a group's tools only ever reach the company the group belongs to.
 */
export interface CompanyConfig<A extends string = string, P extends AwegentPlugin = AwegentPlugin> {
  /** Its name, as the assistants and web research refer to it. */
  name: string;
  /** What it does, in a short phrase ("an online bookstore that also lists events"). Tells the quiet check and web research what matters. */
  description: string;
  /**
   * The languages members write in, read by the quiet check for unmentioned messages. Give an
   * example when a language is often written in Latin letters. Empty when members write only English.
   */
  languageNote: string;
  /**
   * Name of the Hyperdrive binding (in wrangler.jsonc) for its Postgres database, or null when it
   * has none. Needed by assistants with the "database" tools or a plugin that proposes changes.
   */
  database: string | null;
  /**
   * Name of the Worker secret holding a Google service account key (the JSON file), or null.
   * Members share sheets with that account's email. Needed by assistants with the "sheets" tools.
   */
  googleServiceAccount: string | null;
  /**
   * Its email inbox, or null for none. Emails sent or forwarded to `address` (routed to the Worker by
   * Cloudflare Email Routing) are stored and handled in `group`, following rules members set there.
   */
  email: EmailConfig | null;
  /** Integrations with outside systems. Each assistant picks the ones it uses in its `plugins`. */
  plugins: P[];
  /** The assistants, by key. */
  assistants: Record<A, AssistantConfig<NoInfer<P["name"]>>>;
  /**
   * Group chat id to assistant key, or to `{ assistant, chimeIn }` to give the group its own chime-in
   * mode. The bot works only in groups listed by some company: any other group gets nothing. When
   * the bot is @mentioned in an unlisted group, it replies with the chat id to add.
   */
  groups: Record<string, NoInfer<A> | { assistant: NoInfer<A>; chimeIn: ChimeInMode }>;
  /** Extra rules for its web research: good sources, which prices count, what to name. Empty for none. */
  researchNotes: string;
  /**
   * Who may tap Save on its change previews, and as which account in the outside system: Telegram
   * user id ("123456789") or username ("@someone") to the account (for example a staff email). The
   * change is made and logged as that account. Members not listed can ask for previews but not save them.
   */
  changeAccounts: Record<string, string>;
}

export interface AwegentConfig {
  /** The bot's name, used in its prompt and for its own messages in the history. */
  name: string;
  /** IANA timezone for times shown to the model, schedules, and retention. */
  timezone: string;
  /** The companies the bot works for, by key (for example "thuprai"). Build each with defineCompany. */
  companies: Record<string, CompanyConfig>;
  /** Web search (assistants with the "web" tools). */
  web: {
    /** Independent sources that must agree before a value counts as confirmed (✓ in a preview). */
    sourcesToConfirm: number;
    /** Longest wait for one search (one attempt, not retried) or one page or image download, in seconds. Searches took 20 to 40 s. */
    timeoutSeconds: number;
  };
  /** Changes the assistants propose to an outside system, each a preview a member saves with a button. */
  changes: {
    /** A preview not saved within this many hours can no longer be saved. */
    previewExpiresHours: number;
  };
  /** Limits for replies and scheduled task runs, shared by all assistants. */
  replies: {
    /**
     * Most model steps per reply. Each tool call (list tables, describe, query, ...) uses one;
     * the last step always writes the answer.
     */
    maxSteps: number;
    /**
     * How much Gemini thinks before each step. "low" was 2 to 3 times faster than the
     * default ("high") for reports with the same result (measured 2026-11-07).
     */
    thinkingLevel: "low" | "medium" | "high";
    /** Hard limit for one reply or task run, including all steps and retries. */
    maxSeconds: number;
    /**
     * After this long, no more tool calls: the next step must answer with what it found.
     * Keeps a slow spell at the AI service from ending in no answer at all.
     */
    answerAfterSeconds: number;
    /**
     * Longest wait for one model call, in seconds, before AI Gateway gives up and tries again.
     * Calls usually take 2 to 7 s, but a large context can take over 20 s.
     */
    callTimeoutSeconds: number;
    /** Tries per model call, counting the first, before the call fails (then the fallback model is used). */
    callAttempts: 1 | 2 | 3 | 4 | 5;
  };
  channels: {
    telegram: {
      /** When the bot always answers in a group. */
      replyOn: Array<"mention" | "reply">;
      /**
       * A message Telegram did not accept is retried a few times within about 30 seconds, keeping
       * messages in order. If Telegram is still failing, it is tried again after each of these
       * waits (in minutes), then dropped. Messages Telegram refuses outright (the bot was removed,
       * a bad request) are not retried.
       */
      laterRetryMinutes: number[];
    };
  };
  context: {
    /** How many recent group messages the model sees before replying. */
    recentMessages: number;
    /** Recent human messages a scheduled task run sees, as background only. */
    taskRunMessages: number;
    /** The bot's own earlier messages are shortened to this many characters in the prompt. */
    maxBotMessageChars: number;
    /**
     * Photos and images posted in the chat: the newest this many among the recent messages (and
     * the messages they reply to) are shown to the model as images. 0 turns image reading off.
     * Scheduled task runs never get images.
     */
    imagesInPrompt: number;
    /** Photos are fetched in the largest size whose longer side fits this many pixels. */
    imageMaxSide: number;
    /** Images larger than this many bytes (for example big uncompressed files) are skipped. */
    imageMaxBytes: number;
  };
  memory: {
    /** How often new chat messages are turned into memories. */
    extractEveryMinutes: number;
    /** Most recently updated memories always put into the prompt (plus open to-dos). */
    recentInPrompt: number;
    /** Memories found by meaning (Vectorize search on the latest messages) added to the prompt. */
    relevantInPrompt: number;
  };
  /** Timing for groups whose chime-in mode is "judgement" or "always". */
  chimeIn: {
    /** Quiet time after the last message before deciding, so a burst of messages is read together. */
    waitSeconds: number;
    /** Minimum time between two unasked (proactive) messages. Questions are always answered. */
    proactiveCooldownMinutes: number;
  };
  tasks: {
    /** Most active scheduled tasks per group. */
    maxActivePerGroup: number;
    /** Shortest allowed gap between two runs of a recurring task. */
    minIntervalMinutes: number;
    /**
     * A failed run is tried once more this many minutes later; the failure is posted only if the
     * retry fails too. 0 turns retries off. Tasks that run hourly or more often are not retried.
     */
    retryAfterMinutes: number;
  };
  approvals: {
    threshold: ApprovalThreshold;
    /** The member who asked counts as a yes vote. */
    requesterCountsAsYes: boolean;
    /** Open proposals close with nothing done after this long. */
    expiresAfterHours: number;
  };
  data: {
    /** Each company's Postgres database (through Hyperdrive), read-only for now. */
    postgres: {
      read: Policy;
      /** Most rows one query returns to the model. */
      maxRows: number;
      queryTimeoutSeconds: number;
      /** How long the table list is cached before it is read again. */
      tableListCacheHours: number;
    };
    /** Text files in R2, kept per group. */
    r2: {
      read: Policy;
      /** Creating a file that does not exist yet. */
      upload: Policy;
      /** Overwriting an existing file. */
      replace: Policy;
      delete: Policy;
      /** Largest file the agent reads or writes. */
      maxFileBytes: number;
    };
  };
  retention: {
    /** Raw chat messages are kept for this many calendar months. Memories are kept. */
    keepMonths: number;
    /** Local hour (0-23) on the 1st of the month when cleanup runs and the warning is posted. */
    runAtHour: number;
  };
}

export function defineConfig(config: AwegentConfig): AwegentConfig {
  return config;
}

/** Defines a company, checking that its groups name its assistants and its assistants name its plugins. */
export function defineCompany<const A extends string, const P extends AwegentPlugin>(company: CompanyConfig<A, P>): CompanyConfig<A, P> {
  return company;
}
