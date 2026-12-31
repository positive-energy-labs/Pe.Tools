import { GridError, lookupBranchLoss, lookupGrid, type Grids } from "../loss-grid.ts";
import { friction, sectionOf } from "../loss-physics.ts";
import { matchRule, ruleByKey, type FittingFacts, type Leg } from "../loss-rules.ts";
import { ruleFlows, type LegFlows, type Node, type Segment } from "./fitting-facts.ts";

export const IMPLAUSIBLE_ROW_IN_WG = 0.5;
export const IMPLAUSIBLE_FPM = 4000;

export const DEFAULT_DESIGN_FRICTION_RATE = 0.08;

export type LegInput =
  | { kind: "duct"; segment: Segment; lengthFt: number; cfm: number }
  | {
      kind: "fitting";
      fitting: Node;
      facts: FittingFacts;
      flows: LegFlows;
      leg: Leg;
      ruleKey?: string | null;
      statedInWg?: number | null;
    }
  | {
      kind: "drop";
      element: Node;
      cfm: number | null;
      inWg: number | null;
      source: string;
      isDefault?: boolean;
    };

export interface ImplausibleLoss {
  coefficient: number;
  res: string;
  fpm: number;
  cfm: number;
  reasons: ("drop" | "velocity")[];
}

export type LegSource =
  | {
      kind: "friction";
      f: number;
      roughnessFt: number;
      hydraulicDiameterFt: number;
      rateInWgPer100Ft: number | null;
    }
  | {
      kind: "rule";
      rule: string;
      table: string;
      coefficient: number;
      pv: number;
      inputs: {
        res: string;
        x: number;
        y?: number;
        z?: number;
        xLabel: string;
        yLabel?: string;
        zLabel?: string;
      };
      notes: string[];
      standIn?: string;
    }
  | { kind: "drop" | "default"; source: string };

export interface PricedLeg {
  kind: LegInput["kind"];
  elementId: number;
  lossInWg: number | null;
  velocityFpm: number | null;
  source: LegSource | null;
  unpriced: string | null;
  implausible?: ImplausibleLoss;
  lengthFt?: number;
  equivalentFt?: number;
}

export type Choices = Readonly<Record<string, string>>;

const round4 = (n: number) => +n.toFixed(4);

const unpriced = (input: LegInput, reason: string, extra: Partial<PricedLeg> = {}): PricedLeg => ({
  kind: input.kind,
  elementId:
    input.kind === "duct"
      ? input.segment.id
      : input.kind === "fitting"
        ? input.fitting.id
        : input.element.id,
  lossInWg: null,
  velocityFpm: null,
  source: null,
  unpriced: reason,
  ...extra,
});

export const modelTable = (node: Node) =>
  node.loss?.method === "ashrae-table" ? node.loss.table?.trim().toUpperCase() || null : null;

export function priceLeg(input: LegInput, grids: Grids, choices: Choices = {}): PricedLeg {
  if (input.kind === "duct") {
    const s = input.segment;
    const section = sectionOf(s.shape, s.diameterIn, s.widthIn, s.heightIn);
    if (!section) return unpriced(input, `${s.kind} (${s.size}) has no section Pe can use`);
    const f = friction(section, input.cfm, input.lengthFt, s.roughness.valueFt);
    const rate = input.lengthFt > 1e-9 && f.dp > 0 ? (f.dp / input.lengthFt) * 100 : null;
    return {
      kind: "duct",
      elementId: s.id,
      lossInWg: f.dp,
      velocityFpm: f.fpm,
      source: {
        kind: "friction",
        f: f.f,
        roughnessFt: s.roughness.valueFt,
        hydraulicDiameterFt: section.dhIn / 12,
        rateInWgPer100Ft: rate,
      },
      unpriced: null,
      lengthFt: input.lengthFt,
    };
  }
  if (input.kind === "drop") {
    if (input.inWg == null)
      return unpriced(input, `${input.element.kind} has no drop (${input.source})`);
    return {
      kind: "drop",
      elementId: input.element.id,
      lossInWg: input.inWg,
      velocityFpm: null,
      source: { kind: input.isDefault ? "default" : "drop", source: input.source },
      unpriced: null,
    };
  }
  const { fitting: node, facts, leg } = input;
  const flows = ruleFlows(input.flows);
  if (input.statedInWg != null && !facts.takeoff)
    return {
      kind: "fitting",
      elementId: node.id,
      lossInWg: input.statedInWg,
      velocityFpm: null,
      source: { kind: "drop", source: "typed" },
      unpriced: null,
    };
  if (facts.inputError) return unpriced(input, facts.inputError);
  const assigned = input.ruleKey ? ruleByKey(input.ruleKey) : undefined;
  const rule = assigned ?? matchRule(facts, flows);
  if (!rule)
    return unpriced(
      input,
      facts.takeoff
        ? `tap ${node.id} carries no branch flow or its main flow is unknown, no takeoff rule applies`
        : `no rule matches ${node.kind}${node.partType ? ` ${node.partType}` : ""}${facts.family ? ` (${facts.family})` : ""}`,
    );
  const override = choices[rule.key]?.toUpperCase();
  const stored = modelTable(node);
  const chosen = override ?? stored;
  if (!chosen && rule.unsupported) return unpriced(input, rule.unsupported);
  if (chosen && rule.table !== chosen && !rule.options.includes(chosen))
    return unpriced(
      input,
      `${override ? "Chosen" : "Revit"} table ${chosen} has no supported lookup for ${rule.key}`,
    );
  const fallback =
    !chosen && rule.fallback && !grids[rule.table] && grids[rule.fallback] ? rule.fallback : null;
  const angles = grids["CR3-1"]?.K;
  const applyK = rule.angleFactor && (!chosen || rule.table === chosen);
  const standIn =
    !chosen &&
    rule.standIn &&
    (!grids[rule.table]?.Co || (applyK && !angles)) &&
    grids[rule.standIn]?.Co
      ? rule.standIn
      : null;
  const table = chosen ?? standIn ?? fallback ?? rule.table;
  const lookup = rule.input(facts, flows, table, leg);
  if (lookup.refuse) return unpriced(input, `${table} ${lookup.res} not read: ${lookup.refuse}`);
  const grid = grids[table]?.[lookup.res];
  if (!grid) return unpriced(input, `${table} ${lookup.res} is not loaded`);
  let found;
  const rebased: string[] = [];
  try {
    found = lookup.branchLossInterpolation
      ? lookupBranchLoss(grid, lookup.x, lookup.y!)
      : lookupGrid(grid, lookup.x, lookup.y, lookup.z);
    const factor =
      typeof lookup.factor === "function" ? lookup.factor(found.at) : (lookup.factor ?? 1);
    if (typeof lookup.factor === "function" && factor !== 1)
      rebased.push(
        `${lookup.res} x ${+factor.toPrecision(3)}: charged on the velocity the table's own geometry has where it was read`,
      );
    found.value *= factor;
    if (applyK && !standIn) {
      if (!angles) return unpriced(input, "CR3-1 K angle factor is not loaded");
      const angle =
        angles.x.find((a) => Math.abs(a - (facts.angleDeg ?? NaN)) < 1e-8) ?? facts.angleDeg ?? NaN;
      const k = lookupGrid(angles, angle).value;
      const i = angles.x.findIndex((a) => a >= angle);
      const method =
        i > 0 && angle !== angles.x[i]
          ? `linearly interpolated K between ${angles.x[i - 1]}° and ${angles.x[i]}°`
          : "tabulated K";
      rebased.push(
        `${table} ${lookup.res} ${round4(found.value)} × rectangular CR3-1 K(${round4(angle)}°) ${round4(k)}, ${method}`,
      );
      found.value *= k;
    }
  } catch (e) {
    if (e instanceof GridError) return unpriced(input, e.message);
    throw e;
  }
  const basis = rule.basisOf(facts, flows, leg);
  if (!basis.section) return unpriced(input, "no cross-section for the velocity pressure");
  const f = friction(basis.section, basis.cfm, 0);
  const reasons: ImplausibleLoss["reasons"] = [];
  if (Math.abs(found.value * f.pv) > IMPLAUSIBLE_ROW_IN_WG) reasons.push("drop");
  if (f.fpm > IMPLAUSIBLE_FPM) reasons.push("velocity");
  const standInNote = standIn
    ? `${rule.table}${applyK ? " × CR3-1 K" : ""} unavailable at ${round4(facts.angleDeg!)}°, using ${standIn} (${grids[standIn]!.Co!.title}) as a stand-in`
    : null;
  const source: LegSource = {
    kind: "rule",
    rule: rule.key,
    table,
    coefficient: found.value,
    pv: f.pv,
    inputs: {
      res: lookup.res,
      x: lookup.x,
      ...(lookup.y == null ? {} : { y: lookup.y }),
      ...(lookup.z == null ? {} : { z: lookup.z }),
      xLabel: grid.xLabel,
      ...(grid.yLabel ? { yLabel: grid.yLabel } : {}),
      ...(grid.zLabel ? { zLabel: grid.zLabel } : {}),
    },
    ...(standInNote ? { standIn: standInNote } : {}),
    notes: [
      ...(override
        ? [
            `explicit rule choice ${override}${stored && stored !== override ? ` overrides Revit table ${stored}` : ""}`,
          ]
        : [stored ? `Revit table on fitting ${node.id}` : `default table for ${rule.key}`]),
      ...(standInNote ? [standInNote] : !chosen && rule.tableNote ? [rule.tableNote] : []),
      ...found.notes,
      ...rebased,
      ...(fallback ? [`${rule.table} is not served; its fallback ${fallback} priced`] : []),
      ...(lookup.note ? [lookup.note] : []),
      ...(facts.note ? [facts.note] : []),
    ],
  };
  if (reasons.length) {
    const why = reasons.map((r) =>
      r === "drop"
        ? `${round4(found.value * f.pv)} in-wg, magnitude over ${IMPLAUSIBLE_ROW_IN_WG}`
        : `velocity over ${IMPLAUSIBLE_FPM} fpm`,
    );
    const common = facts.inlet.section;
    const flow = `${Math.round(f.fpm)} fpm (${Math.round(basis.cfm)} cfm)`;
    const path = facts.bullhead ? "arm" : facts.junction?.leg === "Cs" ? "straight" : "branch";
    const sizes =
      facts.partType === "Tee" &&
      facts.inlet.shape === "round" &&
      facts.outlet?.shape === "round" &&
      common &&
      flows.qc
        ? `${round4(common.dhIn)} in common at ${Math.round(flows.qc / common.areaFt2)} fpm (${Math.round(flows.qc)} cfm), ${round4(basis.section.dhIn)} in ${path} at ${flow}`
        : flow;
    return unpriced(
      input,
      `implausible loss at ${rule.family} ${node.id}, ${sizes}. Rule ${rule.key} uses ${table} ${lookup.res} ${round4(found.value)} (${why.join(", ")})`,
      {
        velocityFpm: f.fpm,
        source,
        implausible: {
          coefficient: found.value,
          res: lookup.res,
          fpm: f.fpm,
          cfm: basis.cfm,
          reasons,
        },
      },
    );
  }
  return {
    kind: "fitting",
    elementId: node.id,
    lossInWg: found.value * f.pv,
    velocityFpm: f.fpm,
    source,
    unpriced: null,
  };
}

export function equivalentFeet(
  legs: readonly PricedLeg[],
  designRate = DEFAULT_DESIGN_FRICTION_RATE,
): (number | null)[] {
  const rates = legs.map((l) => (l.source?.kind === "friction" ? l.source.rateInWgPer100Ft : null));
  const refRate = (i: number) => {
    for (let k = i - 1; k >= 0; k--) if (rates[k] != null) return rates[k]!;
    for (let k = i + 1; k < legs.length; k++) if (rates[k] != null) return rates[k]!;
    return designRate;
  };
  return legs.map((l, i) => {
    if (l.lossInWg == null) return null;
    if (l.kind === "duct") return l.equivalentFt ?? l.lengthFt ?? 0;
    if (l.source?.kind !== "rule") return null;
    return Math.max(0, (l.lossInWg / refRate(i)) * 100);
  });
}
