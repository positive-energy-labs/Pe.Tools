/**
 * Authentic Chadds East Garage Mechanical Room fixture grounded in ADR 0074
 * (`MEP_Chadds_Clone_Aug_11_R25`, 2,402 elements / 244,007 triangles / 11.6 MB .psc1,
 * 85k-element IFC link loaded, 3 of 5 links unloaded locally).
 */

export type Vec3 = readonly [number, number, number];
export type Aabb6 = readonly [number, number, number, number, number, number]; // [minX, minY, minZ, maxX, maxY, maxZ]

export type ObstacleCategory =
  | "Structural Framing"
  | "Structural Columns"
  | "Cable Trays"
  | "Pipes"
  | "Sprinklers"
  | "Ducts"
  | "Mechanical Equipment"
  | "Keep-Out";

export interface SpatialObstacle {
  readonly id: string;
  readonly revitId: number;
  readonly name: string;
  readonly category: ObstacleCategory;
  readonly source: "host" | "ifc-link" | "user-keepout";
  readonly sourceLabel: string;
  readonly box: Aabb6;
  readonly triangles: number;
  readonly phase: "Existing" | "New Construction";
  /** Optional revision offset for the Observatory time-scrubbing tape. */
  readonly deltaAtRev149?: readonly [number, number, number];
}

export interface RoutePortPreset {
  readonly id: string;
  readonly label: string;
  readonly system: string;
  readonly fromName: string;
  readonly toName: string;
  readonly from: Vec3;
  readonly to: Vec3;
  readonly defaultWidthFt: number;
  readonly defaultHeightFt: number;
  readonly defaultClearanceFt: number;
  readonly defaultWaypoint: Vec3;
}

export interface ModelLinkRecord {
  readonly id: string;
  readonly name: string;
  readonly discipline: string;
  readonly status: "loaded" | "unloaded";
  readonly elements: number;
  readonly triangles: number;
  readonly overlapsCorridor: boolean;
  readonly psegHits: string;
  readonly note: string;
}

export interface PipelineBenchmarkMode {
  readonly id: "cold-raw" | "cold-stage4" | "warm-pseg" | "sidecar";
  readonly label: string;
  readonly shortLabel: string;
  readonly totalMs: number;
  readonly ramDeltaMiB: number;
  readonly geomCalls: number;
  readonly ctxCalls: number;
  readonly revitCalls: number;
  readonly sha256: string;
  readonly stages: readonly {
    readonly stage: string;
    readonly ms: number;
    readonly detail: string;
  }[];
}

export interface DiscrepancyWitness {
  readonly id: string;
  readonly subjectName: string;
  readonly revitId: number;
  readonly category: ObstacleCategory;
  readonly voxelVerdict: "FREE" | "OCCUPIED";
  readonly exactTriangleVerdict: "HIT" | "NEAR" | "CLEAR";
  readonly gapFt: number;
  readonly point: Vec3;
  readonly witnessBox: Aabb6;
  readonly refinementAction: string;
  readonly explanation: string;
}

export interface ProvingAssertion {
  readonly id: string;
  readonly name: string;
  readonly stage: string;
  readonly invariant: string;
  readonly expected: string;
  readonly measured: string;
  readonly pass: boolean;
  readonly durationMs: number;
}

export interface PictureRecipeFixture {
  readonly id: string;
  readonly title: string;
  readonly author: "pea" | "human";
  readonly timestamp: string;
  readonly subjectName: string;
  readonly preset: "all" | "structural" | "nearby-structure" | "subject";
  readonly mode: "solid" | "ghost-diff" | "pea-split";
  readonly beforeSha: string;
  readonly afterSha: string;
  readonly crossDocument: boolean;
  readonly shiftFt: number;
  readonly clip: Aabb6;
  readonly cameraAzimuth: number;
  readonly cameraElevation: number;
  readonly cameraDistance: number;
  readonly evidenceBytes: number;
  readonly droppedContext: number;
  readonly summary: string;
  readonly callouts: readonly {
    readonly id: string;
    readonly index: number;
    readonly subjectName: string;
    readonly revitId: number;
    readonly position: Vec3;
    readonly tag: string;
    readonly tone: "neutral" | "caution" | "alarm" | "pea";
  }[];
}

export interface ViewTemplateSpec {
  readonly id: string;
  readonly name: string;
  readonly discipline: "Mechanical" | "Coordination" | "Pea Sight";
  readonly visibleCategories: readonly ObstacleCategory[];
  readonly showUnloadedVeil: boolean;
  readonly showClearanceEnvelope: boolean;
  readonly showBvh: boolean;
  readonly cutPlaneZ: number;
  readonly contextOpacity: number;
  readonly revitDeltaCount: number;
}

export interface ModelRevisionTick {
  readonly rev: number;
  readonly label: string;
  readonly time: string;
  readonly summary: string;
  readonly dirtyBoundsCount: number;
  readonly invalidatedRoutes: number;
  readonly girderShiftZ: number;
  readonly trayShiftY: number;
}

/** Room envelope in host internal feet: East Garage Mechanical Room (48 × 34 × 14 ft). */
export const ROOM_BOUNDS: Aabb6 = [0, 0, 0, 48, 34, 14];

export const MODEL_META = {
  documentName: "MEP_Chadds_Clone_Aug_11_R25",
  regionName: "East Garage Mechanical Room",
  elements: 2402,
  triangles: 244007,
  psc1SizeMb: 11.6,
  psc1Sha: "9f3b8c14d2e7a0415c9e3f77a2104b8e6d1c50fa8234e7b119d4c05e88a2310f",
  beforeSha: "4a1d70e9c3b8215f0e84d2c771a5f903e22c6b41a0d8f59321b7e4c60918ab42",
  ifcLinkName: "2026.07.31_3D Global in progress.ifc.rvt",
  ifcLinkElements: 85412,
  sidecarMaxMiB: 768,
  sidecarResidentMiB: 23.8,
  sidecarLoadMs: 351.7,
  sidecarBvhBuildMs: 257.7,
  baseRevision: 148,
} as const;

export const CHADDS_LINKS: readonly ModelLinkRecord[] = [
  {
    id: "host",
    name: "MEP_Chadds_Clone_Aug_11_R25.rvt",
    discipline: "Host MEP",
    status: "loaded",
    elements: 2402,
    triangles: 118420,
    overlapsCorridor: true,
    psegHits: "14 / 14",
    note: "Active editable workshared model (open-lifetime .pseg pack)",
  },
  {
    id: "ifc-global",
    name: "2026.07.31_3D Global in progress.ifc.rvt",
    discipline: "Structural / Global IFC",
    status: "loaded",
    elements: 85412,
    triangles: 125587,
    overlapsCorridor: true,
    psegHits: "27 / 27 (100%)",
    note: "Pre-indexed via Stage 4 throwaway headless Revit worker",
  },
  {
    id: "arch-shell",
    name: "Chadds_Arch_Shell_R25.rvt",
    discipline: "Architecture",
    status: "unloaded",
    elements: 0,
    triangles: 0,
    overlapsCorridor: true,
    psegHits: "0 (unloaded)",
    note: "Unloaded locally — forces honest UNKNOWN on clear sweeps (ADR 0042)",
  },
  {
    id: "fp-tenant",
    name: "Chadds_FP_Tenant_R25.rvt",
    discipline: "Fire Protection",
    status: "unloaded",
    elements: 0,
    triangles: 0,
    overlapsCorridor: true,
    psegHits: "0 (unloaded)",
    note: "Unloaded locally — branch sprinkler drops unobserved in region",
  },
  {
    id: "site-civil",
    name: "Chadds_Site_Civil_R25.rvt",
    discipline: "Civil / Site",
    status: "unloaded",
    elements: 0,
    triangles: 0,
    overlapsCorridor: false,
    psegHits: "0 (unloaded)",
    note: "Unloaded locally — perimeter wall sleeves outside upper plenum",
  },
];

export const BASE_OBSTACLES: readonly SpatialObstacle[] = [
  {
    id: "girder-b1",
    revitId: 88412,
    name: "W16×40 Primary Girder B-1",
    category: "Structural Framing",
    source: "ifc-link",
    sourceLabel: "Global IFC",
    box: [18.2, 2.0, 10.6, 20.0, 32.0, 12.1],
    triangles: 2840,
    phase: "Existing",
    deltaAtRev149: [0, 0, -0.65],
  },
  {
    id: "girder-b2",
    revitId: 88419,
    name: "W16×40 Primary Girder B-2",
    category: "Structural Framing",
    source: "ifc-link",
    sourceLabel: "Global IFC",
    box: [32.4, 2.0, 10.6, 34.2, 32.0, 12.1],
    triangles: 2840,
    phase: "Existing",
  },
  {
    id: "joist-j4",
    revitId: 88504,
    name: "W12×26 Roof Joist Bay J-4",
    category: "Structural Framing",
    source: "ifc-link",
    sourceLabel: "Global IFC",
    box: [4.0, 12.6, 12.0, 44.0, 13.6, 13.1],
    triangles: 1920,
    phase: "Existing",
  },
  {
    id: "col-c4",
    revitId: 88102,
    name: "Concrete Pier Column C-4",
    category: "Structural Columns",
    source: "ifc-link",
    sourceLabel: "Global IFC",
    box: [24.8, 21.6, 0.0, 27.2, 24.0, 14.0],
    triangles: 1120,
    phase: "Existing",
  },
  {
    id: "col-c2",
    revitId: 88109,
    name: "Concrete Pier Column C-2",
    category: "Structural Columns",
    source: "ifc-link",
    sourceLabel: "Global IFC",
    box: [11.0, 6.0, 0.0, 13.2, 8.2, 14.0],
    triangles: 1120,
    phase: "Existing",
  },
  {
    id: "ct-2e",
    revitId: 412904,
    name: "Cable Tray CT-2E (24″ Ladder)",
    category: "Cable Trays",
    source: "host",
    sourceLabel: "Host MEP",
    box: [10.0, 17.4, 9.4, 38.0, 19.4, 10.0],
    triangles: 4480,
    phase: "New Construction",
  },
  {
    id: "chws-6",
    revitId: 308812,
    name: "CHWS/R 6″ Insulated Header",
    category: "Pipes",
    source: "host",
    sourceLabel: "Host MEP",
    box: [6.0, 8.8, 10.0, 42.0, 10.6, 10.8],
    triangles: 6820,
    phase: "New Construction",
  },
  {
    id: "fp-main",
    revitId: 519022,
    name: "Sprinkler Main FP-4″",
    category: "Sprinklers",
    source: "host",
    sourceLabel: "Host MEP",
    box: [3.0, 20.2, 12.1, 45.0, 20.9, 12.6],
    triangles: 3210,
    phase: "Existing",
  },
  {
    id: "ex-4",
    revitId: 204910,
    name: "Existing Exhaust Trunk EX-4",
    category: "Ducts",
    source: "host",
    sourceLabel: "Host MEP",
    box: [14.0, 25.4, 8.2, 36.0, 27.8, 9.8],
    triangles: 2640,
    phase: "Existing",
  },
  {
    id: "ahu-4",
    revitId: 102441,
    name: "Air Handling Unit AHU-4",
    category: "Mechanical Equipment",
    source: "host",
    sourceLabel: "Host MEP",
    box: [1.5, 11.5, 0.0, 6.2, 19.5, 8.6],
    triangles: 9420,
    phase: "New Construction",
  },
  {
    id: "mdp-e2",
    revitId: 610018,
    name: "Switchboard MDP-E2 (NEC 110.26)",
    category: "Mechanical Equipment",
    source: "host",
    sourceLabel: "Host MEP",
    box: [39.5, 4.0, 0.0, 45.5, 8.8, 8.5],
    triangles: 4180,
    phase: "Existing",
  },
];

export const ROUTE_PORT_PRESETS: readonly RoutePortPreset[] = [
  {
    id: "sa-7",
    label: "SA-7 · East Garage Supply",
    system: "SA-7 Supply Air",
    fromName: "AHU-4 Supply Discharge",
    toName: "East Garage Zone Riser R-7",
    from: [7.6, 14.0, 8.8],
    to: [41.5, 14.2, 8.8],
    defaultWidthFt: 2.0,
    defaultHeightFt: 1.33,
    defaultClearanceFt: 0.33,
    defaultWaypoint: [24.5, 14.1, 8.8],
  },
  {
    id: "ex-7",
    label: "EX-7 · Garage Exhaust Main",
    system: "EX-7 Exhaust Air",
    fromName: "EF-7 Inlet Collar",
    toName: "North Ramp Louver Plenum",
    from: [7.6, 22.0, 8.6],
    to: [41.5, 22.0, 8.6],
    defaultWidthFt: 2.25,
    defaultHeightFt: 1.33,
    defaultClearanceFt: 0.33,
    defaultWaypoint: [21.5, 29.8, 8.6],
  },
  {
    id: "oa-3",
    label: "OA-3 · Makeup Air Bypass",
    system: "OA-3 Outside Air",
    fromName: "East Intake Louver L-3",
    toName: "AHU-4 Mixing Box",
    from: [41.0, 13.5, 8.6],
    to: [7.6, 13.5, 8.6],
    defaultWidthFt: 1.67,
    defaultHeightFt: 1.17,
    defaultClearanceFt: 0.25,
    defaultWaypoint: [24.5, 5.2, 8.6],
  },
];

export const BENCHMARK_MODES: readonly PipelineBenchmarkMode[] = [
  {
    id: "cold-raw",
    label: "Cold Revit (No Pre-Indexer)",
    shortLabel: "Cold Raw",
    totalMs: 5829.3,
    ramDeltaMiB: 498.0,
    geomCalls: 278261,
    ctxCalls: 1514,
    revitCalls: 1,
    sha256: MODEL_META.psc1Sha,
    stages: [
      {
        stage: "Revit Native Extract",
        ms: 4412.6,
        detail: "278,261 geom calls · cold IFC meshing",
      },
      { stage: "Segment Pack (.pseg/.pman)", ms: 842.1, detail: "Schema 8 write + SHA-256 stamp" },
      { stage: "HeavyReadCache Store", ms: 46.8, detail: "11.6 MB .psc1 persisted to disk" },
      { stage: "Pe.Space.Engine BVH", ms: 351.7, detail: "257.7 ms BVH build · 23.8 MiB RAM" },
      { stage: "WebGL Scene3D Upload", ms: 176.1, detail: "244,007 tris batched to GPU" },
    ],
  },
  {
    id: "cold-stage4",
    label: "Cold + Stage 4 Throwaway Indexer",
    shortLabel: "Stage 4 Cold",
    totalMs: 2264.9,
    ramDeltaMiB: 129.8,
    geomCalls: 19718,
    ctxCalls: 27,
    revitCalls: 1,
    sha256: MODEL_META.psc1Sha,
    stages: [
      {
        stage: "Revit Native Extract",
        ms: 1418.4,
        detail: "27/27 (100%) IFC .pseg hits · −73.9% RAM",
      },
      {
        stage: "Segment Pack (.pseg/.pman)",
        ms: 288.5,
        detail: "Host delta pack only (19,718 calls)",
      },
      { stage: "HeavyReadCache Store", ms: 30.2, detail: "11.6 MB .psc1 cached" },
      { stage: "Pe.Space.Engine BVH", ms: 351.7, detail: "257.7 ms BVH build · 23.8 MiB RAM" },
      { stage: "WebGL Scene3D Upload", ms: 176.1, detail: "244,007 tris batched to GPU" },
    ],
  },
  {
    id: "warm-pseg",
    label: "Warm In-Revit (Stage 1 .pseg/.pman)",
    shortLabel: "Warm .pseg",
    totalMs: 645.9,
    ramDeltaMiB: 18.4,
    geomCalls: 1180,
    ctxCalls: 4,
    revitCalls: 1,
    sha256: MODEL_META.psc1Sha,
    stages: [
      {
        stage: "Revit Native Extract",
        ms: 412.2,
        detail: "4 ctx calls · 1,180 geom calls (bit-exact)",
      },
      { stage: "Segment Pack (.pseg/.pman)", ms: 68.4, detail: "1-hour throttled NTFS Touch()" },
      { stage: "HeavyReadCache Store", ms: 19.6, detail: "Singleflight verified .bin" },
      { stage: "Pe.Space.Engine BVH", ms: 94.1, detail: "Incremental delta refresh" },
      { stage: "WebGL Scene3D Upload", ms: 51.6, detail: "Retained GPU buffer reuse" },
    ],
  },
  {
    id: "sidecar",
    label: "Pe.Space.Engine Sidecar (0 Revit Calls)",
    shortLabel: "Sidecar Live",
    totalMs: 0.57,
    ramDeltaMiB: 23.8,
    geomCalls: 0,
    ctxCalls: 0,
    revitCalls: 0,
    sha256: MODEL_META.psc1Sha,
    stages: [
      { stage: "Revit Native Extract", ms: 0.0, detail: "0 Revit calls (bypassed)" },
      { stage: "Segment Pack (.pseg/.pman)", ms: 0.0, detail: "Resident in world store" },
      { stage: "HeavyReadCache Hit", ms: 0.08, detail: "Matched epoch rev 148" },
      { stage: "Pe.Space.Engine Steer", ms: 0.39, detail: "0.34 ms sweep · 0.57 ms median steer" },
      { stage: "WebGL Scene3D Update", ms: 0.1, detail: "Polyline vertex buffer swap" },
    ],
  },
];

export const DISCREPANCY_WITNESSES: readonly DiscrepancyWitness[] = [
  {
    id: "wit-girder-flange",
    subjectName: "W16×40 Primary Girder B-1",
    revitId: 88412,
    category: "Structural Framing",
    voxelVerdict: "FREE",
    exactTriangleVerdict: "HIT",
    gapFt: -0.04,
    point: [19.1, 15.1, 10.62],
    witnessBox: [18.2, 13.5, 10.55, 20.0, 16.5, 12.1],
    refinementAction: "Injected witness AABB into FreeSpaceGrid · Refinement Round 1",
    explanation:
      "0.50 ft coarse voxel center cleared the bottom flange edge, but exact SweepCore caught a 0.48 in (0.04 ft) triangle intersection on the sloped web fillet.",
  },
  {
    id: "wit-ct-hanger",
    subjectName: "Cable Tray CT-2E (24″ Ladder)",
    revitId: 412904,
    category: "Cable Trays",
    voxelVerdict: "FREE",
    exactTriangleVerdict: "NEAR",
    gapFt: 0.19,
    point: [24.4, 16.9, 9.72],
    witnessBox: [22.8, 15.8, 9.05, 26.0, 18.0, 9.8],
    refinementAction: "Flagged NEAR (< 0.33 ft clearanceFt) · Witness attached to option 'low'",
    explanation:
      "Voxel cell reported traversable, while exact triangle distance measured 0.19 ft against required 0.33 ft insulation + hanger clearance.",
  },
  {
    id: "wit-unloaded-soffit",
    subjectName: "Chadds_Arch_Shell_R25.rvt (Unloaded)",
    revitId: 0,
    category: "Keep-Out",
    voxelVerdict: "FREE",
    exactTriangleVerdict: "CLEAR",
    gapFt: 1.45,
    point: [30.2, 18.0, 11.4],
    witnessBox: [16.0, 8.0, 9.0, 38.0, 26.0, 13.8],
    refinementAction: "Downgraded CLEAR → UNKNOWN (3 unloaded links overlap corridor)",
    explanation:
      "Observed triangles returned 0 HIT and 0 NEAR, yet coverageComplete is false because 3 of 5 linked models are unloaded locally (ADR 0042).",
  },
];

export const PROVING_ASSERTIONS: readonly ProvingAssertion[] = [
  {
    id: "a-sha",
    name: "Bit-exact .psc1 SHA-256 across Cold / Stage 4 / Warm",
    stage: "Segment Pack",
    invariant: "sha256(warm) === sha256(cold)",
    expected: "9f3b8c14…310f",
    measured: "9f3b8c14…310f",
    pass: true,
    durationMs: 1.4,
  },
  {
    id: "a-unknown",
    name: "Honest UNKNOWN when any overlapping link is unloaded",
    stage: "Certifier (ADR 0042)",
    invariant: "unloadedLinks > 0 => verdict !== 'CLEAR'",
    expected: "UNKNOWN (3 unloaded)",
    measured: "UNKNOWN (3 unloaded)",
    pass: true,
    durationMs: 0.34,
  },
  {
    id: "a-steer-p95",
    name: "Out-of-proc /route/steer latency under 1.0 ms p95",
    stage: "Pe.Space.Engine",
    invariant: "p95(steerMs) < 1.00 ms",
    expected: "< 1.00 ms",
    measured: "0.991 ms (0.570 ms p50)",
    pass: true,
    durationMs: 12.1,
  },
  {
    id: "a-ram-cap",
    name: "Sidecar resident RAM inside 768 MiB LRU cap",
    stage: "Pe.Space.Engine",
    invariant: "residentMiB <= 768",
    expected: "<= 768 MiB",
    measured: "23.8 MiB (3.1%)",
    pass: true,
    durationMs: 0.12,
  },
  {
    id: "a-two-bounds",
    name: "Two-bounds delta invalidation emits 409 stale",
    stage: "WorldStore Delta",
    invariant: "delta(oldBounds ∪ newBounds) => 409 stale",
    expected: "HTTP 409 stale",
    measured: "HTTP 409 stale (2 fields dropped)",
    pass: true,
    durationMs: 0.48,
  },
  {
    id: "a-ifc-hits",
    name: "Stage 4 throwaway pre-indexer yields 100% IFC link hits",
    stage: "Throwaway Worker",
    invariant: "ifcLinkPsegHits === 27 / 27",
    expected: "27 / 27 (100%)",
    measured: "27 / 27 (100%)",
    pass: true,
    durationMs: 2.8,
  },
  {
    id: "a-commit-gate",
    name: "DuctPlacer.Commit() refuses uncertified UNKNOWN by default",
    stage: "Placement Preflight",
    invariant: "allowUncertified=false && UnknownPaths>0 => refused",
    expected: "Refused pre-conversion",
    measured: "Refused (UnknownPaths=4)",
    pass: true,
    durationMs: 0.62,
  },
  {
    id: "a-stackalloc",
    name: "SweepCore Pass 1 & ProbeBatchCore Pass 2 zero-heap BVH",
    stage: "Pe.Revit.Space",
    invariant: "allocatedBytesPerTraversal === 0",
    expected: "0 B / query",
    measured: "0 B / query",
    pass: true,
    durationMs: 0.91,
  },
];

export const PICTURE_RECIPES: readonly PictureRecipeFixture[] = [
  {
    id: "pic-sa7-shift",
    title: "SA-7 Reroute Around Girder B-1",
    author: "pea",
    timestamp: "14:18:04 UTC",
    subjectName: "SA-7 Supply Trunk",
    preset: "nearby-structure",
    mode: "ghost-diff",
    beforeSha: MODEL_META.beforeSha,
    afterSha: MODEL_META.psc1Sha,
    crossDocument: false,
    shiftFt: 2.42,
    clip: [12, 8, 7.5, 36, 24, 13.2],
    cameraAzimuth: 0.72,
    cameraElevation: 0.48,
    cameraDistance: 36,
    evidenceBytes: 23140,
    droppedContext: 1842,
    summary:
      "Ghost before/after showing SA-7 ducking below W16×40 B-1 while preserving 0.42 ft clearance above CT-2E.",
    callouts: [
      {
        id: "c1",
        index: 1,
        subjectName: "W16×40 Primary Girder B-1",
        revitId: 88412,
        position: [19.1, 15.0, 11.4],
        tag: "Cleared by 0.42 ft",
        tone: "pea",
      },
      {
        id: "c2",
        index: 2,
        subjectName: "Cable Tray CT-2E",
        revitId: 412904,
        position: [24.2, 16.9, 9.6],
        tag: "0.19 ft NEAR on 'low'",
        tone: "caution",
      },
    ],
  },
  {
    id: "pic-plenum-slice",
    title: "East Garage Plenum Cut @ +10′-2″",
    author: "human",
    timestamp: "14:09:31 UTC",
    subjectName: "East Garage Mechanical Room",
    preset: "all",
    mode: "pea-split",
    beforeSha: MODEL_META.beforeSha,
    afterSha: MODEL_META.psc1Sha,
    crossDocument: false,
    shiftFt: 0,
    clip: [2, 2, 8.0, 46, 32, 11.2],
    cameraAzimuth: 0.55,
    cameraElevation: 0.68,
    cameraDistance: 44,
    evidenceBytes: 18420,
    droppedContext: 912,
    summary:
      "Horizontal slice through the main distribution zone comparing Pea's bounded 18.4 KB SpatialEvidenceSummary against the human shaded view.",
    callouts: [
      {
        id: "c3",
        index: 1,
        subjectName: "CHWS/R 6″ Header",
        revitId: 308812,
        position: [26.0, 10.7, 10.3],
        tag: "Runs continuous @ +10′-2″",
        tone: "neutral",
      },
      {
        id: "c4",
        index: 2,
        subjectName: "Concrete Column C-4",
        revitId: 88102,
        position: [26.0, 22.8, 10.0],
        tag: "Full-height pier obstruction",
        tone: "alarm",
      },
    ],
  },
  {
    id: "pic-cross-doc",
    title: "IFC Rev-B Structural Comparison (Cross-Doc)",
    author: "pea",
    timestamp: "13:52:19 UTC",
    subjectName: "W16×40 Primary Girder B-1",
    preset: "structural",
    mode: "ghost-diff",
    beforeSha: "7c2f90ab114e8d2034a5c1990ef7a3d2148bc09e55a1f329d04e81239a76c114",
    afterSha: MODEL_META.psc1Sha,
    crossDocument: true,
    shiftFt: 0.65,
    clip: [14, 4, 8.5, 36, 30, 13.5],
    cameraAzimuth: 0.92,
    cameraElevation: 0.36,
    cameraDistance: 38,
    evidenceBytes: 14920,
    droppedContext: 2104,
    summary:
      "Demonstrates honest frame-identity refusal across two different documents until trustFrames=1 is explicitly asserted.",
    callouts: [
      {
        id: "c5",
        index: 1,
        subjectName: "W16×40 Primary Girder B-1",
        revitId: 88412,
        position: [19.1, 18.0, 11.2],
        tag: "Unproven cross-doc frame",
        tone: "alarm",
      },
    ],
  },
];

export const VIEW_TEMPLATES: readonly ViewTemplateSpec[] = [
  {
    id: "mep-coord",
    name: "MEP Coordination",
    discipline: "Coordination",
    visibleCategories: [
      "Structural Framing",
      "Structural Columns",
      "Cable Trays",
      "Pipes",
      "Sprinklers",
      "Ducts",
      "Mechanical Equipment",
      "Keep-Out",
    ],
    showUnloadedVeil: true,
    showClearanceEnvelope: true,
    showBvh: false,
    cutPlaneZ: 14.0,
    contextOpacity: 0.85,
    revitDeltaCount: 0,
  },
  {
    id: "struct-clash",
    name: "Structural Clash Audit",
    discipline: "Coordination",
    visibleCategories: ["Structural Framing", "Structural Columns", "Ducts", "Keep-Out"],
    showUnloadedVeil: false,
    showClearanceEnvelope: true,
    showBvh: true,
    cutPlaneZ: 13.2,
    contextOpacity: 0.65,
    revitDeltaCount: 4,
  },
  {
    id: "plenum-band",
    name: "Plenum Headroom (+8′–12′)",
    discipline: "Mechanical",
    visibleCategories: ["Structural Framing", "Cable Trays", "Pipes", "Sprinklers", "Ducts"],
    showUnloadedVeil: true,
    showClearanceEnvelope: false,
    showBvh: false,
    cutPlaneZ: 12.2,
    contextOpacity: 0.9,
    revitDeltaCount: 3,
  },
  {
    id: "pea-sight",
    name: "Pea Minimal Sight",
    discipline: "Pea Sight",
    visibleCategories: ["Structural Framing", "Cable Trays", "Pipes", "Keep-Out"],
    showUnloadedVeil: true,
    showClearanceEnvelope: true,
    showBvh: false,
    cutPlaneZ: 13.5,
    contextOpacity: 0.45,
    revitDeltaCount: 5,
  },
];

export const REVISION_TAPE: readonly ModelRevisionTick[] = [
  {
    rev: 145,
    label: "Rev 145 · Baseline",
    time: "10:12",
    summary: "Initial East Garage capture (.pseg cold build complete)",
    dirtyBoundsCount: 0,
    invalidatedRoutes: 0,
    girderShiftZ: 0.35,
    trayShiftY: -1.2,
  },
  {
    rev: 146,
    label: "Rev 146 · IFC Framing",
    time: "11:40",
    summary: "W16×40 girders lowered 4″ in structural IFC refresh",
    dirtyBoundsCount: 2,
    invalidatedRoutes: 3,
    girderShiftZ: 0.0,
    trayShiftY: -1.2,
  },
  {
    rev: 147,
    label: "Rev 147 · Tray Shift",
    time: "13:05",
    summary: "Cable Tray CT-2E shifted +1.2 ft north toward center bay",
    dirtyBoundsCount: 1,
    invalidatedRoutes: 1,
    girderShiftZ: 0.0,
    trayShiftY: 0.0,
  },
  {
    rev: 148,
    label: "Rev 148 · Current",
    time: "14:15",
    summary: "Live resident world in Pe.Space.Engine (244,007 tris · 23.8 MiB)",
    dirtyBoundsCount: 0,
    invalidatedRoutes: 0,
    girderShiftZ: 0.0,
    trayShiftY: 0.0,
  },
  {
    rev: 149,
    label: "Rev 149 · Delta Sim",
    time: "14:22",
    summary: "Simulated Girder B-1 drop −0.65 ft → triggers 409 stale two-bounds drop",
    dirtyBoundsCount: 2,
    invalidatedRoutes: 4,
    girderShiftZ: -0.65,
    trayShiftY: 0.0,
  },
];
