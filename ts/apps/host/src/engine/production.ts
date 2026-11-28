import { randomBytes } from "node:crypto";
import { delimiter, join } from "node:path";
import { Effect, Schema } from "effect";
import { resolveKey } from "@pe/host-contracts/shared-keys";
import { note, sha256Hex } from "@pe/host-contracts/kinds";
import { T3_CONTEXT_SECRET_VARIABLE } from "@pe/runtime/context";
import { hostOwnership, hostState } from "../host-ownership.ts";
import { RunRegistry } from "../run-registry.ts";
import { registerT3ProviderHomes } from "../t3-provider-homes.ts";
import { openEngine } from "./engine.ts";
import { attachRunBinding } from "./run-binding.ts";
import { nativeClaudeBin, withClaudeSetup } from "./claude-setup.ts";

const managedClaude = "pea-claude";
const providerSettings = Schema.Struct({
  providerInstances: Schema.Record(Schema.String, Schema.JsonObject),
});

export const openHostEngine = Effect.fn("T3Engine.openHost")(function* (hostBaseUrl: string) {
  const machine = hostState();
  const runs = yield* RunRegistry;
  const openai = resolveKey(undefined, "openai.api-key", machine);
  const anthropic = resolveKey(undefined, "anthropic.api-key", machine);
  const exchangeSecret = randomBytes(32).toString("base64url");
  // These are Pe-authored provider configuration homes. The sidecar database and runtime are foreign.
  const codexHome = join(machine.state, "t3-provider-homes", "codex");
  const claudeHome = join(machine.state, "t3-provider-homes", "claude");
  const providerHomes = yield* registerT3ProviderHomes({
    codexHome,
    claudeHome,
    codexAuth: "value" in openai ? "firm-key" : "personal",
    sourceRoot: hostOwnership.sourceRoot,
    hostBaseUrl,
  });
  const engine = yield* openEngine({
    baseDir: join(machine.state, "t3"),
    workspaceRoot: machine.agent,
    env: {
      CODEX_HOME: codexHome,
      CLAUDE_CONFIG_DIR: claudeHome,
      PATH: [process.env.PATH, nativeClaudeBin()].filter(Boolean).join(delimiter),
      [T3_CONTEXT_SECRET_VARIABLE]: exchangeSecret,
      ...("value" in openai ? { OPENAI_API_KEY: openai.value } : {}),
      ...("value" in anthropic ? { ANTHROPIC_API_KEY: anthropic.value } : {}),
    },
    bindRuns: (feed) =>
      attachRunBinding(feed, exchangeSecret, (thread) =>
        Effect.sync(() => {
          const reason = "Claude did not connect to Pea within 15 seconds.";
          note(machine, {
            class: "keep",
            place: "Pea Claude",
            path: thread,
            sha256: sha256Hex(`${thread}:${reason}`),
            reason,
          });
        }),
      ).pipe(
        Effect.provideService(RunRegistry, runs),
        Effect.map(({ closePeRunAuthority }) => ({
          closePeRunAuthority: (ref) => Effect.sync(() => closePeRunAuthority(ref)),
        })),
      ),
  });
  const { providerInstances } = yield* engine.settings
    .getSettings()
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(providerSettings)));
  const codex = providerInstances.codex;
  const codexConfig = Schema.decodeUnknownOption(Schema.JsonObject)(codex?.config);
  const existingConfig = codexConfig._tag === "Some" ? codexConfig.value : {};
  // Managed Codex resolves its home from the instance config, bypassing ambient CODEX_HOME.
  if (existingConfig.setupMode !== "managed" || existingConfig.homePath !== codexHome) {
    yield* engine.settings.updateSettings({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        instanceId: "codex",
        instance: {
          ...codex,
          driver: "codex",
          config: { ...existingConfig, setupMode: "managed", homePath: codexHome },
        },
      },
    });
  }
  const claude = providerInstances[managedClaude];
  const claudeConfig = Schema.decodeUnknownOption(Schema.JsonObject)(claude?.config);
  const existingClaude = claudeConfig._tag === "Some" ? claudeConfig.value : {};
  // The native MCP configuration and posture are Pe-owned. Keep them on a dedicated instance and
  // rewrite its launch args when a newer host changes them; other fields stay the person's.
  if (
    existingClaude.homePath !== claudeHome ||
    existingClaude.launchArgs !== providerHomes.claudeLaunchArgs
  ) {
    yield* engine.settings.updateSettings({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        instanceId: managedClaude,
        instance: {
          displayName: "Pea Claude",
          ...claude,
          driver: "claudeAgent",
          config: {
            ...existingClaude,
            homePath: claudeHome,
            launchArgs: providerHomes.claudeLaunchArgs,
          },
        },
      },
    });
  }
  const providers = yield* withClaudeSetup(engine.providers, managedClaude, claudeHome);
  return { ...engine, providers: { ...providers, codexHome } };
});
