import {
  executionTargetSchema,
  actionStatusSchema,
  actionReceiptSchema,
} from "@pe/host-contracts/agent";
import { contract } from "@pe/host-contracts/agent/handle";

import { z } from "zod";
import { effectDecoder } from "@pe/host-contracts/decoders";
import { hostOperationDefinitionSchema } from "@pe/host-contracts/contracts";

export const opsData = z.object({
  catalog: z.object({
    operations: z.array(effectDecoder(hostOperationDefinitionSchema)).optional(),
    bridgeCatalogError: z.string().optional(),
  }),
  receipts: z.array(actionStatusSchema),
  receipt: z.array(actionReceiptSchema),
});

/** The one declaration of each read this route serves: the pane and the host body both take it from here. */
export const workspace = contract("ops.workspace", {
  input: z.object({ actionId: z.string(), target: executionTargetSchema }),
  data: opsData,
  uses: [],
  subject: "None",
});
