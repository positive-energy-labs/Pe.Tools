import { z } from "zod";

export const putBackInput = z.strictObject({
  values: z
    .array(
      z.strictObject({
        receipt: z.string(),
        uniqueId: z.string(),
        parameterId: z.number().int(),
      }),
    )
    .min(1)
    .readonly(),
});
