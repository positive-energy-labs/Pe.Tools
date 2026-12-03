export {
  PeaCliCommands,
  buildCapabilities,
  bundledPeaSkills,
  createCapabilityCatalogSource,
  createRouteRegistrations,
  peDo,
  peFind,
  peRead,
  publishPeaSkills,
  peaProductTools,
  peaToolLabels,
  peaStandardSkillsRoot,
  resolvePeaProductHomePath,
} from "./pea/index.ts";
export type { CapabilityCatalogSource, RouteRegistration } from "./pea/index.ts";
export type { PeaCliCommandOptions } from "./pea/PeaCliCommands.ts";
export {
  adoptTerminalContext,
  discoverHostBaseUrl,
  resolveHostBaseUrl,
  resolveLaneAndRoot,
  resolveWorkspaceKey,
  verifyMcpHost,
} from "./shared/host-config.ts";
export { HostRpcCaller } from "./shared/host-rpc-caller.ts";
export { startPeaMcp } from "./stdio.ts";
export { PE_AGENT_SHELL_VARIABLE } from "@pe/runtime/context";
export {
  ScriptingTools,
  bootstrapScriptWorkspace,
  executeScriptViaHost,
  exportScriptPod,
  importScriptPod,
  scriptBootstrapInputSchema,
  scriptExecuteInputSchema,
  scriptPodExportInputSchema,
  scriptPodImportInputSchema,
} from "./shared/scripting.ts";
export { peaAgentInstructions } from "./pea/instructions.ts";
