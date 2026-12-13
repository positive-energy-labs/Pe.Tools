import { executionTargetSchema } from "@pe/host-contracts/agent";
import { contract } from "@pe/host-contracts/agent/handle";
import { z } from "zod";

/** Open and Sessions share one document-discovery read. */
export const documents = contract("open.documents", {
  input: z.object({ target: executionTargetSchema }),
  // Machine and SDK recents have interface-only contracts; the producer owns their decoding.
  data: z.object({ machine: z.unknown(), recents: z.unknown() }),
  uses: [],
  subject: "None",
});
