import { DUCTS_DEFAULT_CRITERIA, type DuctsFirm } from "@pe/ducts-contract/duct-inputs";
import {
  stagedDucts,
  type DuctsDesign,
  type StagedCell,
} from "@pe/ducts-contract/duct-systems/ducts";
import type { fanSubjectCells } from "@pe/ducts-contract/product/fans";
import type { WorkLayer } from "./calc/inputs.ts";
// The engine default: what a criterion runs on when no home tier states it. Velocity limits are
// Manual D's rules of thumb (trunk 900 supply, 700 return); 0.03 in-wg is the grille placeholder;
// 3 in and 36 in are the Q5 auto-join gap and the Q6 heal box. The firm's own numbers belong in the file.
export const FIRM_SEED: DuctsFirm = {
  version: "seed",
  criteria: DUCTS_DEFAULT_CRITERIA,
};

/** Work's staged cells as the resolver reads them: each keeps its caller, ref, and owning route revision. */
export function workLayer(
  design: DuctsDesign,
  revisions?: { readonly ducts?: number; readonly fans?: number },
): WorkLayer {
  const staged = stagedDucts(design, design);
  // An unreadable cell's marker passes through untouched, so the resolver holds its row invalid.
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
    terminalDrops: cells(staged.terminalDrops, (v) => v.inWg, revisions?.fans),
    componentDrops: cells(staged.componentDrops, (v) => v.inWg, revisions?.fans),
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
    // Every per-element Fans cell reaches the resolver: `tsc` refuses a declared cell with no entry.
  } satisfies WorkLayer & Record<(typeof fanSubjectCells)[number], unknown>;
}
