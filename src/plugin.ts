// Plugins: integrations with an outside system (for example a store's catalog), listed in
// awegent.config.ts `plugins` and switched on per assistant with its `plugins` list.

import type { ToolSet } from "ai";
import type { ToolGroup } from "./config.ts";
import type { ChangeKind } from "./changes.ts";

/** What a plugin's read-only tools can use, in replies and in scheduled task runs. */
export interface PluginReadContext {
  /**
   * Runs one read-only SQL statement (with $1, $2, ... parameters) on the company's own database
   * (its `database` binding) and returns the rows. It runs in a READ ONLY transaction that is
   * rolled back, with the config's query timeout. Fails when the company has no database or
   * database reads are off. The plugin writes the SQL; never pass SQL from the model.
   */
  query<Row = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<Row[]>;
}

/** What a plugin's tools can use while answering a member. */
export interface PluginToolContext extends PluginReadContext {
  /**
   * Checks the change's photos, builds its preview with the kind, and stores it until Save. The
   * preview with Save and Cancel buttons is posted right after the reply. Return the result to the model.
   */
  proposeChange(kind: string, change: unknown): Promise<{ ok: boolean; error?: string; [key: string]: unknown }>;
}

export interface PluginPromptContext {
  /** Whether the assistant has a core tool group, for example "web". */
  has(tools: ToolGroup): boolean;
  /** config.web.sourcesToConfirm. */
  sourcesToConfirm: number;
}

/** A plugin adds tools, prompt text, and kinds of change for one outside system (for example a store's catalog). */
export interface AwegentPlugin<Name extends string = string> {
  /** Unique; assistants list it in their `plugins`. */
  name: Name;
  /** Tools for replies to a member. Scheduled task runs do not get them. */
  tools?(context: PluginToolContext): ToolSet;
  /** Tools that only read (for example reports from the company database). Replies and scheduled task runs both get them. */
  readTools?(context: PluginReadContext): ToolSet;
  /** Lines for the system prompt. */
  prompt?(context: PluginPromptContext): string[];
  /** The kinds of change its tools propose, by key. Keys must be unique across all plugins. */
  changeKinds?: Record<string, ChangeKind>;
}

/** Defines a plugin, keeping its name as a literal type so assistants' `plugins` lists are checked. */
export function definePlugin<const Name extends string>(plugin: AwegentPlugin<Name>): AwegentPlugin<Name> {
  return plugin;
}

/** Every change kind from the plugins, by key. Throws when two plugins use the same key. */
export function changeKindsOf(plugins: AwegentPlugin[]): Record<string, ChangeKind> {
  const kinds: Record<string, ChangeKind> = {};
  for (const plugin of plugins) {
    for (const [key, kind] of Object.entries(plugin.changeKinds ?? {})) {
      if (Object.hasOwn(kinds, key)) throw new Error(`Change kind "${key}" is defined by two plugins.`);
      kinds[key] = kind;
    }
  }
  return kinds;
}
