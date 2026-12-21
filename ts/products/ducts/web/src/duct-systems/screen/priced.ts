import type { DuctsPricingData } from "@pe/ducts-contract/duct-systems/ducts-read";

export type Priced = DuctsPricingData["survey"] & { calcs: DuctsPricingData["calcs"] };

import { ruleByKey } from "@pe/ducts-domain/loss-rules";

const fittingsOf = (priced: Pick<Priced, "calcs">, key: string) => [
  ...new Map(
    priced.calcs.flatMap((calc) =>
      calc.fittings.flatMap((f) => (f.rule === key ? [[f.key, f] as const] : [])),
    ),
  ).values(),
];
export const tableOf = (priced: Pick<Priced, "calcs" | "effective">, key: string) =>
  (
    priced.effective.rules[key]?.table ??
    fittingsOf(priced, key).find((f) => f.table)?.table ??
    ruleByKey(key)?.table ??
    ""
  ).toUpperCase();
export const appliedTableOf = (priced: Pick<Priced, "calcs">, key: string) =>
  (
    fittingsOf(priced, key).find((f) => f.table && f.tableSource !== "typed")?.table ??
    ruleByKey(key)?.table ??
    ""
  ).toUpperCase();
export const unpriced = (priced: Pick<Priced, "calcs">, key: string) =>
  fittingsOf(priced, key).filter((f) => f.lossInWg == null).length;
