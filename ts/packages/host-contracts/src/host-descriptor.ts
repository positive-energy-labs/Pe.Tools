import { z } from "zod";
import { NATIVE_ADAPTER_VERSION } from "./native-adapter.ts";

export const hostDescriptorSchema = z.strictObject({
  version: z.string().min(1),
  /** Advertised protocol revisions. Native presence belongs to the local window. */
  features: z.strictObject({
    peApi: z.literal(1),
    nativeAdapter: z.literal(NATIVE_ADAPTER_VERSION),
  }),
});
