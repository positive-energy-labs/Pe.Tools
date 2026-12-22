import { z } from "zod";
import { hostOpCatalog } from "../../generated/host-catalog.generated.ts";
import {
  generatedJsonSchema,
  nativeRequestSchema,
  nativeResponseSchema,
} from "../native-schemas.ts";
import type { HostOps } from "../../generated/host-ops.generated.ts";
import type { HostOperationKey } from "../operation-types.ts";
import {
  captureReceiptSchema,
  VIEW_IMAGE_KEY,
  FOCUSED_VIEW_IMAGE_KEY,
  type ViewImageKey,
  type CaptureReceipt,
} from "./capture.ts";
import { executionTargetSchema, type ExecutionTarget } from "./target.ts";

export const isViewImage = (key: string): key is ViewImageKey =>
  key === VIEW_IMAGE_KEY || key === FOCUSED_VIEW_IMAGE_KEY;
export type NativeReadOutput<K extends HostOperationKey> = K extends ViewImageKey
  ? Omit<HostOps[K]["response"], "filePath"> & {
      capture: CaptureReceipt | null;
      imageUrl: string | null;
    }
  : HostOps[K]["response"];
const viewImage = (key: ViewImageKey) => {
  const entry = hostOpCatalog.find((op) => op.key === key)!;
  const json = JSON.parse(entry.responseSchemaJson);
  delete json.properties.filePath;
  json.required = json.required.filter((name: string) => name !== "filePath");
  json.properties.capture = z.toJSONSchema(captureReceiptSchema.nullable());
  json.required.push("capture");
  return generatedJsonSchema(json);
};
const image = new Map<ViewImageKey, z.ZodType>();
export const nativeOutputSchema = <K extends HostOperationKey>(
  key: K,
): z.ZodType<NativeReadOutput<K>> =>
  (isViewImage(key)
    ? (image.get(key) ?? image.set(key, viewImage(key)).get(key)!)
    : nativeResponseSchema(key)) as z.ZodType<NativeReadOutput<K>>;

const role = z.enum(["acquire", "validate", "join", "beyond", "none"]);
const nativeArgs = z.object({
  key: z.string(),
  request: z.unknown(),
  target: executionTargetSchema,
  version: z.string().optional(),
  role: role.optional(),
});
export type NativeArgs<K extends HostOperationKey> = {
  request: HostOps[K]["request"];
  target: ExecutionTarget;
  version?: string;
  role?: z.output<typeof role>;
};
export type NativeValue<K extends HostOperationKey> = {
  body: NativeReadOutput<K>;
  version: string | null;
};
export const nativeReadInput = <K extends HostOperationKey>(key: K): z.ZodType<NativeArgs<K>> =>
  nativeArgs.omit({ key: true }).extend({ request: nativeRequestSchema(key) });
export const nativeReadValue = <K extends HostOperationKey>(key: K): z.ZodType<NativeValue<K>> =>
  z.object({ body: nativeOutputSchema(key), version: z.string().nullable() });
