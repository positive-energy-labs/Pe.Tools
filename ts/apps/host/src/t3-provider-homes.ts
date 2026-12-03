import { dirname, join, relative, resolve } from "node:path";
import { Effect, FileSystem, Schema } from "effect";
import {
  hostProcessIdentity,
  productInstallLayout,
  productPathNames,
} from "@pe/host-contracts/contracts";
import { checkoutLayout, sourceRootVariable } from "@pe/host-contracts/service-identity";
import { firmHome } from "@pe/host-contracts/product-paths";
import { generatedKind, writeGenerated } from "@pe/host-contracts/kinds";
import { peaAgentInstructions } from "@pe/mcps";
import { PE_TOOL_SERVER } from "@pe/agent-contracts/pea-session";
import { hostOwnership } from "./host-ownership.ts";
import {
  PE_AGENT_SHELL_VARIABLE,
  T3_CONTEXT_SECRET_VARIABLE,
  T3_PROVIDER_VARIABLE,
} from "@pe/runtime/context";
const CLAUDE_TOOLS = [
  "Bash",
  "PowerShell",
  "Read",
  "Glob",
  "Grep",
  "Edit",
  "Write",
  "NotebookEdit",
  "Skill",
  "WebFetch",
  "WebSearch",
  "ToolSearch",
  "Agent",
  "Task",
  "TaskOutput",
  "TaskStop",
  "TodoWrite",
  "Monitor",
  "SendMessage",
  // No plan mode (owner ruling 6) and no question tool (S-noask): a genuine block ends the run.
  // MCP resources are read through these.
  "ListMcpResourcesTool",
  "ReadMcpResourceTool",
  "ReadMcpResourceDirTool",
] as const;

export const claudeProviderPolicy = {
  tools: CLAUDE_TOOLS,
  /** Inline `settings`: highest-precedence tier short of managed policy; user settings cannot undo it. */
  settings: {
    disableClaudeAiConnectors: true,
    // An empty string hides the attribution reminder (SDK `Settings.attribution`).
    attribution: { commit: "", pr: "", sessionUrl: false },
    // Pea is not a git workflow: no git instructions or `gitStatus` snapshot of the world root.
    includeGitInstructions: false,
  },
  /** The same switches by environment, for a CLI that ignores one door. */
  env: {
    ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    CLAUDE_CODE_DISABLE_CRON: "1",
    // Owner ruling 2026-12-02: compact at a 400k window for every model, not 1M. Long contexts cost
    // too much on pricey models (Fable). Env outranks every other window setting in Claude Code.
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: "400000",
  },
} as const;

export function peaMcpServer(
  sourceRoot: string | null,
  hostBaseUrl: string,
  hostExecutable = process.execPath,
) {
  const ts = sourceRoot ? join(sourceRoot, checkoutLayout.ts) : null;
  const mcp = ["mcp", "--host", hostBaseUrl];
  const productHome = process.env[productPathNames.productHomeVariable]?.trim();
  // The child is told the firm home this host resolved, so the two never probe to different answers.
  const sharedRoot = firmHome().root;
  return {
    name: "pea",
    command: ts
      ? process.execPath
      : resolve(
          dirname(hostExecutable),
          relative(
            dirname(productInstallLayout["VersionedApp:host"]),
            productInstallLayout["VersionedApp:pea"],
          ),
        ),
    args: ts
      ? [
          join(ts, "node_modules", "jiti", "lib", "jiti-cli.mjs"),
          join(ts, "apps", "pea", "src", "main.ts"),
          ...mcp,
        ]
      : mcp,
    env: [
      { name: hostProcessIdentity.hostBaseUrlVariable, value: hostBaseUrl },
      // Carry verified ownership through the MCP server's declared environment.
      { name: "PE_LANE", value: hostOwnership.lane },
      ...(productHome ? [{ name: productPathNames.productHomeVariable, value: productHome }] : []),
      ...(sharedRoot ? [{ name: productPathNames.sharedRootVariable, value: sharedRoot }] : []),
      { name: hostProcessIdentity.serviceNameVariable, value: hostOwnership.serviceName },
      ...(sourceRoot ? [{ name: sourceRootVariable, value: sourceRoot }] : []),
    ],
  };
}

const header = "# Pea-managed T3 provider home";
const codexConfigKind = generatedKind(["config.toml"]);
const claudeConfigKind = generatedKind(["pea-mcp.json"]);
const claudeSettingsKind = generatedKind(["pea-settings.json"]);
const claudePostureKind = generatedKind(["pea-posture.txt"]);
export const laneKeyName = { codex: "OPENAI_API_KEY", claude: "ANTHROPIC_API_KEY" } as const;

export type InferenceRoute =
  | { gateway: ""; credential: "subscription" | "personal-key" | "firm-key" }
  | { gateway: string; credential: "subscription" | "gateway-key" };

export function codexLaneArgs({ gateway, credential }: InferenceRoute) {
  const subscription = credential === "subscription";
  const direct = !gateway && subscription;
  if (direct) return "";
  const base = gateway
    ? `${gateway}/${subscription ? "codex" : "v1"}`
    : "https://api.openai.com/v1";
  const values = [
    'model_provider="pea"',
    `model_providers.pea.name="${gateway ? "Gateway" : "OpenAI"}"`,
    `model_providers.pea.base_url=${JSON.stringify(base)}`,
    'model_providers.pea.wire_api="responses"',
    `model_providers.pea.requires_openai_auth=${subscription}`,
    ...(!gateway ? ['model_providers.pea.env_key="OPENAI_API_KEY"'] : []),
    ...(!subscription ? ["features.apps=false"] : []),
    ...(gateway ? [`mcp_servers.gateway.url=${JSON.stringify(`${gateway}/v1/mcp`)}`] : []),
  ];
  return values.map((value) => `-c ${JSON.stringify(value)}`).join(" ");
}

class ProviderHomeOccupied extends Schema.TaggedError<ProviderHomeOccupied>()(
  "ProviderHomeOccupied",
  {
    message: Schema.String,
  },
) {}
class ProviderHomeWriteFailed extends Schema.TaggedError<ProviderHomeWriteFailed>()(
  "ProviderHomeWriteFailed",
  { message: Schema.String, cause: Schema.Defect() },
) {}
/** Both engines share a native sign-in home across all of their lanes. */
export const registerT3ProviderHomes = Effect.fn("T3.registerProviderHomes")(function* (input: {
  codexHome: string;
  claudeHome: string;
  sourceRoot: string | null;
  hostBaseUrl: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const pea = peaMcpServer(input.sourceRoot, input.hostBaseUrl);
  const env = Object.fromEntries(pea.env.map(({ name, value }) => [name, value]));
  const codexConfig = codexConfigKind.in(input.codexHome);
  const claudeConfig = claudeConfigKind.in(input.claudeHome);
  const claudeSettings = claudeSettingsKind.in(input.claudeHome);
  const claudePosture = claudePostureKind.in(input.claudeHome);
  const existing = yield* fs
    .readFileString(codexConfig.path)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")));
  if (existing.trim() && !existing.startsWith(`${header}\n`))
    return yield* new ProviderHomeOccupied({
      message: "T3's Pea registration requires a dedicated Codex config.",
    });

  const toml = [
    header,
    `developer_instructions = ${JSON.stringify(peaAgentInstructions)}`,
    'cli_auth_credentials_store = "file"',
    "",
    "[shell_environment_policy]",
    'exclude = ["PE_T3_*", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]',
    "",
    `[mcp_servers.${PE_TOOL_SERVER}]`,
    `command = ${JSON.stringify(pea.command)}`,
    `args = ${JSON.stringify(pea.args)}`,
    ...(input.sourceRoot ? [`cwd = ${JSON.stringify(input.sourceRoot)}`] : []),
    `env_vars = ${JSON.stringify([T3_CONTEXT_SECRET_VARIABLE, PE_AGENT_SHELL_VARIABLE])}`,
    "startup_timeout_sec = 60",
    "",
    `[mcp_servers.${PE_TOOL_SERVER}.env]`,
    ...Object.entries({ ...env, [T3_PROVIDER_VARIABLE]: "codex" }).map(
      ([name, value]) => `${name} = ${JSON.stringify(value)}`,
    ),
    "",
  ].join("\n");
  const claudeMcp = {
    mcpServers: {
      [PE_TOOL_SERVER]: {
        type: "stdio",
        command: pea.command,
        args: pea.args,
        env: { ...env, [T3_PROVIDER_VARIABLE]: "claude" },
      },
    },
  };
  const claudePolicy = { ...claudeProviderPolicy.settings, env: claudeProviderPolicy.env };
  yield* Effect.try({
    try: () => {
      writeGenerated(codexConfig, toml);
      writeGenerated(claudeConfig, JSON.stringify(claudeMcp, null, 2));
      writeGenerated(claudeSettings, JSON.stringify(claudePolicy, null, 2));
      writeGenerated(claudePosture, peaAgentInstructions);
    },
    catch: (cause) =>
      new ProviderHomeWriteFailed({
        message: "Could not publish Pea's T3 provider settings.",
        cause,
      }),
  });

  return {
    // The pin passes these launch flags to the SDK. Explicit config uses the home under strict MCP
    // even when the SDK omits the user source for a custom Claude config directory.
    claudeLaunchArgs: (gateway: string) =>
      [
        "--strict-mcp-config",
        "--mcp-config",
        JSON.stringify(
          gateway
            ? JSON.stringify({
                mcpServers: {
                  ...claudeMcp.mcpServers,
                  gateway: { type: "http", url: `${gateway}/v1/mcp` },
                },
              })
            : claudeConfig.path,
        ),
        "--settings",
        JSON.stringify(claudeSettings.path),
        "--setting-sources",
        "project,local",
        // T3 folds the file into the SDK's system prompt append. Only the path goes in launch args.
        "--append-system-prompt-file",
        JSON.stringify(claudePosture.path),
        "--tools",
        claudeProviderPolicy.tools.join(","),
      ].join(" "),
  };
});
