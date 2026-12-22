import type { DuctsPriceRow } from "@pe/ducts-contract/duct-systems/ducts-read";
import type { FanClaim } from "@pe/ducts-contract/fans/fans-inputs";
import type { Leg, Calc as FanCalc } from "@pe/ducts-contract/fans/fan-calc";

export type Calc = Omit<FanCalc, "claim"> & { claim: FanClaim };
export type Row = DuctsPriceRow;
export type Provisional = {
  worst: "near-miss" | "stretched" | "anomalous";
  count: number;
  findingIds: string[];
} | null;

export interface CalcRun {
  key: string;
  unit: number;
  port: number;
  mark: string;
  side: "supply" | "return";
  end: Calc["paths"][number]["end"];
  terminal: number | null;
  path: number[];
  rows: Row[];
  total: number | null;
  knownInWg: number;
  tel: number;
  blockerIds: string[];
}

const rateOf = (dp: number | null, lengthFt: number) =>
  dp != null && lengthFt > 1e-9 && dp > 0 ? (dp / lengthFt) * 100 : undefined;

export function rowOf(leg: Leg, calc: Calc): Row {
  const e = leg.evidence;
  const fitting = calc.fittings.find((f) => f.elementId === leg.elementId);
  const blocker = calc.blockers.find((b) => b.elementId === leg.elementId);
  const rate = e.kind === "friction" ? rateOf(leg.lossInWg, e.lengthFt) : undefined;
  return {
    id: leg.elementId,
    kind: leg.kind === "duct" ? "friction" : leg.kind === "terminal" ? "terminal" : "fitting",
    dp: leg.lossInWg,
    desc: leg.lossSource.ref,
    eqFt: leg.equivalentFt,
    ...(leg.velocityFpm != null ? { fpm: leg.velocityFpm } : {}),
    ...(e.kind === "friction"
      ? { lengthFt: e.lengthFt, roughnessFt: e.roughnessFt, ...(rate != null ? { rate } : {}) }
      : {}),
    ...(e.kind === "coefficient"
      ? { rule: e.rule, table: e.table, c: e.coefficient, pv: e.velocityPressureInWg }
      : {}),
    ...(e.kind !== "coefficient" && fitting?.rule ? { rule: fitting.rule } : {}),
    ...(fitting?.family ? { family: fitting.family } : {}),
    ...(fitting && fitting.ruleSource === "none" && leg.lossInWg == null
      ? { finding: "no-rule" as const }
      : {}),
    ...(leg.lossInWg == null
      ? { error: fitting?.unpriced ?? blocker?.detail ?? "No priced leg on this fan's calc" }
      : {}),
  };
}

const runCache = new WeakMap<readonly Calc[], CalcRun[]>();

export function runsOf(calcs: readonly Calc[]): CalcRun[] {
  const hit = runCache.get(calcs);
  if (hit) return hit;
  const runs = calcs.flatMap((calc) => {
    const rows = new Map(Object.values(calc.legs).map((leg) => [leg.id, rowOf(leg, calc)]));
    return calc.paths.map((path, index): CalcRun => {
      const own = path.legIds.map((id) => {
        const row = rows.get(id);
        if (!row) throw Error(`Fan calc path names missing leg ${id}`);
        return row;
      });
      const complete = !path.blockerIds.length && own.every((row) => row.dp != null);
      return {
        key: `${calc.fan.unitId}:${calc.fan.portIndex}/${path.side}/p${index}`,
        unit: calc.fan.unitId,
        port: calc.fan.portIndex,
        mark: calc.fan.mark,
        side: path.side,
        end: path.end,
        terminal: path.end.kind === "terminal" ? path.end.elementId : null,
        path: [...new Set([calc.fan.unitId, ...own.map((row) => row.id)])],
        rows: own,
        total: complete ? path.knownInWg : null,
        knownInWg: path.knownInWg,
        tel: own.reduce((sum, row) => sum + (row.eqFt ?? 0), 0),
        blockerIds: path.blockerIds,
      };
    });
  });
  runCache.set(calcs, runs);
  return runs;
}

export type RunScope = { terminals: ReadonlySet<number>; prices: ReadonlySet<number> };
export const reaches = (run: CalcRun, scope: RunScope) =>
  run.terminal != null
    ? scope.terminals.has(run.terminal)
    : run.path.some((id) => id !== run.unit && scope.prices.has(id));

export function worstRun(
  calcs: readonly Calc[],
  terminals: ReadonlySet<number>,
  fan?: { unitId: number; portIndex: number },
): (CalcRun & { total: number; terminal: number }) | null {
  let worst: (CalcRun & { total: number; terminal: number }) | null = null;
  for (const run of runsOf(calcs))
    if (
      run.total != null &&
      run.terminal != null &&
      terminals.has(run.terminal) &&
      (!fan || (run.unit === fan.unitId && run.port === fan.portIndex)) &&
      run.total > (worst?.total ?? -Infinity)
    )
      worst = { ...run, total: run.total, terminal: run.terminal };
  return worst;
}

export const runTo = (calcs: readonly Calc[], terminal: number) =>
  runsOf(calcs).find((run) => run.terminal === terminal) ?? null;

export const calcsIn = (calcs: readonly Calc[], ids: ReadonlySet<number>) =>
  calcs.filter(
    (calc) => ids.has(calc.fan.unitId) || calc.walkedElementIds.some((id) => ids.has(id)),
  );
