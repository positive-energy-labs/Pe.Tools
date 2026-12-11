import { documentKeySchema } from "@pe/host-contracts/agent";
import { inputPort, type ReadSources } from "../../src/reads/inputs.ts";
import type { RouteWorkspace } from "@pe/runtime";
import { hostMarks } from "../../src/document-marks.ts";
import { settle } from "../effect-test.ts";

/** Deterministic native fixtures have no external document events. */
export function calcPort(
  source: Omit<ReadSources, "file" | "resource"> & {
    firm: (owner: string) => Promise<unknown>;
    catalogs: (target: import("@pe/host-contracts/agent").DocumentKey | null) => Promise<unknown>;
  },
  workspace: RouteWorkspace,
  settings: readonly import("@pe/host-contracts/agent").SettingTierRead[] = [],
) {
  return inputPort({
    source: {
      ...source,
      file: async (name, args) =>
        name === "firm"
          ? source.firm(String(args))
          : name === "settings"
            ? settings
            : source.catalogs(documentKeySchema.nullable().parse(args)),
      resource: async () => {
        throw Error("Fixture has no resources");
      },
    },
    workspace,
    marks: hostMarks({
      observedSince: 0,
      generation: () => 0,
      changedAt: () => null,
      subscribe: () => () => {},
    }),
    run: settle,
    evaluation: "fixture",
    origin: () => ({ kind: "fixture", name: "ducts-read" }),
    revision: () => 0,
  });
}
