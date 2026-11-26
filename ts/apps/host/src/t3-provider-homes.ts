import { join } from "node:path";
import { Effect, FileSystem, Schema } from "effect";
import { HOST_CONTEXT_VARIABLE } from "@pe/host-contracts/contracts";
import { T3_CONTEXT_SECRET_VARIABLE, T3_PROVIDER_VARIABLE } from "@pe/runtime/context";
import { peaMcpServer } from "./harness/adapter.ts";
import { harnessManifest, undeclaredContext } from "./harness/manifest.ts";

const header = "# Pea-managed T3 provider home";
class ProviderHomeOccupied extends Schema.TaggedError<ProviderHomeOccupied>()(
  "ProviderHomeOccupied",
  {
    message: Schema.String,
  },
) {}
class ClaudeInitRefused extends Schema.TaggedError<ClaudeInitRefused>()("ClaudeInitRefused", {
  message: Schema.String,
}) {}
const ClaudeInit = Schema.Struct({
  tools: Schema.optional(Schema.Array(Schema.String)),
  mcp_servers: Schema.optional(
    Schema.Array(Schema.Struct({ name: Schema.String, status: Schema.optional(Schema.String) })),
  ),
});
const verifyClaudeInit = Effect.fn("T3.verifyClaudeInit")(function* (raw: unknown) {
  const init = yield* Schema.decodeUnknownEffect(ClaudeInit)(raw);
  // The pinned T3 adapter adds its own MCP dynamically. Check every other entry against Pea's manifest.
  const refusal = undeclaredContext({
    tools: init.tools?.filter((tool) => !tool.startsWith("mcp__t3-code__")),
    mcp_servers: init.mcp_servers?.filter(({ name }) => name !== "t3-code"),
  });
  if (refusal) return yield* new ClaudeInitRefused({ message: refusal });
});

/** Configure isolated provider homes before T3 launches either provider. Credentials ride spawn env. */
export const registerT3ProviderHomes = Effect.fn("T3.registerProviderHomes")(function* (input: {
  codexHome: string;
  claudeHome: string;
  codexAuth: "firm-key" | "personal";
  sourceRoot: string | null;
  hostBaseUrl: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const pea = peaMcpServer(input.sourceRoot, input.hostBaseUrl, "");
  const env = Object.fromEntries(
    pea.env
      .filter(({ name }) => name !== HOST_CONTEXT_VARIABLE)
      .map(({ name, value }) => [name, value]),
  );
  const codexConfig = join(input.codexHome, "config.toml");
  const claudeConfig = join(input.claudeHome, "pea-mcp.json");
  const claudeSettings = join(input.claudeHome, "pea-settings.json");
  const existing = yield* fs
    .readFileString(codexConfig)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")));
  if (existing.trim() && !existing.startsWith(`${header}\n`))
    return yield* new ProviderHomeOccupied({
      message: "T3's Pea registration requires a dedicated Codex config.",
    });

  const toml = [
    header,
    ...(input.codexAuth === "firm-key"
      ? [
          'model_provider = "openai-key"',
          "",
          "[model_providers.openai-key]",
          'name = "OpenAI"',
          'base_url = "https://api.openai.com/v1"',
          'env_key = "OPENAI_API_KEY"',
          'wire_api = "responses"',
        ]
      : []),
    "",
    "[shell_environment_policy]",
    'exclude = ["PE_T3_*", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"]',
    "",
    "[mcp_servers.pea]",
    `command = ${JSON.stringify(pea.command)}`,
    `args = ${JSON.stringify(pea.args)}`,
    ...(input.sourceRoot ? [`cwd = ${JSON.stringify(input.sourceRoot)}`] : []),
    `env_vars = ${JSON.stringify([T3_CONTEXT_SECRET_VARIABLE])}`,
    "startup_timeout_sec = 60",
    "",
    "[mcp_servers.pea.env]",
    ...Object.entries({ ...env, [T3_PROVIDER_VARIABLE]: "codex" }).map(
      ([name, value]) => `${name} = ${JSON.stringify(value)}`,
    ),
    "",
  ].join("\n");
  const claudeMcp = {
    mcpServers: {
      pea: {
        type: "stdio",
        command: pea.command,
        args: pea.args,
        env: { ...env, [T3_PROVIDER_VARIABLE]: "claude" },
      },
    },
  };
  const claudePolicy = {
    ...harnessManifest.claude.settings,
    env: harnessManifest.claude.env,
  };
  yield* Effect.all(
    [input.codexHome, input.claudeHome].map((home) => fs.makeDirectory(home, { recursive: true })),
    { concurrency: "unbounded", discard: true },
  );
  yield* Effect.all(
    [
      fs.writeFileString(codexConfig, toml),
      fs.writeFileString(claudeConfig, JSON.stringify(claudeMcp, null, 2)),
      fs.writeFileString(claudeSettings, JSON.stringify(claudePolicy, null, 2)),
    ],
    { concurrency: "unbounded", discard: true },
  );

  return {
    // The pin passes these launch flags to the SDK. Explicit config uses the home under strict MCP
    // even when the SDK omits the user source for a custom Claude config directory.
    claudeLaunchArgs: [
      "--strict-mcp-config",
      "--mcp-config",
      JSON.stringify(claudeConfig),
      "--settings",
      JSON.stringify(claudeSettings),
      "--setting-sources",
      "project,local",
      "--tools",
      harnessManifest.claude.tools.join(","),
    ].join(" "),
    verifyClaudeInit,
  };
});
