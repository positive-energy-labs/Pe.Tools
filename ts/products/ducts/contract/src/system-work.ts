import { decode, subjectOf, subjectRefCodeSchema } from "@pe/host-contracts/agent/subject-ref";
import { isRecord } from "@pe/host-contracts/agent";
import { cell, workSchema, type Cell } from "@pe/host-contracts/agent/product";
import { serveSetting, type SettingTierRead } from "@pe/host-contracts/agent/tiered-setting";
import { z } from "zod";
import {
  DUCT_PARAMETER_KEYS,
  ductParameterNameSchema,
  DUCT_UNIT_KINDS,
  DUCTS_CRITERIA_CELLS,
  type DuctsCriteriaCell,
} from "./duct-inputs.ts";
import { criterionLayerLabel } from "./criterion-words.neutral.ts";

export const DUCT_SYSTEMS_ROUTE = "duct-systems";

export const ductAssumptionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("verdict"), verdict: z.enum(["capped", "connect", "ignore"]) }),
  z.strictObject({ kind: z.literal("flex-roughness"), ft: z.number().positive() }),
  z.strictObject({ kind: z.literal("fan-static"), inWg: z.number().nonnegative() }),
  z.strictObject({ kind: z.literal("component-drop"), inWg: z.number().nonnegative() }),
]);
export type DuctAssumption = z.infer<typeof ductAssumptionSchema>;

const OVERRIDES = ["flex-roughness", "fan-static", "component-drop"] as const;
export type DuctOverrideKind = (typeof OVERRIDES)[number];

const kindOfKey = (key: string): DuctAssumption["kind"] => {
  const head = key.slice(0, key.indexOf(":"));
  return OVERRIDES.find((kind) => kind === head) ?? "verdict";
};

export const DUCT_AIR_TYPES = ["supply", "return", "exhaust", "fresh", "unknown"] as const;
export type DuctAirType = (typeof DUCT_AIR_TYPES)[number];
const ductInk = z.string().regex(/^#[\da-f]{6}$/i, "Use a six-digit hex colour, such as #0569a5");
export const ductSystemColoursSchema = z.strictObject({
  supply: ductInk,
  return: ductInk,
  exhaust: ductInk,
  fresh: ductInk,
  unknown: ductInk,
});
export type DuctSystemColours = z.infer<typeof ductSystemColoursSchema>;

const nonempty = z.string().min(1);
const named = <S extends z.ZodType>(value: S) => z.record(nonempty, value);
const value = <S extends z.ZodType, const K extends "route" | "name">(shape: S, per: K) =>
  cell({ kind: "value", shape }, per);
const criteria = Object.fromEntries(
  Object.entries(DUCTS_CRITERIA_CELLS).map(([name, { domain, layer }]) => [
    name,
    cell(domain, "route", { label: criterionLayerLabel(layer) }),
  ]),
) as { [K in DuctsCriteriaCell]: Cell<(typeof DUCTS_CRITERIA_CELLS)[K]["domain"], "route"> };
export const ductSystemCells = {
  ...criteria,
  writeIntent: value(
    z.strictObject({
      groups: z
        .array(
          subjectRefCodeSchema.refine(
            (code) => decode(code).ok && subjectOf(code).keyKind === "group",
            {
              message: "a write-scope group is a group:<id> SubjectRef",
            },
          ),
        )
        .readonly()
        .optional(),
      cells: z
        .array(z.tuple([z.literal("rules"), z.string().min(1)]).readonly())
        .min(1)
        .readonly()
        .optional()
        .describe(
          'The rule cells whose fitting coefficients a /fans sheet.apply writes to elements, for example [["rules","elbow-round"]]; omitted, no fitting is written. The rule itself stays staged. Preview and apply use the same scope.',
        ),
      fan: z.strictObject({ unitId: z.number().int(), systemId: z.number().int() }).optional(),
    }),
    "route",
  ),
  assumptions: cell({ kind: "value", shape: ductAssumptionSchema }, "name", {
    deletable: true,
    record: <S extends z.ZodType>(shape: S) =>
      z.record(z.string(), shape).superRefine((rows, ctx) => {
        for (const [key, row] of Object.entries(rows)) {
          const value = isRecord(row) && isRecord(row.edit) ? row.edit.value : undefined;
          const kind = kindOfKey(key);
          if (isRecord(value) && value.kind !== kind)
            ctx.addIssue({
              code: "custom",
              path: [key, "edit", "value"],
              message: `the key ${key} holds a ${kind}, not a ${value.kind}`,
            });
        }
      }),
  }),
  rules: value(z.strictObject({ table: nonempty }), "name"),
  catalogs: value(z.strictObject({ table: nonempty }), "name"),
  ruleAssignments: cell({ kind: "value", shape: z.strictObject({ rule: nonempty }) }, "name", {
    record: named,
  }),
  subject: cell({ kind: "value", shape: z.array(z.number().int()).min(1).readonly() }, "name", {
    record: named,
  }),
  labelParameter: cell({ kind: "text", shape: nonempty.nullable() }, "route"),
  workingPhase: cell({ kind: "text", shape: nonempty.nullable() }, "route"),
  systemColours: value(ductSystemColoursSchema, "route"),
  kinds: cell({ kind: "value", shape: z.strictObject({ kind: z.enum(DUCT_UNIT_KINDS) }) }, "name", {
    record: named,
  }),
};
type NameCell = {
  [K in keyof typeof ductSystemCells]: (typeof ductSystemCells)[K]["per"] extends "name"
    ? K
    : never;
}[keyof typeof ductSystemCells];
function nameCells(cells: typeof ductSystemCells): NameCell[];
function nameCells(cells: Readonly<Record<string, { per: string }>>) {
  return Object.keys(cells).filter((name) => cells[name]?.per === "name");
}
export const ductSystemNameCells = nameCells(ductSystemCells);
export const ductsDocumentSchema = workSchema(ductSystemCells);
export type DuctsRouteDocument = z.infer<typeof ductsDocumentSchema>;

export const ductParameterSlots = (settings?: readonly SettingTierRead[]) =>
  Object.fromEntries(
    DUCT_PARAMETER_KEYS.map((key) => {
      const served = serveSetting(
        settings,
        ["project", "firm"],
        ["parameters", key],
        ductParameterNameSchema(key),
      );
      return [
        key,
        {
          name: served.value,
          source: ductSlotSourcesSchema.valueType.shape.source.parse(served.tier),
          ref: served.ref,
          note: served.note,
        },
      ];
    }),
  );
export const ductSlotSourcesSchema = z.record(
  z.string(),
  z.object({
    name: z.string().nullable(),
    source: z.enum(["project", "firm", "default"]),
    ref: z.string().optional(),
    note: z.string().optional(),
  }),
);
export const ductSlotRequest = (settings?: readonly SettingTierRead[]) =>
  Object.fromEntries(
    Object.entries(ductParameterSlots(settings)).flatMap(([key, slot]) =>
      slot.name == null ? [] : [[key, slot.name]],
    ),
  );
export const slotLayer = (
  snapshot:
    | {
        readonly slots: Readonly<Record<string, string | null>>;
        readonly slotSources?: Readonly<z.output<typeof ductSlotSourcesSchema>>;
      }
    | null
    | undefined,
  key: string,
) => ({
  source: "default" as const,
  ...snapshot?.slotSources?.[key],
  value: snapshot?.slots[key] ?? null,
});
