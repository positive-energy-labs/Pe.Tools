import type { DuctsInputs } from "@pe/ducts/contract/duct-inputs";
import type { Calc } from "./types.ts";

const count = (n: number, item: string) => `${n} ${item}${n === 1 ? "" : "s"}`;
const list = new Intl.ListFormat("en");

export function calculationBasis(
  sheet: Pick<Calc, "legs" | "fittings" | "blockers">,
  inputs: DuctsInputs,
) {
  const assumptions: string[] = [];
  const priced = sheet.fittings.filter((f) => f.lossInWg != null);
  const legs = Object.values(sheet.legs);
  const fittingIds = new Set(priced.map((f) => f.key));
  for (const leg of legs)
    if (
      leg.kind === "fitting" &&
      leg.evidence.kind === "drop" &&
      leg.flowCfm &&
      inputs.components[leg.elementId]?.drop.value != null
    )
      fittingIds.add(String(leg.elementId));
  const defaults = priced.filter(
    (f) => f.tableSource === "default" || f.tableSource === "fallback",
  );
  if (defaults.length) {
    const tables = [...new Set(defaults.flatMap((f) => f.table ?? []))]
      .sort((a, b) => a.localeCompare(b))
      .join(", ");
    const share =
      defaults.length < fittingIds.size
        ? `${defaults.length} of `
        : fittingIds.size === 1
          ? ""
          : "all ";
    assumptions.push(
      `Pe used its default tables (${tables}) for ${share}${count(fittingIds.size, "priced fitting")}.`,
    );
  }

  const model: string[] = [];
  const stored = priced.filter((f) => f.tableSource === "stored");
  const flows = new Set<number>();
  const drops = new Set<number>();
  const fallback = new Set<number>();
  for (const leg of legs) {
    if (leg.kind !== "terminal" || !leg.flowCfm) continue;
    const id = leg.elementId;
    if (inputs.terminals[id]?.cfm.source === "model") flows.add(id);
    if (leg.evidence.kind !== "drop") continue;
    if (leg.evidence.value.source === "model") drops.add(id);
    if (leg.evidence.value.source === "default") fallback.add(id);
  }
  if (flows.size) model.push(count(flows.size, "terminal airflow"));
  if (drops.size) model.push(count(drops.size, "terminal pressure drop"));
  if (stored.length) model.push(`stored tables for ${count(stored.length, "fitting")}`);
  if (fallback.size)
    assumptions.push(
      `Pe used its default pressure drop of ${inputs.criteria.terminalDropInWg.value} in-wg for ${count(fallback.size, "terminal")}.`,
    );

  const omitted: string[] = [];
  for (const side of ["supply", "return"] as const) {
    const allowance = inputs.criteria.allowanceInWg[side];
    if (allowance.source !== "default") continue;
    if (allowance.value === 0) omitted.push(side);
    else assumptions.push(`Pe added its default ${side} allowance of ${allowance.value} in-wg.`);
  }
  if (omitted.length) {
    const side = omitted.length === 1 ? `${omitted[0]} ` : "";
    assumptions.push(`No ${side}allowance supplied — nothing added for filters, coils or dampers.`);
  }
  if (!assumptions.length) return undefined;
  if (model.length) assumptions.unshift(`Revit supplied ${list.format(model)}.`);
  if (sheet.blockers.some((b) => b.kind === "no-flow")) assumptions.push("Airflow is missing.");
  const missing = sheet.fittings.length - priced.length;
  if (missing)
    assumptions.push(`${count(missing, "fitting")} ${missing === 1 ? "is" : "are"} unpriced.`);
  return assumptions.join(" ");
}
