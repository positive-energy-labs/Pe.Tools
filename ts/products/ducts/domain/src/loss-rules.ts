import type { LookupPoint } from "./loss-grid.ts";
import type { Section } from "./loss-physics.ts";

export interface Port {
  shape: string;
  section: Section | null;
  widthIn?: number | null;
  heightIn?: number | null;
}

export interface FittingFacts {
  kind: "fitting" | "accessory";
  family: string | null;
  type?: string | null;
  partType: string | null;
  rOverD: number | null;
  centerRadiusIn?: number | null;
  junction?: { branch: Port; straight: Port; leg: "Cb" | "Cs" };
  converging?: boolean;
  bullhead?: boolean;
  aoOverA1: number | null;
  angleDeg?: number | null;
  inputError?: string;
  note?: string;
  inlet: Port;
  outlet: Port | null;
  main: Port | null;
  abOverAc: number | null;
  takeoff: boolean;
}

export interface Flows {
  q: number;
  qb?: number;
  qc?: number;
  qs?: number;
}

export type Leg = "C" | "Cb" | "Cs";

export interface LossRule {
  key: string;
  family: string;
  type: string;
  cond: string;
  table: string;
  options: readonly string[];
  tableNote?: string;
  unsupported?: string;
  angleFactor?: boolean;
  standIn?: string;
  basis: string;
  when(f: FittingFacts, flows: Flows): boolean;
  input(
    f: FittingFacts,
    flows: Flows,
    table: string,
    leg: Leg,
  ): {
    res: string;
    branchLossInterpolation?: boolean;
    x: number;
    y?: number;
    z?: number;
    factor?: number | ((at: LookupPoint) => number);
    note?: string;
    refuse?: string;
  };
  fallback?: string;
  basisOf(f: FittingFacts, flows: Flows, leg: Leg): { section: Section | null; cfm: number };
}

const ELBOWS = ["CD3-2", "CD3-21", "CD3-9", "CD3-1", "CD3-11", "CD3-10"] as const;
const TAPS = ["SD5-9", "SD5-10", "SD5-11", "SD5-12", "SD5-13", "SD5-1", "SD5-2"] as const;
const CONVERGING_RECT = ["ER5-1", "ER5-2", "ER5-3"] as const;
const TRANSITIONS = ["SR4-3", "SR4-1", "SR4-2", "SD4-2", "SD4-1"] as const;
const VANED = [
  "CR3-14",
  "CR3-15",
  "CR3-16",
  "CR3-9",
  "CR3-10",
  "CR3-11",
  "CR3-12",
  "CR3-13",
] as const;

const near = (a: number | null, b: number) => a != null && Math.abs(a - b) < 1e-3;
const elbow = (f: FittingFacts) => f.partType === "Elbow" && f.inlet.shape === "round";
const dIn = (f: FittingFacts) => f.inlet.section?.dhIn ?? NaN;
const inletBasis = (f: FittingFacts, flows: Flows) => ({ section: f.inlet.section, cfm: flows.q });
const outletBasis = (f: FittingFacts, flows: Flows) => ({
  section: f.outlet?.section ?? null,
  cfm: flows.q,
});
const roundTo = (f: FittingFacts) => f.inlet.shape === "round" && f.outlet?.shape === "round";
const toRect = (f: FittingFacts) =>
  f.inlet.shape === "round" && f.outlet != null && f.outlet.shape !== "round";
const fromRect = (f: FittingFacts) => f.inlet.shape !== "round" && f.outlet?.shape === "round";
const rectTo = (f: FittingFacts) =>
  f.inlet.shape === "rectangular" && f.outlet?.shape === "rectangular";
const assumedTurnPlaneWidthIn = (port: Port) => port.widthIn ?? NaN;
const elbowAspectRatio = (port: Port) => (port.heightIn ?? NaN) / assumedTurnPlaneWidthIn(port);
const mitered = (f: FittingFacts) =>
  f.partType === "Elbow" && f.inlet.shape === "rectangular" && /mitered/i.test(f.family ?? "");
const vaned = (f: FittingFacts) => /vane/i.test(f.family ?? "");
const transition = (f: FittingFacts) => f.partType === "Transition";
const elbowInput = (f: FittingFacts, _flows: Flows, table: string) =>
  table === "CD3-12" ? { res: "Co", x: f.rOverD ?? NaN } : { res: "Co", x: dIn(f) };
const angleInput = (f: FittingFacts) => ({ res: "Co", x: f.angleDeg ?? NaN, y: f.aoOverA1 ?? NaN });
const areaOf = (p: Port | null | undefined) => p?.section?.areaFt2 ?? NaN;
const tapAbAc = (f: FittingFacts) => f.abOverAc ?? areaOf(f.inlet) / areaOf(f.main);
const ratio = (v: number) => +v.toFixed(3);
const pastCommon = (table: string, abAc: number, asAc = 1) =>
  abAc > 1 + 1e-6 || asAc > 1 + 1e-6
    ? `Ab/Ac ${ratio(abAc)}, As/Ac ${ratio(asAc)}: a branch or straight larger than its round common is outside ${table}, which states area ratios up to 1`
    : undefined;

const atTableVelocity =
  (q: number, a: number, pick: (at: LookupPoint) => readonly [number?, number?]) =>
  (at: LookupPoint) => {
    const [qt = q, ta = a] = pick(at);
    return qt === q && ta === a ? 1 : (qt / ta / (q / a)) ** 2;
  };

const smallRadius = (f: FittingFacts) =>
  elbow(f) &&
  dIn(f) >= 3 &&
  dIn(f) <= 10 &&
  (near(f.rOverD, 1) || near(f.rOverD, 1.5)) &&
  (!f.outlet || (roundTo(f) && dIn(f) === f.outlet.section?.dhIn));

const elbowAngles = [90, 60, 45, 30] as const;
const angleOf = (f: FittingFacts) =>
  elbowAngles.find((a) => Math.abs((f.angleDeg ?? NaN) - a) < 0.01);
const smoothByAngle = { 90: "CD3-1", 60: "CD3-1", 45: "CD3-3", 30: "CD3-1" };
const goreByAngle = { 90: "CD3-12", 60: "CD3-13", 45: "CD3-14", 30: null };
const miterByAngle = { 90: "CD3-15", 60: "CD3-16", 45: "CD3-17", 30: "CD3-18" };

export function matchRule(f: FittingFacts, flows: Flows): LossRule | undefined {
  const rule = LOSS_RULES.find((r) => r.when(f, flows));
  if (!rule) return;
  if (!smallRadius(f)) {
    if (
      rule.key !== "elbow-075d" &&
      rule.key !== "elbow-1d-gt10" &&
      rule.key !== "elbow-round-radius"
    )
      return rule;
    return {
      ...rule,
      tableNote: `No matching smooth table at ${dIn(f)} in, r/D ${f.rOverD}, ${f.angleDeg == null ? "unknown angle" : ratio(f.angleDeg) + "°"}. Using ${rule.table} (90° ${rule.type}) as a stand-in`,
    };
  }
  const name = `${f.family ?? ""} ${f.type ?? ""}`;
  const angle = angleOf(f);
  const one = near(f.rOverD, 1);
  const explicit = /gore|mit(?:er|re)|pleat|segment|piece|corrugat|flex|flat.back|vane/i.test(name);
  const constructionTable = () => {
    if (!explicit) {
      if (!one) return angle ? smoothByAngle[angle] : "CD3-1";
      if (angle === 45) return "CD3-4";
      return "CD3-2";
    }
    if (!angle || /vane/i.test(name)) return null;
    if (/\b3[ -]*gore/i.test(name) && (!one || angle === 90)) return goreByAngle[angle];
    if (/\b5[ -]*gore/i.test(name) && angle === 90) return one ? "CD3-21" : "CD3-9";
    return /mit(?:er|re)/i.test(name) ? miterByAngle[angle] : null;
  };
  const table = constructionTable();
  if (!table)
    return {
      ...rule,
      unsupported: `No supported construction table for ${name.trim()} at ${f.angleDeg}°`,
    };
  const angleFactor = !explicit && angle !== 90 && angle !== 45 && f.angleDeg != null;
  const standIn = one ? "CD3-2" : angle === 60 ? "CD3-13" : angle === 30 ? "CD3-18" : undefined;
  const source =
    explicit || /smooth|die[ -]*stamp/i.test(name)
      ? "model construction"
      : "default assumption of smooth die-stamped construction";
  return {
    ...rule,
    table,
    angleFactor,
    standIn: !explicit && (angleFactor || angle === 45) ? standIn : undefined,
    options: [...new Set([rule.table, ...rule.options])],
    tableNote: `Round elbow uses ${table}${angleFactor ? " at 90° × CR3-1 K (assumed rectangular angle correction)" : ""} from ${source}${f.angleDeg == null ? ", angle absent and 90° assumed" : ""}`,
  };
}

export const LOSS_RULES: readonly LossRule[] = [
  {
    key: "elbow-1d-le10",
    family: "Round Elbow",
    type: "1 D",
    cond: "3 to 10 in",
    table: "CD3-2",
    options: [...ELBOWS, "CD3-4", "CD3-12", ...Object.values(miterByAngle)],
    basis: "Pv of the elbow",
    when: (f) => smallRadius(f) && near(f.rOverD, 1),
    input: elbowInput,
    basisOf: inletBasis,
  },
  {
    key: "elbow-1d-gt10",
    family: "Round Elbow",
    type: "1 D 5 gore",
    cond: "D > 10 in",
    table: "CD3-21",
    options: ELBOWS,
    basis: "Pv of the elbow",
    when: (f) => elbow(f) && near(f.rOverD, 1) && dIn(f) > 10,
    input: elbowInput,
    basisOf: inletBasis,
  },
  {
    key: "elbow-075d",
    family: "Round Elbow",
    type: "0.75 D 3 gore",
    cond: "",
    table: "CD3-12",
    options: ["CD3-12", ...ELBOWS],
    basis: "Pv of the elbow",
    when: (f) => elbow(f) && near(f.rOverD, 0.75),
    input: elbowInput,
    basisOf: inletBasis,
  },
  ...elbowAngles.map(
    (angle): LossRule => ({
      key: `elbow-15d-${angle}-le10`,
      family: "Round Elbow",
      type: "1.5 D die stamped by default",
      cond: `${angle} degrees, 3 to 10 in`,
      table: smoothByAngle[angle],
      options: [
        miterByAngle[angle],
        ...(goreByAngle[angle] ? [goreByAngle[angle]] : []),
        ...(angle === 90 ? ["CD3-9"] : []),
      ],
      basis: "Pv of the elbow",
      when: (f) => smallRadius(f) && near(f.rOverD, 1.5) && angleOf(f) === angle,
      input: elbowInput,
      basisOf: inletBasis,
    }),
  ),
  {
    key: "elbow-15d-smooth",
    family: "Round Elbow",
    type: "smooth radius (assumed)",
    cond: "r/D 1.5, 3 to 10 in, measured angle without an exact rule",
    table: "CD3-1",
    options: [],
    basis: "Pv of the elbow, CD3-1 Co × CR3-1 Kθ",
    when: (f) =>
      smallRadius(f) &&
      near(f.rOverD, 1.5) &&
      !angleOf(f) &&
      (f.angleDeg ?? 0) > 0 &&
      f.angleDeg! <= 180,
    input: elbowInput,
    basisOf: inletBasis,
  },
  {
    key: "elbow-round-radius",
    family: "Round Elbow",
    type: "3 gore",
    cond: "r/D 1.5 to 2; 90 degrees",
    table: "CD3-12",
    options: ["CD3-12"],
    basis: "Pv of the elbow",
    when: (f) =>
      elbow(f) &&
      f.rOverD != null &&
      (f.rOverD > 1.5 || dIn(f) > 10) &&
      f.rOverD >= 1.5 &&
      f.rOverD <= 2 &&
      f.angleDeg != null &&
      Math.abs(f.angleDeg - 90) < 0.01,
    input: elbowInput,
    basisOf: inletBasis,
  },
  {
    key: "elbow-rect-radius",
    family: "Rectangular Elbow - Radius",
    type: "smooth radius without vanes",
    cond: "measured radius and angle",
    table: "CR3-1",
    angleFactor: true,
    options: ["CR3-1"],
    basis: "Pv of the elbow; Cp times angle factor K",
    when: (f) =>
      f.partType === "Elbow" &&
      f.inlet.shape === "rectangular" &&
      /radius/i.test(f.family ?? "") &&
      !vaned(f) &&
      (f.centerRadiusIn ?? 0) > 0 &&
      f.angleDeg != null &&
      f.angleDeg > 0 &&
      f.angleDeg <= 180,
    input: (f) => ({
      res: "Cp",
      x: elbowAspectRatio(f.inlet),
      y: (f.centerRadiusIn ?? NaN) / assumedTurnPlaneWidthIn(f.inlet),
    }),
    basisOf: inletBasis,
  },
  {
    key: "tee-round",
    family: "Round Tee",
    type: "plain 90 degree",
    cond: "entered from the run",
    table: "SD5-9",
    options: ["SD5-9", "SD5-10"],
    basis: "branch Pv on Cb; straight outlet Pv on Cs",
    when: (f, flows) =>
      f.partType === "Tee" &&
      f.inlet.shape === "round" &&
      !!f.junction &&
      !f.converging &&
      (flows.qc ?? 0) > 0,
    input: (f, flows, table) =>
      f.junction!.leg === "Cb"
        ? {
            res: "Cb",
            branchLossInterpolation: table === "SD5-9",
            x: flows.qb! / flows.qc!,
            y: f.junction!.branch.section!.areaFt2 / f.inlet.section!.areaFt2,
          }
        : {
            res: "Cs",
            x: flows.qs! / flows.qc!,
            y: f.junction!.straight.section!.areaFt2 / f.inlet.section!.areaFt2,
          },
    basisOf: (f, flows) => ({ section: f.outlet?.section ?? null, cfm: flows.q }),
  },
  {
    key: "tee-rect",
    family: "Rectangular Tee",
    type: "plain 90 degree",
    cond: "diverging from the run, As = Ac",
    table: "SR5-5",
    options: [],
    basis: "Pv of this outlet",
    when: (f, flows) =>
      f.inlet.shape === "rectangular" && !!f.junction && !f.converging && (flows.qc ?? 0) > 0,
    input: (f, flows) => {
      const a = areaOf(f.junction?.branch) / areaOf(f.inlet);
      const s = areaOf(f.junction?.straight) / areaOf(f.inlet);
      const res = f.junction?.leg ?? "Cb";
      return {
        res,
        x: flows.q / flows.qc!,
        ...(res === "Cb" ? { y: a } : {}),
        refuse:
          s === 1 && a >= 0.01 && a <= 1
            ? undefined
            : `requires As/Ac 1 and Ab/Ac 0.01..1, saw As/Ac ${ratio(s)} and Ab/Ac ${ratio(a)}`,
      };
    },
    basisOf: outletBasis,
  },
  {
    key: "tee-bullhead-rect",
    family: "Rectangular Tee",
    type: "bullhead without vanes",
    cond: "diverging into equal arms",
    table: "SR5-15",
    options: [],
    basis: "Pv of this arm, treated as branch 1",
    when: (f, flows) =>
      !!f.bullhead && f.partType === "Tee" && !f.converging && rectTo(f) && (flows.qc ?? 0) > 0,
    input: (f, flows) => ({
      res: "Cb1",
      x: flows.q / flows.qc!,
      y: areaOf(f.outlet) / areaOf(f.inlet),
    }),
    basisOf: outletBasis,
  },
  {
    key: "tap-std",
    family: "Round Takeoff",
    type: "Standard",
    cond: "design flow on the branch",
    table: "SD5-9",
    options: TAPS,
    basis: "branch leg: Pv of the branch; straight leg: Pv of the main downstream",
    when: (f, flows) =>
      f.takeoff &&
      !f.converging &&
      !(f.bullhead && f.main?.shape === "round") &&
      (flows.qb ?? 0) > 0 &&
      flows.qc! > 0,
    input: (f, flows, _t, leg) => {
      const qc = flows.qc!;
      if (leg === "Cs") return { res: "Cs", x: flows.qs! / qc, y: 1 };
      return {
        res: "Cb",
        branchLossInterpolation: _t === "SD5-9",
        x: flows.qb! / qc,
        y: f.abOverAc ?? (f.inlet.section?.areaFt2 ?? NaN) / (f.main?.section?.areaFt2 ?? NaN),
      };
    },
    basisOf: (f, flows, leg) =>
      leg === "Cs"
        ? { section: f.main?.section ?? null, cfm: flows.qs! }
        : { section: f.inlet.section, cfm: flows.qb! },
  },
  {
    key: "bullhead-diverging-round",
    family: "Round Tee or Takeoff",
    type: "bullhead, diverging",
    cond: "supply divides between equal round arms",
    table: "SD5-18",
    options: ["SD5-18", "SD5-19"],
    basis: "Pv of this path's main side at its own flow (branch 1)",
    when: (f, flows) =>
      !!f.bullhead &&
      !f.converging &&
      f.main?.shape === "round" &&
      (flows.qb ?? 0) > 0 &&
      (flows.qc ?? 0) > 0,
    input: (f, flows, table) => {
      const x = flows.qb! / flows.qc!;
      const a = areaOf(f.main) / areaOf(f.inlet);
      return {
        res: "Cb1",
        branchLossInterpolation: table === "SD5-18",
        x,
        y: a,
        factor: atTableVelocity(x, a, (at) => [at.x, at.y]),
        note: `bullhead, diverging: this path is branch 1; Ab1/Ac ${ratio(a)}`,
      };
    },
    basisOf: (f, flows) => ({ section: f.main?.section ?? null, cfm: flows.qb! }),
  },
  {
    key: "bullhead-converging-rect",
    family: "Takeoff",
    type: "bullhead, converging",
    cond: "entered from its branch; the rectangular main brings air from both sides",
    table: "ER5-5",
    options: ["ER5-5"],
    basis: "Pv of the larger main stream (branch 1)",
    when: (f, flows) =>
      !!f.bullhead &&
      !!f.converging &&
      f.takeoff &&
      f.main?.shape === "rectangular" &&
      (flows.qb ?? 0) > 0 &&
      (flows.qc ?? 0) > 0,
    input: (f, flows) => {
      const x = flows.qb! / flows.qc!;
      const a = areaOf(f.main) / areaOf(f.inlet);
      return {
        res: "Cb1",
        x,
        y: a,
        factor: atTableVelocity(x, a, (at) => [at.x, at.y]),
        note: `bullhead: branch 1 is the larger of the two main streams; Ab1/Ac ${ratio(a)}`,
      };
    },
    basisOf: (f, flows) => ({ section: f.main?.section ?? null, cfm: flows.qb! }),
  },
  {
    key: "bullhead-converging-round",
    family: "Round Tee or Takeoff",
    type: "bullhead, converging",
    cond: "return joins from equal round arms",
    table: "ED5-4",
    options: ["ED5-4"],
    basis: "Pv of branch 1 (the walked arm on an equal-arm tee, larger stream on a takeoff)",
    when: (f, flows) =>
      !!f.bullhead &&
      !!f.converging &&
      f.main?.shape === "round" &&
      (flows.qb ?? 0) > 0 &&
      (flows.qc ?? 0) > 0,
    input: (f, flows) => {
      const x = flows.qb! / flows.qc!;
      const a = areaOf(f.main) / areaOf(f.inlet);
      return {
        res: "Cb1",
        x,
        y: a,
        z: a,
        factor: atTableVelocity(x, a, (at) => [at.x, at.z]),
        note: `bullhead: branch 1 is ${f.takeoff ? "the larger main stream" : "this path’s arm"}; Ab1/Ac = Ab2/Ac ${ratio(a)}`,
      };
    },
    basisOf: (f, flows) => ({ section: f.main?.section ?? null, cfm: flows.qb! }),
  },
  {
    key: "tap-converging-rect",
    family: "Takeoff",
    type: "converging",
    cond: "air joins a rectangular main",
    table: "ER5-1",
    options: CONVERGING_RECT,
    fallback: "ER5-2",
    basis: "branch leg: Pv of the branch; straight leg: Pv of the main away from the fan",
    when: (f, flows) =>
      f.takeoff &&
      !!f.converging &&
      !f.bullhead &&
      f.main?.shape === "rectangular" &&
      (flows.qb ?? 0) > 0 &&
      (flows.qc ?? 0) > 0,
    input: (f, flows, table, leg) => {
      const abAc = tapAbAc(f);
      const x = (leg === "Cs" ? flows.qs! : flows.qb!) / flows.qc!;
      if (table === "ER5-1") {
        const note = "ER5-1 is a smooth-radius wye; this takeoff is read on it with As = Ac";
        return leg === "Cs"
          ? {
              res: "Cs",
              x,
              y: abAc,
              z: 1,
              factor: atTableVelocity(x, 1, (at) => [at.x, at.z]),
              note,
            }
          : {
              res: "Cb",
              x,
              y: abAc,
              z: 1,
              factor: atTableVelocity(x, abAc, (at) => [at.x, at.y]),
              note,
            };
      }
      const asAc = 1;
      const statedGeometryTolerance = 1e-9;
      if (
        !(
          Math.abs(abAc - 0.5) <= statedGeometryTolerance &&
          Math.abs(asAc - 1) <= statedGeometryTolerance
        )
      )
        return {
          res: leg === "Cs" ? "Cs" : "Cb",
          x: NaN,
          refuse: `${table} is stated for Ab/Ac 0.5, As/Ac 1 (As = Ac); actual Ab/Ac ${ratio(abAc)}, As/Ac ${ratio(asAc)}`,
        };
      const branch =
        table === "ER5-2" && f.inlet.shape !== "round"
          ? "; round-tap table on a rectangular branch"
          : "";
      const note = `${table} is stated for Ab/Ac 0.5, As = Ac; this junction's Ab/Ac is ${ratio(abAc)}${branch}`;
      return leg === "Cs"
        ? { res: "Cs", x, factor: atTableVelocity(x, 1, (at) => [at.x, 1]), note }
        : { res: "Cb", x, factor: atTableVelocity(x, abAc, (at) => [at.x, 0.5]), note };
    },
    basisOf: (f, flows, leg) =>
      leg === "Cs"
        ? { section: f.main?.section ?? null, cfm: flows.qs! }
        : { section: f.inlet.section, cfm: flows.qb! },
  },
  {
    key: "junction-converging-round",
    family: "Round Tee or Takeoff",
    type: "converging",
    cond: "air joins a round main",
    table: "ED5-3",
    options: ["ED5-3"],
    basis: "branch leg: Pv of the branch; straight leg: Pv of the main away from the fan",
    when: (f, flows) =>
      !!f.converging &&
      !f.bullhead &&
      (flows.qb ?? 0) > 0 &&
      (flows.qc ?? 0) > 0 &&
      ((f.takeoff && f.main?.shape === "round") ||
        (f.partType === "Tee" && f.inlet.shape === "round" && !!f.junction)),
    input: (f, flows, _t, leg) => {
      const common = f.takeoff ? f.main : f.inlet;
      const block = (common?.section?.dhIn ?? NaN) > 10 ? "#2" : "";
      const abAc = f.takeoff ? tapAbAc(f) : areaOf(f.junction?.branch) / areaOf(common);
      const asAc = f.takeoff ? 1 : areaOf(f.junction?.straight) / areaOf(common);
      const refuse = pastCommon("ED5-3", abAc, asAc);
      if (refuse)
        return {
          res: `${(f.junction?.leg ?? leg) === "Cs" ? "Cs" : "Cb"}${block}`,
          x: NaN,
          refuse,
        };
      if ((f.junction?.leg ?? leg) === "Cs") {
        const x = flows.qs! / flows.qc!;
        return {
          res: `Cs${block}`,
          x,
          y: abAc,
          z: asAc,
          factor: atTableVelocity(x, asAc, (at) => [at.x, at.z]),
        };
      }
      const x = flows.qb! / flows.qc!;
      return {
        res: `Cb${block}`,
        x,
        y: abAc,
        z: asAc,
        factor: atTableVelocity(x, abAc, (at) => [at.x, at.y]),
      };
    },
    basisOf: (f, flows, leg) =>
      (f.junction?.leg ?? leg) === "Cs"
        ? { section: (f.takeoff ? f.main : f.junction?.straight)?.section ?? null, cfm: flows.qs! }
        : { section: (f.takeoff ? f.inlet : f.junction?.branch)?.section ?? null, cfm: flows.qb! },
  },
  {
    key: "trx-grille",
    family: "Rectangular to Round Transition - Angle",
    type: "Measured angle",
    cond: "expansion into the grille boot (round to rectangular)",
    table: "SR4-3",
    options: TRANSITIONS,
    basis: "Pv downstream (rect outlet at the grille)",
    when: (f) => transition(f) && toRect(f),
    input: angleInput,
    basisOf: outletBasis,
  },
  {
    key: "trx-inlet",
    family: "Rectangular to Round Transition - Angle",
    type: "Measured angle",
    cond: "contraction at the unit outlet (rectangular to round)",
    table: "SD4-2",
    options: TRANSITIONS,
    basis: "Pv downstream (round outlet)",
    when: (f) => transition(f) && fromRect(f),
    input: angleInput,
    basisOf: outletBasis,
  },
  {
    key: "trx-round",
    family: "Round Transition - Angle",
    type: "Measured angle",
    cond: "",
    table: "SD4-1",
    options: TRANSITIONS,
    basis: "Pv downstream (outlet)",
    when: (f) => transition(f) && roundTo(f),
    input: angleInput,
    basisOf: outletBasis,
  },
  {
    key: "elbow-mitered",
    family: "Rectangular Elbow - Mitered",
    type: "",
    cond: "no vanes",
    table: "CR3-6",
    options: ["CR3-6"],
    basis: "Pv of the elbow",
    when: (f) => mitered(f) && !vaned(f),
    input: (f) => ({
      res: "Co",
      x: elbowAspectRatio(f.inlet),
      y: f.angleDeg != null && Math.abs(f.angleDeg - 90) < 1e-8 ? 90 : (f.angleDeg ?? NaN),
    }),
    basisOf: inletBasis,
  },
  {
    key: "elbow-mitered-vaned",
    family: "Rectangular Elbow - Mitered - Double Thickness Vanes",
    type: "",
    cond: "turning vanes",
    table: "CR3-14",
    options: VANED,
    basis: "Pv of the elbow",
    when: (f) => mitered(f) && vaned(f),
    input: () => ({ res: "Co", x: 0 }),
    basisOf: inletBasis,
  },
  {
    key: "trx-rect",
    family: "Rectangular Transition - Angle",
    type: "Measured angle",
    cond: "rectangular to rectangular",
    table: "SR4-1",
    options: TRANSITIONS,
    basis: "Pv downstream (outlet)",
    when: (f) => transition(f) && rectTo(f),
    input: angleInput,
    basisOf: outletBasis,
  },
  {
    key: "damper",
    family: "Mechanical Damper",
    type: "",
    cond: "fully open",
    table: "CD9-1",
    options: ["CD9-1"],
    basis: "Pv of the damper",
    when: (f) =>
      f.kind === "accessory" && isPlainDamper(f.family) && f.inlet.shape !== "rectangular",
    input: () => ({ res: "Co", x: 0, y: 1 }),
    basisOf: inletBasis,
  },
  {
    key: "damper-rect",
    family: "Mechanical Damper",
    type: "rectangular",
    cond: "fully open",
    table: "CR9-1",
    options: ["CR9-1"],
    basis: "Pv of the damper",
    when: (f) =>
      f.kind === "accessory" && isPlainDamper(f.family) && f.inlet.shape === "rectangular",
    input: (f) => ({ res: "Co", x: 0, y: (f.inlet.heightIn ?? NaN) / (f.inlet.widthIn ?? NaN) }),
    basisOf: inletBasis,
  },
];

export const isPlainDamper = (family: string | null) =>
  family != null && /damper/i.test(family) && !/fire|smoke|combination/i.test(family);

export const ruleByKey = (key: string) => LOSS_RULES.find((r) => r.key === key);

export const ruleWords = (rule: Pick<LossRule, "family" | "type" | "cond">) =>
  `${rule.family} ${rule.type} · ${rule.cond.replace("<=", "≤").replace(">=", "≥")}`;
