import { executionTargetSchema } from "../target.ts";
import { actionStatusSchema, actionReceiptSchema } from "../action-receipts.ts";
import { contract } from "../handle.ts";

import { z } from "zod";
import { effectDecoder } from "../../native-schemas.ts";
import { hostOperationDefinitionSchema } from "../../contracts/index.ts";

export const opsData = z.object({
  catalog: z.object({
    operations: z.array(effectDecoder(hostOperationDefinitionSchema)).optional(),
    bridgeCatalogError: z.string().optional(),
  }),
  receipts: z.array(actionStatusSchema),
  receipt: z.array(actionReceiptSchema),
});

export const workspace = contract("ops.workspace", {
  input: z.object({ actionId: z.string(), target: executionTargetSchema }),
  data: opsData,
  uses: [],
  subject: "None",
});
