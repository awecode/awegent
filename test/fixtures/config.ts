// A neutral config for the core's tests. test/setup.ts makes it the active config.
import { defineCompany, defineConfig } from "../../src/config.ts";

export const acme = defineCompany({
  name: "Acme",
  description: "a bakery with two shops",
  languageNote: "",
  database: "HYPERDRIVE",
  googleServiceAccount: "GOOGLE_KEY_ACME",
  email: { address: "acme@inbox.example.com", group: "-1001", senders: ["boss@acme.test", "@reports.example.com"] },
  plugins: [],
  assistants: {
    cofounders: {
      instructions: "You are Acme OS, the assistant for Acme's founders.",
      knowledge: "Money is USD.",
      tools: ["tasks", "files", "database", "charts", "web"],
      plugins: [],
      chimeIn: "judgement",
      model: null,
    },
    operations: {
      instructions: "You are Acme OS, the assistant for Acme's shop staff.",
      knowledge: "",
      tools: ["tasks", "database", "web"],
      plugins: [],
      chimeIn: "judgement",
      model: null,
    },
  },
  groups: { "-1001": "cofounders", "-1002": { assistant: "operations", chimeIn: "always" } },
  researchNotes: "",
  changeAccounts: {},
});

/** A second company, so tests can check that one company's groups never reach the other's. */
export const globex = defineCompany({
  name: "Globex",
  description: "a print shop",
  languageNote: "",
  database: "HYPERDRIVE_GLOBEX",
  googleServiceAccount: null,
  email: null,
  plugins: [],
  assistants: {
    team: {
      instructions: "You are the assistant for Globex's team.",
      knowledge: "",
      tools: ["database"],
      plugins: [],
      chimeIn: "mentions",
      model: null,
    },
  },
  groups: { "-2001": "team" },
  researchNotes: "",
  changeAccounts: {},
});

export default defineConfig({
  name: "Awecode OS",
  timezone: "Asia/Kathmandu",
  companies: { acme, globex },
  web: { sourcesToConfirm: 2, timeoutSeconds: 90 },
  changes: { previewExpiresHours: 48 },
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
