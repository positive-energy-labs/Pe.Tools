import { isAbsolute } from "node:path";
import { z } from "zod";
import { Effect, Schema } from "effect";
import { stateKind, updateState } from "@pe/host-contracts/kinds";
import { firmHome } from "@pe/host-contracts/product-paths";
import type { hostState } from "../host-ownership.ts";
import { AgentSettingsRefusal } from "./agent-settings.ts";
import { PersonalRevision } from "./lanes.ts";
import { validPath } from "./engine-path.ts";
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
export const personalLanesKind = stateKind({
  schema: z.object({
    codex: z
      .string()
      .uuid()
      .transform((value) => PersonalRevision.make(value))
      .optional(),
    claude: z
      .string()
      .uuid()
      .transform((value) => PersonalRevision.make(value))
      .optional(),
  }),
  place: () => "Personal inference key references",
  segments: () => ["agent-personal-lanes.json"],
  onInvalid: "keep",
});
