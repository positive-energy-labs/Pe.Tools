import * as contracts from "./contract.ts";
import { body } from "@pe/host-internal/read-graph";
import { resources } from "@pe/host-internal/builtin-read-handles";

export const reads = {
  workspace: body(contracts.workspace, async function (ctx, { target, actionId }) {
    const catalog = await ctx.read(resources.catalog, {
      kind: "ops-catalog",
      ...(target.kind === "session" ? { session: target.session } : {}),
      ...(target.kind === "document" ? { document: target.key } : {}),
    });
    const receipts = await ctx.read(resources.statuses, { kind: "receipts" });
    const receipt = actionId
      ? await ctx.read(resources.receipt, { kind: "receipts", id: actionId })
      : [];
    return { catalog, receipts, receipt };
  }),
};
