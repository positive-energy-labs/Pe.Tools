import { z } from "zod";

/**
 * How far an inferred join stands from the evidence (pressure-drop ledger, 2026-10-19: inference
 * may compute, never conclude), measured, never guessed: `near-miss` (a sub-inch, opposed, centred
 * open-to-open join of one classification), `stretched` (any other join the rule accepts), and
 * `anomalous` (a join made against the evidence: a reversed connector, a part placed inside a host,
 * classes a person joined anyway). Worst last.
 */
const DUCT_INFERENCE_GRADES = ["near-miss", "stretched", "anomalous"] as const;
export type DuctInferenceGrade = (typeof DUCT_INFERENCE_GRADES)[number];

/** One thing the survey found: what the route assumed about it, if anything, and who clears it. */
const ductFindingSchema = z.strictObject({
  id: z.string(),
  kind: z.string(),
  elementIds: z.array(z.number().int()),
  note: z.string(),
  assumed: z.string().nullable(),
  clearer: z.enum(["route", "pea", "person"]),
  /** An inferred join's grade; null or absent on a finding that joins nothing. */
  grade: z.enum(DUCT_INFERENCE_GRADES).nullable().optional(),
  /** A possible missed join is advisory and carries the measured gap and both open ports. */
  gapIn: z.number().nonnegative().optional(),
  connectors: z.tuple([z.string(), z.string()]).optional(),
  /** The group a finding is about when it is about a whole group (`no-fan`); absent otherwise. */
  groupId: z.string().nullable().optional(),
});
export type DuctFinding = z.infer<typeof ductFindingSchema>;
