/**
 * /ducts Work, every segment a family of cells with one staged edit each. The
 * fan-side cells live in the /fans Work (`fans.ts`, FANSPLIT); pricing reads both (`ductsDesign`).
 * - `assumptions`, keyed by what the assumption is about: an issue id from the snapshot
 *   (`open-end:g123:456:1`) holds a verdict; `flex-roughness:<flex type>`,
 *   `fan-static:<equipment id>`, `component-drop:<family>` hold overrides. An `ignore` verdict is a
 *   ruling the model keeps (`_PE_DuctLosses` v2 `verdicts`, ducts-domain `rulings.ts`): Work holds
 *   only the pending delta over the stored one, and a delete edit takes it back.
 * - `rules`: loss-rule key (the web's `LOSS_RULES`) -> the ASHRAE table every instance of the rule
 *   is re-looked-up under. Either author edits a type's table, never a raw coefficient.
 * - The scene (pressure-drop ledger, 2026-10-19): `subject`, keyed by group id, each cell an ORDERED
 *   element-id list; `labelParameter`, one cell naming the instance parameter whose value names
 *   equipment for people (`ducts.snapshot` reads it into `DuctNode.label`). Either author stages
 *   both. A claim with a verdict is a finding (ADR 0035 rule 9), not ducts Work.
 * - `workingPhase` (kaitpw 2026-10-19), one cell naming the phase the firm's views show (a name in
 *   the snapshot's `phases.order`); either author stages it from the snapshot's view
 *   census, and the route leaves out every element that does not exist in it (`phases.ts`).
 * `ducts.apply` runs from two doors (D9). /fans writes the fitting coefficients of the rules named in `writeIntent.cells`,
 * the fans Work's drops, flows, complete-claim ESP and slots to Revit, and roles to the store. /duct-systems stores its
 * staged rule tables and verdicts and writes no element.
 */
import { subjects, subjectRefCodeSchema } from "@pe/host-contracts/agent/subject-code";
import { isRecord } from "@pe/host-contracts/agent/route-doc";
import { cell, fanSubjectCells } from "./work-cells.neutral.ts";
import type { FansDocument } from "./fans/fans.ts";
import type { Author } from "@pe/host-contracts/agent/author";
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
  /**
   * capped: the open end carries no flow; connect: it must be connected in the model; ignore: leave
   * it out. On a proximity finding id: ignore breaks the inference; connect confirms it (and joins a
   * near miss across classifications anyway). Only a staged verdict rules.
   */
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
      /** Network groups as SubjectRef `group:<id>` codes (ADR 0035 rule 2), decoded at this door. */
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
/** The keyed cell families, from the declaration: what pricing reads as staged /duct-systems Work. */
export const ductSystemNameCells = nameCells(ductSystemCells);
export const ductsDocumentSchema = workSchema(ductSystemCells);
export type DuctsRouteDocument = z.infer<typeof ductsDocumentSchema>;

/** Host requests project only served names; native fallbacks belong to the default tier. */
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

/** What pricing reads: both Works' cells side by side (FANSPLIT Q4); ducts owns `writeIntent`. */
export type DuctsDesign = DuctsRouteDocument & FansDocument;
export const ductsDesign = (ducts: DuctsRouteDocument | null, fans: FansDocument): DuctsDesign => ({
  ...fans,
  ...(ducts ?? ductsDocumentSchema.parse({})),
});

/**
 * One staged cell as the resolver reads it (wave 2 amendment 2): the value, the caller the host
 * stamped (`by`), and the evidence the caller cited, else the cell's own location, which says where
 * the evidence lives and claims nothing more. A cell with no human or Pea stamp is not handed over
 * at all: the runtime sets such stored Work aside before it is read, and no author is ever invented.
 */
export type StagedCell<V> = { value: V; by: "human" | "pea"; ref: string } | InvalidStagedCell;
/** A stored cell the host could not read (`{ invalid: reason }`), at its Work location: handed on so the resolver blocks fallback (P-040). */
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
      return edit?.value === undefined || (edit.by !== "human" && edit.by !== "pea")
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
// Every staged value, stamped or not: the model's stored rulings are laid under Work as cells no
// caller wrote (`withStoredRulings`), and `stagedValues` prices them without naming anyone.
const bareOf = <V>(_work: Work, _segment: string, cells: Segment<V>) =>
  Object.fromEntries(
    Object.entries(cells).flatMap(([key, cell]): [string, V][] =>
      cell?.edit?.value === undefined ? [] : [[key, cell.edit.value]],
    ),
  );

/** One entry per declared cell family of a Work, so a cell added to the declaration is staged with no list here. */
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

/** Staged edits only, per segment, each as a `StagedCell`. */
export function stagedDucts(doc: DuctsRouteDocument | null, fans: FansDocument) {
  return {
    criteria: criteriaLayer(doc ?? {}),
    /** Who staged each criterion and its ref; without it a staged criterion has no author and cannot resolve. */
    criteriaMeta: criteriaMeta(doc ?? {}),
    ...families(stagedOf, "duct-systems", doc, ductSystemNameCells),
    ...families(stagedOf, "fans", fans, fanSubjectCells),
    labelParameter: doc?.labelParameter?.edit?.value ?? null,
    workingPhase: doc?.workingPhase?.edit?.value ?? null,
  };
}

/**
 * The staged values alone, per segment, for a reader that prices and never attributes: group
 * pricing and the survey, which phase 3 retires with the group write path. Departs from "every
 * consumer reads the cell" (wave 2 amendment 2) because those readers resolve no provenance; the
 * resolver, and anything that names an author, reads `stagedDucts`.
 */
export function stagedValues(doc: DuctsRouteDocument | null, fans: FansDocument) {
  return {
    ...stagedDucts(doc, fans),
    ...families(bareOf, "duct-systems", doc, ductSystemNameCells),
    ...families(bareOf, "fans", fans, fanSubjectCells),
  };
}

/**
 * The phase the route reads the network in: the staged edit, whoever wrote it; an edited null
 * reads every element.
 */
export const workingPhaseOf = (doc: DuctsRouteDocument | null) =>
  doc?.workingPhase?.edit?.value ?? null;
