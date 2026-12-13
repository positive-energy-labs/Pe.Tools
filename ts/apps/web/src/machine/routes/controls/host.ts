import type { ResourceRead } from "../../../host/resource-read.ts";
import { defineRead } from "@pe/host-core/reads";
import { Effect } from "effect";
import * as contracts from "../../open-contract.ts";
export const controlsReads = (resource: ResourceRead) => [
  defineRead(contracts.documents, () =>
    Effect.gen(function* () {
      return {
        machine: yield* resource({ kind: "machine" }),
        recents: yield* resource({ kind: "sdk", read: "recents" }),
      };
    }),
  ),
];
