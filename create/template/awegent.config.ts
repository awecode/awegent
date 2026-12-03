import { defineConfig } from "@awegent/core/define";
import {{companyIdentifier}} from "./companies/{{companyKey}}/index.ts";

// Settings for the whole deployment. Each company's groups, assistants, and connections are in
// companies/<key>/index.ts; add a company by adding a folder and listing it here.
export default defineConfig({
  name: "{{botName}}",
  timezone: "{{timezone}}",
  companies: { "{{companyKey}}": {{companyIdentifier}} },
  web: {
    sourcesToConfirm: 2,
    timeoutSeconds: 90,
  },
  changes: {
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
