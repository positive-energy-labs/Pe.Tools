import type { ResourceRead } from "../host/resource-read.ts";
import { defineRead } from "@pe/host-core/reads";
import { Effect } from "effect";
import { settingsSlot, stateCells } from "@pe/host-contracts/agent/slots";
import { discoveryMachineSchema, feedDep, type SettingTierRead } from "@pe/host-contracts/agent";
import { recordFeedDeps } from "@pe/host-core/reads";
import { HomeRead } from "@pe/host-core";
import { settingOwners } from "@pe/product-catalog/contracts";
import * as contracts from "./contract.ts";
const settingsSheetSlot = settingsSlot(settingOwners);
export const settingsReads = (
  resource: ResourceRead,
  tiers: (owner: string) => SettingTierRead[],
) => [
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
              yield* recordFeedDeps([
                feedDep.settings("user", owner),
                feedDep.settings("firm", owner),
                feedDep.settings("project", owner),
              ]);
              // The host file watcher below serves the value, including unreadable files.
              yield* homes.tiers(owner, null).pipe(Effect.ignore);
              return [owner, tiers(owner)] as const;
            }),
        ),
      );
      return {
        machine,
        settings,
        cells: [...stateCells(settingsSheetSlot, { rows: [], work: null, read: { settings } })],
      };
    }),
  ),
];
