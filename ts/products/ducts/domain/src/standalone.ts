/** Pure studies over decoded readings. No acquisition, persistence or write commands. */
export { toCapture, hashCanonical, type Capture } from "./capture.ts";
export type { DuctSnapshot, DuctNode, DuctSegment, DuctPeer, DuctRef, DuctIssue } from "./types.ts";
export * from "@pe/ducts-contract/vocabulary.neutral";
export {
  DUCTS_DEFAULT_CRITERIA,
  DUCTS_CRITERIA_CELLS,
  criteriaValues,
  criteriaCellOf,
  type DuctsCriteriaCell,
  type DuctsCriteriaValues,
  type DuctsCriteriaLayer,
  type DuctsInputs,
  type DuctsFirm,
} from "@pe/ducts-contract/duct-inputs";
export { FIRM_SEED, workLayer } from "./input-layers.ts";
export { REVIT_FLOW_SLOT } from "./kernel/terminal-flow.ts";
export { EMPTY_CATALOGS, catalogLinkKey, type Catalogs, type CatalogTable } from "./catalog.ts";
export { suggestRoster, type FanPort, type Roster, type RosterRuling } from "./roster.ts";
export { elementSubject } from "./work-subject.ts";
export { rosterInputs } from "./roster-inputs.ts";
export {
  resolveInputs,
  resolveCriteria,
  scopeInputs,
  encounterRulings,
  sourced,
  terminalCfmOf,
  JOIN_KEY,
  END_KEY,
  PROPOSED_KEY,
  FITTING_DROP_CELL,
  type InputLayers,
  type WorkLayer,
  type WorkCell,
  type StoreLayer,
} from "./calc/inputs.ts";
export * from "./fans/calc/build.ts";
export * from "./fans/calc/types.ts";
export type { FanClaim } from "@pe/ducts-contract/fans/fans-inputs";
export { calcBreakdown, type CalcBreakdown } from "./fans/calc/calc-breakdown.ts";
export {
  ENCOUNTERS,
  ENCOUNTER_KEY,
  type EncounterRuling,
  encountersOf,
  hostStatic,
  isCompleteClaim,
  type DomainClaim,
  type HostCalc,
} from "./fans/calc/encounters.ts";
export { graphOf, walkFrom, type Walk, type WalkOptions } from "./fans/calc/walk.ts";
export { autoJoinRule, isVacant, peerTarget } from "./kernel/inferred-joins.ts";
export { healPlan, HEAL_JOIN_GAP_IN } from "./heal.ts";
export { inferJoints } from "./proximity.ts";
export * from "./duct-loss-math.ts";
export * from "./loss-grid.ts";
export * from "./loss-physics.ts";
export { LOSS_RULES, ruleByKey, type LossRule, type FittingFacts } from "./loss-rules.ts";
