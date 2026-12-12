import { hostAuthoredRefusal, refusalText, type WorkKey } from "@pe/host-contracts/agent";
import { Refused, WorkWrite, type Command as CoreCommand, type Writer } from "@pe/host-core";
import { command, io, refused, StepFailure } from "@pe/host-internal/product";
import { commands } from "@pe/product-catalog/actions";
import type { RouteWorkspace } from "@pe/runtime";
import { Effect } from "effect";
import { workActorOf } from "./gateway-catalog.ts";
import type { DesktopHostConfigValue } from "./desktop-config.ts";

export const workStartExecutor = (
  workspace: RouteWorkspace | undefined,
  config?: Pick<DesktopHostConfigValue, "stateTree">,
) =>
  command(commands["work.start"], commands["work.start"].input, {
    async bind({ admission: { input }, work }) {
      if (!workspace) throw refused("Work storage is unavailable");
      // A seed is a caller-authored doc: a host-authored Work (findings) starts only through its own command.
      const hostAuthored = hostAuthoredRefusal(workspace.spec(input.key.route));
      if (hostAuthored) throw refused(hostAuthored);
      workspace.validateSeed(input.key, input.seed);
      if (await work.read(input.key, input.key.route)) throw refused("Work already exists");
      return {
        effects: config ? [{ kind: "directory", path: config.stateTree().work }] : [],
        prepare: async () => input,
      };
    },
    run({ caller, admission }, execution) {
      if (!workspace) return Effect.fail(refused("Work storage is unavailable"));
      const { key, seed } = execution.prepared;
      return execution.step("publication", "work.start", { key }, () =>
        io(async () => {
          const result = await workspace.start(key, seed, workActorOf(caller), admission.id);
          if (!result.ok) throw new StepFailure(refusalText(result), 409, "refused", result);
          return result;
        }),
      );
    },
  });

/** Native `@pe/host-core` `Command` for `work.start` writing through `WorkWrite` with a branded `Writer` (P-021). */
function makeWorkStartCoreCommand(
  workWrite: WorkWrite["Service"],
  workspace?: RouteWorkspace,
): CoreCommand<
  { readonly key: WorkKey; readonly seed: unknown },
  { readonly key: WorkKey; readonly seed: unknown; readonly by: Writer }
> {
  return {
    key: "work.start",
    bind: (input, { by }) =>
      Effect.gen(function* () {
        if (workspace) {
          const hostAuthored = hostAuthoredRefusal(workspace.spec(input.key.route));
          if (hostAuthored) {
            return yield* new Refused({
              problem: "work.host-authored",
              message: hostAuthored,
              status: 409,
            });
          }
          yield* Effect.try({
            try: () => workspace.validateSeed(input.key, input.seed),
            catch: (error) =>
              new Refused({
                problem: "work.invalid-seed",
                message: error instanceof Error ? error.message : String(error),
                status: 422,
              }),
          });
        }
        return {
          prepared: { key: input.key, seed: input.seed, by },
          claims: [],
          consumes: [],
          footprint: [],
          target: { kind: "host" },
        };
      }),
    run: (prepared) =>
      workWrite
        .put(
          prepared.key,
          { doc: prepared.seed, expectedRevision: 0, label: "work.start" },
          prepared.by,
        )
        .pipe(Effect.map((result) => ({ result }))),
  };
}
