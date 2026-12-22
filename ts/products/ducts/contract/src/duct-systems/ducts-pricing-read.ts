import { DUCT_UNIT_ROLES } from "../duct-inputs.ts";
import { z } from "zod";
import { ductAssumptionSchema, type ductSystemNameCells } from "../system-work.ts";
import type { fanSubjectCells } from "../work-cells.neutral.ts";
import { ductsCriteriaLayerSchema, DUCT_UNIT_KINDS } from "../duct-inputs.ts";
export const DUCT_INFERENCE_GRADES = ["near-miss", "stretched", "anomalous"] as const;
export type DuctInferenceGrade = (typeof DUCT_INFERENCE_GRADES)[number];
export const ductFindingSchema = z.strictObject({
  id: z.string(),
  kind: z.string(),
  elementIds: z.array(z.number().int()),
  note: z.string(),
  assumed: z.string().nullable(),
  clearer: z.enum(["route", "pea", "person"]),
  grade: z.enum(DUCT_INFERENCE_GRADES).nullable().optional(),
  gapIn: z.number().nonnegative().optional(),
  connectors: z.tuple([z.string(), z.string()]).optional(),
  groupId: z.string().nullable().optional(),
});
export type DuctFinding = z.infer<typeof ductFindingSchema>;
const n = z.number(),
  s = z.string(),
  ns = z.array(n);
const record = <S extends z.ZodType>(schema: S) => z.record(s, schema);
const grade = z.enum(DUCT_INFERENCE_GRADES);
export const inferenceReadSchema = z.object({
  joints: z.array(
    z.object({ id: s, a: s, b: s, kind: z.literal("joined-by-proximity"), gapIn: n, grade }),
  ),
  taps: z.array(
    z.object({
      id: s,
      a: s,
      segment: n,
      kind: z.literal("tap-by-proximity"),
      gapIn: n,
      at: n,
      point: ns,
      grade,
    }),
  ),
  inline: z.array(
    z.object({
      id: s,
      node: n,
      segment: n,
      kind: z.literal("inline-by-inference"),
      ports: z.tuple([s, s]),
      grade,
    }),
  ),
  findings: z.array(
    z.object({
      id: s,
      kind: z.enum([
        "joined-by-proximity",
        "tap-by-proximity",
        "inline-by-inference",
        "loop-by-inference",
        "near-miss-across-classifications",
        "missed-join",
        "out-of-phase",
      ]),
      elementIds: ns,
      note: s,
      grade: grade.nullable(),
      connectors: z.tuple([s, s]).optional(),
      gapIn: n.optional(),
    }),
  ),
});
const drop = z.object({ inWg: n, source: s.optional() });
type OffWire = "ratedEsp";
const effectiveCells = {
  rules: record(z.object({ table: s })),
  kinds: record(z.object({ kind: z.enum(DUCT_UNIT_KINDS) })),
  assumptions: record(ductAssumptionSchema),
  catalogs: record(z.object({ table: s })),
  ruleAssignments: record(z.object({ rule: s })),
  terminalDrops: record(drop),
  componentDrops: record(drop),
  equipmentFlows: record(n),
  roles: record(z.object({ role: z.enum(DUCT_UNIT_ROLES) })),
  flows: record(n),
  subject: record(ns),
} satisfies Record<
  Exclude<(typeof fanSubjectCells)[number] | (typeof ductSystemNameCells)[number], OffWire>,
  z.ZodType
>;
export const effectiveDuctsReadSchema = z.object({
  ...effectiveCells,
  criteria: ductsCriteriaLayerSchema,
  parameters: record(s),
  labelParameter: s.nullable(),
  workingPhase: s.nullable(),
  designFriction: n.nullable(),
});
