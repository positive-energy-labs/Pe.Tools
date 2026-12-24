import { z } from "zod";
import { cellFor, type workSchema, type Cell } from "@pe/host-contracts/agent/work-schema";
import { DUCT_UNIT_ROLES } from "./duct-inputs.ts";

export const cell = cellFor();
const cfm = { kind: "number", min: 0, unit: "cfm", digits: 0 } as const;
const esp = {
  kind: "object",
  fields: { inWg: { kind: "number", min: 0, unit: "in-wg", digits: 4 } },
} as const;
export const putBackInput = z.strictObject({
  values: z
    .array(
      z.strictObject({
        receipt: z.string(),
        uniqueId: z.string(),
        parameterId: z.number().int(),
      }),
    )
    .min(1)
    .readonly(),
});
const drop = { ...esp, metadata: { source: z.string().optional() } };
export const fanCells = {
  writeIntent: cell(
    {
      kind: "enum",
      shape: z.strictObject({
        walk: z.strictObject({ unitId: z.number().int(), portIndex: z.number().int() }).optional(),
      }),
      choices: [{ value: null, label: "None", description: "Clear the write scope" }],
    },
    "route",
    { label: "Write scope" },
  ),
  putBack: cell({ kind: "value", shape: putBackInput }, "route", { label: "Put back" }),
  roles: cell(
    {
      kind: "object",
      fields: {
        role: {
          kind: "enum",
          shape: z.enum(DUCT_UNIT_ROLES),
          choices: [
            { value: "fan", label: "Fan" },
            { value: "passive", label: "Passive" },
          ],
        },
      },
    },
    "subject",
    { label: "Unit role" },
  ),
  equipmentFlows: cell(cfm, "subject", { label: "Unit airflow" }),
  ratedEsp: cell(esp, "subject", { label: "Unit rated ESP" }),
  flows: cell(cfm, "subject", { label: "Terminal airflow" }),
  terminalDrops: cell(drop, "subject", { label: "Terminal drop" }),
  componentDrops: cell(drop, "subject", { label: "Part drop" }),
};
export type FansWorkSchema = ReturnType<typeof workSchema<typeof fanCells>>;

export const fanWrites = {
  losses: ["roles"],
  fittingResults: [],
  specificCoefficient: [],
  specificLoss: ["componentDrops"],
  requiredEsp: [],
  fanFlow: ["equipmentFlows"],
  terminalFlow: ["flows"],
  terminalDrop: ["terminalDrops"],
} as const satisfies Record<string, readonly (keyof typeof fanCells)[]>;
export const fanWriteSegments = Object.values(fanWrites).flat();
export type FanWriteCell = (typeof fanWriteSegments)[number];

export type SubjectCell = {
  [K in keyof typeof fanCells]: (typeof fanCells)[K]["per"] extends "subject" ? K : never;
}[keyof typeof fanCells];
function subjectCells(cells: typeof fanCells): SubjectCell[];
function subjectCells(cells: Readonly<Record<string, Cell>>) {
  return Object.keys(cells).filter((name) => cells[name]?.per === "subject");
}
export const fanSubjectCells = subjectCells(fanCells);

export const ductSystemWrites = { losses: ["rules", "assumptions"] } as const;
export const ductSystemWriteSegments = Object.values(ductSystemWrites).flat();
