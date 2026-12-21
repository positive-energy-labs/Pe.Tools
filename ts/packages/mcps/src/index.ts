export {
  PeaCliCommands,
  assertKnownCliOptions,
  peDo,
  peFind,
  peRead,
  peaProductTools,
  peaToolLabels,
} from "./pea/index.ts";
export type { PeaCliCommandOptions } from "./pea/PeaCliCommands.ts";
export { startPeaMcp } from "./stdio.ts";
export { PE_AGENT_SHELL_VARIABLE } from "@pe/runtime/context";
export {
  ScriptingTools,
  bootstrapScriptWorkspace,
  executeScriptViaHost,
  scriptBootstrapInputSchema,
  scriptExecuteInputSchema,
} from "./shared/scripting.ts";
export { peaAgentInstructions } from "./pea/instructions.ts";
export {
  inProcessToolHost,
  processToolHost,
  type McpToolContext,
  type PeaToolHost,
} from "./shared/tool.ts";
