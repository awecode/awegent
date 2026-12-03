import { defineConfig } from "@awegent/core/define";
import teamKnowledge from "./knowledge/company.md";

export default defineConfig({
  name: "{{botName}}",
  timezone: "{{timezone}}",
  company: {
    name: "{{company}}",
    description: "{{description}}",
    // The languages members write in, if not only English, for example:
    // 'Messages may be in English or Spanish.'
    languageNote: "",
  },
  // Integrations with outside systems (see the plugins guide). Each assistant lists the ones it uses.
  plugins: [],
  assistants: {
    team: {
      instructions: [
        "You are {{botName}}, the assistant for the team at {{company}}.",
        "You help them run the company and automate the boring stuff, so they can focus on the work that matters.",
        "Be concise and direct.",
      ].join(" "),
      knowledge: teamKnowledge,
      tools: ["tasks", "files", "database", "charts", "web"],
      plugins: [],
      chimeIn: true,
      model: null,
    },
  },
  // Group chat id to assistant. The bot works only in these groups. @mention it in a new group
  // and it replies with the chat id to add here, for example "-1001234567890": "team".
  groups: {},
  web: {
    sourcesToConfirm: 2,
    timeoutSeconds: 90,
    researchNotes: "",
  },
  changes: {
    // Telegram user id or "@username" to the account a member saves proposed changes as.
    accounts: {},
    previewExpiresHours: 48,
  },
  replies: {
    maxSteps: 20,
    thinkingLevel: "low",
    maxSeconds: 180,
    answerAfterSeconds: 120,
    callTimeoutSeconds: 30,
    callAttempts: 2,
  },
  channels: {
    telegram: {
      replyOn: ["mention", "reply"],
      laterRetryMinutes: [5, 15, 60],
    },
  },
  context: {
    recentMessages: 30,
    taskRunMessages: 10,
    maxBotMessageChars: 500,
    imagesInPrompt: 3,
    imageMaxSide: 1280,
    imageMaxBytes: 5_000_000,
  },
  memory: {
    extractEveryMinutes: 15,
    recentInPrompt: 30,
    relevantInPrompt: 30,
  },
  chimeIn: {
    waitSeconds: 5,
    proactiveCooldownMinutes: 15,
  },
  tasks: {
    maxActivePerGroup: 50,
    minIntervalMinutes: 1,
    retryAfterMinutes: 5,
  },
  approvals: {
    threshold: "majority",
    requesterCountsAsYes: true,
    expiresAfterHours: 72,
  },
  data: {
    postgres: {
      read: "anyMember",
      maxRows: 100,
      queryTimeoutSeconds: 10,
      tableListCacheHours: 24,
    },
    r2: {
      read: "anyMember",
      upload: "anyMember",
      replace: "approval",
      delete: "approval",
      maxFileBytes: 256 * 1024,
    },
  },
  retention: {
    keepMonths: 3,
    runAtHour: 9,
  },
});
