import { z } from "zod";
import { actionReceiptSchema } from "./action-receipts.ts";
import { capabilityAssetPathSchema, doCapabilityKindOf } from "./capability.ts";
import { placeOpenIdentitySchema, shellBasisSchema } from "./shell-state.ts";
import { placeSchema } from "./places.ts";
import { executionTargetSchema } from "./target.ts";

/** A navigation hint. Caller identity, including Pea's thread, comes from admitted transport. */
const capabilityActSurfaceSchema = z.enum([
  "web",
  "pwa",
  "tray",
  "revit-strip",
  "revit-pane",
  "revit-palette",
]);
const capabilityActBody = z.strictObject({
  input: z.record(z.string(), z.json()).optional(),
  target: executionTargetSchema.optional(),
  surface: capabilityActSurfaceSchema.optional(),
  /** The caller may supply the existing journal admission ID for its attempt. */
  id: z.uuid().optional(),
});
export const capabilityOpensPlace = (key: string) => {
  const kind = doCapabilityKindOf(key);
  return kind === "page" || kind === "tool";
};
export const scriptActInputSchema = z.strictObject({
  input: z.record(z.string(), z.json()).optional(),
  rollback: z.boolean().optional(),
  timeoutSeconds: z.number().finite().positive().optional(),
});
export const capabilityActRequestSchema = z.union([
  capabilityActBody.extend({
    key: z
      .union([
        z.templateLiteral(["route:", z.string(), ".open"]),
        z.templateLiteral(["page:", z.string()]),
      ])
      .refine(capabilityOpensPlace, "Expected a tool or Page key"),
    opening: placeOpenIdentitySchema,
  }),
  capabilityActBody
    .extend({
      key: z
        .templateLiteral([z.enum(["op", "script", "revit"]), ":", z.string()])
        .refine((key) => doCapabilityKindOf(key) !== null, "Expected a command key"),
      opening: z.never().optional(),
    })
    .superRefine((req, ctx) => {
      if (doCapabilityKindOf(req.key) !== "script" || req.input === undefined) return;
      const parsed = scriptActInputSchema.safeParse(req.input);
      if (!parsed.success)
        for (const issue of parsed.error.issues)
          ctx.addIssue({
            code: "custom",
            path: ["input", ...issue.path],
            message: issue.message,
          });
    }),
]);
export type CapabilityActRequest = z.infer<typeof capabilityActRequestSchema>;

export const capabilityActOutcomeSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("executed"),
    result: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("immediate"), data: z.json() }),
      z.strictObject({ kind: z.literal("receipt"), receipt: actionReceiptSchema }),
    ]),
  }),
  z.strictObject({
    kind: z.literal("opened"),
    place: placeSchema,
    revision: shellBasisSchema,
    href: capabilityAssetPathSchema,
  }),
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
