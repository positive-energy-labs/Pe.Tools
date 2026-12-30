import { z } from "zod";
import {
  citationSchema,
  decisionKey,
  decisionSubjectSchema,
  type ReadingName,
  sha256Schema,
} from "@pe/host-contracts/agent";
import { workCommand, workHandleSchema } from "@pe/host-contracts/agent/command";
import { contract } from "@pe/host-contracts/agent/handle";
import {
  cell,
  homeFile,
  product as define,
  sheetCells,
  type Cell,
} from "@pe/host-contracts/agent/product";
import { subjectSchema, targetSubject } from "@pe/host-contracts/agent/route";
import { settingLayer, type Domain } from "@pe/host-contracts/agent/slots/sheet";
import { subjectRefCodeSchema } from "@pe/host-contracts/agent/subject-ref";
import { documentKeySchema } from "@pe/host-contracts/agent/target";
import type { SettingTierRead } from "@pe/host-contracts/agent/tiered-setting";
import { LOADS_CALCULATED } from "@pe/loads/contract/calculated-loads";
import { LOADS_SYSTEMS } from "@pe/loads/contract/imported-report";

export const LOADS = ["sensible", "latent", "heating"] as const;
export const LINES = ["sensible", "latent", "heating", "totalCooling"] as const;
export const LINE_LABEL = {
  sensible: "Sensible",
  latent: "Latent",
  heating: "Heating",
  totalCooling: "Total cooling",
} as const satisfies Record<Line, string>;
export type Line = (typeof LINES)[number];
export type LoadLine = (typeof LOADS)[number];

const amount = z.number().nonnegative();
const capacityValue = z.union([amount, z.literal("none")]);
const perLoad = <S extends z.ZodType>(value: S) =>
  z.strictObject({ sensible: value, latent: value, heating: value });
const perLine = <S extends z.ZodType>(value: S) => perLoad(value).extend({ totalCooling: value });
const amounts = perLine(amount);
const degrees = z.number().nullable();
const conditions = z.strictObject({
  outdoorDb: degrees,
  enteringDb: degrees,
  enteringWb: degrees,
  airflow: z.number().positive().nullable(),
  heatingOutdoorDb: degrees,
});
export const selectionSchema = z.strictObject({
  model: z.string().min(1),
  capacity: perLoad(capacityValue),
  at: conditions,
  against: amounts,
});
const systemId = decisionSubjectSchema;
const role = z.enum(["indoor", "outdoor"]);
export const matchSchema = z.strictObject({
  role,
  systems: z.array(z.strictObject({ id: systemId, label: z.string() })).min(1),
});

const setting = (path: readonly string[], domain: Domain, label: string, fallback?: unknown) =>
  [
    ["setting.sizing", ...path].join("."),
    { path, cell: cell(domain, "route", { label, default: fallback }) },
  ] as const;
export const WRITTEN = {
  sensibleLoad: "Sensible load",
  latentLoad: "Latent load",
  heatingLoad: "Heating load",
  sensibleCapacity: "Sensible capacity",
  latentCapacity: "Latent capacity",
  heatingCapacity: "Heating capacity",
  model: "Model",
} as const;
const settings = Object.fromEntries([
  ...LINES.flatMap((line) =>
    (["low", "high"] as const).map((end) =>
      setting(
        ["limits", line, end],
        { kind: "number", exclusiveMin: 0, unit: "%" },
        `${LINE_LABEL[line]}: ${end === "low" ? "lowest" : "highest"} allowed percentage of load`,
      ),
    ),
  ),
  ...Object.entries(WRITTEN).map(([key, label]) =>
    setting(
      ["parameters", key],
      { kind: "text", shape: z.string().min(1).nullable() },
      `Parameter for ${label.toLowerCase()} (blank writes nowhere)`,
      null,
    ),
  ),
]);
const settingCells: Readonly<Record<string, Cell>> = Object.fromEntries(
  Object.entries(settings).map(([name, { cell }]) => [name, cell]),
);

const text = { kind: "text", shape: z.string().min(1) } as const;
const btuh = { kind: "value", shape: capacityValue } as const;
const degreesF = { kind: "number", unit: "°F" } as const;
const choiceCells = {
  model: cell(text, "subject", { label: "Model" }),
  sensible: cell(btuh, "subject", { label: "Sensible capacity" }),
  latent: cell(btuh, "subject", { label: "Latent capacity" }),
  heating: cell(btuh, "subject", { label: "Heating capacity" }),
  outdoorDb: cell(degreesF, "subject", { label: "Outdoor dry bulb, cooling" }),
  enteringDb: cell(degreesF, "subject", { label: "Entering dry bulb" }),
  enteringWb: cell(degreesF, "subject", { label: "Entering wet bulb" }),
  airflow: cell({ kind: "number", exclusiveMin: 0, unit: "cfm" }, "subject", { label: "Airflow" }),
  heatingOutdoorDb: cell(degreesF, "subject", { label: "Outdoor dry bulb, heating" }),
  sourcePath: cell(text, "subject", { label: "Cut sheet file" }),
  sourcePage: cell({ kind: "number", min: 1 }, "subject", { label: "Cut sheet page" }),
};
export type ChoiceCell = keyof typeof choiceCells;
export const CHOICE_CELLS = Object.keys(choiceCells) as ChoiceCell[];
export const CONDITIONS = [
  "outdoorDb",
  "enteringDb",
  "enteringWb",
  "airflow",
  "heatingOutdoorDb",
] as const satisfies ChoiceCell[];
export const choiceLabel = (name: ChoiceCell) => choiceCells[name].label;

const saw = z.array(sha256Schema);
const recordedBy = {
  recordedBy: z.string(),
  recordedAt: z.string(),
  sha256: sha256Schema,
  why: z.string(),
};
const finding = z.object({
  status: z.string().nullable(),
  title: z.string().nullable(),
  text: z.string(),
  fix: z.enum(["capacity", "source", "match", "settings", "rooms", "review"]).nullable(),
  blocks: z.boolean(),
});
export type Finding = z.output<typeof finding>;
const findings = z.array(finding);
const line = z.object({
  line: z.enum(LINES),
  printed: z.number().nullable(),
  load: amount.nullable(),
  other: z
    .object({ method: z.string(), load: z.number(), percent: z.number().nullable() })
    .nullable(),
  recorded: amount.nullable(),
  capacity: capacityValue.nullable(),
  percent: z.number().nullable(),
  short: z.number().nullable(),
  limit: z.enum(["below", "above", "within"]).nullable(),
  override: z.object({ value: amount, why: z.string(), recordedBy: z.string() }).nullable(),
  overrideSaw: saw,
});
const systemLoads = perLine(amount.nullable());
const servedSettings = z.object({
  limits: perLine(z.object({ low: z.number().nullable(), high: z.number().nullable() })),
  parameters: z.record(
    z.enum(Object.keys(WRITTEN) as (keyof typeof WRITTEN)[]),
    z.string().nullable(),
  ),
});
export const SIZING_CHOICES = "sizing.choices" satisfies ReadingName;
const units = contract("sizing.units", {
  input: z.object({ target: documentKeySchema }),
  data: z.object({
    work: workHandleSchema,
    report: z.object({
      fileName: z.string().nullable(),
      sha256: sha256Schema.nullable(),
      origin: z.enum(["imported", "calculated"]).nullable(),
      mark: z.string().nullable(),
    }),
    findings,
    settings: servedSettings,
    systems: z.array(
      z.object({
        id: systemId,
        label: z.string(),
        loads: systemLoads,
        units: z.array(subjectRefCodeSchema),
        state: z.string().nullable(),
        findings,
      }),
    ),
    units: z.array(
      z.object({
        subject: subjectRefCodeSchema,
        name: z.string(),
        type: z.string(),
        level: z.string().nullable(),
        found: z.boolean(),
        state: z.string().nullable(),
        match: matchSchema.extend({ staged: z.enum(["pea", "human"]).nullable() }).nullable(),
        matchSaw: saw,
        proposed: matchSchema.nullable(),
        rooms: z.array(z.string()),
        lines: z.array(line),
        against: amounts.nullable(),
        calculated: z.object({ label: z.string(), loads: systemLoads }).nullable(),
        reportConditions: z.record(z.string(), z.number()),
        choice: z.object({
          values: z.object({
            model: z.string().nullable(),
            ...perLoad(capacityValue.nullable()).shape,
            ...conditions.shape,
            sourcePath: z.string().nullable(),
            sourcePage: z.number().nullable(),
          }),
          sheet: sha256Schema.nullable(),
          staged: z.partialRecord(z.enum(CHOICE_CELLS), z.enum(["pea", "human"])),
        }),
        refusal: z.string().nullable(),
        recorded: selectionSchema
          .extend({ ...recordedBy, citations: z.array(citationSchema) })
          .nullable(),
        selectionSaw: saw,
        findings,
      }),
    ),
  }),
  uses: [
    "revit.catalog.loaded-families",
    "revit.resolve.family-instances",
    "revit.detail.elements",
  ],
  keyedBy: { units: { kind: "UniqueId" } },
});

const decision = <S extends z.ZodRawShape>(says: string, input: z.ZodObject<S>) =>
  workCommand("sizing", {
    says,
    input,
    needs: "project-document",
    effect: "command",
    catalogEffect: "SessionWrite",
    dirties: [],
    native: [],
    writes: {},
  } as const);
const unit = subjectRefCodeSchema;

export const product = define({
  id: "sizing",
  says: "Choose heating and cooling equipment against the load report: match report systems to units, enter capacity from the cut sheet, compare, and record the choice.",
  homes: {
    settings: homeFile(
      "sizing",
      ["project", "firm"],
      Object.fromEntries(Object.entries(settings).map(([name, { path }]) => [name, path])),
    ),
  },
  cells: {
    ...settingCells,
    match: cell({ kind: "value", shape: matchSchema }, "subject", { label: "Report systems" }),
    ...choiceCells,
  },
  works: { sizing: ["match", ...CHOICE_CELLS] },
  readings: {
    units: {
      handle: units,
      sources: ["settings"],
      load: { slow: "Reading equipment", freshBy: ["document-mark"] },
      says: "sizing.units lists every placed mechanical unit with its report systems, loads, capacity, and what Pe found: the status, what blocks recording, and what changed since the choice was recorded.",
    },
  },
  publishes: {
    [SIZING_CHOICES]: {
      fields: {},
    },
  },
  consumes: [LOADS_SYSTEMS, LOADS_CALCULATED, "rooms.cfm"],
  commands: {
    "sizing.match": {
      title: "Match a unit to the systems it serves",
      finds: [
        "match unit to load",
        "which system does this unit serve",
        "link equipment to load calc",
      ],
      ...decision(
        "Record which load report systems one placed unit serves. An indoor unit usually serves one; match an outdoor unit to all of its systems. systems are ids from sizing.units and replace the whole match. saw is the unit's matchSaw. To unmatch, use decisions.record with a withdrawal for { product: sizing, cell: unit-match, subject: the unit }.",
        z.object({ unit, role, systems: z.array(systemId).min(1), saw }),
      ),
    },
    "sizing.select": {
      title: "Record an equipment choice",
      finds: [
        "pick equipment",
        "choose a unit",
        "select equipment",
        "which model",
        "equipment selection",
        "tonnage",
        "capacity",
      ],
      ...decision(
        "Record the unit's equipment choice as sizing.units shows it: the recorded values with the staged edits over them, compared with today's loads. Refused while refusal is not null. against is the unit's against and saw its selectionSaw; if either has changed, nothing is recorded. With nothing staged this keeps the recorded choice against today's loads.",
        z.object({ unit, against: amounts, why: z.string().default(""), saw }),
      ),
    },
    "sizing.override": {
      title: "Size a unit against a different load",
      finds: [
        "override the load",
        "use a different load",
        "size for",
        "custom load",
        "btu override",
      ],
      ...decision(
        "Size one unit against a different load, in Btu/h, than the report gives. why is required. saw is that line's overrideSaw. To go back to the report, use decisions.record with a withdrawal for { product: sizing, cell: override, ruling: the load, subject: the unit }.",
        z.object({ unit, load: z.enum(LOADS), value: amount, why: z.string().trim().min(1), saw }),
      ),
    },
  },
  routes: {
    sizing: {
      fields: { unit: targetSubject(subjectSchema(512)) },
      subject: {
        field: "unit",
        noun: "unit",
        pane: "units",
        options: (data: z.output<typeof units.data>) =>
          data.units.map(({ subject, name }) => ({ id: subject, label: name })),
      },
      core: "units",
    },
  },
  guide: {
    instructions:
      "To size or choose HVAC equipment, or for Manual S, use /sizing and skill:@product/skills/size-equipment. Never state an equipment capacity without its cut sheet.",
    skills: [],
  },
  preflights: [],
});
export const sizingWork = product.tools.sizing.work;
export type Sizing = z.output<typeof units.data>;
export type SizingUnit = Sizing["units"][number];

export const sizingDecision = (
  cell: "unit-match" | "selection" | "override",
  subject: string,
  ruling?: LoadLine,
) =>
  decisionKey({ product: "sizing", cell, ruling, subject: decisionSubjectSchema.parse(subject) });

const bindings = sheetCells(product);
export function readSettings(tiers: readonly SettingTierRead[]): Sizing["settings"] {
  const at = (...path: string[]) => {
    const binding = bindings[["setting.sizing", ...path].join(".")]!;
    return binding.home.at === "setting"
      ? (settingLayer({ ...binding, home: binding.home }, tiers)?.value ?? null)
      : null;
  };
  return servedSettings.parse({
    limits: Object.fromEntries(
      LINES.map((line) => [
        line,
        { low: at("limits", line, "low"), high: at("limits", line, "high") },
      ]),
    ),
    parameters: Object.fromEntries(Object.keys(WRITTEN).map((key) => [key, at("parameters", key)])),
  });
}
