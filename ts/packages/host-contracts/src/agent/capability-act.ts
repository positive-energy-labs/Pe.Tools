import { z } from "zod";
import { actionReceiptSchema } from "./action-receipts.ts";
import { capabilityAssetPathSchema, doCapabilityKindOf } from "./capability.ts";
import { placeOpenIdentitySchema, shellBasisSchema } from "./shell-state.ts";
import { placeSchema } from "./places.ts";
import { executionTargetSchema } from "./target.ts";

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
  id: z.uuid().optional(),
});
export const capabilityOpensPlace = (key: string) => {
  const kind = doCapabilityKindOf(key);
  return kind === "page" || kind === "tool";
};
export const scriptActInputSchema = z.strictObject({
  input: z.record(z.string(), z.json()).optional(),
  rollback: z.boolean().optional(),
  allowIrreversible: z.boolean().optional(),
  timeoutSeconds: z.number().finite().positive().optional(),
});
export const scriptLimitSeconds = ({ timeoutSeconds }: Record<string, unknown> = {}) =>
  typeof timeoutSeconds === "number" && timeoutSeconds > 0 ? Math.min(timeoutSeconds, 3600) : 600;
const WAIT_SECONDS: Record<string, number> = {
  "op:action.read": 0,
  "op:instances.open": 270,
  "op:instances.start": 270,
};
export const actWaitMs = (key: string, input?: Record<string, unknown>) =>
  (key === "op:scripting.execute" || doCapabilityKindOf(key) === "script"
    ? scriptLimitSeconds(input) + 90
    : (WAIT_SECONDS[key] ?? 30)) * 1000;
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
          ctx.addIssue({ ...issue, path: ["input", ...issue.path] });
    }),
]);
export type CapabilityActRequest = z.infer<typeof capabilityActRequestSchema>;

const nextDoorSchema = z.union([
  z.enum(["person", "again", "internal"]),
  z.templateLiteral([z.enum(["op", "route", "skill"]), ":", z.string()]),
]);
export const refusalAnswerSchema = z.looseObject({
  code: z.string().min(1),
  reason: z.string().min(1),
  next: nextDoorSchema.optional(),
});

export const capabilityActOutcomeSchema = z.discriminatedUnion("kind", [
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
export type CapabilityActOutcome = z.infer<typeof capabilityActOutcomeSchema>;
