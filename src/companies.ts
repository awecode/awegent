// Which company and assistant run in which group (awegent.config.ts: companies). Everything a
// group's tools reach (database, plugins, Save accounts) comes from its company here, so one
// company's groups never see another company's data or connections.
import type { AssistantConfig, AwegentConfig, ChimeInMode, CompanyConfig, ToolGroup } from "./config.ts";
import type { AwegentPlugin } from "./plugin.ts";
import type { ChangeKind } from "./changes.ts";
import { changeKindsOf } from "./plugin.ts";
import { type ServiceAccountKey, parseServiceAccountKey } from "./google.ts";
import { config } from "./active-config.ts";

/** A listed group's company (and its key), assistant, and chime-in mode from the config. */
export interface GroupSetup {
  companyKey: string;
  company: CompanyConfig;
  assistant: AssistantConfig;
  chimeIn: ChimeInMode;
}

type GroupEntry = string | { assistant: string; chimeIn: ChimeInMode };

/** A `groups` entry's assistant key and its own chime-in mode, if it sets one. */
function groupEntry(entry: GroupEntry): { assistantKey: string; chimeIn?: ChimeInMode } {
  return typeof entry === "string" ? { assistantKey: entry } : { assistantKey: entry.assistant, chimeIn: entry.chimeIn };
}

/** The company and assistant of a group chat, or null when no company lists the group. */
export function setupForChat(chatId: number | string, from: AwegentConfig = config): GroupSetup | null {
  const id = String(chatId);
  for (const [companyKey, company] of Object.entries(from.companies)) {
    const groups: Record<string, GroupEntry> = company.groups;
    if (!Object.hasOwn(groups, id)) continue;
    const assistants: Record<string, AssistantConfig> = company.assistants;
    const { assistantKey, chimeIn } = groupEntry(groups[id]!);
    if (!Object.hasOwn(assistants, assistantKey)) return null;
    const assistant = assistants[assistantKey]!;
    return { companyKey, company, assistant, chimeIn: chimeIn ?? assistant.chimeIn };
  }
  return null;
}

export function hasTools(assistant: AssistantConfig, tools: ToolGroup): boolean {
  return assistant.tools.includes(tools);
}

/** The plugins an assistant uses, from its own company only. */
export function pluginsOf(company: CompanyConfig, assistant: AssistantConfig): AwegentPlugin[] {
  return company.plugins.filter((plugin) => assistant.plugins.includes(plugin.name));
}

/** Whether an assistant has a plugin that proposes changes (then it may also post pictures from the web). */
export function proposesChanges(company: CompanyConfig, assistant: AssistantConfig): boolean {
  return pluginsOf(company, assistant).some((plugin) => Object.keys(plugin.changeKinds ?? {}).length > 0);
}

/** A kind of change from the company's own plugins, or undefined. */
export function changeKindOf(company: CompanyConfig, key: string): ChangeKind | undefined {
  const kinds = changeKindsOf(company.plugins);
  return Object.hasOwn(kinds, key) ? kinds[key] : undefined;
}

/** The connection string of the company's own database (its Hyperdrive binding). */
export function databaseUrl(env: Env, company: CompanyConfig): string {
  if (!company.database) throw new Error(`${company.name} has no database.`);
  const binding = (env as unknown as Record<string, Partial<Hyperdrive> | undefined>)[company.database];
  if (!binding?.connectionString) throw new Error(`The Hyperdrive binding "${company.database}" for ${company.name} is missing from wrangler.jsonc.`);
  return binding.connectionString;
}

/** The company's Google service account key, from the Worker secret its config names. */
export function googleKeyOf(env: Env, company: CompanyConfig): ServiceAccountKey {
  if (!company.googleServiceAccount) throw new Error(`${company.name} has no Google service account.`);
  const json = (env as unknown as Record<string, unknown>)[company.googleServiceAccount];
  return parseServiceAccountKey(typeof json === "string" ? json : undefined, company.googleServiceAccount);
}

/**
 * Throws on a config mistake: a group listed by two companies, sheets tools without a Google
 * service account, an assistant key or plugin a
 * company does not have, two plugins with the same change kind in one company, or database work
 * for a company without a database.
 */
export function checkConfig(value: AwegentConfig): void {
  const owner = new Map<string, string>();
  for (const [companyKey, company] of Object.entries(value.companies)) {
    const where = `Company "${companyKey}"`;
    for (const [chatId, entry] of Object.entries(company.groups as Record<string, GroupEntry>)) {
      const { assistantKey } = groupEntry(entry);
      const other = owner.get(chatId);
      if (other) throw new Error(`Group ${chatId} is listed by both "${other}" and "${companyKey}".`);
      owner.set(chatId, companyKey);
      if (!Object.hasOwn(company.assistants, assistantKey)) throw new Error(`${where}: group ${chatId} uses unknown assistant "${assistantKey}".`);
    }
    const pluginNames = new Set(company.plugins.map((plugin) => plugin.name));
    if (pluginNames.size !== company.plugins.length) throw new Error(`${where} lists a plugin twice.`);
    changeKindsOf(company.plugins); // throws when two plugins use the same change kind
    for (const [assistantKey, assistant] of Object.entries(company.assistants as Record<string, AssistantConfig>)) {
      for (const name of assistant.plugins) {
        if (!pluginNames.has(name)) throw new Error(`${where}: assistant "${assistantKey}" uses plugin "${name}", which the company does not list.`);
      }
      if (!company.database && (hasTools(assistant, "database") || proposesChanges(company, assistant))) {
        throw new Error(`${where}: assistant "${assistantKey}" needs a database, but the company's database is null.`);
      }
      if (!company.googleServiceAccount && hasTools(assistant, "sheets")) {
        throw new Error(`${where}: assistant "${assistantKey}" has the "sheets" tools, but the company's googleServiceAccount is null.`);
      }
    }
  }
}
