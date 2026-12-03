// {{company}}: its groups, assistants, plugins, and database. Each company in this deployment has
// a folder like this one, and its groups only ever reach its own data and connections.
import { defineCompany } from "@awegent/core/define";
import teamKnowledge from "./knowledge/team.md";

export default defineCompany({
  name: "{{company}}",
  description: "{{description}}",
  // The languages members write in, if not only English, for example:
  // 'Messages may be in English or Spanish.'
  languageNote: "",
  // The Hyperdrive binding in wrangler.jsonc for its Postgres database, or null for none.
  database: "HYPERDRIVE",
  // The Worker secret with its Google service account key, for the "sheets" tools, or null for none.
  googleServiceAccount: null,
  // Its email inbox, or null for none (see the setup guide). For example:
  // { address: "{{companyKey}}@inbox.example.com", group: "-1001234567890", senders: ["you@example.com"] }
  email: null,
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
      // When it speaks unmentioned: "judgement" (it decides), "always", or "mentions" (only when
      // @mentioned or replied to). Members can also change it from the chat.
      chimeIn: "judgement",
      model: null,
    },
  },
  // Group chat id to assistant. The bot works only in groups a company lists. @mention it in a new
  // group and it replies with the chat id to add here, for example "-1001234567890": "team". To give a
  // group its own chime-in mode: "-1001234567890": { assistant: "team", chimeIn: "mentions" }.
  groups: {},
  // Extra rules for web research: good sources, which prices count, what to name.
  researchNotes: "",
  // Telegram user id or "@username" to the account a member saves proposed changes as.
  changeAccounts: {},
});
