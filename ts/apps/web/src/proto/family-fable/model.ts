/**
 * Prototype model for the Family Foundry cleanroom round. Everything here reads the real firm
 * specs copied into `./fixtures` (never `.artifacts/` at runtime) and derives the anatomy the
 * variants draw: who uses each parameter, what a formula evaluates to, what a toggle gates.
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
  readonly domain: "Duct" | "Pipe" | "Electrical";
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
export const HCB = JSON.parse(hcbRaw) as FamilySpec;
export const CAP = JSON.parse(capRaw) as FamilySpec;
export const SPECS = { hcb: HCB, cap: CAP } as const;
export type SpecId = keyof typeof SPECS;

export const paramRef = (text?: string) => (text?.startsWith("param:") ? text.slice(6) : null);

/** Where a parameter is used: the anatomy reach of one name. */
export interface Use {
  readonly kind: "connector" | "dimension" | "form" | "nested" | "formula";
  readonly id: string;
  readonly role: string;
}

/** The parameter names a formula reads: longest known name wins at each word start. */
export function mentionedIn(formula: string, names: readonly string[]): ReadonlySet<string> {
  const sorted = names.toSorted((x, y) => y.length - x.length);
  const out = new Set<string>();
  for (let i = 0; i < formula.length; i++) {
    if (i > 0 && /[A-Za-z0-9_]/.test(formula[i - 1]!)) continue;
    const hit = sorted.find(
      (n) => formula.startsWith(n, i) && !/[A-Za-z0-9_]/.test(formula[i + n.length] ?? ""),
    );
    if (hit) (out.add(hit), (i += hit.length - 1));
  }
  return out;
}

export function usesOf(spec: FamilySpec): ReadonlyMap<string, readonly Use[]> {
  const out = new Map<string, Use[]>();
  const add = (name: string | null | undefined, use: Use) => {
    if (!name || !(name in spec.parameters)) return;
    out.set(name, [...(out.get(name) ?? []), use]);
  };
  for (const [id, c] of Object.entries(spec.connectors)) {
    add(paramRef(c.width), { kind: "connector", id, role: "width" });
    add(paramRef(c.height), { kind: "connector", id, role: "height" });
    add(paramRef(c.diameter), { kind: "connector", id, role: "diameter" });
    for (const [prop, ref] of Object.entries(c.associate ?? {}))
      add(paramRef(ref), { kind: "connector", id, role: prop });
  }
  for (const [id, d] of Object.entries(spec.dimensions))
    add(d.label, { kind: "dimension", id, role: d.between.join(" ↔ ") });
  for (const [id, f] of Object.entries(spec.forms))
    add(paramRef(f.visible), { kind: "form", id, role: "visible when" });
  for (const [id, n] of Object.entries(spec.nested))
    for (const [prop, ref] of Object.entries(n.associate))
      add(paramRef(ref), { kind: "nested", id, role: prop });
  const names = Object.keys(spec.parameters);
  for (const [id, def] of Object.entries(spec.parameters))
    if (def.formula)
      for (const name of mentionedIn(def.formula, names))
        if (name !== id) add(name, { kind: "formula", id, role: "feeds" });
  return out;
}

/** Short group word for a parameter: the firm prefix, or the Revit properties group. */
export function groupOf(name: string, def: ParamDef): string {
  if (name.startsWith("PE_E")) return "electrical";
  if (name.startsWith("PE_G_Dim")) return "size";
  if (name.startsWith("PE_G")) return "identity";
  if (name.startsWith("PE_M")) return "performance";
  if (def.dataType === "YesNo") return "toggle";
  if (/Clearance/.test(name)) return "clearance";
  if (/Mixing Box/.test(name)) return "mixing box";
  if (/Supply|Return|Discharge|Collar/.test(name)) return "air openings";
  if (/Drain|CHW|HW|Coil|Pipe/.test(name)) return "piping";
  if (/Control Box/.test(name)) return "control box";
  return "geometry";
}

export const unitOf = (def: ParamDef, sample?: string): string => {
  if (def.dataType === "Length" || def.sharedSpecId?.includes(":length")) return "in";
  const m = sample?.match(/^-?[\d.]+\s*([A-Za-z/]+)$/);
  return m?.[1] ?? "";
};

export type Value = number | boolean | string;
export const num = (v: Value | undefined): number =>
  typeof v === "number" ? v : typeof v === "boolean" ? +v : parseFloat(v ?? "") || 0;

/** `36in`, `1.2625ft`, `208 V` → a number in the family's display unit (inches for lengths). */
export const parseValue = (text: string): Value => {
  const m = text.trim().match(/^(-?[\d.]+)\s*(ft|in|"|')?/);
  if (!m || text.trim() === "") return text;
  if (!/^-?[\d.]+\s*[A-Za-z/"']*$/.test(text.trim())) return text;
  return parseFloat(m[1]!) * (m[2] === "ft" || m[2] === "'" ? 12 : 1);
};

/** What the evaluator reads values from: staged edits over the spec, per type, plus instance toggles. */
export interface Env {
  readonly spec: FamilySpec;
  readonly type: string;
  readonly staged: ReadonlyMap<string, string>;
  readonly instance: Readonly<Record<string, boolean>>;
}
export const cellKey = (type: string, param: string) => `${type}\u0000${param}`;

/** The literal text a type holds for a parameter (staged first), or undefined when it holds none. */
export function literalOf(env: Env, param: string): string | undefined {
  return (
    env.staged.get(cellKey(env.type, param)) ??
    env.spec.types[env.type]?.[param] ??
    env.spec.parameters[param]?.value
  );
}

/**
 * A small Revit-formula evaluator: numbers with units, names with spaces (longest known name wins),
 * `if/and/or/not/sqrt`, arithmetic and comparison. Enough for every formula in the two real specs.
 */
export function evaluate(env: Env, param: string, seen: ReadonlySet<string> = new Set()): Value {
  const def = env.spec.parameters[param];
  if (!def) return 0;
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
    while (src[i] === " ") i++;
  };
  const eat = (s: string) => (ws(), src.startsWith(s, i) ? ((i += s.length), true) : false);
  const primary = (): Value => {
    ws();
    if (eat("(")) {
      const v = expr();
      eat(")");
      return v;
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
      return Math.sqrt(num(args[0]));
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
      else if (eat("/")) v = num(v) / num(unary());
      else return v;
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
    if (eat("=")) return num(a) === num(add());
    return a;
  }
  return expr();
}

const round = (n: number) => (Math.round(n * 100) / 100).toString();
/** How a value reads in a cell: the type's own text when it holds one, a computed one for a formula. */
export function shown(env: Env, param: string): string {
  const def = env.spec.parameters[param];
  if (!def) return "";
  if (def.formula || def.dataType === "YesNo") {
    const v = evaluate(env, param);
    if (typeof v === "boolean") return v ? "Yes" : "No";
    if (typeof v === "string") return v;
    const unit = def.dataType === "Length" ? "in" : param.endsWith("ApparentPower") ? " VA" : "";
    return `${round(v)}${unit}`;
  }
  return literalOf(env, param) ?? "";
}

export const SYSTEM_WORD: Readonly<Record<string, string>> = {
  SupplyAir: "supply air",
  ReturnAir: "return air",
  OtherAir: "outside air",
  Sanitary: "condensate drain",
  PowerBalanced: "power",
  SupplyHydronic: "hydronic supply",
  ReturnHydronic: "hydronic return",
};

/** A human name for a connector id (`duct-outsideair-bottom` → `Outside air, bottom`). */
export function connectorName(id: string, c: Connector): string {
  const tail = id.split("-").slice(2).join(" ");
  const base = SYSTEM_WORD[c.systemType] ?? c.systemType;
  const word = id.includes("chw") ? "chilled water" : id.includes("-hw-") ? "hot water" : base;
  const name = tail && !word.includes(tail) ? `${word}, ${tail}` : word;
  return name[0]!.toUpperCase() + name.slice(1);
}

/** The Yes/No parameter (direct or through a formula) that decides whether a ref plane's geometry exists. */
export function gateOfPlane(spec: FamilySpec, plane: string): string | null {
  for (const f of Object.values(spec.forms)) {
    const gate = paramRef(f.visible);
    if (!gate) continue;
    const planes = [f.start, f.end, ...f.profile.flatMap((p) => p.curves.map((c) => c.on))];
    if (planes.includes(plane)) return gate;
  }
  // A plane named for a gated form belongs to it even when no curve sits on it (an opening face).
  for (const [id, f] of Object.entries(spec.forms)) {
    const gate = paramRef(f.visible);
    const stem = id.replaceAll("-", " ");
    if (gate && plane.toLowerCase().startsWith(stem)) return gate;
  }
  return null;
}

export interface Finding {
  readonly id: string;
  readonly subject: { kind: "connector" | "toggle" | "type" | "param"; id: string };
  readonly text: string;
  readonly blocking: boolean;
}

/** Gut-check findings computed from the spec itself; nothing here is authored by hand. */
export function findingsOf(env: Omit<Env, "type">): readonly Finding[] {
  const { spec } = env;
  const types = Object.keys(spec.types);
  const out: Finding[] = [];
  for (const [id, c] of Object.entries(spec.connectors)) {
    const gate = gateOfPlane(spec, c.on);
    if (gate)
      out.push({
        id: `dangle:${id}`,
        subject: { kind: "connector", id },
        text: `stays when ${gate} is No (Revit cannot hide a connector)`,
        blocking: false,
      });
    for (const [prop, ref] of Object.entries(c.associate ?? {})) {
      const p = paramRef(ref);
      if (!p) continue;
      const zero = types.filter((type) => num(evaluate({ ...env, type }, p)) === 0);
      if (zero.length)
        out.push({
          id: `zero:${id}:${prop}`,
          subject: { kind: "connector", id },
          text: `${prop} is 0 on ${zero.length} of ${types.length} types`,
          blocking: true,
        });
    }
    for (const role of ["width", "height", "diameter"] as const)
      if (c[role] && !paramRef(c[role]))
        out.push({
          id: `hard:${id}:${role}`,
          subject: { kind: "connector", id },
          text: `${role} is a fixed ${c[role]}, not a parameter`,
          blocking: false,
        });
  }
  const full = Math.max(...types.map((t) => Object.keys(spec.types[t]!).length));
  for (const type of types) {
    const held = new Set(Object.keys(spec.types[type]!));
    const staged = [...env.staged.keys()].filter((k) => k.startsWith(`${type}\u0000`)).length;
    const missing = full - held.size - staged;
    if (missing > 0)
      out.push({
        id: `sparse:${type}`,
        subject: { kind: "type", id: type },
        text: `${missing} values other types hold are blank`,
        blocking: false,
      });
  }
  return out;
}

/** Parameters every other type holds a literal for and this one does not. */
export function blanksOf(spec: FamilySpec, type: string): readonly string[] {
  const held = spec.types[type] ?? {};
  const others = Object.entries(spec.types).filter(([t]) => t !== type);
  return Object.keys(spec.parameters).filter(
    (p) => !(p in held) && others.some(([, row]) => p in row),
  );
}
