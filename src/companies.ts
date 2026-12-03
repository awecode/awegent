// Which company and assistant run in which group (awegent.config.ts: companies). Everything a
// group's tools reach (database, plugins, Save accounts) comes from its company here, so one
// company's groups never see another company's data or connections.
import type { AssistantConfig, AwegentConfig, CompanyConfig, ToolGroup } from "./config.ts";
import type { AwegentPlugin } from "./plugin.ts";
import type { ChangeKind } from "./changes.ts";
import { changeKindsOf } from "./plugin.ts";
import { type ServiceAccountKey, parseServiceAccountKey } from "./google.ts";
import { config } from "./active-config.ts";

/** A listed group's company (and its key) and assistant. */
export interface GroupSetup {
  companyKey: string;
  company: CompanyConfig;
  assistant: AssistantConfig;
}

/** The company and assistant of a group chat, or null when no company lists the group. */
export function setupForChat(chatId: number | string, from: AwegentConfig = config): GroupSetup | null {
  const id = String(chatId);
  for (const [companyKey, company] of Object.entries(from.companies)) {
    const groups: Record<string, string> = company.groups;
    if (!Object.hasOwn(groups, id)) continue;
    const assistants: Record<string, AssistantConfig> = company.assistants;
    const key = groups[id]!;
    return Object.hasOwn(assistants, key) ? { companyKey, company, assistant: assistants[key]! } : null;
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
 * Throws on a config mistake: a group listed by two companies, two companies sharing a Google
 * service account, sheets tools without one, an assistant key or plugin a
 * company does not have, two plugins with the same change kind in one company, or database work
 * for a company without a database.
 */
export function checkConfig(value: AwegentConfig): void {
  const owner = new Map<string, string>();
  const googleAccountOwner = new Map<string, string>();
  for (const [companyKey, company] of Object.entries(value.companies)) {
    const where = `Company "${companyKey}"`;
    if (company.googleServiceAccount) {
      const other = googleAccountOwner.get(company.googleServiceAccount);
      if (other) throw new Error(`Companies "${other}" and "${companyKey}" share the Google service account ${company.googleServiceAccount}; each needs its own.`);
      googleAccountOwner.set(company.googleServiceAccount, companyKey);
    }
    for (const [chatId, assistantKey] of Object.entries(company.groups as Record<string, string>)) {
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
