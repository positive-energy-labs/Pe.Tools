import * as contracts from "./contract.ts";
import { body } from "@pe/host-internal/read-graph";
import { resources } from "@pe/host-internal/builtin-read-handles";

import { pageSlugOf, type CapabilityCatalog } from "@pe/agent-contracts";
export const reads = {
  picker: body(contracts.picker, async function (ctx) {
    // The leaf decoded this with `capabilityCatalogSchema`; `leaf`'s `z.ZodType<O>` infers `unknown` through its transform.
    const catalog = (await ctx.read(resources.capabilities, {
      kind: "capabilities",
    })) as CapabilityCatalog;
    return {
      inventory: await ctx.read(resources.inventory, { kind: "inventory" }),
      pages: catalog.capabilities.flatMap((row) => {
        const slug = row.kind === "page" ? pageSlugOf(row.key) : null;
        return slug ? [{ slug, title: row.title }] : [];
      }),
    };
  }),
};
