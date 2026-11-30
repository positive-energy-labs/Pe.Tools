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
    return {
      // A Page row's open URL is `/pages/<slug>/`; the slug is what the `page` subject names.
      pages: catalog.capabilities.flatMap((row) => {
        const slug =
          row.kind === "page"
            ? /^\/pages\/([^/]+)\//.exec(row.projection?.openUrl ?? "")?.[1]
            : undefined;
        return slug
          ? [
              {
                slug: decodeURIComponent(slug),
                title: row.title,
                needs: row.projection?.pageNeeds ?? ("none" as const),
              },
            ]
          : [];
      }),
    };
  }),
};
