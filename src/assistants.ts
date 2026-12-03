// Which assistant runs in which group (awegent.config.ts: assistants and groups).
import type { AssistantConfig, ToolGroup } from "./config.ts";
import { config } from "./active-config.ts";

/** The assistant for a group chat, or null when the group is not allowed. */
export function assistantForChat(chatId: number | string): AssistantConfig | null {
  const groups: Record<string, string> = config.groups;
  const assistants: Record<string, AssistantConfig> = config.assistants;
  const key = Object.hasOwn(groups, String(chatId)) ? groups[String(chatId)]! : null;
  return key !== null && Object.hasOwn(assistants, key) ? assistants[key]! : null;
}

export function hasTools(assistant: AssistantConfig, tools: ToolGroup): boolean {
  return assistant.tools.includes(tools);
}
