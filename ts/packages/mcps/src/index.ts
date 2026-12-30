export {
  PeaCliCommands,
  assertKnownCliOptions,
  peaProductTools,
  peaToolLabels,
} from "./pea/index.ts";
export type { PeaCliCommandOptions } from "./pea/PeaCliCommands.ts";
export { startPeaMcp } from "./stdio.ts";
export { searchIndex, index as peaIndex } from "./pea/search.ts";
export { peaAgentInstructions } from "./pea/instructions.ts";
export {
  inProcessToolHost,
  processToolHost,
  type McpToolContext,
  type PeaToolHost,
} from "./shared/tool.ts";
