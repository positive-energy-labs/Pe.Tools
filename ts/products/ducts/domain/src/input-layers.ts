import { DUCTS_DEFAULT_CRITERIA, type DuctsFirm } from "@pe/ducts-contract/duct-inputs";
import { stagedDucts, type DuctsDesign, type StagedCell } from "@pe/ducts-contract/system-work";
import type { fanSubjectCells } from "@pe/ducts-contract/work-cells.neutral";
import type { WorkLayer } from "./calc/inputs.ts";
export const FIRM_SEED: DuctsFirm = {
  version: "seed",
  criteria: DUCTS_DEFAULT_CRITERIA,
};

export function workLayer(
  design: DuctsDesign,
  revisions?: { readonly ducts?: number; readonly fans?: number },
): WorkLayer {
  const staged = stagedDucts(design, design);
  const stamp = <T extends Record<string, StagedCell<unknown>>>(
    segment: T,
    version: number | undefined,
  ): T =>
    version == null
      ? segment
      : (Object.fromEntries(
          Object.entries(segment).map(([key, cell]) => [
            key,
            "invalid" in cell ? cell : { ...cell, version },
          ]),
        ) as T);
  const cells = <V, T>(
    segment: Record<string, StagedCell<V>>,
    value: (v: V) => T,
    version: number | undefined,
  ) =>
    Object.fromEntries(
      Object.entries(segment).map(([key, cell]) => [
        key,
        "invalid" in cell
          ? cell
          : { ...cell, value: value(cell.value), ...(version == null ? {} : { version }) },
      ]),
    );
  const drops = (segment: typeof staged.terminalDrops | typeof staged.componentDrops) =>
    cells(
      Object.fromEntries(
        Object.entries(segment).map(([key, cell]) => [
          key,
          "invalid" in cell ? cell : { ...cell, ref: cell.value.source ?? cell.ref },
        ]),
      ),
      (v) => v.inWg,
      revisions?.fans,
    );
  const criteriaMeta =
    revisions?.ducts == null
      ? staged.criteriaMeta
      : Object.fromEntries(
          Object.entries(staged.criteriaMeta).map(([key, meta]) => [
            key,
            meta && !("invalid" in meta) ? { ...meta, version: revisions.ducts } : meta,
          ]),
        );
  return {
    flows: stamp(staged.flows, revisions?.fans),
    terminalDrops: drops(staged.terminalDrops),
    componentDrops: drops(staged.componentDrops),
    ratedEsp: cells(staged.ratedEsp, (v) => v.inWg, revisions?.fans),
    equipmentFlows: stamp(staged.equipmentFlows, revisions?.fans),
    roles: cells(staged.roles, (v) => v.role, revisions?.fans),
    kinds: cells(staged.kinds, (v) => v.kind, revisions?.ducts),
    criteria: staged.criteria,
    criteriaMeta,
    rules: cells(staged.rules, (v) => v.table, revisions?.ducts),
    ruleAssignments: cells(staged.ruleAssignments, (v) => v.rule, revisions?.ducts),
    catalogs: cells(staged.catalogs, (v) => v.table, revisions?.ducts),
    assumptions: stamp(staged.assumptions, revisions?.ducts) as WorkLayer["assumptions"],
  } satisfies WorkLayer & Record<(typeof fanSubjectCells)[number], unknown>;
}
