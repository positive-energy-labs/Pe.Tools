import { executionTargetSchema, openData } from "@pe/host-contracts/agent";
import { contract } from "@pe/host-contracts/agent/handle";
import { z } from "zod";

/** Open and Sessions share one document-discovery read. */
export const documents = contract("open.documents", {
  input: z.object({ target: executionTargetSchema }),
  data: openData,
  uses: [],
  subject: "None",
});
