import { z } from "zod";
export const elementId = z.number().int().positive();

/**
 * How one fitting (or one path through a proposed fitting) is priced: the rule and table, and
 * whether each was matched by the rule's own condition or chosen by a person (ducts LEDGER
 * 2026-10-29: `ruleAssignments` by family, then the rule's own match; `rules[key].table` swaps the
 * table). `candidates` are the rules a person may price it with; `options` the tables its rule may swap to.
 */
const fittingPricingFields = {
  /** Controlling priced leg, including its table inputs and interpolation boundary. */
  derivation: z.string().optional(),
  family: z.string().nullable(),
  rule: z.string().nullable(),
  table: z.string().nullable(),
  ruleSource: z.enum(["matched", "assigned", "none"]),
  tableSource: z.enum(["default", "fallback", "typed", "stored"]).nullable(),
  options: z.array(z.string()),
  candidates: z.array(
    z.object({ rule: z.string(), words: z.string(), tables: z.array(z.string()) }),
  ),
  lossInWg: z.number().nullable(),
  /** Why it is not priced; null when priced. */
  unpriced: z.string().nullable(),
  /** The typed per-path drop standing in for the table (proposed paths only). */
  typed: z.number().nullable(),
};
/** One path through a proposed fitting (a heal's tee, tap or transition): no element exists yet. */
export const proposedPathSchema = z.object({
  /** The two connectors it joins, `<elementId>:<connector>`: the proposal's identity in the model. */
  pair: z.tuple([z.string(), z.string()]),
  kind: z.enum(["join", "tee", "tap", "transition"]),
  /** A transition has one path, `straight` (keyed `proposed:<pair>>straight`). */
  path: z.enum(["branch", "straight"]),
  /** The main element the path continues into; null on the straight path. */
  toward: elementId.nullable(),
});
export const fittingPricingSchema = z.union([
  z.object({
    /** The fitting's element id, as a string. */
    key: z.string(),
    elementId,
    proposed: z.undefined().optional(),
    ...fittingPricingFields,
  }),
  z.object({
    /**
     * `proposed:<pair>><toward>`: the path's identity. A proposed fitting is no element, so it has
     * no element id; `proposed.pair` names the connectors it would join.
     */
    key: z.string().regex(/^proposed:/),
    elementId: z.null(),
    proposed: proposedPathSchema,
    ...fittingPricingFields,
  }),
]);
export type FittingPricing = z.infer<typeof fittingPricingSchema>;
