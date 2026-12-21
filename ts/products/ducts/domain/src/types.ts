import type { DuctUnitKind, FanBlockerKind } from "@pe/ducts-contract/vocabulary.neutral";

// Decoded model facts. C# owns the wire. The repo guard checks this entire shape against
// ducts.snapshot.walk, including nested optional fields and the peer discriminant.
export type DuctCoordinateEncoding = "native-double";
export type DuctNodeKind = "equipment" | "terminal" | "fitting" | "accessory" | "cap";
export type DuctShape = "round" | "rectangular" | "oval" | "other";
/** Only an observed vacant connector qualifies as an open end. */
export type DuctPeer =
  | { kind: "vacant" | "unresolved"; target?: null }
  | { kind: "element" | "excluded"; target: DuctRef };
export type DuctProvenance =
  | "geometry"
  | "revit-reported"
  | "revit-default"
  | "designer-stated"
  | "derived";
export type DuctLossMethod =
  | "not-defined"
  | "ashrae-table"
  | "specific-coefficient"
  | "specific-loss"
  | "pe-server"
  | "other";
export type DuctSegmentKind = "duct" | "flex";
export type DuctCurveKind = "line" | "arc" | "flex-polyline" | "other";
export type DuctIssueKind =
  | "open-end"
  | "inline"
  | "loop"
  | "stub"
  | "air-type-change"
  | "implausible-size"
  | "default-flex-roughness"
  | "no-component-drop"
  | "no-terminal-flow"
  | "high-velocity";
export type DuctUncoveredPeerReason = "read-failed" | "unresolved" | "excluded";
export type DuctParameterOwnerKind = "instance" | "type";
export type OwnerBlobStatus = "Absent" | "Ok" | "Invalid" | "UnknownVersion";

export interface DuctSnapshot {
  document: DuctDocument;
  coordinateEncoding: DuctCoordinateEncoding;
  levels: DuctLevel[];
  groups: DuctGroup[];
  nodes: DuctNode[];
  segments: DuctSegment[];
  flows: DuctFlow[];
  issues: DuctIssue[];
  layers: DuctLayer[];
  systems: DuctSystem[];
  slots: DuctParameterSlots;
  store?: null | DuctLossStore;
  storeError?: null | string;
  phases?: null | DuctPhases;
  airflowCandidates?: DuctAirflowCandidate[] | null;
  fanFlowCandidates?: DuctAirflowCandidate[] | null;
  walk?: null | DuctWalk;
  tolerances?: null | DuctHealthTolerances;
  reach?: null | DuctReach;
  parameterCohorts?: DuctFanParameterCohort[] | null;
  storeReplacement?: null | OwnerBlobReplacement;
  evidence?: null | DuctEvidence;
  vocabulary: DuctFanVocabulary;
}
export interface DuctDocument {
  title: string;
  readAt: string;
  elapsedMs: number;
  networkBasedCalculations: boolean;
}
export type DuctLevel = { id: number; name: string; elevationFt: number };
export interface DuctGroup {
  id: string;
  rootIds: number[];
  classifications: string[];
  systemNames: string[];
  terminalCount: number;
  elementCount: number;
  loops: number;
  issueIds: string[];
}

interface DuctElement {
  id: number;
  type?: null | string;
  levelId?: number | null;
  groupId?: null | string;
  systemName?: null | string;
  classification?: null | string;
  connectors: DuctConnector[];
  uniqueId: string;
  phaseCreated?: null | string;
  phaseDemolished?: null | string;
  reason?: null | string;
}
export interface DuctNode extends DuctElement {
  kind: DuctNodeKind;
  category: string;
  family?: null | string;
  partType?: null | string;
  point?: number[] | null;
  facts: DuctFact[];
  loss?: null | DuctLoss;
  terminalDrop?: null | DuctTerminalDrop;
  label?: null | string;
  flowParameter?: null | string;
}
interface DuctSize {
  shape: DuctShape;
  size: string;
  diameterIn?: null | number;
  widthIn?: null | number;
  heightIn?: null | number;
}
export interface DuctConnector extends DuctSize {
  index: number;
  kind: string;
  point: number[];
  flowCfm?: null | number;
  direction: string;
  classification?: null | string;
  peer: DuctPeer;
  areaFt2?: null | number;
  facing?: number[] | null;
  widthAxis?: number[] | null;
  isPrimary?: boolean | null;
  isSecondary?: boolean | null;
}
export type DuctRef = { elementId: number; connector: number };
export interface DuctFact {
  key: string;
  value?: null | number;
  text?: null | string;
  unit: string;
  provenance: DuctProvenance;
}
export interface DuctLoss {
  method: DuctLossMethod;
  serverId?: null | string;
  table?: null | string;
  coefficient?: null | number;
  specificLossInWg?: null | number;
  revitPressureDropInWg?: null | number;
  fields: Record<string, string>;
}
export interface DuctTerminalDrop {
  assignedPressureDropInWg?: null | number;
  connectorLossMethod?: null | string;
  writable: boolean;
  catalogDropInWg?: null | number;
}

export interface DuctSegment extends DuctElement, DuctSize {
  kind: DuctSegmentKind;
  curveKind: DuctCurveKind;
  lengthFt: number;
  polyline: number[][];
  roughness: DuctRoughness;
  revit: DuctRevitValues;
  insulationIn?: null | number;
}
export type DuctRoughness = { valueFt: number; provenance: DuctProvenance };
export interface DuctRevitValues {
  flowCfm?: null | number;
  velocityFpm?: null | number;
  frictionInWgPer100Ft?: null | number;
  pressureDropInWg?: null | number;
}
export type DuctFlow = { segmentId: number; cfm: number; provenance: DuctProvenance };

export interface DuctIssue {
  id: string;
  kind: DuctIssueKind;
  elementId: number;
  connector?: number | null;
  point?: number[] | null;
  note: string;
  near?: null | DuctNear;
  inline?: null | DuctInline;
  loopMembers?: number[] | null;
}
export interface DuctNear {
  ports: DuctNearPort[];
  faces: DuctNearFace[];
  bodies: DuctNearBody[];
}
export interface DuctNearPort extends DuctRef {
  gapIn: number;
  facingDot?: null | number;
  axialIn?: null | number;
  lateralIn?: null | number;
  partnerVacant: boolean;
  cappedBy?: number | null;
}
export interface DuctNearFace {
  kind: string;
  elementId: number;
  connector?: number | null;
  gapIn: number;
  facingDot?: null | number;
  atFt?: null | number;
  point?: number[] | null;
}
export interface DuctNearBody {
  segmentId: number;
  gapIn: number;
  tapGapIn?: null | number;
  tapPoint?: number[] | null;
}
export type DuctInline = { segmentId: number; atFt: number; ports: number[] };
export interface DuctLayer {
  key: string;
  title: string;
  query: string;
  coverage: DuctCoverage;
  provenance: DuctProvenance;
}
export type DuctCoverage = { have: number; of: number };
export interface DuctSystem {
  id: number;
  name: string;
  classification: string;
  isWellConnected?: boolean | null;
  baseEquipmentId?: number | null;
  baseEquipmentConnector?: number | null;
  criticalPathLossInWg?: null | number;
  criticalPath: number[];
  sections: DuctSection[];
}
export interface DuctSection {
  number: number;
  flowCfm?: null | number;
  totalPressureLossInWg?: null | number;
  elementIds: number[];
}
export interface DuctParameterSlots {
  requiredEsp?: null | string;
  ratedEsp?: null | string;
  fanFlow: string;
  componentDrop: string;
  terminalDrop: string;
  fittingCoefficient: string;
  terminalFlow: string;
}

export interface DuctLossStore {
  version: number;
  rules: Record<string, DuctRuleChoice>;
  instances: Record<string, DuctInstanceRecord>;
  terminals: Record<string, DuctDropRecord>;
  terminalFlows: Record<string, DuctFlowRecord>;
  equipmentFlows: Record<string, DuctFlowRecord>;
  verdicts: Record<string, DuctVerdictRecord>;
  roles: Record<string, DuctRoleRecord>;
  slots?: null | DuctParameterSlotOverrides;
  workRevision: number;
  appliedAt?: null | string;
  [k: string]: unknown;
}
export type DuctRuleChoice = { table?: null | string };
export interface DuctInstanceRecord {
  table?: null | string;
  inputs?: null | string;
  coefficient: number;
  appliedAt: string;
}
export type DuctDropRecord = { inWg: number; source?: null | string; appliedAt: string };
export interface DuctFlowRecord {
  cfm: number;
  source?: null | string;
  appliedAt: string;
  parameter?: null | string;
}
export type DuctVerdictRecord = { verdict: string; ruledAt: string };
export type DuctRoleRecord = { role: string; ruledAt: string };
export type DuctParameterSlotOverrides = { [K in keyof DuctParameterSlots]?: string | null };
export type DuctPhases = { order: string[]; views: DuctPhaseViews[] };
export interface DuctPhaseViews {
  phase?: null | string;
  filter?: null | string;
  count: number;
}
export interface DuctAirflowCandidate extends DuctCoverage {
  slot: string;
  where: string;
  shared: boolean;
  groups: DuctGroupCoverage[];
}
export type DuctGroupCoverage = { groupId: string; have: number; of: number };

export interface DuctWalk {
  startId: number;
  hops: number;
  elementsReached: number;
  openEnds: number;
  candidates: DuctOpenEnd[];
  truncated: boolean;
  elapsedMs: number;
  uncoveredPeers: DuctUncoveredPeer[];
}
export interface DuctOpenEnd extends DuctRef {
  point: number[];
  candidateCount: number;
  candidateIds: number[];
}
export type DuctUncoveredPeer = { ref: DuctRef; reason: DuctUncoveredPeerReason };
export type DuctHealthTolerances = { candidateBoxIn: number };
export type DuctReach = { uncoveredPeers: DuctUncoveredPeer[]; complete: boolean };
export interface DuctFanParameterCohort {
  parameter: string;
  owner: DuctParameterOwner;
  members: DuctParameterMember[];
  basis: string;
  complete: boolean;
}
export type DuctParameterOwner = { kind: DuctParameterOwnerKind; id: number };
export type DuctParameterMember = { elementId: number; uniqueId: string };
export interface OwnerBlobReplacement {
  owner: string;
  status: OwnerBlobStatus;
  reason: string;
  rawUtf8Sha256: string;
}

export interface DuctEvidence {
  opening?: null | DuctEvidenceOpening;
  facts: DuctEvidenceFact[];
}
export interface DuctEvidenceOpening {
  key: string;
  source: string;
  fence: DuctEvidenceFence;
  revision: number;
}
export type DuctEvidenceFence = { incarnationId: string; openId: string; keyEpoch: number };
export type DuctEvidenceFact = { element: number; state: string };
export type DuctFanVocabulary = { unitKinds: DuctUnitKind[]; blockerKinds: FanBlockerKind[] };

/** Only the outcomes the domain reads to count writes and retire successful edits. */
export interface DuctApplyResult {
  previewOnly: boolean;
  writes: { id?: number | null; uniqueId?: string | null; kind: string; outcome: string }[];
  counts: { planned: number; written: number; refused: number; unchanged: number };
}
export type DuctHealResult = { counts: { planned: number; healed: number; refused: number } };
