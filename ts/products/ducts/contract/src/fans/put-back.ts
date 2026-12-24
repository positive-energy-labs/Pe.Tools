import { nativeRequestSchema } from "@pe/host-contracts/decoders";
import { z } from "zod";

const value = z
  .unknown()
  .transform((one) => nativeRequestSchema("ducts.put-back").parse({ values: [one] }).values[0]!);
export const writtenFanValueSchema = z.object({ receipt: z.string(), at: z.string(), value });
export type WrittenFanValue = z.output<typeof writtenFanValueSchema>;

export const writtenFanValuesSchema = z.object({ values: z.array(writtenFanValueSchema) });

export const putBackInput = z.strictObject({
  values: z
    .array(
      z.strictObject({
        receipt: z.string(),
        uniqueId: z.string(),
        parameterId: z.number().int(),
      }),
    )
    .min(1),
});
