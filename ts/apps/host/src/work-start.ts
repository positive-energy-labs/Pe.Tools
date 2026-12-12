import { hostAuthoredRefusal, refusalText } from "@pe/host-contracts/agent";
import { command, io, refused, StepFailure } from "@pe/host-internal/product";
import { commands } from "@pe/product-catalog/actions";
import type { RouteWorkspace } from "@pe/runtime";
import type { DesktopHostConfigValue } from "./desktop-config.ts";

/** `work.start`: seeds absent Work through the door, authored by the command's admitted `Writer`. */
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
    run({ work }, execution) {
      const { key, seed } = execution.prepared;
      return execution.step("publication", "work.start", { key }, () =>
        io(async () => {
          const result = await work.start(key, seed);
          if (!result.ok) throw new StepFailure(refusalText(result), 409, "refused", result);
          return result;
        }),
      );
    },
  });
