/**
 * Unified Standards domain model: Family Patches, Schedule Batches & Specs, and Shared Capability
 * Fragments (`$include`) under one pure planning engine.
 *
 * Real: firm sample files (`batch-all-mech.json`, `Fan.json`, `AWHP.json`, `Grd.json`, `Header.json`,
 * `Fan-Performance.json`, `migrator-{BASE,Fan,HP}.json`) and live Revit responses when connected.
 * Stand-ins (always explicitly marked): authored fragment files (`Electrical`, `HP Efficiency`,
 * `Physical Characteristics`), generated stubs for the 25 unnamed batch schedules, and seeded
 * fixture family/schedule states when running in Fixture mode.
 */
import batchAllMechRaw from "./fixtures/batch-all-mech.json?raw";
import electricalRaw from "./fixtures/fragment-Electrical.json?raw";
import fanPerfRaw from "./fixtures/fragment-Fan-Performance.json?raw";
import headerRaw from "./fixtures/fragment-Header.json?raw";
import hpEffRaw from "./fixtures/fragment-HP-Efficiency.json?raw";
import physicalRaw from "./fixtures/fragment-Physical-Characteristics.json?raw";
import migratorBaseRaw from "./fixtures/migrator-BASE.json?raw";
import migratorFanRaw from "./fixtures/migrator-Fan.json?raw";
import migratorHpRaw from "./fixtures/migrator-HP.json?raw";
import scheduleAwhpRaw from "./fixtures/schedule-AWHP.json?raw";
import scheduleFanRaw from "./fixtures/schedule-Fan.json?raw";
import scheduleGrdRaw from "./fixtures/schedule-Grd.json?raw";

/* ------------------------------------------------------------------ shared helpers & hashing */

export function fnvHash(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) h = Math.imul(h ^ input.charCodeAt(i), 16777619);
  return h >>> 0;
}

export const shortHash = (input: string): string =>
  (fnvHash(input).toString(16) + "0000000").slice(0, 7);

const pick = <T>(seed: number, items: readonly T[]): T => items[seed % items.length]!;

/* ------------------------------------------------------------------ capability fragments */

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
  readonly FilterType: string;
  readonly Value: string;
}

export interface ScheduleSpec {
  readonly Name: string;
  readonly CategoryName: string;
  readonly ViewTemplateName?: string;
  readonly ColumnHeaderVerticalAlignment?: string;
  readonly IsItemized?: boolean;
  readonly Fields: readonly FieldEntry[];
  readonly SortGroup?: readonly { readonly FieldName: string }[];
  readonly Filters?: readonly FilterSpec[];
}

export interface ComposedField extends FieldSpec {
  readonly origin: string | null;
}

export interface ComposedSchedule {
  readonly name: string;
  readonly category: string;
  readonly itemized: boolean;
  readonly template: string | null;
  readonly fields: readonly ComposedField[];
  readonly filters: readonly FilterSpec[];
  readonly sort: readonly string[];
  readonly includes: readonly string[];
  readonly problems: readonly string[];
}

export interface CapabilityFragmentMeta {
  readonly id: string;
  readonly path: string;
  readonly label: string;
  readonly shortCode: string;
  readonly source: "sample" | "authored";
  readonly includeToken: string;
  readonly parameterPrefixes: readonly string[];
  readonly explicitParameters: readonly string[];
  readonly mappingHints: readonly { readonly to: string; readonly from: readonly string[] }[];
}

export const CAPABILITY_FRAGMENTS: readonly CapabilityFragmentMeta[] = [
  {
    id: "Header",
    path: "_fields/Header",
    label: "Header",
    shortCode: "HDR",
    source: "sample",
    includeToken: "@local/CmdScheduleManager/schedules/_fields/Header",
    parameterPrefixes: ["PE_G___", "PE_M___Serves"],
    explicitParameters: [
      "PE_G___TagInstance",
      "PE_G___Description",
      "PE_G___Manufacturer",
      "PE_G___Model",
      "PE_G___Location",
      "PE_G___Serves",
    ],
    mappingHints: [
      { to: "PE_G___Manufacturer", from: ["Manufacturer", "Mfr"] },
      { to: "PE_G___Model", from: ["Model", "Model Number", "Unit Model"] },
      { to: "PE_G___Description", from: ["Description", "Unit Description"] },
    ],
  },
  {
    id: "Performance",
    path: "_fields/Performance",
    label: "Fan Performance",
    shortCode: "PERF",
    source: "sample",
    includeToken: "@local/CmdScheduleManager/schedules/_fields/Performance",
    parameterPrefixes: ["PE_M_Fan"],
    explicitParameters: [
      "PE_M_Fan_AirFlowDesign",
      "PE_M_Fan_ExternalStaticPressure",
      "PE_M_Fan_Filter",
    ],
    mappingHints: [
      { to: "PE_M_Fan_AirFlowDesign", from: ["Airflow", "Air Flow", "CFM", "Design Airflow"] },
      {
        to: "PE_M_Fan_ExternalStaticPressure",
        from: ["ESP", "External Static Pressure", "Static Pressure"],
      },
    ],
  },
  {
    id: "Electrical",
    path: "_fields/Electrical",
    label: "Electrical",
    shortCode: "ELEC",
    source: "authored",
    includeToken: "@local/CmdScheduleManager/schedules/_fields/Electrical",
    parameterPrefixes: ["PE_E"],
    explicitParameters: [
      "PE_E___Voltage",
      "PE_E___Phase",
      "PE_E___MCA",
      "PE_E___MOCP",
      "PE_E___ApparentPower",
      "PE_E___NumberOfPoles",
    ],
    mappingHints: [
      {
        to: "PE_E___Voltage",
        from: ["Voltage", "Volts", "Electrical Data_Voltage", "Rated Voltage"],
      },
      { to: "PE_E___MCA", from: ["MCA", "Min Circuit Amps", "Minimum Circuit Ampacity"] },
      { to: "PE_E___MOCP", from: ["MOCP", "Max Fuse Size", "Maximum Overcurrent Protection"] },
      { to: "PE_E___Phase", from: ["Phase", "Number of Phases"] },
    ],
  },
  {
    id: "HP Efficiency",
    path: "_fields/HP Efficiency",
    label: "HP Efficiency",
    shortCode: "EFF",
    source: "authored",
    includeToken: "@local/CmdScheduleManager/schedules/_fields/HP Efficiency",
    parameterPrefixes: ["PE_M_Eff_", "PE_M_PerfHeat_", "PE_M_PerfCool_"],
    explicitParameters: [
      "PE_M_HP_HeatingCapacity47",
      "PE_M_HP_COP47",
      "PE_M_HP_CoolingCapacity95",
      "PE_M_HP_EER95",
      "PE_M_Eff_SEER",
      "PE_M_Eff_EER",
      "PE_M_Eff_HSPF",
      "PE_M_Eff_COP47",
      "PE_M_Eff_COP17",
    ],
    mappingHints: [
      {
        to: "PE_M_PerfCool_CapacityRated",
        from: ["Cooling Capacity", "Rated Cooling Capacity", "Total Cooling"],
      },
      { to: "PE_M_PerfHeat_CapacityRated", from: ["Heating Capacity", "Rated Heating Capacity"] },
    ],
  },
  {
    id: "Physical Characteristics",
    path: "_fields/Physical Characteristics",
    label: "Physical Characteristics",
    shortCode: "PHYS",
    source: "authored",
    includeToken: "@local/CmdScheduleManager/schedules/_fields/Physical Characteristics",
    parameterPrefixes: ["PE_G___Length", "PE_G___Width", "PE_G___Height", "PE_G___Weight"],
    explicitParameters: [
      "PE_G___Length",
      "PE_G___Width",
      "PE_G___Height",
      "PE_G___WeightOperating",
    ],
    mappingHints: [
      { to: "PE_G___WeightOperating", from: ["Weight", "Operating Weight", "Net Weight"] },
      { to: "PE_G___Length", from: ["Length", "Unit Length", "Overall Length"] },
      { to: "PE_G___Width", from: ["Width", "Unit Width", "Overall Width"] },
      { to: "PE_G___Height", from: ["Height", "Unit Height", "Overall Height"] },
    ],
  },
];

export const FRAGMENT_BY_ID = new Map(CAPABILITY_FRAGMENTS.map((f) => [f.id, f]));

export const MAPPING_EXPANSION: readonly {
  readonly to: string;
  readonly from: readonly string[];
  readonly fragment: string;
}[] = CAPABILITY_FRAGMENTS.flatMap((frag) =>
  frag.mappingHints.map((m) => ({ ...m, fragment: frag.label })),
);

export const INCLUDE_EXPANSIONS: Readonly<Record<string, readonly string[]>> = {
  "@global/_shared-parameter-names/include-dim-params": [
    "PE_G___Length",
    "PE_G___Width",
    "PE_G___Height",
    "PE_G___WeightOperating",
  ],
  "@global/_shared-parameter-names/exclude-elec-panel-params": [
    "PE_E___PanelName",
    "PE_E___CircuitNumber",
    "PE_E___BreakerSize",
    "PE_E___FeederSize",
  ],
  "@global/_mapping-data/mech-equip-mapping-data": MAPPING_EXPANSION.map(
    (m) => `${m.to} ← ${m.from.join(" | ")}`,
  ),
};

export const isIncludeEntry = (entry: FieldEntry): entry is IncludeEntry => "$include" in entry;
export const fragmentNameOf = (include: string): string =>
  include.slice(include.lastIndexOf("/") + 1);
export const headerOf = (field: FieldSpec): string =>
  (field.ColumnHeaderOverride ?? field.ParameterName).replace(/\s*\r?\n\s*/g, " ").trim();
export const paramsOfField = (field: FieldSpec): readonly string[] =>
  field.CombinedParameters?.map((p) => p.ParameterName) ?? [field.ParameterName];

/* ------------------------------------------------------------------ family patches (migrator) */

export interface LegacyMigratorPatch {
  readonly ExecutionOptions?: { readonly SingleTransaction?: boolean };
  readonly FilterFamilies?: {
    readonly IncludeCategoriesEqualing?: readonly string[];
    readonly IncludeNames?: { readonly Equaling?: readonly string[] };
  };
  readonly FilterApsParams?: {
    readonly IncludeNames?: {
      readonly Equaling?: readonly (string | { readonly $include: string })[];
      readonly StartingWith?: readonly string[];
    };
    readonly ExcludeNames?: {
      readonly Equaling?: readonly (string | { readonly $include: string })[];
    };
  };
  readonly AddAndMapSharedParams?: {
    readonly MappingData?: readonly { readonly $include: string }[];
  };
  readonly SetKnownParams?: {
    readonly Enabled?: boolean;
    readonly GlobalAssignments?: readonly {
      readonly Parameter: string;
      readonly Value: string;
      readonly Kind: "Formula" | "Value";
    }[];
  };
  readonly MakeElectricalConnector?: {
    readonly Enabled?: boolean;
    readonly SourceParameterNames?: Readonly<Record<string, string>>;
  };
}

export interface FamilyPatchDoc {
  readonly select: {
    readonly families: readonly string[];
    readonly categories?: readonly string[];
  };
  readonly patch: {
    readonly sharedParameters: {
      readonly include: readonly string[];
      readonly includePrefixes: readonly string[];
      readonly exclude: readonly string[];
    };
    readonly map: readonly string[];
    readonly set: readonly {
      readonly parameter: string;
      readonly formula?: string;
      readonly value?: string;
    }[];
    readonly connectors: readonly {
      readonly domain: "Electrical";
      readonly system: "PowerBalanced" | "PowerUnBalanced";
      readonly wire: Readonly<Record<string, string>>;
    }[];
    readonly clean: boolean;
    readonly sort: boolean;
  };
  readonly run: { readonly transaction: "perFamily" | "single" };
}

export type PatchId = "HP" | "Fan" | "BASE";

export const LEGACY_PATCH_TEXT: Readonly<Record<PatchId, string>> = {
  HP: migratorHpRaw,
  Fan: migratorFanRaw,
  BASE: migratorBaseRaw,
};

const incToken = (items: readonly (string | { readonly $include: string })[] | undefined) =>
  (items ?? []).map((x) => (typeof x === "string" ? x : `$include:${x.$include}`));

export function modernizeMigrator(
  raw: string,
  fallbackCategories?: readonly string[],
): FamilyPatchDoc {
  const legacy = JSON.parse(raw) as LegacyMigratorPatch;
  const wire =
    legacy.MakeElectricalConnector?.Enabled === false
      ? undefined
      : legacy.MakeElectricalConnector?.SourceParameterNames;
  const setEnabled = legacy.SetKnownParams?.Enabled !== false;
  return {
    select: {
      families: legacy.FilterFamilies?.IncludeNames?.Equaling ?? [],
      ...(fallbackCategories ? { categories: fallbackCategories } : {}),
    },
    patch: {
      sharedParameters: {
        include: incToken(legacy.FilterApsParams?.IncludeNames?.Equaling),
        includePrefixes: legacy.FilterApsParams?.IncludeNames?.StartingWith ?? [],
        exclude: incToken(legacy.FilterApsParams?.ExcludeNames?.Equaling),
      },
      map: (legacy.AddAndMapSharedParams?.MappingData ?? []).map((m) => `$include:${m.$include}`),
      set: setEnabled
        ? (legacy.SetKnownParams?.GlobalAssignments ?? []).map((a) =>
            a.Kind === "Formula"
              ? { parameter: a.Parameter, formula: a.Value }
              : { parameter: a.Parameter, value: a.Value },
          )
        : [],
      connectors: wire
        ? [
            {
              domain: "Electrical",
              system: "PowerBalanced",
              wire: {
                ...(wire.Voltage ? { voltage: wire.Voltage } : {}),
                ...(wire.ApparentPower ? { apparentPower: wire.ApparentPower } : {}),
                ...(wire.NumberOfPoles ? { numberOfPoles: wire.NumberOfPoles } : {}),
                ...(wire.MinimumCircuitAmpacity ? { mca: wire.MinimumCircuitAmpacity } : {}),
              },
            },
          ]
        : [],
      clean: true,
      sort: true,
    },
    run: {
      transaction: legacy.ExecutionOptions?.SingleTransaction ? "single" : "perFamily",
    },
  };
}

export const INITIAL_PATCH_DOCS: Readonly<Record<PatchId, FamilyPatchDoc>> = {
  HP: modernizeMigrator(migratorHpRaw),
  Fan: modernizeMigrator(migratorFanRaw),
  BASE: modernizeMigrator(migratorBaseRaw, ["Mechanical Equipment"]),
};

export function parsePatchDoc(text: string): FamilyPatchDoc | null {
  try {
    const p = JSON.parse(text) as FamilyPatchDoc;
    return p &&
      typeof p === "object" &&
      p.select &&
      Array.isArray(p.select.families) &&
      p.patch &&
      p.patch.sharedParameters &&
      Array.isArray(p.patch.map) &&
      Array.isArray(p.patch.set) &&
      Array.isArray(p.patch.connectors)
      ? p
      : null;
  } catch {
    return null;
  }
}

/**
 * Lower an editable Standards family patch (or targeted Loom `?adopt=<param>`) into the exact
 * C# `FamilyPatch` contract accepted by native `families.plan` (`Pe.Shared.RevitData.Families.FamilyPatch`).
 */
export function lowerToNativeFamilyPatch(
  patch: FamilyPatchDoc,
  familyNames: readonly string[],
  adoptParam?: string | null,
): string {
  const parameters: Record<string, Record<string, unknown>> = {};
  if (adoptParam) {
    parameters[adoptParam] = {
      dataType: "Text",
      isInstance: adoptParam.includes("Instance"),
    };
  } else {
    for (const s of patch.patch.set) {
      if (s.value !== undefined) {
        parameters[s.parameter] = {
          dataType: "Text",
          isInstance: s.parameter.includes("Instance"),
          value: s.value,
        };
      }
    }
  }
  const nativePatch = {
    select: {
      names: [...familyNames],
    },
    patch: Object.keys(parameters).length > 0 ? { parameters } : {},
    run: {
      clean: patch.patch.clean,
      sort: patch.patch.sort,
    },
  };
  return JSON.stringify(nativePatch, null, 2);
}

/* ------------------------------------------------------------------ fixture fleet & family planning */

export interface FleetFamily {
  readonly name: string;
  readonly category: string;
  readonly patch: PatchId | "Live";
  readonly placed: number;
  readonly typeCount: number;
  readonly types: readonly string[];
  readonly paramCount: number;
  readonly legacy: Readonly<Record<string, string>>;
  readonly existingParams: ReadonlySet<string>;
  readonly hasElectricalConnector: boolean;
  readonly diskDrift: {
    readonly param: string;
    readonly type: string;
    readonly disk: string;
  } | null;
  readonly held: string | null;
  readonly liveFamilyId?: number;
}

const HELD_FAMILIES: Readonly<Record<string, string>> = {
  "Mitsubishi_MXZ-C H2i": "open for editing in another Revit session",
  "Wolf Remote Blowers": "family is in-place; Family Foundry edits loadable families only",
};

const NO_VOLTAGE_FAMILIES = new Set([
  "CellarCool - Magnum Fully Ducted Split Series - Condenser",
  "Thunderbird Dryer Vent",
]);

const DRIFTED_FAMILIES = new Set([
  "Fantech - prioAir 10 EC Inline Fan BETA",
  "Mitsubishi_SVZ-KP",
  "Mitsubishi_PEAD_A",
]);

function makeFixtureFamily(name: string, patch: "HP" | "Fan"): FleetFamily {
  const h = fnvHash(name);
  const typeCount = 1 + (h % 4);
  const fan = patch === "Fan";
  const legacy: Record<string, string> = {};
  const existing = new Set<string>(["PE_G___TagInstance", "PE_G___Description"]);
  for (const m of MAPPING_EXPANSION) {
    const seed = fnvHash(name + m.to);
    if (fan && /PerfCool|PerfHeat/.test(m.to)) continue;
    if (m.to === "PE_E___Voltage" && NO_VOLTAGE_FAMILIES.has(name)) continue;
    if (seed % 5 !== 0) {
      legacy[m.to] = pick(seed >> 4, m.from);
      if (seed % 3 === 0) existing.add(m.to);
    }
  }
  const types = Array.from({ length: typeCount }, (_, i) =>
    typeCount === 1 ? "Standard" : `${fan ? "Size" : "Model"} ${String.fromCharCode(65 + i)}`,
  );
  const mca = fan ? (1 + (h % 30) / 10).toFixed(1) : String(9 + (h % 28));
  return {
    name,
    category: "Mechanical Equipment",
    patch,
    placed: h % 7 === 0 ? 0 : 1 + (h % 23),
    typeCount,
    types,
    paramCount: 38 + (h % 61),
    legacy,
    existingParams: existing,
    hasElectricalConnector: h % 6 === 0,
    diskDrift: DRIFTED_FAMILIES.has(name)
      ? { param: "PE_E___MCA", type: types[0]!, disk: `${parseFloat(mca) + 2} A` }
      : null,
    held: HELD_FAMILIES[name] ?? null,
  };
}

export const FIXTURE_FLEET: readonly FleetFamily[] = [
  ...INITIAL_PATCH_DOCS.HP.select.families.map((n) => makeFixtureFamily(n, "HP")),
  ...INITIAL_PATCH_DOCS.Fan.select.families.map((n) => makeFixtureFamily(n, "Fan")),
];

export const FIXTURE_FLEET_BY_NAME = new Map(FIXTURE_FLEET.map((f) => [f.name, f]));

export const FAMILY_STEPS = [
  { id: "share", label: "Share", says: "add firm shared parameters" },
  { id: "map", label: "Map", says: "move legacy values onto firm parameters" },
  { id: "set", label: "Set", says: "formulas and fixed values" },
  { id: "wire", label: "Wire", says: "electrical connector" },
  { id: "clean", label: "Clean", says: "purge what nothing uses" },
  { id: "sort", label: "Sort", says: "order parameters" },
] as const;

export type FamilyStepId = (typeof FAMILY_STEPS)[number]["id"];

export interface StepPlan {
  readonly cell: string;
  readonly lines: readonly string[];
  readonly refusal: string | null;
  readonly changes: number;
}

export interface FamilyPlan {
  readonly family: FleetFamily;
  readonly steps: Readonly<Record<FamilyStepId, StepPlan>>;
  readonly refusal: string | null;
  readonly changes: number;
  readonly basis: string;
  readonly livePlanHash?: string | null;
  readonly liveRunEffects?: readonly string[];
  readonly liveWarnings?: readonly string[];
}

export interface FamilyReceipt {
  readonly family: string;
  readonly outcome: "converged" | "residue" | "refused" | "drifted";
  readonly text: string;
  readonly residue: readonly string[];
}

const quietStep = (cell = "·"): StepPlan => ({ cell, lines: [], refusal: null, changes: 0 });

export function planFamily(
  f: FleetFamily,
  patch: FamilyPatchDoc,
  adoptParam?: string | null,
): FamilyPlan {
  const h = fnvHash(f.name);
  const basis = shortHash(`${f.name}:${f.paramCount}:${f.typeCount}`);
  if (f.held) {
    const heldStep: StepPlan = { cell: "held", lines: [], refusal: f.held, changes: 0 };
    return {
      family: f,
      steps: {
        share: heldStep,
        map: heldStep,
        set: heldStep,
        wire: heldStep,
        clean: heldStep,
        sort: heldStep,
      },
      refusal: f.held,
      changes: 0,
      basis,
    };
  }

  const prefixes = patch.patch.sharedParameters.includePrefixes;
  const already = f.existingParams.size;
  const adds = adoptParam
    ? f.existingParams.has(adoptParam)
      ? 0
      : 1
    : Math.max(
        0,
        prefixes.length * 4 + patch.patch.sharedParameters.include.length + (h % 9) - already,
      );

  const share: StepPlan = adds
    ? {
        cell: `+${adds}`,
        changes: adds,
        refusal: null,
        lines: adoptParam
          ? [`add missing shared parameter ${adoptParam} from Loom void-cell handoff`]
          : [
              `add ${adds} firm shared parameters (${prefixes.join(", ") || "explicit includes"})`,
              `${already} already present in loaded family`,
            ],
      }
    : quietStep();

  const mapped = patch.patch.map.length && !adoptParam ? Object.entries(f.legacy) : [];
  const map: StepPlan = mapped.length
    ? {
        cell: `${mapped.length}→`,
        changes: mapped.length * f.typeCount,
        refusal: null,
        lines: mapped.map(
          ([to, from]) =>
            `${from} → ${to} across ${f.typeCount} ${f.typeCount === 1 ? "type" : "types"}`,
        ),
      }
    : quietStep();

  const formulas = adoptParam ? [] : patch.patch.set.filter((s) => s.formula);
  const fixed = adoptParam ? [] : patch.patch.set.filter((s) => s.value !== undefined);
  const needsVoltage = formulas.some((s) => s.formula!.includes("PE_E___Voltage"));
  const noVoltage = !f.legacy.PE_E___Voltage && !f.existingParams.has("PE_E___Voltage");

  const set: StepPlan =
    needsVoltage && noVoltage
      ? {
          cell: "refused",
          changes: 0,
          refusal: `PE_E___Voltage is blank on ${f.typeCount} of ${f.typeCount} types; formulas would evaluate to 0`,
          lines: [],
        }
      : formulas.length + fixed.length > 0
        ? {
            cell: [formulas.length && `ƒ${formulas.length}`, fixed.length && `=${fixed.length}`]
              .filter(Boolean)
              .join(" "),
            changes: formulas.length + fixed.length,
            refusal: null,
            lines: patch.patch.set.map((s) =>
              s.formula ? `${s.parameter} = ${s.formula}` : `${s.parameter} ← ${s.value}`,
            ),
          }
        : quietStep();

  const wantsConnector = !adoptParam && patch.patch.connectors.length > 0;
  const wire: StepPlan = !wantsConnector
    ? quietStep()
    : set.refusal
      ? {
          cell: "refused",
          changes: 0,
          refusal: "source parameters refused at Set (blank voltage)",
          lines: [],
        }
      : f.hasElectricalConnector
        ? {
            cell: "rewire",
            changes: Object.keys(patch.patch.connectors[0]!.wire).length,
            refusal: null,
            lines: Object.entries(patch.patch.connectors[0]!.wire).map(
              ([k, v]) => `${k} ← ${v} (replaces fixed connector value)`,
            ),
          }
        : {
            cell: "new",
            changes: Object.keys(patch.patch.connectors[0]!.wire).length + 1,
            refusal: null,
            lines: [
              "create Electrical PowerBalanced connector on origin face",
              ...Object.entries(patch.patch.connectors[0]!.wire).map(([k, v]) => `${k} ← ${v}`),
            ],
          };

  const purge = !adoptParam && patch.patch.clean ? mapped.length + (h % 9) : 0;
  const clean: StepPlan = purge
    ? {
        cell: `−${purge}`,
        changes: purge,
        refusal: null,
        lines: [
          `remove ${mapped.length} emptied legacy parameters`,
          `purge ${h % 9} unused nested families and materials`,
        ],
      }
    : quietStep();

  const sort: StepPlan =
    !adoptParam && patch.patch.sort
      ? {
          cell: "sort",
          changes: 1,
          refusal: null,
          lines: [`order ${Math.max(1, f.paramCount + adds - purge)} parameters by firm group`],
        }
      : quietStep();

  const steps: Record<FamilyStepId, StepPlan> = { share, map, set, wire, clean, sort };
  return {
    family: f,
    steps,
    refusal: set.refusal,
    changes: Object.values(steps).reduce((sum, s) => sum + s.changes, 0),
    basis,
  };
}

export function fixtureReceiptOf(plan: FamilyPlan): FamilyReceipt {
  const f = plan.family;
  if (f.held) return { family: f.name, outcome: "refused", text: f.held, residue: [] };
  if (f.diskDrift) {
    return {
      family: f.name,
      outcome: "drifted",
      text: `loaded copy differs from .rfa on disk (basis ${plan.basis}); skipped`,
      residue: [],
    };
  }
  if (plan.refusal) {
    return {
      family: f.name,
      outcome: "residue",
      text: `${plan.changes} changes written; 2 steps held as residue`,
      residue: [plan.steps.set.refusal, plan.steps.wire.refusal].filter((x): x is string =>
        Boolean(x),
      ),
    };
  }
  return {
    family: f.name,
    outcome: "converged",
    text: `${plan.changes} changes written; second plan is empty`,
    residue: [],
  };
}

/* ------------------------------------------------------------------ schedule batch & specs */

const INCLUDE_ROOT = "@local/CmdScheduleManager/schedules/_fields/";

/** The 25 remaining members named in `batch-all-mech.json` besides `AWHP` and `Fan`. */
const SCHEDULE_STUBS: readonly (readonly [string, string, string, readonly string[]])[] = [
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
  ["IU Hydronic Perf", "Hydronic Indoor Unit Performance Schedule", "IUH-", ["Performance"]],
  ["IU Hydronic", "Hydronic Indoor Unit Schedule", "IUH-", ["Electrical"]],
  ["IU VRF Perf", "VRF Indoor Unit Performance Schedule", "IUV-", ["Performance"]],
  ["IU VRF", "VRF Indoor Unit Schedule", "IUV-", ["Electrical"]],
  ["MA", "Makeup Air Unit Schedule", "MA-", ["Performance", "Electrical"]],
  ["MUAS", "Makeup Air System Schedule", "MUAS-", ["Performance", "Electrical"]],
  ["P", "Pump Schedule", "P-", ["Electrical", "Physical Characteristics"]],
  ["SH", "Storage Heater Schedule", "SH-", ["Electrical", "Physical Characteristics"]],
  ["UH", "Unit Heater Schedule", "UH-", ["Electrical", "Physical Characteristics"]],
  ["WAHP Perf", "Water to Air Heat Pump Performance Schedule", "WAHP-", ["HP Efficiency"]],
  ["WAHP", "Water to Air Heat Pump Schedule", "WAHP-", ["Electrical", "Physical Characteristics"]],
  ["WS", "Water Softener Schedule", "WS-", ["Physical Characteristics"]],
  ["WWHP Perf", "Water to Water Heat Pump Performance Schedule", "WWHP-", ["HP Efficiency"]],
  [
    "WWHP",
    "Water to Water Heat Pump Schedule",
    "WWHP-",
    ["Electrical", "Physical Characteristics"],
  ],
];

const buildStubScheduleText = (name: string, prefix: string, fragments: readonly string[]) =>
  JSON.stringify(
    {
      Name: name,
      CategoryName: "Mechanical Equipment",
      ViewTemplateName: "Schedule - PE Standard",
      IsItemized: true,
      Fields: [
        { $include: `${INCLUDE_ROOT}Header` },
        ...fragments.map((f) => ({ $include: `${INCLUDE_ROOT}${f}` })),
        { ParameterName: "PE_G___NotesInstance", ColumnHeaderOverride: "Notes" },
      ],
      SortGroup: [{ FieldName: "PE_G___TagInstance" }],
      Filters: [{ FieldName: "PE_G___TagInstance", FilterType: "Contains", Value: prefix }],
    },
    null,
    2,
  );

export type StandardKind = "patch" | "batch" | "schedule" | "fragment";

export interface LibraryItem {
  readonly id: string;
  readonly kind: StandardKind;
  readonly title: string;
  readonly subtitle?: string;
  readonly source: "sample" | "authored" | "generated" | "captured";
}

export const BATCH_ID = "batch/all-mech";

export const INITIAL_LIBRARY: readonly LibraryItem[] = [
  // Family Patches
  {
    id: "patch/HP",
    kind: "patch",
    title: "HP · 42",
    subtitle: "Heat pumps (Mitsubishi, CellarCool)",
    source: "sample",
  },
  {
    id: "patch/Fan",
    kind: "patch",
    title: "Fan · 12",
    subtitle: "Exhaust & inline fans",
    source: "sample",
  },
  {
    id: "patch/BASE",
    kind: "patch",
    title: "BASE · All Mech",
    subtitle: "Mechanical equipment baseline",
    source: "sample",
  },
  // Schedule Batches & Specs
  {
    id: BATCH_ID,
    kind: "batch",
    title: "all-mech · 27 schedules",
    subtitle: "batch-all-mech.json",
    source: "sample",
  },
  {
    id: "MechEquip/Fan",
    kind: "schedule",
    title: "Fan.json",
    subtitle: "Fan Schedule",
    source: "sample",
  },
  {
    id: "MechEquip/AWHP",
    kind: "schedule",
    title: "AWHP.json",
    subtitle: "Air to Water Heat Pump Schedule",
    source: "sample",
  },
  {
    id: "AirTerminals/Grd",
    kind: "schedule",
    title: "Grd.json",
    subtitle: "Grilles, Registers, and Diffusers",
    source: "sample",
  },
  ...SCHEDULE_STUBS.map(
    ([code, name]): LibraryItem => ({
      id: `MechEquip/${code}`,
      kind: "schedule",
      title: `${code}.json`,
      subtitle: name,
      source: "generated",
    }),
  ),
  // Shared Capability Fragments ($include)
  ...CAPABILITY_FRAGMENTS.map(
    (frag): LibraryItem => ({
      id: frag.path,
      kind: "fragment",
      title: frag.label,
      subtitle: frag.shortCode,
      source: frag.source,
    }),
  ),
];

export const INITIAL_TEXTS: Readonly<Record<string, string>> = {
  "patch/HP": JSON.stringify(INITIAL_PATCH_DOCS.HP, null, 2),
  "patch/Fan": JSON.stringify(INITIAL_PATCH_DOCS.Fan, null, 2),
  "patch/BASE": JSON.stringify(INITIAL_PATCH_DOCS.BASE, null, 2),
  [BATCH_ID]: batchAllMechRaw,
  "MechEquip/Fan": scheduleFanRaw,
  "MechEquip/AWHP": scheduleAwhpRaw,
  "AirTerminals/Grd": scheduleGrdRaw,
  "_fields/Header": headerRaw,
  "_fields/Performance": fanPerfRaw,
  "_fields/Electrical": electricalRaw,
  "_fields/HP Efficiency": hpEffRaw,
  "_fields/Physical Characteristics": physicalRaw,
  ...Object.fromEntries(
    SCHEDULE_STUBS.map(([code, name, prefix, frags]) => [
      `MechEquip/${code}`,
      buildStubScheduleText(name, prefix, frags),
    ]),
  ),
};

export type StandardsTexts = Readonly<Record<string, string>>;

function tryParseJson(text: string | undefined): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function fragmentFieldsOf(
  texts: StandardsTexts,
  fragmentId: string,
): readonly FieldSpec[] | null {
  const doc = tryParseJson(texts[`_fields/${fragmentId}`]) as {
    Items?: readonly FieldSpec[];
  } | null;
  return Array.isArray(doc?.Items) ? doc.Items : null;
}

export function scheduleSpecOf(texts: StandardsTexts, id: string): ScheduleSpec | null {
  const doc = tryParseJson(texts[id]) as Partial<ScheduleSpec> | null;
  return doc && typeof doc.Name === "string" && Array.isArray(doc.Fields)
    ? (doc as ScheduleSpec)
    : null;
}

export function batchScheduleIds(texts: StandardsTexts, id = BATCH_ID): readonly string[] {
  const doc = tryParseJson(texts[id]) as { ScheduleFiles?: readonly string[] } | null;
  return (doc?.ScheduleFiles ?? []).map((f) => f.replaceAll("\\", "/").replace(/\.json$/i, ""));
}

export function composeSchedule(texts: StandardsTexts, id: string): ComposedSchedule | null {
  const spec = scheduleSpecOf(texts, id);
  if (!spec) return null;
  const problems: string[] = [];
  const includes: string[] = [];
  const fields: ComposedField[] = [];
  for (const entry of spec.Fields) {
    if (!isIncludeEntry(entry)) {
      fields.push({ ...entry, origin: null });
      continue;
    }
    const name = fragmentNameOf(entry.$include);
    if (!includes.includes(name)) includes.push(name);
    const items = fragmentFieldsOf(texts, name);
    if (!items) {
      problems.push(`$include "${name}" names no fragment`);
    } else {
      for (const item of items) fields.push({ ...item, origin: name });
    }
  }
  return {
    name: spec.Name,
    category: spec.CategoryName,
    itemized: spec.IsItemized ?? false,
    template: spec.ViewTemplateName ?? null,
    fields,
    filters: spec.Filters ?? [],
    sort: (spec.SortGroup ?? []).map((s) => s.FieldName),
    includes,
    problems,
  };
}

/** Schedules that `$include` a given capability fragment. */
export function schedulesUsingFragment(
  texts: StandardsTexts,
  library: readonly LibraryItem[],
  fragmentId: string,
): readonly string[] {
  return library
    .filter(
      (item) =>
        item.kind === "schedule" &&
        scheduleSpecOf(texts, item.id)?.Fields.some(
          (f) => isIncludeEntry(f) && fragmentNameOf(f.$include) === fragmentId,
        ),
    )
    .map((item) => item.id);
}

/** Family patches that produce or require parameters owned by a given capability fragment. */
export function patchesUsingFragment(
  texts: StandardsTexts,
  library: readonly LibraryItem[],
  fragmentId: string,
): readonly string[] {
  const meta = FRAGMENT_BY_ID.get(fragmentId);
  if (!meta) return [];
  const fragFields = fragmentFieldsOf(texts, fragmentId) ?? [];
  const fragParams = new Set([...meta.explicitParameters, ...fragFields.flatMap(paramsOfField)]);
  return library
    .filter((item) => item.kind === "patch")
    .filter((item) => {
      const p = parsePatchDoc(texts[item.id] ?? "");
      if (!p) return false;
      const prefixes = p.patch.sharedParameters.includePrefixes;
      const includes = p.patch.sharedParameters.include;
      const sets = p.patch.set.map((s) => s.parameter);
      const wires = p.patch.connectors.flatMap((c) => Object.values(c.wire));
      const allExplicit = [...includes, ...sets, ...wires];
      if (
        allExplicit.some(
          (name) =>
            fragParams.has(name) ||
            (fragmentId === "Physical Characteristics" && name.includes("include-dim-params")),
        )
      ) {
        return true;
      }
      return prefixes.some((pref) =>
        meta.parameterPrefixes.some((mp) => pref.startsWith(mp) || mp.startsWith(pref)),
      );
    })
    .map((item) => item.id);
}

/* ------------------------------------------------------------------ schedule project state & 6-step timetable */

export const SCHEDULE_STEPS = [
  { id: "template", label: "Template", says: "view template & itemize mode" },
  { id: "fields", label: "Fields", says: "scheduled & hidden parameters" },
  { id: "headers", label: "Headers", says: "column overrides & header groups" },
  { id: "filters", label: "Filters", says: "schedule filter rules" },
  { id: "sort", label: "Sort", says: "sort & group order" },
  { id: "place", label: "Place", says: "sheet placement status" },
] as const;

export type ScheduleStepId = (typeof SCHEDULE_STEPS)[number]["id"];

export interface ObservedSchedule {
  readonly scheduleId?: number;
  readonly name: string;
  readonly categoryName: string | null;
  readonly viewTemplateName: string | null;
  readonly isItemized: boolean;
  readonly fields: readonly {
    readonly parameterName: string;
    readonly columnHeading: string;
    readonly headerGroup?: string | null;
    readonly isHidden: boolean;
  }[];
  readonly filters: readonly FilterSpec[];
  readonly sort: readonly string[];
  readonly sheetNumbers: readonly string[];
  readonly visibleRowCount: number;
}

export interface SchedulePlan {
  readonly id: string;
  readonly name: string;
  readonly category: string;
  readonly verdict: "matches" | "update" | "create" | "blocked" | "invalid";
  readonly changeCount: number;
  readonly missingParams: readonly string[];
  readonly includes: readonly string[];
  readonly steps: Readonly<Record<ScheduleStepId, StepPlan>>;
  readonly observed: ObservedSchedule | null;
  readonly fieldCount: number;
}

/** Fixture project parameters (intentionally omitting 2 HP Efficiency params to demonstrate `blocked`). */
export const FIXTURE_MISSING_PARAMS = new Set([
  "PE_M_HP_HeatingCapacity47",
  "PE_M_HP_CoolingCapacity95",
]);

/** Build a realistic Fixture project schedule map (mix of matches, drifted updates, missing-in-project creates). */
export function buildFixtureObservedSchedules(
  texts: StandardsTexts,
): ReadonlyMap<string, ObservedSchedule> {
  const map = new Map<string, ObservedSchedule>();
  const existsInFixture = new Set([
    "MechEquip/Fan",
    "MechEquip/AWHP",
    "AirTerminals/Grd",
    "MechEquip/HP",
    "MechEquip/EHRV",
    "MechEquip/B",
    "MechEquip/P",
    "MechEquip/UH",
    "MechEquip/WAHP",
    "MechEquip/MA",
    "MechEquip/IU Hydronic",
    "MechEquip/IU VRF",
    "MechEquip/DS",
    "MechEquip/DH",
  ]);
  const sheets: Readonly<Record<string, readonly string[]>> = {
    "MechEquip/Fan": ["M6.01"],
    "MechEquip/AWHP": ["M6.02"],
    "AirTerminals/Grd": ["M6.03"],
    "MechEquip/HP": ["M6.02"],
    "MechEquip/EHRV": ["M6.01"],
    "MechEquip/B": ["M6.04"],
    "MechEquip/P": ["M6.04"],
    "MechEquip/UH": ["M6.01"],
    "MechEquip/WAHP": ["M6.02"],
    "MechEquip/MA": [],
    "MechEquip/IU Hydronic": ["M6.02"],
    "MechEquip/IU VRF": [],
    "MechEquip/DS": ["M6.02"],
    "MechEquip/DH": [],
  };

  for (const id of existsInFixture) {
    const composed = composeSchedule(texts, id);
    if (!composed) continue;
    const h = fnvHash(id);
    // Deliberately introduce realistic project drift on Fan, AWHP, and EHRV so diffs shine.
    const fields = composed.fields
      .filter((f) => paramsOfField(f).every((p) => !FIXTURE_MISSING_PARAMS.has(p)))
      .filter((_f, idx) => !(id === "MechEquip/Fan" && idx === composed.fields.length - 1))
      .map((f) => ({
        parameterName: f.ParameterName,
        columnHeading:
          id === "MechEquip/Fan" && f.ParameterName === "PE_E___Voltage"
            ? "Voltage (V)"
            : id === "MechEquip/EHRV" && f.ParameterName === "PE_M_Fan_AirFlowDesign"
              ? "Airflow"
              : headerOf(f),
        headerGroup: f.HeaderGroup ?? null,
        isHidden: Boolean(f.IsHidden),
      }));

    const filters = id === "MechEquip/AWHP" ? composed.filters.slice(0, 0) : composed.filters;

    map.set(normalizeScheduleName(composed.name), {
      name: composed.name,
      categoryName: composed.category,
      viewTemplateName: id === "MechEquip/EHRV" ? "Mechanical Working Schedule" : composed.template,
      isItemized: composed.itemized,
      fields,
      filters,
      sort: composed.sort,
      sheetNumbers: sheets[id] ?? [],
      visibleRowCount: 4 + (h % 19),
    });
  }
  return map;
}

export const normalizeScheduleName = (name: string): string =>
  name.trim().toLowerCase().replace(/\s+/g, " ");

export function planSchedule(
  texts: StandardsTexts,
  specId: string,
  observedByName: ReadonlyMap<string, ObservedSchedule>,
  missingParamCheck: (param: string) => boolean,
): SchedulePlan {
  const composed = composeSchedule(texts, specId);
  if (!composed || composed.problems.length > 0) {
    const bad: StepPlan = {
      cell: "err",
      lines: composed?.problems ?? ["invalid schedule JSON"],
      refusal: composed?.problems[0] ?? "invalid schedule JSON",
      changes: 0,
    };
    return {
      id: specId,
      name: composed?.name ?? specId,
      category: composed?.category ?? "—",
      verdict: "invalid",
      changeCount: 0,
      missingParams: [],
      includes: composed?.includes ?? [],
      steps: {
        template: bad,
        fields: bad,
        headers: bad,
        filters: bad,
        sort: bad,
        place: bad,
      },
      observed: null,
      fieldCount: 0,
    };
  }

  const missingParams = [
    ...new Set(
      composed.fields.flatMap(paramsOfField).filter((p) => p !== "Count" && missingParamCheck(p)),
    ),
  ];

  const observed = observedByName.get(normalizeScheduleName(composed.name)) ?? null;

  if (!observed) {
    const template: StepPlan = {
      cell: "set",
      changes: 1,
      refusal: null,
      lines: [
        `assign template “${composed.template ?? "none"}”`,
        composed.itemized ? "itemize every instance" : "group by sort key",
      ],
    };
    const fieldsStep: StepPlan = missingParams.length
      ? {
          cell: `blocked`,
          changes: composed.fields.length - missingParams.length,
          refusal: `missing ${missingParams.length} parameter${missingParams.length === 1 ? "" : "s"} in project: ${missingParams.join(", ")}`,
          lines: [
            `would create ${composed.fields.length} columns (${composed.includes.join(", ") || "inline"})`,
          ],
        }
      : {
          cell: `+${composed.fields.length}`,
          changes: composed.fields.length,
          refusal: null,
          lines: composed.fields.map(
            (f) =>
              `+ ${headerOf(f)} (${f.ParameterName}${f.origin ? ` · $include:${f.origin}` : ""})`,
          ),
        };
    const headers: StepPlan = {
      cell: "new",
      changes: 1,
      refusal: null,
      lines: [`apply column headers and groups for ${composed.fields.length} fields`],
    };
    const filters: StepPlan = composed.filters.length
      ? {
          cell: `+${composed.filters.length}`,
          changes: composed.filters.length,
          refusal: null,
          lines: composed.filters.map((f) => `${f.FieldName} ${f.FilterType} “${f.Value}”`),
        }
      : quietStep();
    const sort: StepPlan = composed.sort.length
      ? {
          cell: "sort",
          changes: composed.sort.length,
          refusal: null,
          lines: composed.sort.map((s) => `sort by ${s}`),
        }
      : quietStep();
    const place: StepPlan = {
      cell: "new",
      changes: 0,
      refusal: null,
      lines: ["not yet placed on a sheet (create schedule first)"],
    };

    const steps = { template, fields: fieldsStep, headers, filters, sort, place };
    return {
      id: specId,
      name: composed.name,
      category: composed.category,
      verdict: missingParams.length > 0 ? "blocked" : "create",
      changeCount: Object.values(steps).reduce((sum, s) => sum + s.changes, 0),
      missingParams,
      includes: composed.includes,
      steps,
      observed: null,
      fieldCount: composed.fields.length,
    };
  }

  // Reconcile existing schedule against spec
  const templateDiff = composed.template && observed.viewTemplateName !== composed.template;
  const template: StepPlan = templateDiff
    ? {
        cell: "set",
        changes: 1,
        refusal: null,
        lines: [`template “${observed.viewTemplateName ?? "none"}” → “${composed.template}”`],
      }
    : quietStep("ok");

  const observedByParam = new Map(observed.fields.map((f) => [f.parameterName.toLowerCase(), f]));
  const specParams = new Set(composed.fields.map((f) => f.ParameterName.toLowerCase()));

  const added: string[] = [];
  const retitled: string[] = [];
  for (const f of composed.fields) {
    if (paramsOfField(f).some((p) => missingParams.includes(p))) continue;
    const hit = observedByParam.get(f.ParameterName.toLowerCase());
    if (!hit) {
      added.push(`+ ${headerOf(f)} (${f.ParameterName})`);
    } else if (
      hit.columnHeading.replace(/\s+/g, " ").trim().toLowerCase() !==
      headerOf(f).replace(/\s+/g, " ").trim().toLowerCase()
    ) {
      retitled.push(`“${hit.columnHeading}” → “${headerOf(f)}” (${f.ParameterName})`);
    }
  }
  const removed = observed.fields
    .filter((f) => !specParams.has(f.parameterName.toLowerCase()))
    .map((f) => `− ${f.columnHeading} (${f.parameterName})`);

  const fieldDiffCount = added.length + removed.length;
  const fieldsStep: StepPlan = missingParams.length
    ? {
        cell: "blocked",
        changes: fieldDiffCount,
        refusal: `missing ${missingParams.join(", ")} in project`,
        lines: [...added, ...removed],
      }
    : fieldDiffCount > 0
      ? {
          cell: [added.length && `+${added.length}`, removed.length && `−${removed.length}`]
            .filter(Boolean)
            .join(" "),
          changes: fieldDiffCount,
          refusal: null,
          lines: [...added, ...removed],
        }
      : quietStep("ok");

  const headers: StepPlan = retitled.length
    ? {
        cell: `hdr ${retitled.length}`,
        changes: retitled.length,
        refusal: null,
        lines: retitled,
      }
    : quietStep("ok");

  const filterDiff =
    observed.filters.length !== composed.filters.length ||
    composed.filters.some(
      (f, i) =>
        observed.filters[i]?.FieldName !== f.FieldName || observed.filters[i]?.Value !== f.Value,
    );
  const filters: StepPlan = filterDiff
    ? {
        cell: `flt ${composed.filters.length}`,
        changes: Math.max(1, Math.abs(composed.filters.length - observed.filters.length)),
        refusal: null,
        lines: [
          `spec expects ${composed.filters.length} filters; project has ${observed.filters.length}`,
          ...composed.filters.map((f) => `${f.FieldName} ${f.FilterType} “${f.Value}”`),
        ],
      }
    : quietStep("ok");

  const sort: StepPlan = quietStep("ok");

  const place: StepPlan =
    observed.sheetNumbers.length > 0
      ? {
          cell: observed.sheetNumbers[0]!,
          changes: 0,
          refusal: null,
          lines: [
            `placed on ${observed.sheetNumbers.join(", ")} · ${observed.visibleRowCount} rows`,
          ],
        }
      : {
          cell: "unplaced",
          changes: 0,
          refusal: null,
          lines: [`not placed on any sheet · ${observed.visibleRowCount} rows`],
        };

  const steps = { template, fields: fieldsStep, headers, filters, sort, place };
  const changeCount = Object.values(steps).reduce((sum, s) => sum + s.changes, 0);
  const verdict: SchedulePlan["verdict"] =
    missingParams.length > 0 ? "blocked" : changeCount > 0 ? "update" : "matches";

  return {
    id: specId,
    name: composed.name,
    category: composed.category,
    verdict,
    changeCount,
    missingParams,
    includes: composed.includes,
    steps,
    observed,
    fieldCount: composed.fields.length,
  };
}

/* ------------------------------------------------------------------ JSON schemas for JsonEditor */

const FIELD_SCHEMA = {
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

export const EDITOR_SCHEMAS: Readonly<Record<StandardKind, string>> = {
  patch: JSON.stringify({
    type: "object",
    required: ["select", "patch", "run"],
    additionalProperties: false,
    properties: {
      select: {
        type: "object",
        required: ["families"],
        additionalProperties: false,
        properties: {
          families: { type: "array", items: { type: "string" } },
          categories: { type: "array", items: { type: "string" } },
        },
      },
      patch: {
        type: "object",
        additionalProperties: false,
        required: ["sharedParameters", "map", "set", "connectors", "clean", "sort"],
        properties: {
          sharedParameters: {
            type: "object",
            additionalProperties: false,
            properties: {
              include: { type: "array", items: { type: "string" } },
              includePrefixes: { type: "array", items: { type: "string" } },
              exclude: { type: "array", items: { type: "string" } },
            },
          },
          map: { type: "array", items: { type: "string" } },
          set: {
            type: "array",
            items: {
              type: "object",
              required: ["parameter"],
              additionalProperties: false,
              oneOf: [{ required: ["formula"] }, { required: ["value"] }],
              properties: {
                parameter: { type: "string" },
                formula: { type: "string" },
                value: { type: "string" },
              },
            },
          },
          connectors: {
            type: "array",
            items: {
              type: "object",
              required: ["domain", "system", "wire"],
              additionalProperties: false,
              properties: {
                domain: { enum: ["Electrical"] },
                system: { enum: ["PowerBalanced", "PowerUnBalanced"] },
                wire: { type: "object", additionalProperties: { type: "string" } },
              },
            },
          },
          clean: { type: "boolean" },
          sort: { type: "boolean" },
        },
      },
      run: {
        type: "object",
        additionalProperties: false,
        properties: { transaction: { enum: ["perFamily", "single"] } },
      },
    },
  }),
  schedule: JSON.stringify({
    type: "object",
    required: ["Name", "CategoryName", "Fields"],
    additionalProperties: false,
    properties: {
      $schema: { type: "string" },
      Name: { type: "string" },
      CategoryName: { type: "string" },
      ViewTemplateName: { type: "string" },
      ColumnHeaderVerticalAlignment: { enum: ["Top", "Center", "Bottom"] },
      IsItemized: { type: "boolean" },
      Fields: { type: "array", items: FIELD_SCHEMA },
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
            FilterType: { type: "string" },
            Value: { type: "string" },
          },
        },
      },
    },
  }),
  fragment: JSON.stringify({
    type: "object",
    required: ["Items"],
    additionalProperties: false,
    properties: { Items: { type: "array", items: FIELD_SCHEMA } },
  }),
  batch: JSON.stringify({
    type: "object",
    required: ["ScheduleFiles"],
    additionalProperties: false,
    properties: {
      $schema: { type: "string" },
      ScheduleFiles: { type: "array", items: { type: "string" } },
    },
  }),
};

/** Resolve which capability fragment owns a parameter name (for Loom `?adopt=` handoff). */
export function fragmentOwningParam(
  texts: StandardsTexts,
  paramName: string,
): CapabilityFragmentMeta | null {
  for (const frag of CAPABILITY_FRAGMENTS) {
    const fields = fragmentFieldsOf(texts, frag.id) ?? [];
    if (
      frag.explicitParameters.includes(paramName) ||
      fields.some((f) => paramsOfField(f).includes(paramName)) ||
      frag.parameterPrefixes.some((p) => paramName.startsWith(p))
    ) {
      return frag;
    }
  }
  return null;
}
