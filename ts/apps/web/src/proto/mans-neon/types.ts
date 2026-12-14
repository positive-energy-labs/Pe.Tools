export type ProjectId = "chadds-ford" | "osuri";

export type VariantId = "a" | "b" | "c" | "d";

export type UnitKind =
  | "plant-wwhp"
  | "plant-boiler"
  | "outdoor-vrf"
  | "fan-coil"
  | "indoor-vrf"
  | "wine"
  | "unit-heater";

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
  sensRatioMin: number;
  sensRatioMax: number;
  netRatioMin: number;
  netRatioMax: number;
  heatRatioMin: number;
  oversizeWarnRatio: number;
}

export interface ProjectConditions {
  projectName: string;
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
  ach50: number;
  ventStrategy: VentStrategy;
  ervSupplyCfm: number;
  envelopeSummary: string;
  includeInWholeHouseVent: boolean;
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
  reason: string;
  author: string;
  updatedAt: string;
  stale?: boolean;
  staleDetail?: string;
}

export interface RoomRecord {
  id: string;
  revitNumber: string;
  revitName: string;
  level: string;
  scopeId: string;
  revitSystemTag: string;
  rhvacSystemTag: string;
  rhvacRoomName: string;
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
  terminalCount: number;
  revitSpaceId: string;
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
  qty: number;
  people: number;
  parentTag: string | null;
  scopeId: string;
  areaServed: string;
  rhvacAreaSf: number;
  rhvacCfm: number;
  rhvacVentCfm: number;
  rhvacVentLatGain: number;
  rhvacSensLoad: number;
  rhvacNetLoad: number;
  rhvacHeatLoad: number;
  dsb?: DsbRecord;
  overrides: Partial<Record<OverrideField, OverrideRecord>>;
  notes: string;
  redundancyNote?: string;
  miscSensInjectedBtu?: number;
}

export interface Ashrae621Row {
  id: string;
  roomName: string;
  areaSf: number;
  occupancyDensityPer1000: number;
  occupancy: number;
  rpCfmPerPerson: number;
  raCfmPerSf: number;
  ez: number;
  designVentCfm: number;
}

export interface SaunaCalcState {
  roomName: string;
  inputKw: number;
  spaceFraction: number;
  targetUnitTag: string;
  applied: boolean;
}

export interface AvClosetCalcState {
  roomName: string;
  mode: "solve-load" | "solve-cfm";
  maxEquipTempF: number;
  roomSetpointF: number;
  assumedCfm: number;
  equipHeatBtu: number;
  targetUnitTag: string;
  applied: boolean;
}

export interface PlantScenarioOption {
  id: string;
  label: string;
  targetPlantTag: string;
  model: string;
  qty: number;
  perUnitCoolCap: number | null;
  perUnitHeatCap: number;
  conditionNote: string;
}

export interface ProjectFixture {
  id: ProjectId;
  conditions: ProjectConditions;
  scopes: ScopeRecord[];
  catalog: ModelCatalogEntry[];
  units: UnitRecord[];
  rooms: RoomRecord[];
  ashrae621: Ashrae621Row[];
  sauna: SaunaCalcState;
  avCloset: AvClosetCalcState;
  plantScenarios: PlantScenarioOption[];
  sampleRhvacPaste: string;
  sampleRhvacRevBPaste: string;
}

export type DiagnosticCode =
  | "MISSING_IN_RHVAC"
  | "MISSING_IN_REVIT"
  | "UNKNOWN_MODEL"
  | "UNDER_SENS"
  | "UNDER_NET"
  | "UNDER_HEAT"
  | "OVERSIZED"
  | "UPDATE_MANJ_AIRFLOW"
  | "STALE_OVERRIDE"
  | "TERMINAL_IMBALANCE"
  | "ZONE_DRIFT";

export interface UnitDiagnostic {
  code: DiagnosticCode;
  severity: "alarm" | "caution";
  label: string;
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
  sensCap: number | null;
  netCap: number | null;
  heatCap: number | null;
  capSource: "override" | "dsb" | "catalog" | "missing";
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
    | "cfm-drift";
  severity: "alarm" | "caution";
  subject: string;
  field: string;
  before: string;
  after: string;
  detail: string;
  resolvableAction?: {
    label: string;
    kind: "sync-manj-cfm" | "adopt-revit-zone" | "verify-override" | "apply-rhvac-loads";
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
  selected: boolean;
}
