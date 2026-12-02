import { type Lane } from "@pe/agent-contracts/pea-session";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { Effect, Schema } from "effect";
import { stateKind, updateState } from "@pe/host-contracts/kinds";
import { firmHome } from "@pe/host-contracts/product-paths";
import type { hostState } from "../host-ownership.ts";
import { AgentSettingsRefusal } from "./agent-settings.ts";
import { mergePath, ProgramNotFound, validPath } from "./engine-path.ts";
import type { EngineInstallation } from "./lanes.ts";
import type { ProgramProbe } from "./program-probe.ts";
import { gatewayOverrideKind, normalizeGateway, readGatewaySettings } from "./gateway-settings.ts";

export class InferencePolicyFailure extends Schema.TaggedError<InferencePolicyFailure>()(
  "InferencePolicyFailure",
  { operation: Schema.Literals(["read", "write"]) },
) {}

export const inferencePolicy = (machine: ReturnType<typeof hostState>) => ({
  gateway: (root = firmHome().root) =>
    Effect.try({
      try: () => readGatewaySettings(machine, root),
      catch: () => new InferencePolicyFailure({ operation: "read" }),
    }),
  setGateway: Effect.fn("InferencePolicy.setGateway")(function* (input: string) {
    const value = input.trim();
    const gateway = value === "direct" || value === "" ? value : normalizeGateway(value);
    if (gateway === undefined) return yield* new AgentSettingsRefusal({ problem: "invalid-field" });
    yield* Effect.try({
      try: () => updateState(gatewayOverrideKind.in(machine), () => ({ gateway })),
      catch: () => new InferencePolicyFailure({ operation: "write" }),
    });
  }),
});

export const programBinding = z.object({
  source: z.enum(["discovered", "chosen"]),
  path: z.string().refine(isAbsolute).refine(validPath),
});
export const programBindingsKind = stateKind({
  schema: z.object({ codex: programBinding.optional(), claude: programBinding.optional() }),
  place: () => "Engine executable bindings",
  segments: () => ["agent-programs.json"],
});
export type InstallCandidate = {
  name: Lane["engine"];
  discover: boolean;
  expected?: string;
  staged?: string;
};

export const verifyInstall = Effect.fn("InferencePolicy.verifyInstall")(function* (
  install: InstallCandidate,
  program: { binding: { path: string }; reading: EngineInstallation },
  managed: string,
  searchPath: string,
  env: NodeJS.ProcessEnv,
  probe: ProgramProbe,
) {
  const { reading, binding } = program;
  if (reading.state !== "installed" || (install.expected && reading.version !== install.expected))
    return yield* new ProgramNotFound({
      searched: mergePath(install.name === "codex" ? dirname(managed) : undefined, searchPath)
        .split(delimiter)
        .join(", "),
    });
  const staged = install.staged ? join(install.staged, "bin", "codex.exe") : undefined;
  const paths =
    staged && binding.path !== managed ? [staged, binding.path] : [staged ?? binding.path];
  for (const path of paths) {
    if ((yield* probe(install.name, path, { ...env, PATH: searchPath })) !== reading.version)
      return yield* new ProgramNotFound({ searched: path });
  }
});
export const personalLanesKind = stateKind({
  schema: z.object({ codex: z.string().uuid().optional(), claude: z.string().uuid().optional() }),
  place: () => "Personal inference key references",
  segments: () => ["agent-personal-lanes.json"],
  onInvalid: "keep",
});
