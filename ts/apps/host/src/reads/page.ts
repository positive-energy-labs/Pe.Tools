import type { Resource } from "./desktop-reads.ts";
import { defineRead } from "@pe/host-core/reads";
import { Effect } from "effect";
import * as contracts from "@pe/host-contracts/agent/reads/page";
import { capabilityCatalogSchema, pagesOf } from "@pe/host-contracts/agent";
export const pageReads = (resource: Resource) => [
  defineRead(contracts.roster, () =>
    Effect.map(resource({ kind: "capabilities" }), (raw) => ({
      pages: pagesOf(capabilityCatalogSchema.parse(raw)),
    })),
  ),
];
