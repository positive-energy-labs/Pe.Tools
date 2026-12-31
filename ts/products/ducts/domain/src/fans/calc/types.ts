import type { DomainClaim } from "./encounters.ts";
import type { Calc as WireCalc } from "@pe/ducts/contract/fans/fan-calc";
import type { Leg } from "@pe/ducts/contract/fans/fan-calc";
export type {
  FanPortRef,
  LegKind,
  PathEnd,
  EndRuling,
  Side,
  CalcPath,
  BlockerKind,
  Blocker,
  FittingPricing,
  HealProposal,
  SideTotals,
  CalcNote,
  Chain,
} from "@pe/ducts/contract/fans/fan-calc";
export type { Leg };
export { CALC_ENGINE_VERSION } from "@pe/ducts/contract/fans/fan-calc";
export interface Calc extends Omit<WireCalc, "claim" | "legs"> {
  claim: DomainClaim;
  legs: Record<string, Leg>;
}
