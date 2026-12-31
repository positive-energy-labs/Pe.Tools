import { z } from "zod";
export const elementId = z.number().int().positive();

const tableSource = z.enum(["default", "fallback", "typed", "stored"]);
const fittingPricingFields = {
  partialTable: z.object({ table: z.string(), tableSource }).optional(),
  derivation: z.string().optional(),
  tableNote: z.string().optional(),
  family: z.string().nullable(),
  rule: z.string().nullable(),
  table: z.string().nullable(),
  ruleSource: z.enum(["matched", "assigned", "none"]),
  tableSource: tableSource.nullable(),
  options: z.array(z.string()),
  candidates: z.array(
    z.object({ rule: z.string(), words: z.string(), tables: z.array(z.string()) }),
  ),
  lossInWg: z.number().nullable(),
  unpriced: z.string().nullable(),
  typed: z.number().nullable(),
};
export const proposedPathSchema = z.object({
  pair: z.tuple([z.string(), z.string()]),
  kind: z.enum(["join", "tee", "tap", "transition"]),
  path: z.enum(["branch", "straight"]),
  toward: elementId.nullable(),
  towardConnector: z.number().int().nonnegative().optional(),
});
export const fittingPricingSchema = z.union([
  z.object({
    key: z.string(),
    elementId,
    proposed: z.undefined().optional(),
    ...fittingPricingFields,
  }),
  z.object({
    key: z.string().regex(/^proposed:/),
    elementId: z.null(),
    proposed: proposedPathSchema,
    ...fittingPricingFields,
  }),
]);
export type FittingPricing = z.infer<typeof fittingPricingSchema>;
