/**
 * Portable schedule specs: firm library (real JSON fixtures copied locally), `$include` composition,
 * capture with fragment auto-folding, and project reconcile plan. Pure; store holds edited texts.
 */
import awhpText from "./fixtures/specs/AWHP.json?raw";
import batchText from "./fixtures/specs/batch-all-mech.json?raw";
import electricalText from "./fixtures/specs/Electrical.json?raw";
import fanText from "./fixtures/specs/Fan.json?raw";
import grdText from "./fixtures/specs/Grd.json?raw";
import headerText from "./fixtures/specs/Header.json?raw";
import hpText from "./fixtures/specs/HP Efficiency.json?raw";
import performanceText from "./fixtures/specs/Performance.json?raw";
import physicalText from "./fixtures/specs/Physical Characteristics.json?raw";

export interface CombinedPart {
  readonly ParameterName: string;
  readonly Separator: string;
}

export interface FieldSpec {
  readonly ParameterName: string;
  readonly ColumnHeaderOverride?: string;
  readonly ColumnWidth?: number;
  readonly HeaderGroup?: string;
  readonly IsHidden?: boolean;
  readonly FormatOptions?: {
    readonly UnitTypeId?: string;
    readonly SymbolTypeId?: string;
    readonly Accuracy?: number;
  };
  readonly CombinedParameters?: readonly CombinedPart[];
}

export interface IncludeEntry {
  readonly $include: string;
}

export type FieldEntry = FieldSpec | IncludeEntry;

export interface FilterSpec {
  readonly FieldName: string;
  readonly FilterType: "Contains" | "NotContains" | "Equals";
  readonly Value: string;
}

export interface ScheduleSpec {
  readonly Name: string;
  readonly CategoryName: string;
  readonly ViewTemplateName?: string;
  readonly IsItemized?: boolean;
  readonly Fields: readonly FieldEntry[];
  readonly SortGroup?: readonly { readonly FieldName: string }[];
  readonly Filters?: readonly FilterSpec[];
}

export interface ComposedField extends FieldSpec {
  /** The fragment that contributed this field, or null for an inline field. */
  readonly origin: string | null;
}

export interface Composed {
  readonly name: string;
  readonly category: string;
  readonly itemized: boolean;
  readonly template: string | null;
  readonly fields: readonly ComposedField[];
  readonly filters: readonly FilterSpec[];
  readonly sort: readonly string[];
  readonly problems: readonly string[];
}

export type SpecKind = "fragment" | "schedule" | "batch";

export interface LibraryEntry {
  readonly path: string;
  readonly kind: SpecKind;
  readonly source: "sample" | "authored" | "generated";
}

const INCLUDE_ROOT = "@local/CmdScheduleManager/schedules/";
const includeOf = (fragment: string) => `${INCLUDE_ROOT}_fields/${fragment}`;
export const fragmentOf = (include: string) => include.slice(include.lastIndexOf("/") + 1);
export const isInclude = (entry: FieldEntry): entry is IncludeEntry => "$include" in entry;

const STUBS: readonly (readonly [string, string, string, readonly string[]])[] = [
  ["AWHP Perf", "Air to Water Heat Pump Performance Schedule", "AWHP-", ["HP Efficiency"]],
  ["B", "Boiler Schedule", "B-", ["Electrical", "Physical Characteristics"]],
  ["BB", "Baseboard Schedule", "BB-", ["Physical Characteristics"]],
  ["BT", "Buffer Tank Schedule", "BT-", ["Physical Characteristics"]],
  ["DH", "Dehumidifier Schedule", "DH-", ["Electrical", "Physical Characteristics"]],
  ["DS", "Ductless Split Schedule", "DS-", ["Electrical", "HP Efficiency"]],
  ["EHRV", "Energy and Heat Recovery Ventilator Schedule", "ERV-", ["Performance", "Electrical"]],
  ["FR", "Range Hood Fan Schedule", "FR-", ["Performance", "Electrical"]],
  ["FS", "Fan Speed Controller Schedule", "FS-", ["Electrical"]],
  ["HP", "Heat Pump Schedule", "HP-", ["Electrical", "HP Efficiency", "Physical Characteristics"]],
  ["HU", "Humidifier Schedule", "HU-", ["Electrical"]],
  ["IU Hydronic", "Hydronic Indoor Unit Schedule", "IUH-", ["Performance", "Electrical"]],
  ["IU VRF", "VRF Indoor Unit Schedule", "IUV-", ["Performance", "Electrical"]],
  ["MA", "Makeup Air Unit Schedule", "MA-", ["Performance", "Electrical"]],
  ["MUAS", "Makeup Air System Schedule", "MUAS-", ["Performance", "Electrical"]],
  ["P", "Pump Schedule", "P-", ["Electrical", "Physical Characteristics"]],
  ["WAHP", "Water to Air Heat Pump Schedule", "WAHP-", ["Electrical", "Physical Characteristics"]],
  ["WS", "Water Softener Schedule", "WS-", ["Physical Characteristics"]],
  [
    "WWHP",
    "Water to Water Heat Pump Schedule",
    "WWHP-",
    ["Electrical", "Physical Characteristics"],
  ],
];

const stubText = (name: string, prefix: string, fragments: readonly string[]) =>
  JSON.stringify(
    {
      Name: name,
      CategoryName: "Mechanical Equipment",
      ViewTemplateName: "Schedule - PE Standard",
      IsItemized: true,
      Fields: [
        { $include: includeOf("Header") },
        ...fragments.map((f) => ({ $include: includeOf(f) })),
        { ParameterName: "PE_G___NotesInstance", ColumnHeaderOverride: "Notes" },
      ],
      SortGroup: [{ FieldName: "PE_G___TagInstance" }],
      Filters: [{ FieldName: "PE_G___TagInstance", FilterType: "Contains", Value: prefix }],
    },
    null,
    2,
  );

export const BATCH_PATH = "batch/all-mech";
const fragment = (name: string, source: LibraryEntry["source"]): LibraryEntry => ({
  path: `_fields/${name}`,
  kind: "fragment",
  source,
});

export const LIBRARY: readonly LibraryEntry[] = [
  { path: BATCH_PATH, kind: "batch", source: "sample" },
  fragment("Header", "sample"),
  fragment("Performance", "sample"),
  fragment("Electrical", "authored"),
  fragment("HP Efficiency", "authored"),
  fragment("Physical Characteristics", "authored"),
  { path: "MechEquip/AWHP", kind: "schedule", source: "sample" },
  { path: "MechEquip/Fan", kind: "schedule", source: "sample" },
  { path: "AirTerminals/Grd", kind: "schedule", source: "sample" },
  ...STUBS.map(
    ([code]): LibraryEntry => ({
      path: `MechEquip/${code}`,
      kind: "schedule",
      source: "generated",
    }),
  ),
];

export const INITIAL_TEXTS: Readonly<Record<string, string>> = {
  [BATCH_PATH]: batchText,
  "_fields/Header": headerText,
  "_fields/Performance": performanceText,
  "_fields/Electrical": electricalText,
  "_fields/HP Efficiency": hpText,
  "_fields/Physical Characteristics": physicalText,
  "MechEquip/AWHP": awhpText,
  "MechEquip/Fan": fanText,
  "AirTerminals/Grd": grdText,
  ...Object.fromEntries(
    STUBS.map(([code, name, prefix, fragments]) => [
      `MechEquip/${code}`,
      stubText(name, prefix, fragments),
    ]),
  ),
};

export type Texts = Readonly<Record<string, string>>;

const parsed = new Map<string, unknown>();
function parse(text: string | undefined): unknown {
  if (text === undefined) return null;
  if (!parsed.has(text)) {
    try {
      parsed.set(text, JSON.parse(text));
    } catch {
      parsed.set(text, null);
    }
  }
  return parsed.get(text);
}

export const fragmentFields = (texts: Texts, name: string): readonly FieldSpec[] | null => {
  const doc = parse(texts[`_fields/${name}`]) as { Items?: readonly FieldSpec[] } | null;
  return doc?.Items ?? null;
};

export const specOf = (texts: Texts, path: string): ScheduleSpec | null => {
  const doc = parse(texts[path]) as Partial<ScheduleSpec> | null;
  return doc && Array.isArray(doc.Fields) ? (doc as ScheduleSpec) : null;
};

const composeCache = new WeakMap<Texts, Map<string, Composed | null>>();

export function compose(texts: Texts, path: string): Composed | null {
  let cache = composeCache.get(texts);
  if (!cache) composeCache.set(texts, (cache = new Map()));
  if (cache.has(path)) return cache.get(path)!;
  const spec = specOf(texts, path);
  let out: Composed | null = null;
  if (spec) {
    const problems: string[] = [];
    const fields = spec.Fields.flatMap((entry): ComposedField[] => {
      if (!isInclude(entry)) return [{ ...entry, origin: null }];
      const name = fragmentOf(entry.$include);
      const items = fragmentFields(texts, name);
      if (!items) problems.push(`$include "${name}" names no fragment`);
      return (items ?? []).map((item) => ({ ...item, origin: name }));
    });
    out = {
      name: spec.Name,
      category: spec.CategoryName,
      itemized: spec.IsItemized ?? false,
      template: spec.ViewTemplateName ?? null,
      fields,
      filters: spec.Filters ?? [],
      sort: (spec.SortGroup ?? []).map((s) => s.FieldName),
      problems,
    };
  }
  cache.set(path, out);
  return out;
}

export const headerOf = (field: FieldSpec) =>
  (field.ColumnHeaderOverride ?? field.ParameterName).replace(/\s*\r?\n\s*/g, " ").trim();

export const paramsOf = (field: FieldSpec): readonly string[] =>
  field.CombinedParameters?.map((p) => p.ParameterName) ?? [field.ParameterName];

const write = (spec: ScheduleSpec) => JSON.stringify(spec, null, 2);

export function toggleInclude(text: string, name: string): string {
  const spec = parse(text) as ScheduleSpec | null;
  if (!spec) return text;
  const has = spec.Fields.some((f) => isInclude(f) && fragmentOf(f.$include) === name);
  const kept = spec.Fields.filter((f) => !(isInclude(f) && fragmentOf(f.$include) === name));
  if (has) return write({ ...spec, Fields: kept });
  const last = kept.at(-1);
  const tail = last && !isInclude(last) ? [last] : [];
  const head = tail.length ? kept.slice(0, -1) : kept;
  return write({ ...spec, Fields: [...head, { $include: includeOf(name) }, ...tail] });
}

export interface ProjectDef {
  readonly name: string;
  readonly category: string;
  readonly itemized: boolean;
  readonly fields: readonly ComposedField[];
  readonly filters: readonly FilterSpec[];
  readonly sort: readonly string[];
}

const same = (a: FieldSpec, b: FieldSpec) =>
  a.ParameterName === b.ParameterName &&
  headerOf(a) === headerOf(b) &&
  Boolean(a.IsHidden) === Boolean(b.IsHidden) &&
  (a.HeaderGroup ?? "") === (b.HeaderGroup ?? "") &&
  JSON.stringify(a.CombinedParameters ?? null) === JSON.stringify(b.CombinedParameters ?? null);

/** Structure only, never cell values. Runs of fields matching a firm fragment fold into `$include`. */
export function capture(
  texts: Texts,
  def: ProjectDef,
): { text: string; folded: readonly string[] } {
  const fragments = LIBRARY.filter((e) => e.kind === "fragment").map((e) => e.path.slice(8));
  const fields: FieldEntry[] = [];
  const folded: string[] = [];
  for (let i = 0; i < def.fields.length; ) {
    const hit = fragments.find((name) => {
      const items = fragmentFields(texts, name);
      return (
        !!items?.length &&
        items.every((item, k) => def.fields[i + k] && same(item, def.fields[i + k]!))
      );
    });
    if (hit) {
      fields.push({ $include: includeOf(hit) });
      folded.push(hit);
      i += fragmentFields(texts, hit)!.length;
    } else {
      const { origin: _, ...field } = def.fields[i]!;
      fields.push(field);
      i++;
    }
  }
  const spec: ScheduleSpec = {
    Name: def.name,
    CategoryName: def.category,
    ViewTemplateName: "Schedule - PE Standard",
    IsItemized: def.itemized,
    Fields: fields,
    SortGroup: def.sort.map((FieldName) => ({ FieldName })),
    Filters: def.filters,
  };
  return { text: write(spec), folded };
}

export interface PlanDiff {
  readonly kind: "add" | "remove" | "retitle" | "hide" | "show" | "regroup" | "filter";
  readonly field: string;
  readonly says: string;
}

export interface Plan {
  readonly path: string;
  readonly name: string;
  readonly action: "create" | "update" | "match" | "invalid";
  readonly diffs: readonly PlanDiff[];
  readonly missing: readonly string[];
  readonly fields: number;
}

export function planOf(
  texts: Texts,
  path: string,
  def: ProjectDef | undefined,
  hasParam: (name: string) => boolean,
): Plan {
  const spec = compose(texts, path);
  if (!spec || spec.problems.length)
    return {
      path,
      name: spec?.name ?? path,
      action: "invalid",
      diffs: [],
      missing: spec?.problems ?? ["the text is not a schedule spec"],
      fields: 0,
    };
  const missing = [
    ...new Set(spec.fields.flatMap(paramsOf).filter((name) => name !== "Count" && !hasParam(name))),
  ];
  const wanted = spec.fields.filter((f) => paramsOf(f).every((p) => !missing.includes(p)));
  if (!def)
    return { path, name: spec.name, action: "create", diffs: [], missing, fields: wanted.length };
  const diffs: PlanDiff[] = [];
  const has = new Map(def.fields.map((f) => [f.ParameterName, f]));
  for (const f of wanted) {
    const now = has.get(f.ParameterName);
    if (!now) diffs.push({ kind: "add", field: f.ParameterName, says: `add “${headerOf(f)}”` });
    else {
      if (headerOf(now) !== headerOf(f))
        diffs.push({
          kind: "retitle",
          field: f.ParameterName,
          says: `“${headerOf(now)}” → “${headerOf(f)}”`,
        });
      if (Boolean(now.IsHidden) !== Boolean(f.IsHidden))
        diffs.push({
          kind: f.IsHidden ? "hide" : "show",
          field: f.ParameterName,
          says: `${f.IsHidden ? "hide" : "show"} “${headerOf(f)}”`,
        });
      if ((now.HeaderGroup ?? "") !== (f.HeaderGroup ?? ""))
        diffs.push({
          kind: "regroup",
          field: f.ParameterName,
          says: `“${headerOf(f)}” under ${f.HeaderGroup ? `“${f.HeaderGroup}”` : "no group"}`,
        });
    }
  }
  const keep = new Set(wanted.map((f) => f.ParameterName));
  for (const f of def.fields)
    if (!keep.has(f.ParameterName))
      diffs.push({ kind: "remove", field: f.ParameterName, says: `remove “${headerOf(f)}”` });
  if (JSON.stringify(def.filters) !== JSON.stringify(spec.filters))
    diffs.push({
      kind: "filter",
      field: "Filters",
      says: `${spec.filters.length} filters replace ${def.filters.length}`,
    });
  return {
    path,
    name: spec.name,
    action: diffs.length ? "update" : "match",
    diffs,
    missing,
    fields: wanted.length,
  };
}

export function defOf(spec: Composed, missing: readonly string[]): ProjectDef {
  return {
    name: spec.name,
    category: spec.category,
    itemized: spec.itemized,
    fields: spec.fields.filter((f) => paramsOf(f).every((p) => !missing.includes(p))),
    filters: spec.filters,
    sort: spec.sort,
  };
}

const fieldSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    $include: { type: "string" },
    ParameterName: { type: "string" },
    ColumnHeaderOverride: { type: "string" },
    ColumnWidth: { type: "number", minimum: 0, maximum: 1 },
    HeaderGroup: { type: "string" },
    IsHidden: { type: "boolean" },
    FormatOptions: {
      type: "object",
      properties: {
        UnitTypeId: { type: "string" },
        SymbolTypeId: { type: "string" },
        Accuracy: { type: "number" },
      },
    },
    CombinedParameters: {
      type: "array",
      items: {
        type: "object",
        required: ["ParameterName", "Separator"],
        properties: {
          ParameterName: { type: "string" },
          Separator: { type: "string" },
        },
      },
    },
  },
  anyOf: [{ required: ["$include"] }, { required: ["ParameterName"] }],
};

export const SCHEDULE_SPEC_SCHEMA = JSON.stringify({
  type: "object",
  required: ["Name", "CategoryName", "Fields"],
  additionalProperties: false,
  properties: {
    $schema: { type: "string" },
    Name: { type: "string" },
    CategoryName: { type: "string" },
    ViewTemplateName: { type: "string" },
    IsItemized: { type: "boolean" },
    Fields: { type: "array", items: fieldSchema },
    SortGroup: {
      type: "array",
      items: {
        type: "object",
        required: ["FieldName"],
        properties: { FieldName: { type: "string" } },
      },
    },
    Filters: {
      type: "array",
      items: {
        type: "object",
        required: ["FieldName", "FilterType", "Value"],
        properties: {
          FieldName: { type: "string" },
          FilterType: { enum: ["Contains", "NotContains", "Equals"] },
          Value: { type: "string" },
        },
      },
    },
  },
});
