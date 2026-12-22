import type { Row } from "../calc-runs.ts";

export const DEFAULT_DESIGN_FRICTION_RATE = 0.08;

export const rateOf = (dp: number, lengthFt: number): number | null =>
  lengthFt > 1e-9 && dp > 0 ? (dp / lengthFt) * 100 : null;

export function withEquivalentLength(rows: readonly Row[], designRate: number): Row[] {
  const rates = rows.map((r) => (r.kind === "friction" ? (r.rate ?? null) : null));
  const refRate = (i: number) => {
    for (let k = i - 1; k >= 0; k--) if (rates[k] != null) return rates[k]!;
    for (let k = i + 1; k < rows.length; k++) if (rates[k] != null) return rates[k]!;
    return designRate;
  };
  return rows.map((row, i) => {
    if (row.dp == null) return { ...row, eqFt: null };
    if (row.kind === "friction") return { ...row, eqFt: row.lengthFt ?? 0 };
    return { ...row, eqFt: Math.max(0, (row.dp / refRate(i)) * 100) };
  });
}
