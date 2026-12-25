import { z } from "zod";
import { subjects, subjectRefCodeSchema } from "@pe/host-contracts/agent/subject-code";
import {
  validValueSchema,
  sourcedValueSchema as resolved,
  type ValueResolution,
} from "@pe/host-contracts/agent/work-value";
import type { Author } from "@pe/host-contracts/agent/author";
import { settingWrittenSchema } from "@pe/host-contracts/agent/tiered-setting";
import { schemaOf, type Domain, type DomainValue } from "@pe/host-contracts/agent/slots/domain";
import { DUCT_UNIT_KINDS } from "./vocabulary.neutral.ts";
export { DUCT_UNIT_KINDS } from "./vocabulary.neutral.ts";
export type { DuctUnitKind } from "./vocabulary.neutral.ts";
export type DuctFlow = number;
export const DUCT_PARAMETER_KEYS = [
  "requiredEsp",
  "ratedEsp",
  "fanFlow",
  "terminalFlow",
  "terminalDrop",
  "componentDrop",
  "fittingCoefficient",
  "label",
] as const;
export const ductParameterNameSchema = (key: (typeof DUCT_PARAMETER_KEYS)[number]) =>
  key === "requiredEsp" ? z.string().trim() : z.string().trim().min(1);
const elementId = z.number().int().positive();
const portIndex = z.number().int().nonnegative();
const elementSubjectMessage =
  "keys are UniqueId SubjectRefs (UniqueId:<uid>); a raw element id is refused";
export const elementSubjectSchema: z.ZodType<string> = subjectRefCodeSchema.refine(
  (code) => {
    const ref = subjects.decode(code);
    return ref.ok && ref.value.keyKind === "UniqueId";
  },
  { message: elementSubjectMessage },
);
export const elementSubjectRecord = <T extends z.ZodType>(value: T) =>
  z.record(elementSubjectSchema, value, {
    error: (issue) => (issue.code === "invalid_key" ? elementSubjectMessage : undefined),
  });

export const elementAddress = {
  elementId,
  label: z.string().optional(),
  subject: elementSubjectSchema.optional(),
};
const addressed = z.strictObject(elementAddress).partial().shape;

export type Resolved<T> = ValueResolution<T>;
const stated = validValueSchema;
export type Stated<T> = Extract<Resolved<T>, { status: "valid" }>;
const num = z.number().finite();
const nonneg = num.nonnegative();
const sided = <T extends z.ZodType>(value: T) => z.strictObject({ supply: value, return: value });
function scalar<const D extends Extract<Domain, { kind: "number" | "enum" }>>(
  domain: D,
  initial: DomainValue<D>,
) {
  const value = schemaOf(domain);
  return {
    domain,
    initial: value.parse(initial),
    value,
    full: value,
    layer: value.optional(),
    edit: value.nullable().optional(),
    resolved: stated(value),
  };
}
type Side = "supply" | "return";
function perSide<const N extends Record<Side, string>>(
  domain: Extract<Domain, { kind: "number" }>,
  names: N,
  initial: Record<Side, number>,
) {
  const value = schemaOf(domain);
  const full = sided(value);
  return {
    domain,
    names,
    initial: full.parse(initial),
    value,
    full,
    layer: sided(value.optional()).optional(),
    edit: sided(value.nullable().optional()).optional(),
    resolved: sided(stated(value)),
  };
}
const inches = { kind: "number", min: 0, unit: "in" } as const;
const pressure = { kind: "number", min: 0, unit: "in-wg" } as const;
const splitPolicy = z.enum(["even", "proportional"]);
const criteria = {
  velocityLimitFpm: perSide(
    { kind: "number", exclusiveMin: 0, unit: "fpm" },
    { supply: "velocitySupplyFpm", return: "velocityReturnFpm" },
    { supply: 900, return: 700 },
  ),
  terminalDropInWg: scalar(pressure, 0.03),
  autoJoinGapIn: scalar(inches, 3),
  healBoxIn: scalar(inches, 36),
  splitPolicy: scalar(
    {
      kind: "enum",
      shape: splitPolicy,
      choices: [
        { value: "even", label: "even" },
        { value: "proportional", label: "proportional" },
      ],
    },
    "even",
  ),
  allowanceInWg: perSide(
    pressure,
    { supply: "allowanceSupplyInWg", return: "allowanceReturnInWg" },
    { supply: 0, return: 0 },
  ),
};
type Criteria = typeof criteria;
type Key = keyof Criteria;
const column = <P extends keyof Criteria[Key]>(property: P) =>
  Object.fromEntries(Object.entries(criteria).map(([key, spec]) => [key, spec[property]])) as {
    [K in Key]: Criteria[K][P];
  };
export const ductsCriteriaValuesSchema = z.strictObject(column("full"));
export type DuctsCriteriaValues = z.infer<typeof ductsCriteriaValuesSchema>;
export const DUCTS_DEFAULT_CRITERIA = column("initial");
export const ductsCriteriaLayerSchema = z.strictObject(column("layer"));
export type DuctsCriteriaLayer = z.infer<typeof ductsCriteriaLayerSchema>;
export const ductsCriteriaEditsSchema = z.strictObject(column("edit"));
const resolvedCriteria = z.strictObject(column("resolved"));

type CellName<K extends Key> = Criteria[K] extends { names: infer N extends Record<Side, string> }
  ? N[Side]
  : K;
export const DUCTS_CRITERIA_CELLS = Object.fromEntries(
  Object.entries(criteria).flatMap(([key, spec]) => {
    const { domain, value } = spec;
    const unit = domain.kind === "number" ? domain.unit : undefined;
    const entry = (name: string, initial: number | string, ...layer: string[]) => [
      name,
      { domain, value, unit, layer, initial },
    ];
    return "names" in spec
      ? [
          entry(spec.names.supply, spec.initial.supply, key, "supply"),
          entry(spec.names.return, spec.initial.return, key, "return"),
        ]
      : [entry(key, spec.initial, key)];
  }),
) as {
  [K in Key as CellName<K>]: Pick<Criteria[K], "domain" | "value"> & {
    initial: z.output<Criteria[K]["value"]>;
    unit?: string;
    layer: Criteria[K] extends { names: object } ? readonly [K, Side] : readonly [K];
  };
};
export type DuctsCriteriaCell = keyof typeof DUCTS_CRITERIA_CELLS;
export const isCriteriaCell = (cell: string): cell is DuctsCriteriaCell =>
  Object.hasOwn(DUCTS_CRITERIA_CELLS, cell);
const cellNames = Object.keys(DUCTS_CRITERIA_CELLS).filter(isCriteriaCell);
type CellSpec = (typeof DUCTS_CRITERIA_CELLS)[DuctsCriteriaCell];
type CellValue = z.output<CellSpec["value"]>;
type CriteriaSchema =
  | typeof ductsCriteriaLayerSchema
  | typeof ductsCriteriaValuesSchema
  | typeof resolvedCriteria;
export function collectCriteria<S extends CriteriaSchema>(
  schema: S,
  read: (
    cell: DuctsCriteriaCell,
    spec: CellSpec,
  ) => S extends typeof resolvedCriteria ? Stated<CellValue> : CellValue | undefined,
): z.output<S> {
  const values: Partial<Record<Key, unknown>> = {};
  for (const cell of cellNames) {
    const spec = DUCTS_CRITERIA_CELLS[cell];
    const value = read(cell, spec);
    if (value === undefined) continue;
    const [key, side] = spec.layer;
    if (side) values[key] = { ...(values[key] as object | undefined), [side]: value };
    else values[key] = value;
  }
  return schema.parse(values) as z.output<S>;
}
type CriteriaWork = Partial<
  Record<
    DuctsCriteriaCell,
    {
      readonly invalid?: string;
      readonly edit?: {
        readonly value?: CellValue;
        readonly by?: Author;
        readonly ref?: string;
      } | null;
    }
  >
>;
export const criteriaLayer = (cells: CriteriaWork) =>
  collectCriteria(ductsCriteriaLayerSchema, (cell) => cells[cell]?.edit?.value);
export function criteriaMeta(cells: CriteriaWork, work = "duct-systems") {
  const meta: Partial<
    Record<DuctsCriteriaCell, { by: Author; ref: string } | { invalid: string; ref: string }>
  > = {};
  for (const cell of cellNames) {
    const invalid = cells[cell]?.invalid;
    if (invalid) {
      meta[cell] = { invalid, ref: `work:${work}/${cell}` };
      continue;
    }
    const edit = cells[cell]?.edit;
    if (edit?.by) meta[cell] = { by: edit.by, ref: edit.ref ?? `work:${work}/${cell}` };
  }
  return meta;
}
export const criteriaCellOf = (key: string, side?: string) =>
  cellNames.find((name) => {
    const [criterion, at] = DUCTS_CRITERIA_CELLS[name].layer;
    return criterion === key && at === side;
  }) ?? null;
export const DUCT_UNIT_ROLES = ["fan", "passive"] as const;
const unitRole = z.enum(DUCT_UNIT_ROLES);
export const joinRulingSchema = z.strictObject({
  pair: z.tuple([z.string().min(1), z.string().min(1)]),
  verdict: z.enum(["accept", "reject"]),
});
export const endRulingSchema = z.strictObject({
  end: z.strictObject({ elementId, connector: portIndex }),
  verdict: z.literal("capped"),
});
export const ductsInputsSchema = z.strictObject({
  terminals: z.record(
    z.string(),
    z.strictObject({ ...addressed, cfm: resolved(nonneg), drop: resolved(nonneg) }),
  ),
  units: z.record(
    z.string(),
    z.strictObject({
      ...addressed,
      kind: resolved(z.enum(DUCT_UNIT_KINDS)),
      role: resolved(unitRole),
      cfm: resolved(nonneg),
      esp: resolved(nonneg),
    }),
  ),
  components: z.record(z.string(), z.strictObject({ ...addressed, drop: resolved(nonneg) })),
  rulings: z.strictObject({ joins: z.array(joinRulingSchema), ends: z.array(endRulingSchema) }),
  criteria: resolvedCriteria,
  tables: z.record(z.string(), stated(z.string().min(1))),
  assignments: z.record(z.string(), stated(z.string().min(1))),
  fittingDrops: z.record(z.string(), stated(nonneg)),
});
export type DuctsInputs = z.infer<typeof ductsInputsSchema>;
export const criteriaValues = (criteria: DuctsInputs["criteria"]) =>
  collectCriteria(ductsCriteriaValuesSchema, (_, { layer: [key, side] }) => {
    const at = criteria[key];
    return ("supply" in at ? at[side!] : at).value;
  });
export const ductsFirmSchema = z.strictObject({
  version: z.string().min(1).optional(),
  criteria: ductsCriteriaLayerSchema.optional(),
  designFriction: z.number().positive().optional(),
  parameters: z
    .partialRecord(z.enum(DUCT_PARAMETER_KEYS), z.string())
    .superRefine((names, ctx) => {
      for (const key of DUCT_PARAMETER_KEYS)
        if (names[key] !== undefined && !ductParameterNameSchema(key).safeParse(names[key]).success)
          ctx.addIssue({
            code: "custom",
            path: [key],
            message: "Parameter name must not be empty",
          });
    })
    .optional(),
  written: settingWrittenSchema.optional(),
});
export type DuctsFirmFile = z.infer<typeof ductsFirmSchema>;
export const ductsBaseSchema = z.strictObject({
  version: z.string().min(1),
  criteria: ductsCriteriaValuesSchema,
  served: z.record(z.string(), z.enum(["project", "firm", "default"])).optional(),
});
export type DuctsFirm = z.infer<typeof ductsBaseSchema>;
export const ductsCalcEditsSchema = z.strictObject({
  kinds: z
    .record(z.string(), z.strictObject({ kind: z.enum(DUCT_UNIT_KINDS) }).nullable())
    .optional(),
  criteria: ductsCriteriaEditsSchema.optional(),
  tables: z.record(z.string(), z.strictObject({ table: z.string().min(1) }).nullable()).optional(),
  assignments: z
    .record(z.string().min(1), z.strictObject({ rule: z.string().min(1) }).nullable())
    .optional(),
  fittingDrops: z
    .record(z.string().regex(/^proposed:/), z.strictObject({ inWg: nonneg }).nullable())
    .optional(),
  joins: z
    .array(
      z.strictObject({
        pair: joinRulingSchema.shape.pair,
        verdict: z.enum(["accept", "reject", "clear"]),
      }),
    )
    .optional(),
  ends: z
    .array(z.strictObject({ end: endRulingSchema.shape.end, verdict: z.enum(["capped", "clear"]) }))
    .optional(),
});
export type DuctsCalcEdits = z.infer<typeof ductsCalcEditsSchema>;
export const calcNoteSchema = z.strictObject({
  kind: z.enum([
    "direction",
    "inflow",
    "sibling",
    "capped",
    "auto-join",
    "heal",
    "assumed-flow",
    "flow-conflict",
    "merge",
    "loop",
    "demoted",
  ]),
  text: z.string(),
  value: z.union([z.number(), z.string(), z.null()]),
});
export type CalcNote = z.infer<typeof calcNoteSchema>;

export const ductFirmLineSchema = z.union([
  z.strictObject({ version: z.string(), path: z.string(), present: z.boolean() }),
  z.strictObject({ refused: z.literal("no-shared-root") }),
]);
export type DuctFirmLine = z.infer<typeof ductFirmLineSchema>;
