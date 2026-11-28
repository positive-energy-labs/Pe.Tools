export interface ModelInfo {
  id: string;
  group: string;
  name: string;
  audience: "exhibit" | "dev-internal";
  cfgs: string[];
  sourcePath: string;
}

interface InvariantResult {
  name: string;
  ok: boolean;
  error?: string;
}

interface TransitionOption {
  id: number;
  action: string;
  changedVars: string[];
  wouldBreak: boolean;
  actor?: string;
  revit?: string;
  doc?: string;
  detail?: string;
}

interface HostWorldActor {
  role: string;
  active: boolean;
}

interface HostWorldDoc {
  revit: string;
  open: boolean;
  inc: number;
  openId: number;
  epoch: number;
  role: string;
  source: "src_central" | "src_link" | "src_fam" | "src_detach" | "src_saveas" | "none";
  isModified: boolean;
  digest: number;
  baseDigest: number;
  sandboxDirty: boolean;
}

interface HostWorldWork {
  staged: boolean;
  version: number;
  committedVersion: number;
  owner: string;
}

export interface HostWorldOp {
  seq: number;
  active: boolean;
  actor: string;
  kind: string;
  doc: string;
  revit: string;
  fInc: number;
  fOpenId: number;
  fEpoch: number;
  stage: string;
  landed: number;
  validAtApply: boolean;
  leakedMain: boolean;
  appliedDoc: string;
  consumedVersion: number;
  baseDigest: number;
  approved: boolean;
}

export type Maturity = "live" | "vision";

interface HostWorldSource {
  from: string;
  to: string;
  source: string;
  kind: "local" | "detach" | "saveas" | "apply_back";
  maturity: Maturity;
}

interface HostWorldLastEvent {
  action: string;
  actor: string;
  revit: string;
  doc: string;
  opSlot: number;
  detail: string;
  maturity: Maturity;
}

export interface HostWorldState {
  hostPhase: string;
  cutRev: number;
  actors: Record<string, HostWorldActor>;
  revitPhase: Record<string, string>;
  revitInc: Record<string, number>;
  revitQueue: Record<string, number[]>;
  revitRunning: Record<string, number>;
  activeDoc: Record<string, string>;
  docs: Record<string, HostWorldDoc>;
  nextOpenId: number;
  work: Record<string, HostWorldWork>;
  offThread: Record<string, string>;
  consumers: Record<string, { cut: number; torn: boolean }>;
  sources: HostWorldSource[];
  ops: Record<string, HostWorldOp>;
  nextOpSlot: number;
  nextOpSeq: number;
  receipts: Record<string, string>;
  lastEvent: HostWorldLastEvent;
}

export interface TlcSnapshot {
  engine: "live-tlc";
  modelId: string;
  modelName: string;
  group: string;
  audience: ModelInfo["audience"];
  declaredActions?: string[];
  cfg: string;
  cfgs: string[];
  initIndex: number;
  initCount: number;
  sourcePath: string;
  fileChangedOnDisk: boolean;
  stepIndex: number;
  historyLength: number;
  actionName: string;
  tlcMs: number;
  transitionsTruncated: boolean;
  state: Record<string, unknown>;
  shellQueueCapacity?: number;
  openTokenKeys?: string[];
  workBarrier?: boolean;
  lineagePairs?: Record<string, string>;
  invariants: InvariantResult[];
  impliedActions: InvariantResult[];
  transitions: TransitionOption[];
}

export interface BugSearchResult {
  found: boolean;
  explored: number;
  ms: number;
  brokenInvariant?: string;
  startIndex?: number;
  endIndex?: number;
  steps?: string[];
}

export interface PickableInfo {
  id: string;
  kind:
    | "actor"
    | "host"
    | "gate"
    | "journal"
    | "offthread"
    | "revit"
    | "doc"
    | "op"
    | "var"
    | "hold"
    | "consumer"
    | "source";
  label: string;
  sublabel?: string;
  worldPos: [number, number, number];
}
