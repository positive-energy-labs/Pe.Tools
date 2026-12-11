import * as contracts from "./contract.ts";
import { pagesOf } from "@pe/host-contracts/agent";
import { body } from "@pe/host-internal/read-graph";
import { resources } from "@pe/host-internal/builtin-read-handles";

export const reads = {
  roster: body(contracts.roster, async function (ctx) {
    const catalog = await ctx.read(resources.capabilities, { kind: "capabilities" });
    return { pages: pagesOf(catalog) };
  }),
};
