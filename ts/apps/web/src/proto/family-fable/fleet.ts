/**
 * The project fleet: families loaded in a `.rvt`, and what a migrator patch would do to each.
 *
 * Real: the family names, parameter filters, formulas and connector wiring, read from the firm's
 * `CmdFFMigrator` patches (`fixtures/migrator-{BASE,HP,Fan}.json`).
 * Synthetic (seeded from the family name, stable across reloads): each family's captured state:
 * type names, legacy parameter names, existing values. No loaded-family capture was in the samples.
 */
import baseRaw from "./fixtures/migrator-BASE.json?raw";
import fanRaw from "./fixtures/migrator-Fan.json?raw";
import hpRaw from "./fixtures/migrator-HP.json?raw";

export interface LegacyPatch {
  readonly ExecutionOptions: { SingleTransaction?: boolean };
  readonly FilterFamilies: { IncludeNames: { Equaling: readonly string[] } };
  readonly FilterApsParams: {
    IncludeNames: {
      Equaling: readonly (string | { $include: string })[];
      StartingWith: readonly string[];
    };
    ExcludeNames: { Equaling: readonly (string | { $include: string })[] };
  };
  readonly AddAndMapSharedParams: { MappingData: readonly { $include: string }[] };
  readonly SetKnownParams: {
    Enabled?: boolean;
    GlobalAssignments?: readonly { Parameter: string; Value: string; Kind: "Formula" | "Value" }[];
  };
  readonly MakeElectricalConnector: {
    Enabled?: boolean;
    SourceParameterNames?: Readonly<Record<string, string>>;
  };
}
export const LEGACY = {
  HP: JSON.parse(hpRaw) as LegacyPatch,
  Fan: JSON.parse(fanRaw) as LegacyPatch,
  BASE: JSON.parse(baseRaw) as LegacyPatch,
} as const;
export const LEGACY_TEXT = { HP: hpRaw, Fan: fanRaw, BASE: baseRaw } as const;
export type PatchId = "HP" | "Fan";

/** The modern patch shape proposed in REVIT-AX-PROPOSAL.md: `{ select, patch, run }`. */
export interface Patch {
  readonly select: { readonly families: readonly string[] };
  readonly patch: {
    readonly sharedParameters: {
      readonly include: readonly string[];
      readonly includePrefixes: readonly string[];
      readonly exclude: readonly string[];
    };
    readonly map: readonly string[];
    readonly set: readonly { parameter: string; formula?: string; value?: string }[];
    readonly connectors: readonly {
      domain: "Electrical";
      system: "PowerBalanced";
      wire: Readonly<Record<string, string>>;
    }[];
    readonly clean: boolean;
    readonly sort: boolean;
  };
  readonly run: { readonly transaction: "perFamily" | "single" };
}

const inc = (xs: readonly (string | { $include: string })[]) =>
  xs.map((x) => (typeof x === "string" ? x : `$include:${x.$include}`));

/** One mechanical translation of the legacy `CmdFFMigrator` keys into the proposed shape. */
export function modernize(p: LegacyPatch): Patch {
  const wire = p.MakeElectricalConnector.SourceParameterNames;
  return {
    select: { families: p.FilterFamilies.IncludeNames.Equaling },
    patch: {
      sharedParameters: {
        include: inc(p.FilterApsParams.IncludeNames.Equaling),
        includePrefixes: p.FilterApsParams.IncludeNames.StartingWith,
        exclude: inc(p.FilterApsParams.ExcludeNames.Equaling),
      },
      map: p.AddAndMapSharedParams.MappingData.map((m) => `$include:${m.$include}`),
      set: (p.SetKnownParams.GlobalAssignments ?? []).map((a) =>
        a.Kind === "Formula"
          ? { parameter: a.Parameter, formula: a.Value }
          : { parameter: a.Parameter, value: a.Value },
      ),
      connectors: wire
        ? [
            {
              domain: "Electrical",
              system: "PowerBalanced",
              wire: {
                voltage: wire.Voltage!,
                apparentPower: wire.ApparentPower!,
                numberOfPoles: wire.NumberOfPoles!,
              },
            },
          ]
        : [],
      clean: true,
      sort: true,
    },
    run: { transaction: p.ExecutionOptions.SingleTransaction ? "single" : "perFamily" },
  };
}
export const patchText = (id: PatchId) => JSON.stringify(modernize(LEGACY[id]), null, 2);

/** Stand-in expansion of `@global/_mapping-data/mech-equip-mapping-data` (not in the samples). */
export const MAPPING_STAND_IN: readonly { to: string; from: readonly string[] }[] = [
  { to: "PE_E___Voltage", from: ["Voltage", "Volts", "Electrical Data_Voltage", "Rated Voltage"] },
  { to: "PE_E___MCA", from: ["MCA", "Min Circuit Amps", "Minimum Circuit Ampacity"] },
  { to: "PE_E___MOCP", from: ["MOCP", "Max Fuse Size", "Maximum Overcurrent Protection"] },
  { to: "PE_E___Phase", from: ["Phase", "Number of Phases"] },
  { to: "PE_G___Manufacturer", from: ["Manufacturer", "Mfr"] },
  { to: "PE_G___Model", from: ["Model", "Model Number", "Unit Model"] },
  { to: "PE_G___Weight", from: ["Weight", "Operating Weight", "Net Weight"] },
  {
    to: "PE_M_PerfCool_CapacityRated",
    from: ["Cooling Capacity", "Rated Cooling Capacity", "Total Cooling"],
  },
  { to: "PE_M_PerfHeat_CapacityRated", from: ["Heating Capacity", "Rated Heating Capacity"] },
  { to: "PE_M_Fan_AirFlow", from: ["Airflow", "Air Flow", "CFM"] },
];

const hash = (s: string) => {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return h >>> 0;
};
const pick = <T>(seed: number, xs: readonly T[]) => xs[seed % xs.length]!;

export interface FleetType {
  readonly name: string;
  /** Loaded project values for the firm parameters, after Revit's parameter resolution. */
  readonly values: Readonly<Record<string, string>>;
}
export interface FleetFamily {
  readonly name: string;
  readonly patch: PatchId;
  readonly maker: string;
  readonly placed: number;
  readonly paramCount: number;
  readonly types: readonly FleetType[];
  /** Legacy names this family carries, by the firm parameter they would map to. */
  readonly legacy: Readonly<Record<string, string>>;
  readonly hasElectricalConnector: boolean;
  /** The loaded copy differs from the `.rfa` on disk (synthetic; one cell is drifted). */
  readonly diskDrift: { param: string; type: string; disk: string } | null;
  readonly held: string | null;
}

export const SURGICAL_PARAMS = [
  "PE_E___Voltage",
  "PE_E___MCA",
  "PE_E___MOCP",
  "PE_E___Phase",
  "PE_G___Model",
  "PE_G___TagInstance",
  "PE_M_PerfCool_CapacityRated",
  "PE_M_Fan_AirFlow",
] as const;

/** Refusals placed on named families so the refusal path is always reachable in the fixture. */
const HELD: Readonly<Record<string, string>> = {
  "Mitsubishi_MXZ-C H2i": "open for editing in another Revit session",
  "Wolf Remote Blowers": "family is in-place; the Family Foundry edits loadable families only",
};
const NO_VOLTAGE = new Set([
  "CellarCool - Magnum Fully Ducted Split Series - Condenser",
  "Thunderbird Dryer Vent",
]);
const DRIFTED = new Set([
  "Fantech - prioAir 10 EC Inline Fan BETA",
  "Mitsubishi_SVZ-KP",
  "Mitsubishi_PEAD_A",
]);

function family(name: string, patch: PatchId): FleetFamily {
  const h = hash(name);
  const typeCount = 1 + (h % 4);
  const volts = pick(h >> 3, ["208 V", "208 V", "240 V", "120 V"]);
  const fan = patch === "Fan";
  const legacy: Record<string, string> = {};
  for (const m of MAPPING_STAND_IN) {
    const seed = hash(name + m.to);
    if (fan && /PerfCool|PerfHeat/.test(m.to)) continue;
    if (m.to === "PE_E___Voltage" && NO_VOLTAGE.has(name)) continue;
    if (seed % 5 !== 0) legacy[m.to] = pick(seed >> 4, m.from);
  }
  const types: FleetType[] = Array.from({ length: typeCount }, (_, i) => {
    const s = hash(`${name}#${i}`);
    const mca = fan ? (1 + (s % 30) / 10).toFixed(1) : String(9 + (s % 28));
    const tons = 0.75 + (s % 6) * 0.5;
    return {
      name:
        typeCount === 1 ? "Standard" : `${fan ? "Size" : "Model"} ${String.fromCharCode(65 + i)}`,
      values: {
        ...(legacy.PE_E___Voltage && { PE_E___Voltage: volts }),
        ...(legacy.PE_E___MCA && { PE_E___MCA: `${mca} A` }),
        ...(legacy.PE_E___MOCP && { PE_E___MOCP: `${Math.ceil((+mca * 1.75) / 5) * 5} A` }),
        ...(legacy.PE_E___Phase && { PE_E___Phase: "1" }),
        ...(legacy.PE_G___Model && {
          PE_G___Model: name
            .replace(/^Mitsubishi_/, "")
            .split(" - ")
            .at(-1)!,
        }),
        ...(legacy.PE_M_PerfCool_CapacityRated && {
          PE_M_PerfCool_CapacityRated: `${tons * 12000} Btu/h`,
        }),
        ...(legacy.PE_M_Fan_AirFlow && {
          PE_M_Fan_AirFlow: `${fan ? 50 + (s % 12) * 20 : tons * 400} CFM`,
        }),
      },
    };
  });
  const drifted = DRIFTED.has(name) && types[0]!.values.PE_E___MCA;
  return {
    name,
    patch,
    maker: name.split(/[_ ]/)[0]!,
    placed: h % 7 === 0 ? 0 : 1 + (h % 23),
    paramCount: 38 + (h % 61),
    types,
    legacy,
    hasElectricalConnector: h % 6 === 0,
    diskDrift: drifted
      ? { param: "PE_E___MCA", type: types[0]!.name, disk: `${parseFloat(drifted) + 2} A` }
      : null,
    held: HELD[name] ?? null,
  };
}

export const FLEET: readonly FleetFamily[] = [
  ...LEGACY.HP.FilterFamilies.IncludeNames.Equaling.map((n) => family(n, "HP")),
  ...LEGACY.Fan.FilterFamilies.IncludeNames.Equaling.map((n) => family(n, "Fan")),
];
export const fleetByName = new Map(FLEET.map((f) => [f.name, f]));

export const STEPS = [
  { id: "share", label: "Share", says: "add firm shared parameters" },
  { id: "map", label: "Map", says: "move legacy values onto firm parameters" },
  { id: "set", label: "Set", says: "formulas and fixed values" },
  { id: "wire", label: "Wire", says: "electrical connector" },
  { id: "clean", label: "Clean", says: "purge what nothing uses" },
  { id: "sort", label: "Sort", says: "order parameters" },
] as const;
export type StepId = (typeof STEPS)[number]["id"];

export interface StepPlan {
  /** The short cell text: `+14`, `6→`, `ƒ2 =1`, `new`, `−9`, `·`. */
  readonly cell: string;
  readonly lines: readonly string[];
  readonly refusal: string | null;
  readonly changes: number;
}
export interface FamilyPlan {
  readonly family: FleetFamily;
  readonly steps: Readonly<Record<StepId, StepPlan>>;
  readonly refusal: string | null;
  readonly changes: number;
  /** What the plan stands on; apply refuses if the loaded family no longer hashes to this. */
  readonly basis: string;
}
const quiet = (cell = "·"): StepPlan => ({ cell, lines: [], refusal: null, changes: 0 });

/** The dry-run plan for one family under a patch. Pure: the same patch and family give the same plan. */
export function planFamily(f: FleetFamily, patch: Patch): FamilyPlan {
  const h = hash(f.name);
  const basis = (hash(f.name + f.paramCount).toString(16) + "0000000").slice(0, 7);
  if (f.held) {
    const no: StepPlan = { cell: "held", lines: [], refusal: f.held, changes: 0 };
    return {
      family: f,
      steps: Object.fromEntries(STEPS.map((s) => [s.id, no])) as Record<StepId, StepPlan>,
      refusal: f.held,
      changes: 0,
      basis,
    };
  }
  const prefixes = patch.patch.sharedParameters.includePrefixes;
  const already = Object.keys(f.types[0]!.values).length;
  const adds = Math.max(
    0,
    prefixes.length * 4 + patch.patch.sharedParameters.include.length + (h % 9) - already,
  );
  const share: StepPlan = adds
    ? {
        cell: `+${adds}`,
        changes: adds,
        refusal: null,
        lines: [
          `add ${adds} firm shared parameters (${prefixes.join(", ")}…)`,
          `${already} already present`,
        ],
      }
    : quiet();
  const mapped = patch.patch.map.length ? Object.entries(f.legacy) : [];
  const map: StepPlan = mapped.length
    ? {
        cell: `${mapped.length}→`,
        changes: mapped.length * f.types.length,
        refusal: null,
        lines: mapped.map(
          ([to, from]) =>
            `${from} → ${to} on ${f.types.length} ${f.types.length === 1 ? "type" : "types"}`,
        ),
      }
    : quiet();
  const formulas = patch.patch.set.filter((s) => s.formula);
  const fixed = patch.patch.set.filter((s) => s.value !== undefined);
  const needsVoltage = formulas.some((s) => s.formula!.includes("PE_E___Voltage"));
  const noVoltage = !f.legacy.PE_E___Voltage;
  const set: StepPlan =
    needsVoltage && noVoltage
      ? {
          cell: "refused",
          changes: 0,
          refusal: `PE_E___Voltage has no value on ${f.types.length} of ${f.types.length} types; the formulas would evaluate to 0`,
          lines: [],
        }
      : patch.patch.set.length
        ? {
            cell: [formulas.length && `ƒ${formulas.length}`, fixed.length && `=${fixed.length}`]
              .filter(Boolean)
              .join(" "),
            changes: patch.patch.set.length,
            refusal: null,
            lines: patch.patch.set.map((s) =>
              s.formula ? `${s.parameter} = ${s.formula}` : `${s.parameter} ← ${s.value}`,
            ),
          }
        : quiet();
  const wants = patch.patch.connectors.length > 0;
  const wire: StepPlan = !wants
    ? quiet()
    : set.refusal
      ? {
          cell: "refused",
          changes: 0,
          refusal: "its source parameters were refused at Set",
          lines: [],
        }
      : f.hasElectricalConnector
        ? {
            cell: "rewire",
            changes: 3,
            refusal: null,
            lines: Object.entries(patch.patch.connectors[0]!.wire).map(
              ([k, v]) => `${k} ← ${v} (was a fixed value)`,
            ),
          }
        : {
            cell: "new",
            changes: 4,
            refusal: null,
            lines: [
              "create a power connector on the family origin face",
              ...Object.entries(patch.patch.connectors[0]!.wire).map(([k, v]) => `${k} ← ${v}`),
            ],
          };
  const purge = patch.patch.clean ? mapped.length + (h % 11) : 0;
  const clean: StepPlan = purge
    ? {
        cell: `−${purge}`,
        changes: purge,
        refusal: null,
        lines: [
          `remove ${mapped.length} emptied legacy parameters`,
          `purge ${h % 11} unused nested families and materials`,
        ],
      }
    : quiet();
  const sort: StepPlan = patch.patch.sort
    ? {
        cell: "sort",
        changes: 1,
        refusal: null,
        lines: [`order ${f.paramCount + adds - purge} parameters by firm group`],
      }
    : quiet();
  const steps = { share, map, set, wire, clean, sort };
  const refusal = set.refusal;
  return {
    family: f,
    steps,
    refusal,
    changes: Object.values(steps).reduce((n, s) => n + s.changes, 0),
    basis,
  };
}

export interface Receipt {
  readonly family: string;
  readonly outcome: "converged" | "residue" | "refused" | "drifted";
  readonly text: string;
  readonly residue: readonly string[];
}
/** The stand-in host's apply answer. Refusals stay refused; one drifted family is caught by its hash. */
export function receiptOf(plan: FamilyPlan): Receipt {
  const f = plan.family;
  if (plan.family.held)
    return { family: f.name, outcome: "refused", text: plan.family.held, residue: [] };
  if (f.diskDrift)
    return {
      family: f.name,
      outcome: "drifted",
      text: `changed since the plan (basis ${plan.basis}); nothing written`,
      residue: [],
    };
  if (plan.refusal)
    return {
      family: f.name,
      outcome: "residue",
      text: `${plan.changes} changes written; 2 steps left undone`,
      residue: [plan.steps.set.refusal!, plan.steps.wire.refusal!].filter(Boolean),
    };
  return {
    family: f.name,
    outcome: "converged",
    text: `${plan.changes} changes; second plan is empty`,
    residue: [],
  };
}
