import { z } from "zod";
import { cell, workSchema, type Cell } from "@pe/host-contracts/agent/work-schema";
import { DUCT_UNIT_ROLES } from "./duct-inputs.ts";
import type { LossHome } from "./product.ts";

const cfm = { kind: "number", min: 0, unit: "cfm", digits: 0 } as const;
const esp = {
  kind: "object",
  fields: { inWg: { kind: "number", min: 0, unit: "in-wg", digits: 4 } },
} as const;
const drop = { ...esp, metadata: { source: z.string().optional() } };
export const fanCells = {
  // A pick among fan scopes: the browser lists the scopes its read offers, and every side
  // (Host, Pea, Browser) projects the same enum domain.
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
  ),
  equipmentFlows: cell(cfm, "subject"),
  ratedEsp: cell(esp, "subject"),
  flows: cell(cfm, "subject"),
  terminalDrops: cell(drop, "subject"),
  componentDrops: cell(drop, "subject"),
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
} as const satisfies Record<LossHome, readonly (keyof typeof fanCells)[]>;
/** The cells a /fans apply lands, from the declared `writes`; every list of written cells derives from this one. */
export const fanWriteSegments = Object.values(fanWrites).flat();
export type FanWriteCell = (typeof fanWriteSegments)[number];

export type SubjectCell = {
  [K in keyof typeof fanCells]: (typeof fanCells)[K]["per"] extends "subject" ? K : never;
}[keyof typeof fanCells];
function subjectCells(cells: typeof fanCells): SubjectCell[];
function subjectCells(cells: Readonly<Record<string, Cell>>) {
  return Object.keys(cells).filter((name) => cells[name]?.per === "subject");
}
/** The per-element cells, from the declaration: what pricing reads as staged Fans Work. */
export const fanSubjectCells = subjectCells(fanCells);

export const ductSystemWrites = { losses: ["rules", "assumptions"] } as const;
/** The cells a /duct-systems apply lands, from the declared `writes`; `rulingsRequest` holds one handler per cell. */
export const ductSystemWriteSegments = Object.values(ductSystemWrites).flat();
