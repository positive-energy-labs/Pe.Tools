import { z } from "zod";

const DUCT_INFERENCE_GRADES = ["near-miss", "stretched", "anomalous"] as const;
export type DuctInferenceGrade = (typeof DUCT_INFERENCE_GRADES)[number];

const ductFindingSchema = z.strictObject({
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
