import { z } from "zod";
import { effectDecoder } from "../decoders.ts";
import { hostOperationDefinitionSchema } from "../contracts/index.ts";
import { actionStatusSchema, actionReceiptSchema } from "./action-receipts.ts";
export const opsArgs = z.object({ actionId: z.string() });
export const opsData = z.object({
  catalog: z.object({
    operations: z.array(effectDecoder(hostOperationDefinitionSchema)).optional(),
    bridgeCatalogError: z.string().optional(),
  }),
  receipts: z.array(actionStatusSchema),
  receipt: z.array(actionReceiptSchema),
});
