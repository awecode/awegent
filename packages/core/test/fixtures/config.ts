// A neutral config for the core's tests. test/setup.ts makes it the active config.
import { defineConfig } from "../../src/config.ts";

export default defineConfig({
  name: "Acme OS",
  timezone: "Asia/Kathmandu",
  company: { name: "Acme", description: "a bakery with two shops", languageNote: "" },
  plugins: [],
  assistants: {
    cofounders: {
      instructions: "You are Acme OS, the assistant for Acme's founders.",
      knowledge: "Money is USD.",
      tools: ["tasks", "files", "database", "charts", "web"],
      plugins: [],
      chimeIn: true,
      model: null,
    },
    operations: {
      instructions: "You are Acme OS, the assistant for Acme's shop staff.",
      knowledge: "",
      tools: ["tasks", "database", "web"],
      plugins: [],
      chimeIn: true,
      model: null,
    },
  },
  groups: { "-1001": "cofounders", "-1002": "operations" },
  web: { sourcesToConfirm: 2, timeoutSeconds: 90, researchNotes: "" },
  changes: { accounts: {}, previewExpiresHours: 48 },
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
