import { executionTargetSchema } from "../target.ts";
import { actionStatusSchema, actionReceiptSchema } from "../action-receipts.ts";
import { contract } from "../handle.ts";

import { z } from "zod";
import { effectDecoder } from "../../decoders.ts";
import { hostOperationDefinitionSchema } from "../../contracts/index.ts";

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
