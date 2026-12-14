export type ViewId = "select" | "balance" | "reconcile" | "issue";

export type ProjectId = "chadds" | "osuri" | "cleremont";

export type DataProvenance = "published" | "allocated" | "simulated";

export type UnitKind =
  | "plant-wwhp"
  | "plant-boiler"
  | "outdoor-vrf"
  | "fan-coil"
  | "indoor-vrf"
  | "wine"
  | "unit-heater"
  | "heat-pump";

export type VentStrategy =
  | "Continuous, Balanced"
  | "Continuous, Positive"
  | "Continuous, Negative"
  | "Intermittent, Balanced"
  | "Intermittent, Positive"
  | "Intermittent, Negative";

export type OverrideField =
  | "coolOdtDb"
  | "coolIdtDb"
  | "coolIdtWb"
  | "heatIdt"
  | "sensLoad"
  | "netLoad"
  | "heatLoad"
  | "sensCap"
  | "netCap"
  | "heatCap";

export interface FirmConstants {
  partySensPerPerson: number;
  partyNetPerPerson: number;
  stripThresholdBtu: number;
  btuPerKw: number;
  ratioFloor: number;
  ratioCeiling: number;
  oversizeWarnRatio: number;
}

export interface ProjectConditions {
  projectName: string;
  shortLabel: string;
  station: string;
  climateZone: string;
  cityCodes: string;
  designer: string;
  designDate: string;
  coolOdtDb: number;
  heatOdtDb: number;
  heatOdtWb: number | null;
  coolIdtDb: number;
  coolIdtWb: number;
  heatIdt: number;
  constants: FirmConstants;
}

export interface ScopeRecord {
  id: string;
  name: string;
  areaSf: number;
  volumeCf: number;
  bedrooms: number;
  occupants: number;
  ach50: number;
  ventStrategy: VentStrategy;
  ervSupplyCfm: number;
  envelopeSummary: string;
}

export interface AreaDiscrepancyCandidate {
  id: "seed" | "bod" | "vent";
  sourceLabel: string;
  areaSf: number;
  bedrooms: number;
  occupants: number;
  note: string;
}

export interface AreaResolutionState {
  required: boolean;
  resolvedChoice: "seed" | "bod" | "vent" | null;
  candidates: AreaDiscrepancyCandidate[];
}

export interface ModelCatalogEntry {
  model: string;
  manufacturer: string;
  kind: UnitKind;
  nominalBtu: number;
  ratedCfm: number;
  sensCap: number | null;
  netCap: number | null;
  heatCap: number | null;
  ratingOrigin: string;
  ratingNote: string;
  lineSizes?: string;
  voltage?: string;
  breaker?: string;
}

export interface DsbRecord {
  tag: string;
  systemTag: string;
  model: string;
  roomName: string;
  idtDb: number;
  idtWb: number;
  heatIdt: number;
  /** Exact unrounded corrected capacities from DSB export */
  sensCap: number;
  netCap: number;
  heatCap: number;
  fanCfm: number;
  connectedRatio: number;
  lineSizes: string;
  voltage: string;
  mcaBreaker: string;
}

export interface OverrideRecord {
  field: OverrideField;
  value: number;
  originalValue: number;
  reason: string;
  author: string;
  updatedAt: string;
  baselineHash: string;
  stale?: boolean;
  staleDetail?: string;
}

export interface RhvacRoundingNote {
  roomNet: number;
  ventNet: number;
  miscReturnNet: number;
  displayedSum: number;
  reportedNet: number;
  delta: number;
  explanation: string;
}

export interface UnitRecord {
  tag: string;
  revitMark: string;
  revitElementId: string;
  inRevit: boolean;
  inRhvac: boolean;
  rhvacSystemName: string;
  kind: UnitKind;
  model: string;
  originalModel: string;
  qty: number;
  people: number;
  parentTag: string | null;
  scopeId: string;
  areaServed: string;
  provenance: DataProvenance;
  rhvacAreaSf: number;
  rhvacCfm: number;
  rhvacVentCfm: number;
  rhvacVentLatGain: number;
  rhvacSensLoad: number;
  rhvacNetLoad: number;
  rhvacHeatLoad: number;
  roundingNote?: RhvacRoundingNote;
  dsb?: DsbRecord;
  /** For multi-head outdoor units: baseline child tag->model map that DSB rated */
  dsbCombinationBaseline?: Record<string, string>;
  /** True if user explicitly re-rated after a sibling change */
  combinationReratedAt?: string | null;
  overrides: Partial<Record<OverrideField, OverrideRecord>>;
  notes: string;
  standbyOnly?: boolean;
  redundancyNote?: string;
  /** Tracked separately so specialty gains routed via RHVAC are never double-counted */
  reimportedSpecialtyKeys?: string[];
}

export interface RoomRecord {
  id: string;
  revitNumber: string;
  revitName: string;
  level: string;
  scopeId: string;
  /** Thermal demand binding (Revit Space -> Zone) */
  revitSystemTag: string;
  /** Thermal demand binding (RHVAC Load Preview system) */
  rhvacSystemTag: string;
  rhvacRoomName: string;
  /** Service roles — explicitly separated from thermal demand (ADR / Muse Section 2) */
  supplySourceTag: string;
  oaSourceTag: string;
  returnPathTag: string;
  oaMode: "separate" | "mixed";
  areaSf: number;
  isBedroom: boolean;
  people: number;
  sensGain: number;
  latGain: number;
  netGain: number;
  sensLoss: number;
  rhvacCfm: number;
  terminalSupplyCfm: number;
  terminalReturnCfm: number;
  terminalExhaustCfm: number;
  oaSupplyCfm: number;
  transferAirCfm: number;
  lockedForHoldTotal: boolean;
  provenance: DataProvenance;
  revitSpaceId: string;
}

export interface ZoningProposal {
  id: string;
  roomId: string;
  roomLabel: string;
  fromTag: string;
  toTag: string;
  roomSens: number;
  roomNet: number;
  roomHeat: number;
  roomCfm: number;
  status: "staged" | "sent-to-takeoffs";
  createdAt: string;
}

export interface OrdinalMismatchCase {
  systemOrdinal: string;
  rhvacLabel: string;
  rhvacMarkGuess: string;
  dsbRoomName: string;
  dsbModel: string;
  dsbFanCfm: number;
  rhvacCfm: number;
  reason: string;
}

export interface Ashrae621Row {
  id: string;
  roomName: string;
  projectNote: string;
  areaSf: number;
  occupancyDensityPer1000: number;
  occupancy: number;
  rpCfmPerPerson: number;
  raCfmPerSf: number;
  ez: number;
  designVentCfm: number;
}

export interface SaunaProposalState {
  roomName: string;
  inputKw: number;
  spaceFraction: number;
  targetUnitTag: string;
  status: "draft" | "routed-to-rhvac" | "reimported";
}

export interface AvClosetProposalState {
  roomName: string;
  mode: "solve-load" | "solve-cfm";
  maxEquipTempF: number;
  roomSetpointF: number;
  assumedCfm: number;
  equipHeatBtu: number;
  targetUnitTag: string;
  status: "draft" | "routed-to-rhvac" | "reimported";
}

export interface ImportHistoryEntry {
  revision: number;
  hash: string;
  parserVersion: string;
  timestamp: string;
  summary: string;
  systemsUpdated: number;
  retainedCount: number;
}

export interface ProjectFixture {
  id: ProjectId;
  conditions: ProjectConditions;
  scopes: ScopeRecord[];
  areaResolution: AreaResolutionState;
  catalog: ModelCatalogEntry[];
  units: UnitRecord[];
  rooms: RoomRecord[];
  ashrae621: Ashrae621Row[];
  sauna: SaunaProposalState;
  avCloset: AvClosetProposalState;
  ordinalMismatch?: OrdinalMismatchCase;
  sampleRhvacPaste: string;
  sampleRhvacRevBPaste: string;
  importHistory: ImportHistoryEntry[];
  decisionLog: string[];
}

export type DiagnosticCode =
  | "MISSING_IN_RHVAC"
  | "MISSING_IN_REVIT"
  | "UNKNOWN_MODEL"
  | "COMBO_INVALIDATED"
  | "UNDER_SENS"
  | "UNDER_NET"
  | "UNDER_HEAT"
  | "OVERSIZED"
  | "UPDATE_MANJ_AIRFLOW"
  | "STALE_OVERRIDE"
  | "TERMINAL_IMBALANCE"
  | "ZONE_DRIFT"
  | "ORDINAL_REFUSAL";

export interface UnitDiagnostic {
  code: DiagnosticCode;
  severity: "alarm" | "caution";
  label: string;
  detail: string;
}

export interface CombinationStatus {
  isMultiHead: boolean;
  parentTag: string;
  invalidated: boolean;
  changedSiblings: Array<{ tag: string; expectedModel: string; actualModel: string }>;
  detail: string;
}

export interface EvaluatedUnit {
  unit: UnitRecord;
  childTags: string[];
  rooms: RoomRecord[];
  isParent: boolean;
  areaServed: string;
  areaSf: number;
  coolOdtDb: number;
  coolIdtDb: number;
  coolIdtWb: number;
  heatOdt: number;
  heatIdt: number;
  sensLoad: number;
  netLoad: number;
  heatLoad: number;
  rawSensLoad: number;
  rawNetLoad: number;
  rawHeatLoad: number;
  /** Exact unrounded capacities */
  sensCap: number | null;
  netCap: number | null;
  heatCap: number | null;
  capSource: "override" | "dsb" | "catalog" | "invalidated-combo" | "missing";
  combination: CombinationStatus | null;
  /** Exact unrounded ratios */
  sensRatio: number | null;
  netRatio: number | null;
  heatRatio: number | null;
  latSenConvBtu: number | null;
  partySensLoad: number | null;
  partyNetLoad: number | null;
  partySensRatio: number | null;
  partyNetRatio: number | null;
  heatStripsKw: number;
  rhvacCfm: number;
  equipmentFanCfm: number | null;
  terminalSupplyCfm: number;
  terminalReturnCfm: number;
  terminalExhaustCfm: number;
  oaSupplyCfm: number;
  airflowDeltaManJVsEquip: number | null;
  airflowDeltaTerminalsVsManJ: number;
  connectedCapRatio: number | null;
  overrideCount: number;
  staleOverrideCount: number;
  diagnostics: UnitDiagnostic[];
  status: "alarm" | "caution" | "ok";
}

export interface ParsedRhvacRow {
  lineNo: number;
  kind: "building" | "system" | "ventilation" | "misc-return" | "zone" | "room";
  label: string;
  systemTag: string | null;
  extractedTags: string[];
  areaSf: number | null;
  sensGain: number | null;
  latGain: number | null;
  netGain: number | null;
  sensLoss: number | null;
  htgCfm: number | null;
  clgCfm: number | null;
  actCfm: number | null;
}

export interface RhvacDiffItem {
  id: string;
  kind:
    | "load-changed"
    | "missing-in-revit"
    | "missing-in-rhvac"
    | "zone-drift"
    | "stale-override"
    | "cfm-drift"
    | "ordinal-refusal"
    | "combo-invalidated";
  severity: "alarm" | "caution";
  subject: string;
  field: string;
  before: string;
  after: string;
  detail: string;
  resolvableAction?: {
    label: string;
    kind:
      | "sync-manj-cfm"
      | "stage-zoning-proposal"
      | "verify-override"
      | "apply-rhvac-loads"
      | "inspect-unit";
    targetTag: string;
    roomId?: string;
    overrideField?: OverrideField;
    numericValue?: number;
  };
}

export interface RevitParamWriteRow {
  id: string;
  targetCategory: "Mechanical Equipment" | "MEP Space" | "BoD Scope";
  elementTag: string;
  revitElementId: string;
  parameterName: string;
  currentValue: string;
  stagedValue: string;
  unit: string;
  changed: boolean;
}
