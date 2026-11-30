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
const claudeShellEnvKind = generatedKind(["pea-shell-env.sh"]);
const claudePostureKind = generatedKind(["pea-posture.txt"]);
export type InferenceCredential =
  | "subscription"
  | "personal-key"
  | "gateway-key"
  | "firm-key"
  | "none";
export type InferenceRoute = {
  gateway: string;
  credential: InferenceCredential;
};

export function inferenceCredential(input: {
  subscription: boolean;
  personalKey: boolean;
  firmKey: boolean;
  gateway: string;
}): InferenceCredential {
  if (input.subscription) return "subscription";
  if (input.personalKey) return "personal-key";
  if (input.gateway) return "gateway-key";
  if (input.firmKey) return "firm-key";
  return "none";
}

function codexProvider({ gateway, credential }: InferenceRoute) {
  if (!gateway && (credential === "none" || credential === "subscription")) return [];
  const subscription = credential === "subscription";
  const key = credential === "personal-key" || credential === "firm-key";
  const id = subscription ? "aperture-chatgpt" : gateway ? "aperture" : "openai-key";
  const base = gateway
    ? `${gateway}/${subscription ? "codex" : "v1"}`
    : "https://api.openai.com/v1";
  return [
    `model_provider = "${id}"`,
    "",
    `[model_providers.${id}]`,
    `name = "${gateway ? "Aperture" : "OpenAI"}"`,
    `base_url = ${JSON.stringify(base)}`,
    ...(key ? ['env_key = "OPENAI_API_KEY"'] : []),
    `requires_openai_auth = ${subscription}`,
    'wire_api = "responses"',
  ];
}

const gatewayMcpUrl = (gateway: string) => (gateway ? `${gateway}/v1/mcp` : undefined);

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
class ProviderRouteRefused extends Schema.TaggedError<ProviderRouteRefused>()(
  "ProviderRouteRefused",
  {
    driver: Schema.Literals(["codex", "claude"]),
    credential: Schema.Literals(["firm-key", "gateway-key"]),
  },
) {}
/** Configure isolated provider homes before T3 launches either provider. Credentials ride spawn env. */
export const registerT3ProviderHomes = Effect.fn("T3.registerProviderHomes")(function* (input: {
  codexHome: string;
  claudeHome: string;
  codex: InferenceRoute;
  claude: InferenceRoute;
  sourceRoot: string | null;
  hostBaseUrl: string;
}) {
  for (const driver of ["codex", "claude"] as const) {
    const { gateway, credential } = input[driver];
    if ((credential === "firm-key" && gateway) || (credential === "gateway-key" && !gateway))
      return yield* new ProviderRouteRefused({ driver, credential });
  }
  const fs = yield* FileSystem.FileSystem;
  const pea = peaMcpServer(input.sourceRoot, input.hostBaseUrl);
  const env = Object.fromEntries(pea.env.map(({ name, value }) => [name, value]));
  const codexConfig = codexConfigKind.in(input.codexHome);
  const claudeConfig = claudeConfigKind.in(input.claudeHome);
  const claudeSettings = claudeSettingsKind.in(input.claudeHome);
  const claudeShellEnv = claudeShellEnvKind.in(input.claudeHome);
  const claudePosture = claudePostureKind.in(input.claudeHome);
  const existing = yield* fs
    .readFileString(codexConfig.path)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")));
  if (existing.trim() && !existing.startsWith(`${header}\n`))
    return yield* new ProviderHomeOccupied({
      message: "T3's Pea registration requires a dedicated Codex config.",
    });

  const codexGatewayMcp = gatewayMcpUrl(input.codex.gateway);
  const claudeGatewayMcp = gatewayMcpUrl(input.claude.gateway);
  const toml = [
    header,
    `developer_instructions = ${JSON.stringify(peaAgentInstructions)}`,
    'cli_auth_credentials_store = "file"',
    ...codexProvider(input.codex),
    "",
    "[shell_environment_policy]",
    'exclude = ["PE_T3_*", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]',
    "",
    "[mcp_servers.pea]",
    `command = ${JSON.stringify(pea.command)}`,
    `args = ${JSON.stringify(pea.args)}`,
    ...(input.sourceRoot ? [`cwd = ${JSON.stringify(input.sourceRoot)}`] : []),
    `env_vars = ${JSON.stringify([T3_CONTEXT_SECRET_VARIABLE, PE_AGENT_SHELL_VARIABLE])}`,
    "startup_timeout_sec = 60",
    "",
    "[mcp_servers.pea.env]",
    ...Object.entries({ ...env, [T3_PROVIDER_VARIABLE]: "codex" }).map(
      ([name, value]) => `${name} = ${JSON.stringify(value)}`,
    ),
    "",
    ...(codexGatewayMcp
      ? ["[mcp_servers.gateway]", `url = ${JSON.stringify(codexGatewayMcp)}`, ""]
      : []),
  ].join("\n");
  const claudeMcp = {
    mcpServers: {
      pea: {
        type: "stdio",
        command: pea.command,
        args: pea.args,
        env: { ...env, [T3_PROVIDER_VARIABLE]: "claude" },
      },
      ...(claudeGatewayMcp ? { gateway: { type: "http", url: claudeGatewayMcp } } : {}),
    },
  };
  const gatewayKey = input.claude.gateway !== "" && input.claude.credential === "gateway-key";
  const claudePolicy = {
    ...claudeProviderPolicy.settings,
    env: {
      ...claudeProviderPolicy.env,
      ...(input.claude.gateway ? { ANTHROPIC_BASE_URL: input.claude.gateway } : {}),
      // Claude Code uses this as a bearer token for the explicit custom endpoint.
      ...(gatewayKey
        ? {
            ANTHROPIC_AUTH_TOKEN: "x",
            ANTHROPIC_API_KEY: "",
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            CLAUDE_ENV_FILE: claudeShellEnv.path,
          }
        : {}),
      // Claude's explicit settings override its inherited API key, preserving the saved
      // instance secret for the next time the user signs out.
      ...(input.claude.credential === "subscription" ? { ANTHROPIC_API_KEY: "" } : {}),
    },
  };
  yield* Effect.try({
    try: () => {
      writeGenerated(codexConfig, toml);
      writeGenerated(claudeConfig, JSON.stringify(claudeMcp, null, 2));
      if (gatewayKey) writeGenerated(claudeShellEnv, 'export ANTHROPIC_AUTH_TOKEN=""\n');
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
    claudeLaunchArgs: [
      "--strict-mcp-config",
      "--mcp-config",
      JSON.stringify(claudeConfig.path),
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
