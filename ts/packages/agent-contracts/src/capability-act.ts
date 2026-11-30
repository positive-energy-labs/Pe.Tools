import { z } from "zod";
import { actionReceiptSchema } from "./action-receipts.ts";
import { capabilityAssetPathSchema, doCapabilityKeySchema } from "./capability.ts";
import { pageKeySchema } from "./contribution.ts";
import { executionTargetSchema } from "./target.ts";

/** A navigation hint. Caller identity, including Pea's thread, comes from admitted transport. */
export const capabilityActSurfaceSchema = z.enum([
  "web",
  "pwa",
  "tray",
  "revit-strip",
  "revit-pane",
  "revit-palette",
]);
export const capabilityActRequestSchema = z.strictObject({
  key: doCapabilityKeySchema,
  input: z.record(z.string(), z.json()).optional(),
  target: executionTargetSchema.optional(),
  /** Safe is ReadOnly. Full uses the declaration, or WriteTransaction if undeclared. */
  mode: z.enum(["safe", "full"]).optional(),
  surface: capabilityActSurfaceSchema.optional(),
  /** The caller may supply the existing journal admission ID for its attempt. */
  id: z.uuid().optional(),
});
export type CapabilityActRequest = z.infer<typeof capabilityActRequestSchema>;

export const capabilityDestinationSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("tool"),
    route: z.string().min(1),
    href: capabilityAssetPathSchema,
  }),
  z.strictObject({
    kind: z.literal("page"),
    key: pageKeySchema,
    href: capabilityAssetPathSchema,
  }),
]);
export type CapabilityDestination = z.infer<typeof capabilityDestinationSchema>;

export const capabilityActOutcomeSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("executed"),
    result: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("immediate"), data: z.json() }),
      z.strictObject({ kind: z.literal("receipt"), receipt: actionReceiptSchema }),
    ]),
  }),
  z.strictObject({ kind: z.literal("opened"), destination: capabilityDestinationSchema }),
  z.strictObject({ kind: z.literal("posted"), commandId: z.string().min(1) }),
  z.strictObject({
    kind: z.literal("refused"),
    refused: z.literal(true),
    reason: z.string().min(1),
    code: z.string().min(1),
    actionId: z.uuid().optional(),
  }),
]);
export type CapabilityActOutcome = z.infer<typeof capabilityActOutcomeSchema>;
