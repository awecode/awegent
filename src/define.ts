// @awegent/core/define: what a deployment's config and plugins use. It loads no Worker runtime,
// so config and plugin tests can import it in Node.

export { defineCompany, defineConfig } from "./config.ts";
export type { ApprovalThreshold, AssistantConfig, AwegentConfig, CompanyConfig, Policy, ToolGroup } from "./config.ts";
export { definePlugin } from "./plugin.ts";
export type { AwegentPlugin, PluginPromptContext, PluginReadContext, PluginToolContext } from "./plugin.ts";

// For plugins that propose changes (see changes.ts and evidence.ts).
export {
  type ChangeKind,
  type ChangePhoto,
  type Choice,
  type CropBox,
  type PreviewContext,
  type SaveContext,
  choicesSchema,
  cropProblem,
  cropSchema,
  sourceList,
} from "./changes.ts";
export { type Sources, type WithEvidence, evidenceLines, sourceCount, sourcesSchema } from "./evidence.ts";
