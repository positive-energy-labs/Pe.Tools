import type { Resource } from "./desktop-reads.ts";
import { defineRead } from "@pe/host-core/reads";
import { Effect } from "effect";
import { executionTargetSchema } from "@pe/host-contracts/agent";
import { contract } from "@pe/host-contracts/agent/handle";
import { z } from "zod";

const documents = contract("open.documents", {
  input: z.object({ target: executionTargetSchema }),
  data: z.object({ machine: z.unknown(), recents: z.unknown() }),
  uses: [],
  subject: "None",
});

export const controlsReads = (resource: Resource) => [
  defineRead(documents, () =>
    Effect.gen(function* () {
      return {
        machine: yield* resource({ kind: "machine" }),
        recents: yield* resource({ kind: "sdk", read: "recents" }),
      };
    }),
  ),
];
