import { subjects, subjectRefCodeSchema } from "@pe/host-contracts/agent/subject-code";
import { isRecord } from "@pe/host-contracts/agent/route-doc";
import { cell, fanSubjectCells } from "./work-cells.neutral.ts";
import type { FansDocument } from "./fans/fans.ts";
import { authorSchema, type Author } from "@pe/host-contracts/agent/author";
import { workSchema, type Cell } from "@pe/host-contracts/agent/work-schema";
import { serveSetting, type SettingTierRead } from "@pe/host-contracts/agent/tiered-setting";
import { z } from "zod";
import {
  DUCT_PARAMETER_KEYS,
  criteriaLayer,
  criteriaMeta,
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
            (code) => {
              const ref = subjects.decode(code);
              return ref.ok && ref.value.keyKind === "group";
            },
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

export type DuctsDesign = DuctsRouteDocument & FansDocument;
export const ductsDesign = (ducts: DuctsRouteDocument | null, fans: FansDocument): DuctsDesign => ({
  ...fans,
  ...(ducts ?? ductsDocumentSchema.parse({})),
});

export type StagedCell<V> = { value: V; by: Author; ref: string } | InvalidStagedCell;
export type InvalidStagedCell = { invalid: string; ref: string };
type Work = "fans" | "duct-systems";
type Stored<V = unknown> = {
  invalid?: string;
  edit?: { value?: V; by?: Author; ref?: string } | null;
};
type Segment<V = unknown> = Readonly<Record<string, Stored<V> | undefined>>;
type ValueIn<S> = S extends Segment<infer V> ? V : never;
export const stagedOf = <V>(work: Work, segment: string, cells: Segment<V>) =>
  Object.fromEntries<StagedCell<V>>(
    Object.entries(cells).flatMap(([key, cell]): [string, StagedCell<V>][] => {
      if (cell?.invalid)
        return [[key, { invalid: cell.invalid, ref: `work:${work}/${segment}/${key}` }]];
      const edit = cell?.edit;
      return edit?.value === undefined || !edit.by || !authorSchema.safeParse(edit.by).success
        ? []
        : [
            [
              key,
              {
                value: edit.value,
                by: edit.by,
                ref: edit.ref?.trim() ? edit.ref : `work:${work}/${segment}/${key}`,
              },
            ],
          ];
    }),
  );
const bareOf = <V>(_work: Work, _segment: string, cells: Segment<V>) =>
  Object.fromEntries(
    Object.entries(cells).flatMap(([key, cell]): [string, V][] =>
      cell?.edit?.value === undefined ? [] : [[key, cell.edit.value]],
    ),
  );

export function families<D, K extends keyof D & string>(
  read: typeof stagedOf,
  work: Work,
  doc: D | null,
  names: readonly K[],
): { [S in K]: Record<string, StagedCell<ValueIn<D[S]>>> };
export function families<D, K extends keyof D & string>(
  read: typeof bareOf,
  work: Work,
  doc: D | null,
  names: readonly K[],
): { [S in K]: Record<string, ValueIn<D[S]>> };
export function families(
  read: (work: Work, segment: string, cells: Segment) => unknown,
  work: Work,
  doc: Readonly<Record<string, Segment>> | null,
  names: readonly string[],
) {
  return Object.fromEntries(names.map((name) => [name, read(work, name, doc?.[name] ?? {})]));
}

export function stagedDucts(doc: DuctsRouteDocument | null, fans: FansDocument) {
  return {
    criteria: criteriaLayer(doc ?? {}),
    criteriaMeta: criteriaMeta(doc ?? {}),
    ...families(stagedOf, "duct-systems", doc, ductSystemNameCells),
    ...families(stagedOf, "fans", fans, fanSubjectCells),
    labelParameter: doc?.labelParameter?.edit?.value ?? null,
    workingPhase: doc?.workingPhase?.edit?.value ?? null,
  };
}

export function stagedValues(doc: DuctsRouteDocument | null, fans: FansDocument) {
  return {
    ...stagedDucts(doc, fans),
    ...families(bareOf, "duct-systems", doc, ductSystemNameCells),
    ...families(bareOf, "fans", fans, fanSubjectCells),
  };
}

export const workingPhaseOf = (doc: DuctsRouteDocument | null) =>
  doc?.workingPhase?.edit?.value ?? null;
