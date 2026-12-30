import { z } from "zod";
import { actionReceiptSchema } from "./action-receipts.ts";
import { capabilityAssetPathSchema, doCapabilityKindOf } from "./capability.ts";
import { placeOpenIdentitySchema, shellBasisSchema } from "./shell-state.ts";
import { placeSchema } from "./places.ts";
import { executionTargetSchema } from "./target.ts";

const pageLaunchSurfaceSchema = z.enum([
  "web",
  "pwa",
  "tray",
  "revit-strip",
  "revit-pane",
  "revit-palette",
]);
const pageLaunchBody = z.strictObject({
  input: z.record(z.string(), z.json()).optional(),
  target: executionTargetSchema.optional(),
  surface: pageLaunchSurfaceSchema.optional(),
  id: z.uuid().optional(),
});
const capabilityOpensPlace = (key: string) => {
  const kind = doCapabilityKindOf(key);
  return kind === "page" || kind === "tool";
};
const scriptActInputSchema = z.strictObject({
  input: z.record(z.string(), z.json()).optional(),
  rollback: z.boolean().optional(),
  allowIrreversible: z.boolean().optional(),
  timeoutSeconds: z.number().finite().positive().optional(),
});
export const pageLaunchRequestSchema = z.union([
  pageLaunchBody.extend({
    key: z
      .union([
        z.templateLiteral(["route:", z.string(), ".open"]),
        z.templateLiteral(["page:", z.string()]),
      ])
      .refine(capabilityOpensPlace, "Expected a tool or Page key"),
    opening: placeOpenIdentitySchema,
  }),
  pageLaunchBody
    .extend({
      key: z
        .templateLiteral([z.enum(["script", "revit"]), ":", z.string()])
        .refine((key) => doCapabilityKindOf(key) !== null, "Expected a command key"),
      opening: z.never().optional(),
    })
    .superRefine((req, ctx) => {
      if (doCapabilityKindOf(req.key) !== "script" || req.input === undefined) return;
      const parsed = scriptActInputSchema.safeParse(req.input);
      if (!parsed.success)
        for (const issue of parsed.error.issues)
          ctx.addIssue({ ...issue, path: ["input", ...issue.path] });
    }),
]);

const nextDoorSchema = z.union([
  z.strictObject({ kind: z.enum(["person", "again", "internal"]) }),
  z.strictObject({ kind: z.literal("use"), target: z.string() }),
]);
export const refusalAnswerSchema = z.looseObject({
  code: z.string().min(1),
  reason: z.string().min(1),
  next: nextDoorSchema.optional(),
});

export const pageLaunchOutcomeSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("executed"),
    result: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("immediate"), data: z.json() }),
      z.strictObject({
        kind: z.literal("receipt"),
        receipt: actionReceiptSchema,
        waiting: z.string().min(1).optional(),
      }),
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
    ...refusalAnswerSchema.shape,
    actionId: z.uuid().optional(),
  }),
]);
export type PageLaunchOutcome = z.infer<typeof pageLaunchOutcomeSchema>;
