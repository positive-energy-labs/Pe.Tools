import { refusalText } from "@pe/host-contracts/agent";
import type { RouteStateSpec } from "@pe/host-contracts/agent/route-state";
import { Effect } from "effect";
import { z } from "zod";

import { defineCommand } from "@pe/host-core";
import { productIO, productRefusal, productTry } from "@pe/host-internal/product-command";
import { commands } from "@pe/product-catalog/actions";
import type { RouteWorkspace } from "@pe/runtime";
import type { DesktopHostConfigValue } from "./desktop-config.ts";
import { settingsWorkRefusal } from "./settings-file-work.ts";

export const hostAuthoredRefusal = (
  spec: Pick<RouteStateSpec<z.ZodType>, "title" | "authoredThrough"> | undefined,
) =>
  spec?.authoredThrough
    ? `${spec.title} are written through the ${spec.authoredThrough} command, which stamps the author from the caller`
    : null;

export const workStartExecutor = (
  workspace: RouteWorkspace | undefined,
  config?: Pick<DesktopHostConfigValue, "stateTree">,
) =>
  defineCommand(
    { key: "work.start", input: commands["work.start"].input },
    {
      bind: (input, ctx) =>
        Effect.gen(function* () {
          if (!workspace) return yield* productRefusal("Work storage is unavailable");
          const hostAuthored = hostAuthoredRefusal(workspace.spec(input.key.route));
          const refusal = hostAuthored ?? settingsWorkRefusal(input.key, ctx.by.caller);
          if (refusal) return yield* productRefusal(refusal);
          yield* productTry("work.invalid", () =>
            workspace.validateSeed(input.key, input.seed, ctx.by),
          );
          if (yield* productIO("work.read", () => workspace.read(input.key, input.key.route)))
            return yield* productRefusal("Work already exists");
          return {
            prepared: { input, by: ctx.by, admissionId: ctx.admissionId },
            claims: [],
            consumes: [],
            footprint: config
              ? [{ kind: "directory" as const, path: config.stateTree().work }]
              : [],
          };
        }),
      run: ({ input, by, admissionId }) =>
        Effect.gen(function* () {
          const result = yield* productIO("work.start", () =>
            workspace!.start(input.key, input.seed, by, admissionId),
          );
          if (!result.ok) return yield* productRefusal(refusalText(result), "work.start");
          return { result };
        }),
    },
  );
