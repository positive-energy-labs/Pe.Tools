import type { DuctsInputs } from "@pe/ducts/contract/duct-inputs";
import type { Calc } from "./types.ts";

const count = (n: number, item: string) => `${n} ${item}${n === 1 ? "" : "s"}`;
const list = new Intl.ListFormat("en");

export function calculationBasis(
  sheet: Pick<Calc, "legs" | "fittings" | "totals">,
  inputs: DuctsInputs,
) {
  const sources: string[] = [];
  const flows = new Set<number>();
  const drops = new Set<number>();
  const fallback = new Set<number>();
  const charged = new Set<string>();
  for (const leg of Object.values(sheet.legs)) {
    const id = leg.elementId;
    if (
      leg.kind === "fitting" &&
      leg.lossInWg != null &&
      leg.flowCfm &&
      inputs.components[id]?.drop.value != null
    )
      charged.add(String(id));
    if (leg.kind !== "terminal" || !leg.flowCfm) continue;
    if (inputs.terminals[id]?.cfm.source === "model") flows.add(id);
    if (leg.evidence.kind !== "drop") continue;
    if (leg.evidence.value.source === "model") drops.add(id);
    if (inputs.terminals[id]?.drop.source === "default") fallback.add(id);
  }
  if (flows.size && flows.size === drops.size && [...flows].every((id) => drops.has(id)))
    sources.push(`airflow and pressure drops from Revit for ${count(flows.size, "terminal")}`);
  else {
    if (flows.size) sources.push(`${count(flows.size, "terminal airflow")} from Revit`);
    if (drops.size) sources.push(`${count(drops.size, "terminal pressure drop")} from Revit`);
  }
  const priced = sheet.fittings.filter((f) => f.lossInWg != null || f.partialTable);
  for (const f of priced) charged.add(f.key);
  const choices = priced.map((f) => f.partialTable ?? f);
  const stored = choices.filter((f) => f.tableSource === "stored");
  if (stored.length) sources.push(`stored Revit tables for ${count(stored.length, "fitting")}`);
  const defaults = choices.filter(
    (f) => f.tableSource === "default" || f.tableSource === "fallback",
  );
  if (defaults.length) {
    const tables = [...new Set(defaults.flatMap((f) => f.table ?? []))]
      .sort((a, b) => a.localeCompare(b))
      .join(", ");
    const share =
      defaults.length < charged.size ? `${defaults.length} of ` : charged.size === 1 ? "" : "all ";
    const partial = priced.filter((f) => f.lossInWg == null).length;
    sources.push(
      `default tables (${tables}) for ${share}${count(charged.size, "priced fitting")}${partial ? ` (${partial} partially priced)` : ""}`,
    );
  }
  if (fallback.size)
    sources.push(
      `a default pressure drop of ${inputs.criteria.terminalDropInWg.value} in-wg for ${count(fallback.size, "terminal")}`,
    );

  const allowances = (["supply", "return"] as const).filter(
    (side) => inputs.criteria.allowanceInWg[side].source === "default",
  );
  if (!defaults.length && !fallback.size && !allowances.length) return undefined;
  const omitted = allowances.filter((side) => inputs.criteria.allowanceInWg[side].value === 0);
  for (const side of allowances) {
    const { value } = inputs.criteria.allowanceInWg[side];
    if (value) sources.push(`a default ${side} allowance of ${value} in-wg`);
  }
  const side = omitted.length === 1 ? ` on the ${omitted[0]} side` : "";
  const zero = `nothing added for filters, coils or dampers${side}`;
  const start = sheet.totals.requiredEspInWg == null ? "For this incomplete calculation, " : "";
  if (!sources.length) return `${start}${start ? "there" : "There"} was ${zero}.`;
  return `${start}Pe used ${list.format(sources)}${omitted.length ? ", with " + zero : ""}.`;
}
