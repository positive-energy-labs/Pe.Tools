import { z } from "zod";
import { NATIVE_ADAPTER_VERSION } from "./native-adapter.ts";

export const hostDescriptorSchema = z.strictObject({
  version: z.string().min(1),
  features: z.strictObject({
    peApi: z.literal(1),
    nativeAdapter: z.literal(NATIVE_ADAPTER_VERSION),
  }),
});
