import type { Resource } from "./desktop-reads.ts";
import { defineRead } from "@pe/host-core/reads";
import { Effect } from "effect";
import { workspace, opsData } from "@pe/host-contracts/agent/reads/ops";
export const opsReads = (resource: Resource) => [
  defineRead(
    workspace,
    Effect.fn("Ops.workspace")(function* ({ target, actionId }) {
      const catalog = opsData.shape.catalog.parse(
        yield* resource({
          kind: "ops-catalog",
          ...(target.kind === "session" ? { session: target.session } : {}),
          ...(target.kind === "document" ? { document: target.key } : {}),
        }),
      );
      const receipts = opsData.shape.receipts.parse(yield* resource({ kind: "receipts" }));
      const receipt = actionId
        ? opsData.shape.receipt.parse(yield* resource({ kind: "receipts", id: actionId }))
        : [];
      return { catalog, receipts, receipt };
    }),
  ),
];
