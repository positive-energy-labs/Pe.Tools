import type { Resource } from "./desktop-reads.ts";
import { defineRead } from "@pe/host-core/reads";
import { Effect } from "effect";
import { stateCells } from "@pe/host-contracts/agent/slots";
import { discoveryMachineSchema, type SettingTierRead } from "@pe/host-contracts/agent";
import { HomeRead } from "@pe/host-core";
import { settingOwners } from "@pe/product-catalog/contracts";
import * as contracts from "@pe/host-contracts/agent/reads/settings";
import { settingsSheet } from "@pe/product-catalog/settings-sheet";
export const settingsReads = (resource: Resource, tiers: (owner: string) => SettingTierRead[]) => [
  defineRead(
    contracts.machine,
    Effect.fn("Settings.machine")(function* () {
      const machine = discoveryMachineSchema.parse(yield* resource({ kind: "machine" }));
      const homes = yield* HomeRead;
      const settings = Object.fromEntries(
        yield* Effect.forEach(
          Object.entries(settingOwners).filter(([, owner]) => owner.bindings.length > 0),
          ([owner]) =>
            Effect.gen(function* () {
              // Read the logical files before projecting desktop paths and unavailable tiers.
              yield* homes.tiers(owner, null).pipe(Effect.ignore);
              return [owner, tiers(owner)] as const;
            }),
        ),
      );
      return {
        machine,
        settings,
        cells: [...stateCells(settingsSheet, { rows: [], work: null, read: { settings } })],
      };
    }),
  ),
];
