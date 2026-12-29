import { z } from "zod";
import { canonicalRouteInput } from "./canonical-input.ts";

export const canonicalTargetSchema = z
  .strictObject({
    ownerKind: z.enum(["element", "element-type"]),
    stableTargetId: z.string().min(1),
    parameterId: z.int(),
    scope: z.enum(["instance", "type"]),
  })
  .refine((t) => (t.ownerKind === "element-type") === (t.scope === "type"), {
    message: "A type parameter is owned by its type; an instance parameter by its element",
    path: ["scope"],
  });
export type CanonicalTarget = z.infer<typeof canonicalTargetSchema>;

export const canonicalTargetKey = (target: CanonicalTarget): string =>
  canonicalRouteInput([target.ownerKind, target.stableTargetId, target.parameterId, target.scope]);

export const PARAMETER_VALUES_ROUTE = "parameter-values";

export const measuredValueSchema = z.object({
  value: z.string(),
  unit: z.string(),
  display: z.string().optional(),
});
