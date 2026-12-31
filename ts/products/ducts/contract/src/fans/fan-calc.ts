export const CALC_ENGINE_VERSION = "calc/1";
export const CALC_READ = "fans.calc";
export const CALC_DETAIL_READ = "fans.calc-detail";
export const CALC_BREAKDOWN_READ = "fans.calc-breakdown";

import type { Encounter, FanEspValues, FanIssue, LegEvidence } from "./fans-inputs.ts";
import type { FanBlockerKind } from "../vocabulary.neutral.ts";

export interface FanPortRef {
  unitId: number;
  portIndex: number;
}

export type LegKind = "duct" | "fitting" | "accessory" | "equipment" | "terminal";

export interface Leg {
  reaches?: import("./calc-read.ts").Reach[];
  straightLosses?: import("./calc-read.ts").StraightLoss[];
  id: string;
  elementId: number;
  kind: LegKind;
  inConnector?: number;
  outConnector?: number;
  flowCfm: number | null;
  flowSource: string | null;
  velocityFpm: number | null;
  lossInWg: number | null;
  lossSource: { kind: "friction" | "rule" | "drop" | "default"; ref: string };
  equivalentFt: number | null;
  evidence: LegEvidence;
}

export interface PathEnd {
  kind: "terminal" | "open-end" | "roster-fan-port" | "joins-other-fan" | "sibling-fan";
  elementId: number;
  connector?: number;
  fan?: FanPortRef | null;
  tiedFans?: FanPortRef[];
  reached?: "inlet" | "discharge";
}

export interface EndRuling {
  end: { elementId: number; connector: number };
  verdict: "capped";
}

export type Side = "supply" | "return";

export interface CalcPath {
  side: Side;
  legIds: string[];
  end: PathEnd;
  knownInWg: number;
  blockerIds: string[];
}

export type BlockerKind = FanBlockerKind;

export interface Blocker {
  id: string;
  kind: BlockerKind;
  elementId: number;
  subject?: string;
  connector?: number;
  detail: string;
  effectInWg: number | null;
  closer: {
    kind: "default" | "heal" | "ruling";
    note: string;
    candidate?: {
      toElementId: number;
      toConnector: number | null;
      gapIn: number;
      pair: [string, string];
    };
    crossing?: {
      toElementId: number;
      toConnector: number;
      distanceIn: number;
      classes: [string, string];
      pair: [string, string];
    };
  };
  owner?: FanPortRef;
  proposal?: HealProposal;
  causedBy?: string;
  fitting?: string;
}

export type FittingPricing = import("./fitting-pricing.ts").FittingPricing;

export interface HealProposal {
  kind: "join" | "tap" | "tee" | "transition";
  from: { elementId: number; connector: number; point: number[] };
  to: { elementId: number; connector: number | null; point: number[] };
  pair: [string, string];
  gapIn: number;
  fittingChange: boolean;
  replaces?: { elementId: number };
  risk: string;
  assumedLegs: Leg[];
}

export interface SideTotals {
  worstPath: number | null;
  knownInWg: number;
  assumedInWg: number | null;
  allowanceInWg: number;
  telFt: number;
  frictionRatePer100: number | null;
}

export type CalcNote = import("../duct-inputs.ts").CalcNote;

export interface Calc {
  engineVersion: string;
  basis: string;
  fan: FanPortRef & {
    mark: string;
    inletPortIndex: number | null;
    dischargePortIndex: number;
    directionMismatch: { discharge: number; networkDischarge: number; evidence: string } | null;
    flowCfm: number | null;
  };
  legs: Record<string, Leg>;
  paths: CalcPath[];
  claim: import("./fans-inputs.ts").FanClaim;
  esp: FanEspValues;
  encounters: Encounter[];
  issues: FanIssue[];
  network: string;
  totals: {
    supply: SideTotals;
    return: SideTotals;
    requiredEspInWg: number | null;
    requiredEspAssumedInWg: number | null;
  };
  assumed: { paths: CalcPath[]; legs: Record<string, Leg>; blockers: Blocker[] };
  blockers: Blocker[];
  notes: CalcNote[];
  fittings: FittingPricing[];
  walkedElementIds: number[];
}

export interface Chain {
  engineVersion: string;
  basis: string;
  start: { elementId: number; connector?: number };
  direction: Side;
  path: CalcPath | null;
  legs: Record<string, Leg>;
  blockers: Blocker[];
  notes: CalcNote[];
  fittings: FittingPricing[];
  walkedElementIds: number[];
}
