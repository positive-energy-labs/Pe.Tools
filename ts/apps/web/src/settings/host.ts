import { settingsSlot, stateCells } from "@pe/host-contracts/agent/slots";
import { resources } from "@pe/host-internal/builtin-read-handles";
import { body } from "@pe/host-internal/read-graph";
import { settingOwners } from "@pe/product-catalog/contracts";
import * as contracts from "./contract.ts";

const settingsSheetSlot = settingsSlot(settingOwners);

export const reads = {
  machine: body(contracts.machine, async function (ctx) {
    const machine = await ctx.read(resources.machine, { kind: "machine" });
    // Every owner a route declares a `setting` for. /settings has no target model, so no project home.
    const settings = Object.fromEntries(
      await Promise.all(
        Object.entries(settingOwners)
          .filter(([, owner]) => owner.bindings.length > 0)
          .map(async ([owner]) => [owner, await ctx.files.tiers(owner, null)]),
      ),
    );
    const cells = [...stateCells(settingsSheetSlot, { rows: [], work: null, read: { settings } })];
    return { machine, settings, cells };
  }),
};
