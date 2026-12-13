import { z } from "zod";
import { workFingerprintSchema } from "./route-types.ts";
export const workAdmissionSchema = z.strictObject({
  routeKey: z.string(),
  fingerprint: workFingerprintSchema,
  reading: z.string().optional(),
});
