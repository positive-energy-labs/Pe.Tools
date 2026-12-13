/**
 * Core Family Foundry model for Round 2 Plane 2 (`/proto-r2-family`).
 * Reads the real firm fixture specs (`magic-aire-hcb.json`, `cap-air-handler-horizontal.json`)
 * AND normalizes any live Revit `families.capture` / `family.capture` `modelJson` into one
 * uniform typed representation for the CAD Bench, Causal Slices, Gut Check, and Matrix.
 */
import capRaw from "./fixtures/cap-air-handler-horizontal.json?raw";
import hcbRaw from "./fixtures/magic-aire-hcb.json?raw";

export interface ParamDef {
  readonly shared?: boolean;
  readonly sharedGuid?: string;
  readonly sharedSpecId?: string;
  readonly dataType?: string;
  readonly propertiesGroup?: string;
  readonly isInstance: boolean;
  readonly formula?: string;
  readonly tooltip?: string;
  readonly value?: string;
}

export interface Connector {
  readonly domain: string;
  readonly systemType: string;
  readonly on: string;
  readonly at?: readonly string[];
  readonly shape?: string;
  readonly width?: string;
  readonly height?: string;
  readonly diameter?: string;
  readonly flowDirection?: string;
  readonly flowConfiguration?: string;
  readonly lossMethod?: string;
  readonly stub?: string;
  readonly associate?: Readonly<Record<string, string>>;
}

export interface Dimension {
  readonly between: readonly string[];
  readonly label?: string;
  readonly view: string;
  readonly equality?: boolean;
  readonly locked?: boolean;
}

export interface Form {
  readonly kind: string;
  readonly sketchPlane: string;
  readonly start: string;
  readonly end: string;
  readonly visible?: string;
  readonly profile: readonly { curves: readonly { kind: string; on: string }[] }[];
}

export interface Nested {
  readonly family: string;
  readonly type: string;
  readonly host: string;
  readonly align: readonly { instance: string; to: string }[];
  readonly associate: Readonly<Record<string, string>>;
}

export interface FamilySpec {
  readonly family: { name: string; category: string; template: string; placement: string };
  readonly builtIns: readonly string[];
  readonly settings: Readonly<Record<string, unknown>>;
  readonly parameters: Readonly<Record<string, ParamDef>>;
  readonly types: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly refPlanes: Readonly<Record<string, { normal: string; at: string; isReference: string }>>;
  readonly refLines: Readonly<Record<string, unknown>>;
  readonly dimensions: Readonly<Record<string, Dimension>>;
  readonly forms: Readonly<Record<string, Form>>;
  readonly nested: Readonly<Record<string, Nested>>;
  readonly connectors: Readonly<Record<string, Connector>>;
}

export const HCB_TEXT = hcbRaw;
export const CAP_TEXT = capRaw;
export const HCB = normalizeFamilySpec(JSON.parse(hcbRaw));
export const CAP = normalizeFamilySpec(JSON.parse(capRaw));

export const FIXTURE_SPECS = {
  hcb: HCB,
  cap: CAP,
} as const;
export type FixtureSpecId = keyof typeof FIXTURE_SPECS;

/** CAP horizontal discharge arrangement codes 1–6 = CAP letters K–P. */
export const CAP_DISCHARGE_OPTIONS = [
  { code: 1, letter: "K", face: "Top (rear)", note: "Top discharge · coil end" },
  { code: 2, letter: "L", face: "Top (front)", note: "Top discharge · blower end" },
  { code: 3, letter: "M", face: "End (upper)", note: "Horizontal end · upper" },
  { code: 4, letter: "N", face: "End (lower)", note: "Horizontal end · lower" },
  { code: 5, letter: "O", face: "Bottom (front)", note: "Bottom discharge · blower end" },
  { code: 6, letter: "P", face: "Bottom (rear)", note: "Bottom discharge · coil end" },
] as const;

function scalarText(val: unknown): string {
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  return JSON.stringify(val);
}

/** Normalize raw `family.json` (fixture OR live Revit capture `modelJson`) safely. */
export function normalizeFamilySpec(raw: unknown, fallbackName = "Captured Family"): FamilySpec {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const fam = (obj.family && typeof obj.family === "object" ? obj.family : {}) as Record<
    string,
    unknown
  >;
  const rawParams = (
    obj.parameters && typeof obj.parameters === "object" ? obj.parameters : {}
  ) as Record<string, Record<string, unknown>>;
  const parameters: Record<string, ParamDef> = {};
  for (const [k, v] of Object.entries(rawParams)) {
    if (!v || typeof v !== "object") continue;
    parameters[k] = {
      shared: typeof v.shared === "boolean" ? v.shared : undefined,
      sharedGuid: typeof v.sharedGuid === "string" ? v.sharedGuid : undefined,
      sharedSpecId: typeof v.sharedSpecId === "string" ? v.sharedSpecId : undefined,
      dataType: typeof v.dataType === "string" ? v.dataType : undefined,
      propertiesGroup: typeof v.propertiesGroup === "string" ? v.propertiesGroup : undefined,
      isInstance: Boolean(v.isInstance),
      formula: typeof v.formula === "string" ? v.formula : undefined,
      tooltip: typeof v.tooltip === "string" ? v.tooltip : undefined,
      value: v.value !== undefined && v.value !== null ? scalarText(v.value) : undefined,
    };
  }

  const rawTypes = (obj.types && typeof obj.types === "object" ? obj.types : {}) as Record<
    string,
    Record<string, unknown>
  >;
  const types: Record<string, Record<string, string>> = {};
  for (const [typeName, row] of Object.entries(rawTypes)) {
    if (!row || typeof row !== "object") continue;
    const outRow: Record<string, string> = {};
    for (const [pk, pv] of Object.entries(row)) {
      if (pv === undefined || pv === null) continue;
      if (typeof pv === "object" && "value" in pv) {
        const valStr = scalarText((pv as { value: unknown }).value);
        const unitVal = "unit" in pv ? (pv as { unit?: unknown }).unit : undefined;
        outRow[pk] = unitVal ? `${valStr} ${scalarText(unitVal)}` : valStr;
      } else {
        outRow[pk] = scalarText(pv);
      }
    }
    types[typeName] = outRow;
  }
  if (Object.keys(types).length === 0) {
    types["Default"] = {};
  }

  const recordOf = <T>(val: unknown): Record<string, T> =>
    val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, T>) : {};

  return {
    family: {
      name: typeof fam.name === "string" && fam.name ? fam.name : fallbackName,
      category:
        typeof fam.category === "string" && fam.category ? fam.category : "MechanicalEquipment",
      template: typeof fam.template === "string" ? fam.template : "Unknown",
      placement: typeof fam.placement === "string" ? fam.placement : "OneLevelBased",
    },
    builtIns: Array.isArray(obj.builtIns) ? obj.builtIns.map(String) : [],
    settings: recordOf<unknown>(obj.settings),
    parameters,
    types,
    refPlanes: recordOf<{ normal: string; at: string; isReference: string }>(obj.refPlanes),
    refLines: recordOf<unknown>(obj.refLines),
    dimensions: recordOf<Dimension>(obj.dimensions),
    forms: recordOf<Form>(obj.forms),
    nested: recordOf<Nested>(obj.nested),
    connectors: recordOf<Connector>(obj.connectors),
  };
}

export const isHcbSpec = (spec: FamilySpec) => spec.family.name === HCB.family.name;
export const isCapSpec = (spec: FamilySpec) => spec.family.name === CAP.family.name;

export const paramRef = (text?: string) => (text?.startsWith("param:") ? text.slice(6) : null);

export interface Use {
  readonly kind: "connector" | "dimension" | "form" | "nested" | "formula";
  readonly id: string;
  readonly role: string;
}

/** Parameter names a formula reads: longest known name wins at each word boundary. */
export function mentionedIn(formula: string, names: readonly string[]): ReadonlySet<string> {
  const sorted = names.toSorted((x, y) => y.length - x.length);
  const out = new Set<string>();
  for (let i = 0; i < formula.length; i++) {
    if (i > 0 && /[A-Za-z0-9_]/.test(formula[i - 1]!)) continue;
    const hit = sorted.find(
      (n) => formula.startsWith(n, i) && !/[A-Za-z0-9_]/.test(formula[i + n.length] ?? ""),
    );
    if (hit) {
      out.add(hit);
      i += hit.length - 1;
    }
  }
  return out;
}

export function usesOf(spec: FamilySpec): ReadonlyMap<string, readonly Use[]> {
  const out = new Map<string, Use[]>();
  const add = (name: string | null | undefined, use: Use) => {
    if (!name || !(name in spec.parameters)) return;
    const list = out.get(name);
    if (list) list.push(use);
    else out.set(name, [use]);
  };
  for (const [id, c] of Object.entries(spec.connectors)) {
    add(paramRef(c.width), { kind: "connector", id, role: "width" });
    add(paramRef(c.height), { kind: "connector", id, role: "height" });
    add(paramRef(c.diameter), { kind: "connector", id, role: "diameter" });
    for (const [prop, ref] of Object.entries(c.associate ?? {}))
      add(paramRef(ref), { kind: "connector", id, role: prop });
  }
  for (const [id, d] of Object.entries(spec.dimensions))
    add(d.label, { kind: "dimension", id, role: (d.between ?? []).join(" ↔ ") });
  for (const [id, f] of Object.entries(spec.forms))
    add(paramRef(f.visible), { kind: "form", id, role: "visible when" });
  for (const [id, n] of Object.entries(spec.nested))
    for (const [prop, ref] of Object.entries(n.associate ?? {}))
      add(paramRef(ref), { kind: "nested", id, role: prop });
  const names = Object.keys(spec.parameters);
  for (const [id, def] of Object.entries(spec.parameters))
    if (def.formula)
      for (const name of mentionedIn(def.formula, names))
        if (name !== id) add(name, { kind: "formula", id, role: "feeds" });
  return out;
}

export type ParamRole =
  | "dimensions"
  | "connectors"
  | "electrical"
  | "toggles"
  | "clearances"
  | "mechanical"
  | "identity";

export function roleOf(name: string, def: ParamDef, uses: readonly Use[] = []): ParamRole {
  if (
    name.startsWith("PE_E") ||
    /Voltage|MCA|MOCP|FLA|LRA|Phase|Poles|ApparentPower|Control Box/.test(name)
  )
    return "electrical";
  if (def.dataType === "YesNo" || name.startsWith("Discharge")) return "toggles";
  if (/Clearance/.test(name)) return "clearances";
  if (
    uses.some((u) => u.kind === "connector") ||
    /Drain|CHW|HW|Pipe|Supply Opening|Return Opening|Return Connection|Mixing Box Duct/.test(name)
  )
    return "connectors";
  if (
    name.startsWith("PE_G_Dim") ||
    def.dataType === "Length" ||
    def.sharedSpecId?.includes(":length")
  )
    return "dimensions";
  if (name.startsWith("PE_M")) return "mechanical";
  return "identity";
}

export const unitOf = (def: ParamDef, sample?: string): string => {
  if (def.dataType === "Length" || def.sharedSpecId?.includes(":length")) return "in";
  const m = sample?.match(/^-?[\d.]+\s*([A-Za-z/]+)$/);
  return m?.[1] ?? "";
};

export type Value = number | boolean | string;

export const num = (v: Value | undefined): number =>
  typeof v === "number" ? v : typeof v === "boolean" ? +v : parseFloat(v ?? "") || 0;

export const parseValue = (text: string): Value => {
  const trimmed = text.trim();
  if (trimmed === "") return "";
  if (trimmed === "Yes" || trimmed === "true") return true;
  if (trimmed === "No" || trimmed === "false") return false;
  const m = trimmed.match(/^(-?[\d.]+)\s*(ft|in|"|')?/);
  if (!m || !/^-?[\d.]+\s*[A-Za-z/"']*$/.test(trimmed)) return trimmed;
  return parseFloat(m[1]!) * (m[2] === "ft" || m[2] === "'" ? 12 : 1);
};

export interface Env {
  readonly spec: FamilySpec;
  readonly type: string;
  readonly staged: ReadonlyMap<string, string>;
  readonly instance: Readonly<Record<string, boolean>>;
  readonly discharge: number;
}

export const cellKey = (type: string, param: string) => `${type}\u0000${param}`;

export function literalOf(env: Env, param: string): string | undefined {
  if (param === "Discharge" && env.spec.parameters.Discharge) return String(env.discharge);
  return (
    env.staged.get(cellKey(env.type, param)) ??
    env.spec.types[env.type]?.[param] ??
    env.spec.parameters[param]?.value
  );
}

/** Zero-Revit Revit formula evaluator (`if/and/or/not/sqrt`, units, comparisons, arithmetic). */
export function evaluate(env: Env, param: string, seen: ReadonlySet<string> = new Set()): Value {
  const def = env.spec.parameters[param];
  if (!def) return 0;
  if (param === "Discharge" && !def.formula) return env.discharge;
  if (def.dataType === "YesNo" && !def.formula) return env.instance[param] ?? false;
  if (!def.formula) {
    const text = literalOf(env, param);
    return text === undefined ? 0 : parseValue(text);
  }
  if (seen.has(param)) return 0;
  const next = new Set(seen).add(param);
  const src = def.formula;
  const names = Object.keys(env.spec.parameters).toSorted((a, b) => b.length - a.length);
  let i = 0;
  const ws = () => {
    while (src[i] === " " || src[i] === "\t") i++;
  };
  const eat = (s: string) => {
    ws();
    if (src.startsWith(s, i)) {
      i += s.length;
      return true;
    }
    return false;
  };
  const primary = (): Value => {
    ws();
    if (eat("(")) {
      const v = expr();
      eat(")");
      return v;
    }
    if (src[i] === '"') {
      const end = src.indexOf('"', i + 1);
      if (end !== -1) {
        const str = src.slice(i + 1, end);
        i = end + 1;
        return str;
      }
    }
    const n = src.slice(i).match(/^\d*\.?\d+/);
    if (n) {
      i += n[0].length;
      const unit = src.slice(i).match(/^ ?(ft|in|VA|V|A|Hz|CFM)\b/);
      if (unit) i += unit[0].length;
      return parseFloat(n[0]) * (unit?.[1] === "ft" ? 12 : 1);
    }
    const fn = src.slice(i).match(/^(if|and|or|not|sqrt)\s*\(/);
    if (fn) {
      i += fn[0].length;
      const args: Value[] = [];
      do args.push(expr());
      while (eat(","));
      eat(")");
      if (fn[1] === "if") return args[0] ? args[1]! : args[2]!;
      if (fn[1] === "and") return args.every(Boolean);
      if (fn[1] === "or") return args.some(Boolean);
      if (fn[1] === "not") return !args[0];
      return Math.sqrt(Math.max(0, num(args[0])));
    }
    const name = names.find((x) => src.startsWith(x, i));
    if (name) {
      i += name.length;
      return evaluate(env, name, next);
    }
    i++;
    return 0;
  };
  const unary = (): Value => (eat("-") ? -num(unary()) : primary());
  const mul = (): Value => {
    let v = unary();
    for (;;) {
      if (eat("*")) v = num(v) * num(unary());
      else if (eat("/")) {
        const d = num(unary());
        v = d === 0 ? 0 : num(v) / d;
      } else return v;
    }
  };
  const add = (): Value => {
    let v = mul();
    for (;;) {
      if (eat("+")) v = num(v) + num(mul());
      else if (eat("-")) v = num(v) - num(mul());
      else return v;
    }
  };
  function expr(): Value {
    const a = add();
    if (eat("<=")) return num(a) <= num(add());
    if (eat(">=")) return num(a) >= num(add());
    if (eat("<")) return num(a) < num(add());
    if (eat(">")) return num(a) > num(add());
    if (eat("=")) {
      const b = add();
      return typeof a === "string" || typeof b === "string"
        ? String(a) === String(b)
        : num(a) === num(b);
    }
    return a;
  }
  return expr();
}

const round2 = (n: number) => (Math.round(n * 100) / 100).toString();

export function shown(env: Env, param: string): string {
  const def = env.spec.parameters[param];
  if (!def) return "";
  if (def.formula || def.dataType === "YesNo" || param === "Discharge") {
    const v = evaluate(env, param);
    if (typeof v === "boolean") return v ? "Yes" : "No";
    if (typeof v === "string") return v;
    const unit =
      def.dataType === "Length" || def.sharedSpecId?.includes(":length")
        ? "in"
        : param.endsWith("ApparentPower")
          ? " VA"
          : "";
    return `${round2(v)}${unit}`;
  }
  return literalOf(env, param) ?? "";
}

export const SYSTEM_WORD: Readonly<Record<string, string>> = {
  SupplyAir: "supply air",
  ReturnAir: "return air",
  OtherAir: "outside air",
  Sanitary: "condensate drain",
  PowerBalanced: "power",
  PowerUnBalanced: "power",
  SupplyHydronic: "hydronic supply",
  ReturnHydronic: "hydronic return",
};

export function connectorName(id: string, c?: Connector): string {
  if (!c) return id.replaceAll("-", " ");
  const tail = id.split("-").slice(2).join(" ");
  const base = SYSTEM_WORD[c.systemType] ?? c.systemType ?? id;
  const word = id.includes("chw") ? "chilled water" : id.includes("-hw-") ? "hot water" : base;
  const name = tail && !word.includes(tail) ? `${word}, ${tail}` : word;
  return name[0] ? name[0].toUpperCase() + name.slice(1) : id;
}

export function gateOfPlane(spec: FamilySpec, plane: string): string | null {
  for (const f of Object.values(spec.forms)) {
    const gate = paramRef(f.visible);
    if (!gate) continue;
    const planes = [
      f.start,
      f.end,
      ...(f.profile ?? []).flatMap((p) => (p.curves ?? []).map((c) => c.on)),
    ];
    if (planes.includes(plane)) return gate;
  }
  for (const [id, f] of Object.entries(spec.forms)) {
    const gate = paramRef(f.visible);
    const stem = id.replaceAll("-", " ");
    if (gate && plane.toLowerCase().startsWith(stem)) return gate;
  }
  return null;
}

export interface Finding {
  readonly id: string;
  readonly subject: { kind: "connector" | "toggle" | "type" | "param" | "capture"; id: string };
  readonly text: string;
  readonly blocking: boolean;
}

export interface LiveCaptureIssue {
  readonly code: string;
  readonly severity: "Info" | "Warning" | "Error";
  readonly message: string;
  readonly typeName?: string | null;
  readonly parameterName?: string | null;
}

/** Zero-Revit Gut Check findings computed live from the spec + staged values + live capture issues. */
export function findingsOf(
  env: Omit<Env, "type">,
  liveIssues: readonly LiveCaptureIssue[] = [],
  unmodeledCount = 0,
): readonly Finding[] {
  const { spec } = env;
  const types = Object.keys(spec.types);
  const out: Finding[] = [];

  for (const [id, c] of Object.entries(spec.connectors)) {
    const gate = gateOfPlane(spec, c.on);
    if (gate) {
      out.push({
        id: `dangle:${id}`,
        subject: { kind: "connector", id },
        text: `stays active when ${gate} is No (Revit cannot hide a connector)`,
        blocking: false,
      });
    }
    for (const [prop, ref] of Object.entries(c.associate ?? {})) {
      const p = paramRef(ref);
      if (!p) continue;
      const zero = types.filter((type) => num(evaluate({ ...env, type }, p)) === 0);
      if (zero.length) {
        out.push({
          id: `zero:${id}:${prop}`,
          subject: { kind: "connector", id },
          text: `${prop} is 0 on ${zero.length} of ${types.length} types`,
          blocking: true,
        });
      }
    }
    for (const role of ["width", "height", "diameter"] as const) {
      if (c[role] && !paramRef(c[role])) {
        out.push({
          id: `hard:${id}:${role}`,
          subject: { kind: "connector", id },
          text: `${role} is a fixed ${c[role]}, not a parameter`,
          blocking: false,
        });
      }
    }
  }

  if (types.length > 1) {
    const full = Math.max(...types.map((t) => Object.keys(spec.types[t] ?? {}).length));
    for (const type of types) {
      const held = new Set(Object.keys(spec.types[type] ?? {}));
      const stagedCount = [...env.staged.keys()].filter(
        (k) => k.startsWith(`${type}\u0000`) && !held.has(k.split("\u0000")[1]!),
      ).length;
      const missing = full - held.size - stagedCount;
      if (missing > 0) {
        out.push({
          id: `sparse:${type}`,
          subject: { kind: "type", id: type },
          text: `${missing} values other types hold are blank`,
          blocking: false,
        });
      }
    }
  }

  if (unmodeledCount > 0) {
    out.push({
      id: "live:unmodeled",
      subject: { kind: "capture", id: spec.family.name },
      text: `${unmodeledCount} native Revit elements not modeled by Family Foundry capture`,
      blocking: false,
    });
  }

  for (const [idx, issue] of liveIssues.entries()) {
    out.push({
      id: `live:issue:${idx}:${issue.code}`,
      subject: issue.parameterName
        ? { kind: "param", id: issue.parameterName }
        : issue.typeName
          ? { kind: "type", id: issue.typeName }
          : { kind: "capture", id: issue.code },
      text: issue.message,
      blocking: issue.severity === "Error",
    });
  }

  return out;
}

/** A causal slice of the family: clicking any physical part filters the right-hand param grid & JSON. */
export interface PartSlice {
  readonly id: string;
  readonly kind: "all" | "part" | "connector" | "toggle" | "form" | "nested" | "param";
  readonly label: string;
  readonly shortLabel: string;
  readonly relatedParams: readonly string[];
  readonly jsonPart?: "connectors" | "forms" | "nested" | "parameters";
  readonly jsonId?: string;
  readonly trace: string;
}

/** Build causal part slices dynamically for HCB, CAP, OR any arbitrary live captured Revit family! */
export function buildPartSlices(
  env: Env,
  uses: ReadonlyMap<string, readonly Use[]>,
): readonly PartSlice[] {
  const { spec } = env;
  const allNames = Object.keys(spec.parameters);
  const existing = (candidates: readonly string[]) =>
    candidates.filter((name) => name in spec.parameters);

  const slices: PartSlice[] = [
    {
      id: "all",
      kind: "all",
      label: `Whole Unit (${allNames.length} params)`,
      shortLabel: `Whole Unit`,
      relatedParams: allNames,
      trace: `${spec.family.name} · ${allNames.length} params · ${Object.keys(spec.connectors).length} connectors · ${Object.keys(spec.forms).length} forms`,
    },
  ];

  if (isHcbSpec(spec)) {
    const mixing = !!evaluate(env, "Mixing Box");
    const oaTop = !!evaluate(env, "Mixing Box OA Top");
    slices.push(
      {
        id: "cabinet",
        kind: "form",
        label: "Cabinet Envelope (p.6 A·B·C)",
        shortLabel: "Cabinet",
        jsonPart: "forms",
        jsonId: "cabinet",
        relatedParams: existing([
          "PE_G_Dim_Length1",
          "PE_G_Dim_Width1",
          "PE_G_Dim_Height1",
          "Return Opening Width",
          "Return Opening Height",
          "Return Opening Top Offset",
        ]),
        trace: `Cabinet A=${shown(env, "PE_G_Dim_Length1")} × B=${shown(env, "PE_G_Dim_Width1")} × C=${shown(env, "PE_G_Dim_Height1")} → 6 refPlanes → form:cabinet`,
      },
      {
        id: "duct-supplyair",
        kind: "connector",
        label: "Supply Duct & Collar (p.6 J·K·L·M)",
        shortLabel: "Supply Duct",
        jsonPart: "connectors",
        jsonId: "duct-supplyair",
        relatedParams: existing([
          "Supply Opening Width",
          "Supply Opening Height",
          "Supply Opening Side Offset",
          "Supply Opening Top Offset",
          "PE_M_Fan_AirFlow",
        ]),
        trace: `Supply M=${shown(env, "Supply Opening Width")} × J=${shown(env, "Supply Opening Height")} (K=${shown(env, "Supply Opening Side Offset")}, top=${shown(env, "Supply Opening Top Offset")}) → form:supply-collar → duct-supplyair`,
      },
      {
        id: "mixing-box",
        kind: "form",
        label: "Mixing Box & Outside Air",
        shortLabel: "Mixing Box & OA",
        jsonPart: "forms",
        jsonId: "mixing-box",
        relatedParams: existing([
          "Mixing Box",
          "Mixing Box OA Top",
          "Mixing Box OA Top Shown",
          "Mixing Box OA Bottom Shown",
          "Mixing Box Model",
          "Mixing Box Length",
          "Mixing Box Width",
          "Mixing Box Height",
          "Mixing Box Duct Width",
          "Mixing Box Duct Height",
          "Mixing Box Opening Inset",
          "Return Connection Width",
          "Return Connection Height",
        ]),
        trace: mixing
          ? `Mixing Box = Yes → OA ${oaTop ? "Top" : "Bottom"} shown → Return Conn W = ${shown(env, "Return Connection Width")} → duct-returnair + duct-outsideair-${oaTop ? "top" : "bottom"}`
          : `Mixing Box = No → solid hidden · Return Conn W = ${shown(env, "Return Connection Width")} · HAZARD: 2 OA connectors still active in Revit`,
      },
      {
        id: "electrical-powerbalanced",
        kind: "connector",
        label: "Power & Control Box",
        shortLabel: "Power",
        jsonPart: "connectors",
        jsonId: "electrical-powerbalanced",
        relatedParams: existing([
          "PE_E___Voltage",
          "PE_E___MCA",
          "PE_E___MOCP",
          "PE_E___NumberOfPoles",
          "PE_E___ApparentPower",
          "PE_E___Phase",
          "PE_E___Frequency",
          "Control Box Width",
          "Control Box Height",
          "Control Box Depth",
          "Control Box Top Offset",
          "Control Box Side Offset",
        ]),
        trace: `Voltage=${shown(env, "PE_E___Voltage") || "blank"} · MCA=${shown(env, "PE_E___MCA") || "blank"} → ApparentPower=${shown(env, "PE_E___ApparentPower")} → electrical-powerbalanced`,
      },
      {
        id: "pipe-drain",
        kind: "connector",
        label: "Condensate Drain (Offsets EST)",
        shortLabel: "Drain",
        jsonPart: "connectors",
        jsonId: "pipe-drain",
        relatedParams: existing([
          "Drain Connection Size",
          "Drain Offset From Return",
          "Drain Elevation",
        ]),
        trace: `Drain 3/4" FPT (fixed) · Offset=${shown(env, "Drain Offset From Return")} [EST] · Elev=${shown(env, "Drain Elevation")} [EST] → pipe-drain`,
      },
      {
        id: "clearances",
        kind: "nested",
        label: "Service & Electrical Clearances (p.7)",
        shortLabel: "Clearances",
        jsonPart: "nested",
        jsonId: "clearance-side-controls",
        relatedParams: existing([
          "Clearance Side Depth",
          "Clearance Electrical Width",
          "Clearance Electrical Depth",
          "Clearance Bottom Depth",
        ]),
        trace: `p.7 B Side=${shown(env, "Clearance Side Depth")} · Elec=${shown(env, "Clearance Electrical Width")}×${shown(env, "Clearance Electrical Depth")} · Bottom=${shown(env, "Clearance Bottom Depth")} [EST] → 4 nested clearances`,
      },
    );
    return slices;
  }

  if (isCapSpec(spec)) {
    const opt =
      CAP_DISCHARGE_OPTIONS.find((d) => d.code === num(evaluate(env, "Discharge Option"))) ??
      CAP_DISCHARGE_OPTIONS[2]!;
    slices.push(
      {
        id: "cabinet",
        kind: "form",
        label: "Coil & Blower Cabinet",
        shortLabel: "Cabinet",
        jsonPart: "forms",
        jsonId: "coil-section",
        relatedParams: existing([
          "PE_G_Dim_Length1",
          "PE_G_Dim_Width1",
          "PE_G_Dim_Height1",
          "Coil Section Length",
          "Blower Section Length",
          "Return Opening Width",
          "Return Opening Height",
        ]),
        trace: `L=${shown(env, "PE_G_Dim_Length1")} (Coil ${shown(env, "Coil Section Length")} + Blower ${shown(env, "Blower Section Length")}) × W=${shown(env, "PE_G_Dim_Width1")} × H=${shown(env, "PE_G_Dim_Height1")}`,
      },
      {
        id: "duct-supplyair",
        kind: "connector",
        label: `Supply Discharge Hinge (${opt.letter} · #${opt.code})`,
        shortLabel: "Supply Duct",
        jsonPart: "connectors",
        jsonId: "duct-supplyair",
        relatedParams: existing([
          "Discharge",
          "Discharge Fixed",
          "Discharge Option",
          "Discharge Letter",
          "Discharge Datum Offset",
          "Supply Hinge Y",
          "Supply Hinge Z",
          "Supply Tip Y",
          "Supply Tip Z",
          "Supply Collar Depth",
          "Supply Opening Width",
          "Supply Opening Height",
          "Supply Opening Side Offset",
          "Supply Opening Top Offset",
        ]),
        trace: `Discharge=${env.discharge} → Option=${opt.code} (${opt.letter}: ${opt.face}) → Hinge(${shown(env, "Supply Hinge Y")}, ${shown(env, "Supply Hinge Z")}) → line:line-1.end → duct-supplyair`,
      },
      {
        id: "electrical-powerbalanced",
        kind: "connector",
        label: "Electrical Power",
        shortLabel: "Power",
        jsonPart: "connectors",
        jsonId: "electrical-powerbalanced",
        relatedParams: existing([
          "PE_E___Voltage",
          "PE_E___MCA",
          "PE_E___MOCP",
          "PE_E___FLA",
          "PE_E___NumberOfPoles",
          "PE_E___ApparentPower",
        ]),
        trace: `Voltage=${shown(env, "PE_E___Voltage") || "blank"} · MCA=${shown(env, "PE_E___MCA") || "blank"} → ApparentPower=${shown(env, "PE_E___ApparentPower")} → electrical-powerbalanced`,
      },
      {
        id: "pipe-drain-primary",
        kind: "connector",
        label: "Coil & Drain Piping",
        shortLabel: "Piping & Drain",
        jsonPart: "connectors",
        jsonId: "pipe-drain-primary",
        relatedParams: allNames.filter((n) => /CHW|HW|Drain|Coil/i.test(n)),
        trace: `CHW/HW Supply & Return + Primary/Secondary Drain on piping face`,
      },
      {
        id: "clearances",
        kind: "nested",
        label: "Piping & Opposite Clearances",
        shortLabel: "Clearances",
        jsonPart: "nested",
        jsonId: "clearance-piping-side",
        relatedParams: existing([
          "Clearance Piping Side Depth",
          "Clearance Opposite Side Depth",
          "PE_G_Dim_Width1",
          "PE_G_Dim_Length1",
        ]),
        trace: `Piping side = 1×W (${shown(env, "PE_G_Dim_Width1")}) · Opposite = 24in → 2 nested clearances`,
      },
    );
    return slices;
  }

  // Generic live-captured Revit family: derive causal slices directly from real connectors, forms, nested & dims!
  const dimParams = allNames.filter(
    (n) =>
      n.startsWith("PE_G_Dim") ||
      /^(Length|Width|Height|Depth|Diameter|Radius)/i.test(n) ||
      (uses.get(n)?.some((u) => u.kind === "dimension") ?? false),
  );
  if (dimParams.length > 0) {
    slices.push({
      id: "cabinet",
      kind: "form",
      label: `Geometry & Dimensions (${dimParams.length})`,
      shortLabel: "Cabinet",
      jsonPart: Object.keys(spec.forms)[0] ? "forms" : undefined,
      jsonId: Object.keys(spec.forms)[0],
      relatedParams: dimParams,
      trace: `${Object.keys(spec.forms).length} forms · ${Object.keys(spec.dimensions).length} labeled dimensions · ${dimParams.length} size params`,
    });
  }

  for (const [id, c] of Object.entries(spec.connectors)) {
    const refs = new Set<string>();
    for (const r of [c.width, c.height, c.diameter, ...Object.values(c.associate ?? {})]) {
      const p = paramRef(r);
      if (p && p in spec.parameters) refs.add(p);
    }
    // Also pull upstream formula inputs for any wired param
    const initialRefs = Array.from(refs);
    for (const p of initialRefs) {
      const f = spec.parameters[p]?.formula;
      if (f) for (const dep of mentionedIn(f, allNames)) refs.add(dep);
    }
    const list = [...refs];
    slices.push({
      id,
      kind: "connector",
      label: connectorName(id, c),
      shortLabel: connectorName(id, c),
      jsonPart: "connectors",
      jsonId: id,
      relatedParams: list.length
        ? list
        : allNames.filter(
            (n) =>
              roleOf(n, spec.parameters[n]!, uses.get(n)) ===
              (c.domain === "Electrical" ? "electrical" : "connectors"),
          ),
      trace: `${c.domain} · ${c.systemType} on ${c.on} · wired: ${list.join(", ") || "none"}`,
    });
  }

  const elecParams = allNames.filter(
    (n) => roleOf(n, spec.parameters[n]!, uses.get(n)) === "electrical",
  );
  if (
    elecParams.length > 0 &&
    !Object.values(spec.connectors).some((c) => c.domain === "Electrical")
  ) {
    slices.push({
      id: "electrical",
      kind: "part",
      label: `Electrical (${elecParams.length})`,
      shortLabel: "Power",
      relatedParams: elecParams,
      trace: `${elecParams.length} electrical parameters · no electrical connector detected`,
    });
  }

  const clearParams = allNames.filter((n) => /Clearance/i.test(n));
  if (clearParams.length > 0 || Object.keys(spec.nested).length > 0) {
    const nestedParams = new Set<string>(clearParams);
    for (const n of Object.values(spec.nested))
      for (const ref of Object.values(n.associate ?? {})) {
        const p = paramRef(ref);
        if (p) nestedParams.add(p);
      }
    slices.push({
      id: "clearances",
      kind: "nested",
      label: `Clearances & Nested (${Object.keys(spec.nested).length})`,
      shortLabel: "Clearances",
      jsonPart: Object.keys(spec.nested)[0] ? "nested" : undefined,
      jsonId: Object.keys(spec.nested)[0],
      relatedParams: [...nestedParams],
      trace: `${Object.keys(spec.nested).length} nested families · ${nestedParams.size} linked params`,
    });
  }

  return slices;
}

/** Short stable FNV-1a hash (7 hex chars) for plan bases and receipts. */
export function revOf(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return ((h >>> 0).toString(16) + "0000000").slice(0, 7);
}
