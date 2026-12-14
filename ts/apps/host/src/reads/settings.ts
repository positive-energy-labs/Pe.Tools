import type { Resource } from "./desktop-reads.ts";
import { defineRead } from "@pe/host-core/reads";
import { Effect } from "effect";
import { stateCells } from "@pe/host-contracts/agent/slots";
import { discoveryMachineSchema } from "@pe/host-contracts/agent";
import { HomeRead } from "@pe/host-core";
import { settingOwners } from "@pe/product-catalog/contracts";
import * as contracts from "@pe/host-contracts/agent/reads/settings";
import { settingsSheet } from "@pe/product-catalog/settings-sheet";
import { projectSettingTiers } from "@pe/host-internal/settings-files";
export const readMachineSettings = Effect.gen(function* () {
  const homes = yield* HomeRead;
  return Object.fromEntries(
    yield* Effect.forEach(
      Object.entries(settingOwners).filter(([, owner]) => owner.bindings.length > 0),
      ([owner]) =>
        Effect.gen(function* () {
          const tiers = yield* homes.tiers(owner, null);
          return [owner, projectSettingTiers(owner, tiers)] as const;
        }),
    ),
  );
});

export const settingsReads = (resource: Resource) => [
  defineRead(
    contracts.machine,
    Effect.fn("Settings.machine")(function* () {
      const machine = discoveryMachineSchema.parse(yield* resource({ kind: "machine" }));
      const settings = yield* readMachineSettings;
      return {
        machine,
        settings,
        cells: [...stateCells(settingsSheet, { rows: [], work: null, read: { settings } })],
      };
    }),
  ),
];
