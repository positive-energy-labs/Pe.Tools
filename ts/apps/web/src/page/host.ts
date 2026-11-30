import * as contracts from "./contract.ts";
import { body } from "@pe/host-internal/read-graph";
import { resources } from "@pe/host-internal/builtin-read-handles";

import { type CapabilityCatalog } from "@pe/agent-contracts";
export const reads = {
  roster: body(contracts.roster, async function (ctx) {
    // The leaf decoded this with `capabilityCatalogSchema`; `leaf`'s `z.ZodType<O>` infers `unknown` through its transform.
    const catalog = (await ctx.read(resources.capabilities, {
      kind: "capabilities",
    })) as CapabilityCatalog;
    return { pages: contracts.pagesOf(catalog) };
  }),
};
