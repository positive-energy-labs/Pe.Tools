import type { ResourceRead } from "../host/resource-read.ts";
import { defineRead } from "@pe/host-core/reads";
import { Effect } from "effect";
import * as contracts from "./contract.ts";
import { capabilityCatalogSchema, pagesOf } from "@pe/host-contracts/agent";
export const pageReads = (resource: ResourceRead) => [
  defineRead(contracts.roster, () =>
    Effect.map(resource({ kind: "capabilities" }), (raw) => ({
      pages: pagesOf(capabilityCatalogSchema.parse(raw)),
    })),
  ),
];
