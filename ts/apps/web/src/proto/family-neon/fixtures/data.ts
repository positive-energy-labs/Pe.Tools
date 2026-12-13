/**
 * Real firm fixtures for `/proto-family-neon`:
 * - `magic-aire-hcb.json` (8 types, 6 connectors, 7 forms w/ Mixing Box toggles, 4 nested clearances)
 * - `cap-air-handler-horizontal.json` (13 types, 86 params, 9 connectors w/ refLine discharge hinge, ESTIMATED markers)
 * - `hcb-submittal-p6-p7.json` + real `hcb-page-6.jpg` & `hcb-page-7.jpg` LlamaParse renders & bboxes
 * - `HP.json` (42 heat pumps), `Fan.json` (12 fans), `BASE.json` migrator recipes
 */
import capRaw from "./raw/cap-air-handler-horizontal.json";
import hcbRaw from "./raw/magic-aire-hcb.json";
import submittalRaw from "./raw/hcb-submittal-p6-p7.json";
import hpMigratorRaw from "./raw/HP.json";
import fanMigratorRaw from "./raw/Fan.json";
import baseMigratorRaw from "./raw/BASE.json";
import hcbPage6Url from "./assets/hcb-page-6.jpg";
import hcbPage7Url from "./assets/hcb-page-7.jpg";
import type {
  ConnectorDef,
  DimensionDef,
  FamilyId,
  FamilyModelFixture,
  FamilyParamDef,
  FormDef,
  LoadedFamilyRow,
  MigratorPreset,
  MigratorPresetId,
  ModelDriftCell,
  NestedDef,
  ParamProvenance,
  ParamRole,
  PdfCitation,
  PeaProposal,
  RefPlaneDef,
  StagedCellEdit,
} from "../types.ts";

export const HCB_PAGE_IMAGES: Readonly<
  Record<6 | 7, { url: string; width: number; height: number; title: string }>
> = {
  6: {
    url: hcbPage6Url,
    width: 595.32,
    height: 841.92,
    title: "Page 6 · DIMENSIONS - HCB30-40",
  },
  7: {
    url: hcbPage7Url,
    width: 595.32,
    height: 841.92,
    title: "Page 7 · SERVICE CLEARANCES - HCB04-40",
  },
};

export const HCB_SUBMITTAL_META = {
  jobId: submittalRaw.jobId,
  fileName: submittalRaw.fileName,
  totalPages: submittalRaw.totalPages,
  blocks: submittalRaw.blocks,
} as const;

/**
 * Real LlamaParse block bboxes (page 6 table `p6-i2`: x 72.63, y 668.48, w 448.87, h 74.94;
 * page 7 table `p7-i2`: x 132.76, y 568.3, w 262.53, h 94.29) subdivided into exact column/callout
 * coordinates matching `hcb-page-6.jpg` and `hcb-page-7.jpg`.
 */
export const HCB_CITATIONS: readonly PdfCitation[] = [
  {
    id: "p6-A",
    page: 6,
    blockId: "p6-i2",
    letter: "A",
    tableName: "DIMENSIONS - HCB30-40",
    label: "DEPTH (A)",
    rawValue: "60.6",
    bbox: { x: 118, y: 669, w: 43, h: 74 },
    drawingBbox: { x: 237, y: 239, w: 151, h: 17 },
    note: "Top View cabinet depth (A). Note: Letter A on Page 7 means Blower/Motor Clearance!",
  },
  {
    id: "p6-B",
    page: 6,
    blockId: "p6-i2",
    letter: "B",
    tableName: "DIMENSIONS - HCB30-40",
    label: "WIDTH (B)",
    rawValue: "59.3",
    bbox: { x: 161, y: 669, w: 41, h: 74 },
    drawingBbox: { x: 204, y: 105, w: 30, h: 122 },
    note: "Top View cabinet width (B). Note: Letter B on Page 7 means Service Clearance Depth!",
  },
  {
    id: "p6-C",
    page: 6,
    blockId: "p6-i2",
    letter: "C",
    tableName: "DIMENSIONS - HCB30-40",
    label: "HEIGHT (C)",
    rawValue: "34.0",
    bbox: { x: 202, y: 669, w: 42, h: 74 },
    drawingBbox: { x: 263, y: 334, w: 28, h: 83 },
    note: "Right-Side View cabinet height (C). Note: Letter C on Page 7 means Filter Clearance!",
  },
  {
    id: "p6-E",
    page: 6,
    blockId: "p6-i2",
    letter: "E",
    tableName: "DIMENSIONS - HCB30-40",
    label: "RETURN OPENING WIDTH (E)",
    rawValue: "47.9",
    bbox: { x: 277, y: 669, w: 31, h: 74 },
    drawingBbox: { x: 88, y: 315, w: 126, h: 16 },
  },
  {
    id: "p6-F",
    page: 6,
    blockId: "p6-i2",
    letter: "F",
    tableName: "DIMENSIONS - HCB30-40",
    label: "RETURN OPENING HEIGHT (F)",
    rawValue: "32.2",
    bbox: { x: 308, y: 669, w: 31, h: 74 },
    drawingBbox: { x: 37, y: 339, w: 24, h: 77 },
  },
  {
    id: "p6-G",
    page: 6,
    blockId: "p6-i2",
    letter: "G",
    tableName: "DIMENSIONS - HCB30-40",
    label: "CONTROL BOX TOP OFFSET (G)",
    rawValue: "4.2",
    bbox: { x: 339, y: 669, w: 29, h: 74 },
    drawingBbox: { x: 280, y: 451, w: 45, h: 35 },
  },
  {
    id: "p6-H",
    page: 6,
    blockId: "p6-i2",
    letter: "H",
    tableName: "DIMENSIONS - HCB30-40",
    label: "CONTROL BOX SIDE OFFSET (H)",
    rawValue: "0.0",
    bbox: { x: 368, y: 669, w: 28, h: 74 },
    drawingBbox: { x: 201, y: 451, w: 56, h: 20 },
  },
  {
    id: "p6-J",
    page: 6,
    blockId: "p6-i2",
    letter: "J",
    tableName: "DIMENSIONS - HCB30-40",
    label: "SUPPLY OPENING HEIGHT (J)",
    rawValue: "16.3",
    bbox: { x: 396, y: 669, w: 31, h: 74 },
    drawingBbox: { x: 372, y: 509, w: 40, h: 59 },
  },
  {
    id: "p6-K",
    page: 6,
    blockId: "p6-i2",
    letter: "K",
    tableName: "DIMENSIONS - HCB30-40",
    label: "SUPPLY OPENING SIDE OFFSET (K)",
    rawValue: "22.4",
    bbox: { x: 427, y: 669, w: 32, h: 74 },
    drawingBbox: { x: 231, y: 604, w: 112, h: 22 },
  },
  {
    id: "p6-L",
    page: 6,
    blockId: "p6-i2",
    letter: "L",
    tableName: "DIMENSIONS - HCB30-40",
    label: "SUPPLY BOTTOM OFFSET (L)",
    rawValue: "9.7",
    bbox: { x: 459, y: 669, w: 31, h: 74 },
    drawingBbox: { x: 444, y: 565, w: 44, h: 55 },
    note: "Submittal prints L from bottom; family stores Supply Opening Top Offset = C - J - L = 8.0 in.",
  },
  {
    id: "p6-M",
    page: 6,
    blockId: "p6-i2",
    letter: "M",
    tableName: "DIMENSIONS - HCB30-40",
    label: "SUPPLY OPENING WIDTH (M)",
    rawValue: "13.4",
    bbox: { x: 490, y: 669, w: 31, h: 74 },
    drawingBbox: { x: 312, y: 571, w: 52, h: 24 },
  },
  {
    id: "p6-ctrl-box",
    page: 6,
    blockId: "p6-i6",
    tableName: "FRONT & RIGHT-SIDE DRAWINGS",
    label: "CONTROL BOX 8.5 × 12.5 × 5.3",
    rawValue: "8.5 / 12.5 / 5.3",
    bbox: { x: 200, y: 494, w: 66, h: 80 },
    drawingBbox: { x: 495, y: 425, w: 72, h: 22 },
  },
  {
    id: "p6-drain",
    page: 6,
    blockId: "p6-i6",
    tableName: "FRONT VIEW CALLOUT",
    label: '3/4" FPT DRAIN CONN.',
    rawValue: "0.75 in",
    bbox: { x: 111, y: 611, w: 121, h: 35 },
    note: 'Size 3/4" FPT is printed; longitudinal offset (14.5 in) and elevation (1.25 in) are ESTIMATED from Right-Side View.',
  },
  {
    id: "p7-A",
    page: 7,
    blockId: "p7-i2",
    letter: "A",
    tableName: "SERVICE CLEARANCES - HCB04-40",
    label: "BLOWER/MOTOR CLEARANCE (A)",
    rawValue: "18.0–30.0",
    bbox: { x: 205, y: 569, w: 46, h: 93 },
    drawingBbox: { x: 158, y: 380, w: 28, h: 98 },
    note: "COLLISION WARNING: Letter A here is Blower/Motor Clearance width, NOT Cabinet Depth (Page 6 A).",
  },
  {
    id: "p7-B",
    page: 7,
    blockId: "p7-i2",
    letter: "B",
    tableName: "SERVICE CLEARANCES - HCB04-40",
    label: "BLOWER/MOTOR CLEARANCE DEPTH (B)",
    rawValue: "36.0",
    bbox: { x: 251, y: 569, w: 46, h: 93 },
    drawingBbox: { x: 416, y: 477, w: 92, h: 22 },
    note: "COLLISION WARNING: Letter B here is 36.0 in Side Service Clearance, NOT Cabinet Width (Page 6 B).",
  },
  {
    id: "p7-C",
    page: 7,
    blockId: "p7-i2",
    letter: "C",
    tableName: "SERVICE CLEARANCES - HCB04-40",
    label: "FILTER CLEARANCE (C)",
    rawValue: "6.0 / 4.0",
    bbox: { x: 297, y: 569, w: 48, h: 93 },
    drawingBbox: { x: 525, y: 315, w: 32, h: 38 },
  },
  {
    id: "p7-D",
    page: 7,
    blockId: "p7-i2",
    letter: "D",
    tableName: "SERVICE CLEARANCES - HCB04-40",
    label: "FILTER SERVICE CLEARANCE (D)",
    rawValue: "30.0 / 36.0",
    bbox: { x: 345, y: 569, w: 50, h: 93 },
    drawingBbox: { x: 416, y: 300, w: 118, h: 24 },
  },
  {
    id: "p7-elec",
    page: 7,
    blockId: "p7-i1",
    tableName: "TOP VIEW ELECTRICAL CLEARANCE",
    label: "ELECTRICAL CLEARANCE 41.0 × 11.0",
    rawValue: "41.0 / 11.0",
    bbox: { x: 226, y: 480, w: 84, h: 80 },
    note: "NEC working clearance box at Fan Control Box face (41.0 in deep × 11.0 in wide).",
  },
  {
    id: "p7-notes",
    page: 7,
    blockId: "p7-i4",
    tableName: "SERVICE CLEARANCE NOTES",
    label: "NOTE 5: COIL/DRAINPAN FLOOR REMOVAL",
    rawValue: "6.0 in (est)",
    bbox: { x: 34, y: 684, w: 516, h: 72 },
    note: "Note 5 requires floor drop clearance; family models 6 in nominal Clearance Bottom Depth (ESTIMATED).",
  },
];

export const LETTER_COLLISIONS = [
  {
    letter: "A",
    p6: { id: "p6-A", meaning: "Cabinet Depth", param: "PE_G_Dim_Length1", sample: "60.6 in" },
    p7: {
      id: "p7-A",
      meaning: "Blower/Motor Clr Length",
      param: "Clearance Side Length",
      sample: "30.0 in",
    },
  },
  {
    letter: "B",
    p6: { id: "p6-B", meaning: "Cabinet Width", param: "PE_G_Dim_Width1", sample: "59.3 in" },
    p7: {
      id: "p7-B",
      meaning: "Blower/Motor Clr Depth",
      param: "Clearance Side Depth",
      sample: "36.0 in",
    },
  },
  {
    letter: "C",
    p6: { id: "p6-C", meaning: "Cabinet Height", param: "PE_G_Dim_Height1", sample: "34.0 in" },
    p7: {
      id: "p7-C",
      meaning: "Filter Clr Depth",
      param: "Clearance Bottom Depth",
      sample: "4.0 in",
    },
  },
  {
    letter: "D",
    p6: { id: "p6-A", meaning: "Unit Mounting Dim", param: "Mounting Offset", sample: "2.1 in" },
    p7: {
      id: "p7-D",
      meaning: "Filter Clr Width",
      param: "Filter Service Width",
      sample: "36.0 in",
    },
  },
] as const;

const HCB_PARAM_PROVENANCE: Readonly<Record<string, ParamProvenance>> = {
  PE_G_Dim_Length1: { kind: "cited", summary: "p.6 Table A · Depth", citationId: "p6-A" },
  PE_G_Dim_Width1: { kind: "cited", summary: "p.6 Table B · Width", citationId: "p6-B" },
  PE_G_Dim_Height1: { kind: "cited", summary: "p.6 Table C · Height", citationId: "p6-C" },
  "Return Opening Width": { kind: "cited", summary: "p.6 Table E · Return W", citationId: "p6-E" },
  "Return Opening Height": { kind: "cited", summary: "p.6 Table F · Return H", citationId: "p6-F" },
  "Return Opening Top Offset": {
    kind: "estimated",
    summary: "ESTIMATED · 1.0 in frame lip",
    citationId: "p6-F",
    estimateReason: "Scaled from Rear View flange on p.6; not tabulated.",
  },
  "Control Box Top Offset": {
    kind: "cited",
    summary: "p.6 Table G · Ctrl Top",
    citationId: "p6-G",
  },
  "Control Box Side Offset": {
    kind: "cited",
    summary: "p.6 Table H · Ctrl Side",
    citationId: "p6-H",
  },
  "Supply Opening Height": { kind: "cited", summary: "p.6 Table J · Supply H", citationId: "p6-J" },
  "Supply Opening Side Offset": {
    kind: "cited",
    summary: "p.6 Table K · Supply Side",
    citationId: "p6-K",
  },
  "Supply Opening Width": { kind: "cited", summary: "p.6 Table M · Supply W", citationId: "p6-M" },
  "Supply Opening Top Offset": {
    kind: "derived",
    summary: "Derived p.6 (C − J − L)",
    citationId: "p6-L",
    formulaSource: "34.0 − 16.3 − 9.7 = 8.0 in (submittal prints bottom dim L)",
  },
  "Control Box Width": {
    kind: "cited",
    summary: "p.6 Front View · 8.5 in",
    citationId: "p6-ctrl-box",
  },
  "Control Box Height": {
    kind: "cited",
    summary: "p.6 Front View · 12.5 in",
    citationId: "p6-ctrl-box",
  },
  "Control Box Depth": {
    kind: "cited",
    summary: "p.6 Right-Side · 5.3 in",
    citationId: "p6-ctrl-box",
  },
  "Drain Connection Size": {
    kind: "cited",
    summary: 'p.6 Front View · 3/4" FPT',
    citationId: "p6-drain",
  },
  "Drain Offset From Return": {
    kind: "estimated",
    summary: "ESTIMATED · p.6 Right-Side",
    citationId: "p6-drain",
    estimateReason: "Submittal shows drain stub without horizontal dimension from return.",
  },
  "Drain Elevation": {
    kind: "estimated",
    summary: "ESTIMATED · p.6 Right-Side",
    citationId: "p6-drain",
    estimateReason: "Scaled above bottom pan; no elevation printed.",
  },
  "Clearance Side Depth": {
    kind: "cited",
    summary: "p.7 Table B · Blower Clr",
    citationId: "p7-B",
  },
  "Clearance Electrical Width": {
    kind: "cited",
    summary: "p.7 Top View · 11.0 in",
    citationId: "p7-elec",
  },
  "Clearance Electrical Depth": {
    kind: "cited",
    summary: "p.7 Top View · 41.0 in",
    citationId: "p7-elec",
  },
  "Clearance Bottom Depth": {
    kind: "estimated",
    summary: "ESTIMATED · p.7 Note 5",
    citationId: "p7-notes",
    estimateReason: "Note 5 mandates removal clearance; 6 in floor/trap reserve assumed.",
  },
  PE_E___MCA: { kind: "ungrounded", summary: "UNGROUNDED · per Magic 4 order" },
  PE_E___MOCP: { kind: "ungrounded", summary: "UNGROUNDED · per Magic 4 order" },
};

type RawSpec = {
  family: { name: string; category: string; template: string; placement: string };
  parameters: Record<
    string,
    {
      shared?: boolean;
      sharedGuid?: string;
      sharedSpecId?: string;
      dataType?: string;
      isInstance?: boolean;
      formula?: string;
      tooltip?: string;
    }
  >;
  types: Record<string, Record<string, string | number | boolean>>;
  connectors: Record<
    string,
    {
      domain: "Duct" | "Pipe" | "Electrical";
      systemType: string;
      on: string;
      shape?: string;
      flowDirection?: string;
      flowConfiguration?: string;
      width?: string;
      height?: string;
      diameter?: string;
      stub?: string;
      associate?: Record<string, string>;
    }
  >;
  refPlanes: Record<string, { normal: string; at: string; isReference?: string }>;
  refLines: Record<string, { on: string; from: string[]; to: string[] }>;
  dimensions: Record<
    string,
    { between: string[]; view: string; label?: string; equality?: boolean }
  >;
  forms: Record<string, { kind: string; visible?: string; start?: string; end?: string }>;
  nested: Record<string, { family: string; associate?: Record<string, string> }>;
};

function classifyRole(name: string, def: RawSpec["parameters"][string]): ParamRole {
  if (def.dataType === "YesNo" || /Discharge|Mixing Box/i.test(name)) return "toggles";
  if (/^PE_E___/i.test(name)) return "electrical";
  if (/^PE_M_/i.test(name)) return "mechanical";
  if (/Clearance/i.test(name)) return "clearances";
  if (/Supply|Return|Drain|Collar|Opening|Pipe|Duct|Hinge|Tip/i.test(name)) return "connectors";
  if (/Dim_|Length|Width|Height|Depth|Offset|Section|Control Box/i.test(name)) return "dimensions";
  return "identity";
}

function inferUnit(sampleVal: string | undefined, specId?: string): string | undefined {
  if (!sampleVal) {
    if (specId?.includes("length")) return "in";
    if (specId?.includes("airFlow")) return "CFM";
    if (specId?.includes("voltage")) return "V";
    if (specId?.includes("current")) return "A";
    if (specId?.includes("apparentPower")) return "VA";
    return undefined;
  }
  const match = /\b(in|ft|CFM|V|Hz|A|VA|Btu\/h|W|GPM)\b/.exec(sampleVal);
  return match?.[1];
}

function inferKind(
  name: string,
  def: RawSpec["parameters"][string],
  sampleVal: string | undefined,
): "number" | "text" | "yesno" {
  if (def.dataType === "YesNo") return "yesno";
  if (
    def.sharedSpecId?.includes("string") ||
    /Model|Manufacturer|Description|URL|Tag|Filter|Notes|Letter/i.test(name)
  ) {
    return "text";
  }
  if (sampleVal && /^[+-]?\d/.test(sampleVal.trim())) return "number";
  if (def.formula && !def.formula.includes('"')) return "number";
  return "text";
}

function buildFixture(
  id: FamilyId,
  raw: RawSpec,
  meta: {
    shortName: string;
    manufacturer: string;
    rfaPath: string;
    planHash: string;
    submittalName: string;
    hasPdfImages: boolean;
    provenanceOverrides?: Readonly<Record<string, ParamProvenance>>;
    connectorHazards?: Readonly<Record<string, string>>;
    lookViews: FamilyModelFixture["lookViews"];
    loadTestFindings: FamilyModelFixture["loadTestFindings"];
  },
): FamilyModelFixture {
  const typeNames = Object.keys(raw.types);
  const connectors: ConnectorDef[] = Object.entries(raw.connectors ?? {}).map(([cid, c]) => {
    const wiredParams: Record<string, string> = {};
    if (c.width?.startsWith("param:")) wiredParams.Width = c.width.slice(6);
    if (c.height?.startsWith("param:")) wiredParams.Height = c.height.slice(6);
    if (c.diameter?.startsWith("param:")) wiredParams.Diameter = c.diameter.slice(6);
    if (c.stub?.startsWith("param:")) wiredParams.Stub = c.stub.slice(6);
    if (c.associate) {
      for (const [k, v] of Object.entries(c.associate)) {
        wiredParams[k] = v.startsWith("param:") ? v.slice(6) : v;
      }
    }
    return {
      id: cid,
      domain: c.domain,
      systemType: c.systemType,
      hostPlane: c.on,
      shape: c.shape,
      flowDirection: c.flowDirection,
      flowConfiguration: c.flowConfiguration,
      wiredParams,
      hazard: meta.connectorHazards?.[cid],
    };
  });

  const dimensions: DimensionDef[] = Object.entries(raw.dimensions ?? {}).map(([did, d]) => ({
    id: did,
    between: d.between,
    view: d.view,
    label: d.label,
    equality: d.equality,
  }));

  const forms: FormDef[] = Object.entries(raw.forms ?? {}).map(([fid, f]) => ({
    id: fid,
    kind: f.kind,
    visibleParam: f.visible?.startsWith("param:") ? f.visible.slice(6) : f.visible,
    startPlane: f.start ?? "Ref. Level",
    endPlane: f.end ?? "Top",
  }));

  const nested: NestedDef[] = Object.entries(raw.nested ?? {}).map(([nid, n]) => ({
    id: nid,
    family: n.family,
    associate: Object.fromEntries(
      Object.entries(n.associate ?? {}).map(([k, v]) => [
        k,
        v.startsWith("param:") ? v.slice(6) : v,
      ]),
    ),
  }));

  const refPlanes: RefPlaneDef[] = Object.entries(raw.refPlanes ?? {}).map(([name, rp]) => ({
    name,
    normal: rp.normal,
    at: rp.at,
    isReference: rp.isReference,
  }));

  const refLines = Object.entries(raw.refLines ?? {}).map(([lid, rl]) => ({
    id: lid,
    on: rl.on,
    from: rl.from,
    to: rl.to,
  }));

  const values: Record<string, Record<string, string>> = {};
  for (const t of typeNames) {
    values[t] = {};
    const tObj = raw.types[t] ?? {};
    for (const pName of Object.keys(raw.parameters)) {
      const v = tObj[pName];
      values[t]![pName] = v === undefined || v === null ? "" : String(v);
    }
  }

  const params: FamilyParamDef[] = Object.entries(raw.parameters).map(([pName, def]) => {
    const sampleVal = typeNames.map((t) => values[t]?.[pName]).find((v) => v && v.length > 0);
    const drivesConnectors = connectors
      .filter((c) => Object.values(c.wiredParams).includes(pName))
      .map((c) => c.id);
    const drivesDimensions = dimensions.filter((d) => d.label === pName).map((d) => d.id);
    const drivesForms = forms.filter((f) => f.visibleParam === pName).map((f) => f.id);
    const drivesNested = nested
      .filter((n) => Object.values(n.associate).includes(pName))
      .map((n) => n.id);

    let provenance: ParamProvenance = meta.provenanceOverrides?.[pName] ?? {
      kind: def.formula ? "derived" : sampleVal ? "cited" : "derived",
      summary: def.formula
        ? "Formula-derived"
        : sampleVal
          ? id === "cap-ahu-horizontal"
            ? "Submittal 3230"
            : "HCB Submittal"
          : "Optional (blank)",
      formulaSource: def.formula,
    };

    if (!meta.provenanceOverrides?.[pName]) {
      if (def.tooltip && /ESTIMATED/i.test(def.tooltip)) {
        provenance = {
          kind: "estimated",
          summary: "ESTIMATED · scaled from drawing",
          estimateReason: def.tooltip,
        };
      } else if (def.tooltip && /(3230|p\.\s*\d|page\s*\d|sheet|submittal)/i.test(def.tooltip)) {
        provenance = {
          kind: "cited",
          summary: def.tooltip.slice(0, 44),
        };
      } else if (def.formula) {
        provenance = {
          kind: "derived",
          summary: "Formula-derived",
          formulaSource: def.formula,
        };
      } else if (def.shared && sampleVal) {
        provenance = {
          kind: "cited",
          summary:
            id === "cap-ahu-horizontal" ? "Submittal 3230 · schedule" : "HCB Submittal · schedule",
        };
      }
    }

    return {
      name: pName,
      shared: !!def.shared,
      sharedGuid: def.sharedGuid,
      specId: def.sharedSpecId,
      dataType: def.dataType,
      isInstance: !!def.isInstance,
      formula: def.formula,
      tooltip: def.tooltip,
      role: classifyRole(pName, def),
      unit: inferUnit(sampleVal, def.sharedSpecId),
      kind: inferKind(pName, def, sampleVal),
      drivesConnectors,
      drivesDimensions,
      drivesForms,
      drivesNested,
      provenance,
    };
  });

  return {
    id,
    name: raw.family.name,
    shortName: meta.shortName,
    manufacturer: meta.manufacturer,
    category: raw.family.category,
    template: raw.family.template,
    placement: raw.family.placement,
    rfaPath: meta.rfaPath,
    planHash: meta.planHash,
    submittalName: meta.submittalName,
    hasPdfImages: meta.hasPdfImages,
    types: typeNames,
    params,
    values,
    connectors,
    refPlanes,
    refLines,
    dimensions,
    forms,
    nested,
    lookViews: meta.lookViews,
    loadTestFindings: meta.loadTestFindings,
    rawJson: JSON.stringify(raw, null, 2),
  };
}

export const FAMILY_FIXTURES: Readonly<Record<FamilyId, FamilyModelFixture>> = {
  "magic-aire-hcb": buildFixture("magic-aire-hcb", hcbRaw as unknown as RawSpec, {
    shortName: "MagicAire HCB",
    manufacturer: "Magic Aire",
    rfaPath: "S:\\Standards\\Revit\\Mechanical\\Magic Aire_HCB Series_Horizontal Air Handlers.rfa",
    planHash: "sha256:9f4c2a18e7b1",
    submittalName: "HCB-Submittal.pdf (13 pages · LlamaParse)",
    hasPdfImages: true,
    provenanceOverrides: HCB_PARAM_PROVENANCE,
    connectorHazards: {
      "duct-outsideair-bottom":
        "Remains active in Revit when Mixing Box = No (Revit connectors cannot toggle off; check airflow = 0).",
      "duct-outsideair-top": "Remains active when Mixing Box = No or Mixing Box OA Top = No.",
    },
    lookViews: [
      {
        id: "plan",
        label: "Plan (Ref. Level)",
        status: "ok",
        note: "Clearances align to Unit Left/Right/Supply",
      },
      {
        id: "front",
        label: "Front (Supply)",
        status: "ok",
        note: "Supply collar & control box offsets match p.6",
      },
      {
        id: "side",
        label: "Right-Side",
        status: "warning",
        note: "Drain offset (14.5 in) marked ESTIMATED",
      },
      {
        id: "iso",
        label: "3D Iso · Mixing Box",
        status: "warning",
        note: "2 OA connectors visible when Mixing Box = No",
      },
    ],
    loadTestFindings: [
      {
        id: "lt-hcb-1",
        severity: "ok",
        subject: "Magic Aire_HCB Series",
        summary:
          "Loads into MEP-2026 host project with 0 regeneration warnings across all 8 types.",
        detail: "Verified types HCB 04 through HCB 40; ref plane constraints converged in 1 pass.",
      },
      {
        id: "lt-hcb-2",
        severity: "caution",
        subject: "PE_E___MCA / PE_E___MOCP",
        summary: "Unpopulated on HCB 30 & HCB 40 (Magic 4 order-specific electrical schedule).",
        detail:
          "ApparentPower resolves to 0 VA until project engineer enters MCA from submittal order.",
      },
      {
        id: "lt-hcb-3",
        severity: "alarm",
        subject: "duct-outsideair-top / bottom",
        summary:
          "Mixing Box = No hides solid geometry, leaving 2 outside-air connectors exposed in space.",
        detail:
          "Recommend documenting zero-flow convention or splitting Mixing Box into nested accessory family.",
      },
    ],
  }),
  "cap-ahu-horizontal": buildFixture("cap-ahu-horizontal", capRaw as unknown as RawSpec, {
    shortName: "CAP Horizontal AHU",
    manufacturer: "Commercial Aire",
    rfaPath: "S:\\Standards\\Revit\\Mechanical\\Commercial Aire_Air Handler_Horizontal.rfa",
    planHash: "sha256:4d8e71c309fa",
    submittalName: "SI MODULAR DIRECT DRIVE 3230 R-1 (p.12, p.17)",
    hasPdfImages: false,
    connectorHazards: {
      "duct-supplyair":
        "Rides refLine `line-1.end`; stations K/L/N/O/P use ESTIMATED fractions (0.33 B / 0.625 B) from undimensioned p.17 drawings.",
    },
    lookViews: [
      {
        id: "plan",
        label: "Plan (Ref. Level)",
        status: "ok",
        note: "Piping side 1×W & opposite 24 in clearances verified",
      },
      {
        id: "front",
        label: "Front (Supply M)",
        status: "ok",
        note: "Station M (3230 p.12) matches G=14.0, H=12.5, K=2.01",
      },
      {
        id: "side",
        label: "Side (Hinge K–P)",
        status: "warning",
        note: "Stations K/L/O/P scaled from undimensioned p.17",
      },
      {
        id: "iso",
        label: "3D Iso · 9 Connectors",
        status: "ok",
        note: "All 6 pipe stubs + 2 duct + balanced power attached",
      },
    ],
    loadTestFindings: [
      {
        id: "lt-cap-1",
        severity: "ok",
        subject: "Commercial Aire_Air Handler_Horizontal",
        summary: "13 types (12 DM modular + 1 DH fixed) converged with empty residue.",
        detail: "FamilyModelBuild.BuildAndSave hash matched across two clean builds.",
      },
      {
        id: "lt-cap-2",
        severity: "caution",
        subject: "Discharge Hinge (K/L/N/O/P)",
        summary:
          "5 of 6 discharge arrangements rely on ESTIMATED blower-section ratios (0.33 B / 0.625 B).",
        detail: "Only Station M (end, high) is explicitly dimensioned in CAP Submittal 3230 p.12.",
      },
    ],
  }),
};

export const INITIAL_PEA_PROPOSALS: readonly PeaProposal[] = [
  {
    id: "prop-1",
    familyId: "magic-aire-hcb",
    paramName: "PE_G_Dim_Length1",
    typeName: "HCB 30",
    currentValue: "60.5in",
    proposedValue: "60.6in",
    provenanceKind: "cited",
    citationId: "p6-A",
    letter: "A",
    rationale: "Extracted from Page 6 Table `DIMENSIONS - HCB30-40`, col A (DEPTH) = 60.6 in.",
    confidence: "high",
    status: "pending",
  },
  {
    id: "prop-2",
    familyId: "magic-aire-hcb",
    paramName: "Supply Opening Top Offset",
    typeName: "HCB 30",
    currentValue: "9.7in",
    proposedValue: "8.0in",
    provenanceKind: "derived",
    citationId: "p6-L",
    letter: "L",
    rationale:
      "Page 6 col L (9.7 in) is measured from cabinet BOTTOM. Family expects Top Offset = C(34.0) − J(16.3) − L(9.7) = 8.0 in.",
    confidence: "high",
    status: "pending",
  },
  {
    id: "prop-3",
    familyId: "magic-aire-hcb",
    paramName: "Clearance Side Depth",
    typeName: "HCB 30",
    currentValue: "30.0in",
    proposedValue: "36.0in",
    provenanceKind: "cited",
    citationId: "p7-B",
    letter: "B",
    rationale:
      "Page 7 col B (BLOWER/MOTOR CLEARANCE depth) = 36.0 in. Previous value 30.0 in accidentally read Page 7 col A (length).",
    confidence: "high",
    status: "pending",
  },
  {
    id: "prop-4",
    familyId: "magic-aire-hcb",
    paramName: "Drain Offset From Return",
    typeName: "HCB 30",
    currentValue: "",
    proposedValue: "14.5in",
    provenanceKind: "estimated",
    citationId: "p6-drain",
    rationale:
      'ESTIMATED: Page 6 prints `3/4" FPT DRAIN CONN.` size only; offset scaled from Right-Side View.',
    confidence: "estimated",
    status: "pending",
  },
  {
    id: "prop-5",
    familyId: "magic-aire-hcb",
    paramName: "Clearance Bottom Depth",
    typeName: "HCB 30",
    currentValue: "4.0in",
    proposedValue: "6.0in",
    provenanceKind: "estimated",
    citationId: "p7-notes",
    rationale:
      "ESTIMATED per Page 7 Note 5 (drain pan & coil drop clearance). Note: Page 7 col C (4.0 in) is filter pull lip, not bottom clearance.",
    confidence: "estimated",
    status: "pending",
  },
];

export const INITIAL_STAGED_EDITS: readonly StagedCellEdit[] = [
  {
    familyId: "magic-aire-hcb",
    paramName: "PE_G_Dim_Length1",
    typeName: "HCB 30",
    value: "60.6in",
    stagedBy: "pea",
    timestamp: "14:41",
    note: "Cited p.6 col A (60.6)",
  },
  {
    familyId: "magic-aire-hcb",
    paramName: "Supply Opening Top Offset",
    typeName: "HCB 30",
    value: "8.0in",
    stagedBy: "pea",
    timestamp: "14:41",
    note: "Derived C - J - L from p.6",
  },
  {
    familyId: "magic-aire-hcb",
    paramName: "PE_E___Voltage",
    typeName: "HCB 40",
    value: "208 V",
    stagedBy: "human",
    timestamp: "14:44",
    note: "Aligned to project 208V 1ph panel",
  },
  {
    familyId: "cap-ahu-horizontal",
    paramName: "Supply Collar Depth",
    typeName: "DMWODA036A12000100RM1",
    value: "2in",
    stagedBy: "pea",
    timestamp: "14:38",
    note: "ESTIMATED collar depth per ESTIMATES.md",
  },
];

export const INITIAL_MODEL_DRIFT: readonly ModelDriftCell[] = [
  {
    familyId: "magic-aire-hcb",
    paramName: "Clearance Side Depth",
    typeName: "HCB 30",
    revitValue: "30.0in",
    holder: "Revit (.rvt)",
  },
  {
    familyId: "cap-ahu-horizontal",
    paramName: "PE_E___Voltage",
    typeName: "DHWHSA036A06000820RV1",
    revitValue: "460 V",
    holder: "Revit (.rfa)",
  },
];

export const MIGRATOR_PRESETS: Readonly<Record<MigratorPresetId, MigratorPreset>> = {
  HP: {
    id: "HP",
    title: "Heat Pumps (Mitsubishi / CellarCool)",
    fileName: "HP.json",
    description:
      "Standardize 42 vendor heat pump families: APS shared params (PE_E*, PE_G___*, PE_M_Eff_*), electrical formulas, and balanced electrical connector.",
    familyNames: hpMigratorRaw.FilterFamilies.IncludeNames.Equaling,
    steps: [
      {
        id: "filter-fam",
        stage: "1 · Select",
        summary: `${hpMigratorRaw.FilterFamilies.IncludeNames.Equaling.length} named heat pump families`,
        detail: "FilterFamilies.IncludeNames.Equaling (Mitsubishi + CellarCool condensers)",
        enabled: true,
      },
      {
        id: "filter-aps",
        stage: "2 · APS Params",
        summary: "PE_E*, PE_G___*, PE_M_Fan*, PE_M_Eff_* (SEER/EER/HSPF/COP)",
        detail: "Includes @global/include-dim-params; excludes panel & fluid/dehu params",
        enabled: true,
      },
      {
        id: "clean",
        stage: "3 · Clean",
        summary: "CleanFamilyDocument (purge unused vendor params & dead types)",
        detail: "SingleTransaction: true",
        enabled: true,
      },
      {
        id: "map",
        stage: "4 · Map Shared",
        summary: "AddAndMapSharedParams (@global/mech-equip-mapping-data)",
        detail: "Maps legacy vendor Voltage/MCA/Model/Manufacturer → PE_* GUIDs",
        enabled: true,
      },
      {
        id: "formulas",
        stage: "5 · Formulas",
        summary: "SetKnownParams: ApparentPower, NumberOfPoles, TagInstance = HP-#",
        detail: "Injects standard firm electrical formulas across all types",
        enabled: true,
      },
      {
        id: "connector",
        stage: "6 · Connector",
        summary: "MakeElectricalConnector wired to PE_E___Voltage/MCA/Poles/ApparentPower",
        detail: "Creates or rewires PowerBalanced electrical connector",
        enabled: true,
      },
      {
        id: "sort",
        stage: "7 · Sort",
        summary: "SortParams into firm Properties palette order",
        detail: "Deterministic alphabetical/group ordering",
        enabled: true,
      },
    ],
    formulas: hpMigratorRaw.SetKnownParams.GlobalAssignments.map((g) => ({
      parameter: g.Parameter,
      expression: g.Value,
      kind: g.Kind as "Formula" | "Value",
    })),
    connectorWiring: hpMigratorRaw.MakeElectricalConnector.SourceParameterNames,
    rawJson: JSON.stringify(hpMigratorRaw, null, 2),
  },
  Fan: {
    id: "Fan",
    title: "Exhaust & Inline Fans",
    fileName: "Fan.json",
    description:
      "Standardize 12 fan families (Panasonic WhisperGreen, Fantech prioAir, AC Infinity, Wolf, Enervex): shared params, electrical formulas, Tag XF-#, connector.",
    familyNames: fanMigratorRaw.FilterFamilies.IncludeNames.Equaling,
    steps: [
      {
        id: "filter-fam",
        stage: "1 · Select",
        summary: `${fanMigratorRaw.FilterFamilies.IncludeNames.Equaling.length} named exhaust & inline fan families`,
        detail: "Panasonic, Fantech, Tamarack, AC Infinity, Wolf, Enervex",
        enabled: true,
      },
      {
        id: "filter-aps",
        stage: "2 · APS Params",
        summary: "PE_E*, PE_G___*, PE_M_Fan*, PE_M___Serves",
        detail: "Includes @global/include-dim-params; excludes fluid/fuel/hp/dehu",
        enabled: true,
      },
      {
        id: "clean",
        stage: "3 · Clean",
        summary: "CleanFamilyDocument",
        detail: "Removes orphaned vendor params",
        enabled: true,
      },
      {
        id: "map",
        stage: "4 · Map Shared",
        summary: "AddAndMapSharedParams (@global/mech-equip-mapping-data)",
        detail: "Maps vendor CFM/Voltage/Amps → PE_* shared params",
        enabled: true,
      },
      {
        id: "formulas",
        stage: "5 · Formulas",
        summary: "SetKnownParams: ApparentPower, NumberOfPoles, TagInstance = XF-#",
        detail: "Standard fan electrical formulas & exhaust fan tag prefix",
        enabled: true,
      },
      {
        id: "connector",
        stage: "6 · Connector",
        summary: "MakeElectricalConnector wired to PE_E___*",
        detail: "Binds Poles, ApparentPower, Voltage, MCA",
        enabled: true,
      },
      {
        id: "sort",
        stage: "7 · Sort",
        summary: "SortParams",
        detail: "Firm parameter group order",
        enabled: true,
      },
    ],
    formulas: fanMigratorRaw.SetKnownParams.GlobalAssignments.map((g) => ({
      parameter: g.Parameter,
      expression: g.Value,
      kind: g.Kind as "Formula" | "Value",
    })),
    connectorWiring: fanMigratorRaw.MakeElectricalConnector.SourceParameterNames,
    rawJson: JSON.stringify(fanMigratorRaw, null, 2),
  },
  BASE: {
    id: "BASE",
    title: "Mechanical Equipment Baseline",
    fileName: "BASE.json",
    description:
      "Light baseline hygiene pass across Mechanical Equipment: APS shared dim/general/electrical params, CleanFamilyDocument, map shared params, sort.",
    familyNames: [
      "Magic Aire_HCB Series_Horizontal Air Handlers",
      "Commercial Aire_Air Handler_Horizontal",
    ],
    steps: [
      {
        id: "filter-aps",
        stage: "1 · APS Params",
        summary: "PE_G___*, PE_E___* + dim params",
        detail: "Excludes electrical panel, fluid, and refrigerant params",
        enabled: true,
      },
      {
        id: "clean",
        stage: "2 · Clean",
        summary: "CleanFamilyDocument",
        detail: "Purge unused constraints & non-firm parameters",
        enabled: true,
      },
      {
        id: "map",
        stage: "3 · Map Shared",
        summary: "AddAndMapSharedParams (@global/mech-equip-mapping-data)",
        detail: "Non-destructive value preservation",
        enabled: true,
      },
      {
        id: "formulas",
        stage: "4 · Formulas",
        summary: "SetKnownParams (disabled in BASE)",
        detail: "Opt-in per equipment archetype",
        enabled: false,
      },
      {
        id: "connector",
        stage: "5 · Connector",
        summary: "MakeElectricalConnector (disabled in BASE)",
        detail: "Opt-in per equipment archetype",
        enabled: false,
      },
      {
        id: "sort",
        stage: "6 · Sort",
        summary: "SortParams",
        detail: "Firm parameter ordering",
        enabled: true,
      },
    ],
    formulas: [],
    rawJson: JSON.stringify(baseMigratorRaw, null, 2),
  },
};

function buildLoadedFamilies(): readonly LoadedFamilyRow[] {
  const rows: LoadedFamilyRow[] = [
    {
      id: "fam-magic-aire-hcb",
      name: "Magic Aire_HCB Series_Horizontal Air Handlers",
      category: "Mechanical Equipment",
      vendor: "Magic Aire",
      presetIds: ["BASE"],
      typeCount: 8,
      placedCount: 4,
      sharedParamCoverage: 96,
      hasElectricalConnector: true,
      hasStandardFormulas: true,
      diskDrift: "project-override",
      linkedFoundryId: "magic-aire-hcb",
      values: {
        PE_G___TagInstance: "AHU-#",
        PE_E___Voltage: "208 V",
        PE_E___MCA: "18.5 A",
        PE_E___NumberOfPoles: "2",
        PE_E___ApparentPower: "3078 VA",
        PE_M_Fan_AirFlow: "3000 CFM",
      },
      patchPlan: {
        status: "converged",
        addParams: 0,
        mapParams: 0,
        formulasToSet: 0,
        connectorAction: "keep",
        planHash: "sha256:9f4c2a18e7b1",
      },
    },
    {
      id: "fam-cap-ahu",
      name: "Commercial Aire_Air Handler_Horizontal",
      category: "Mechanical Equipment",
      vendor: "Commercial Aire",
      presetIds: ["BASE"],
      typeCount: 13,
      placedCount: 3,
      sharedParamCoverage: 100,
      hasElectricalConnector: true,
      hasStandardFormulas: true,
      diskDrift: "synced",
      linkedFoundryId: "cap-ahu-horizontal",
      values: {
        PE_G___TagInstance: "AHU-#",
        PE_E___Voltage: "208 V",
        PE_E___MCA: "24.2 A",
        PE_E___NumberOfPoles: "2",
        PE_E___ApparentPower: "4027 VA",
        PE_M_Fan_AirFlow: "1200 CFM",
      },
      patchPlan: {
        status: "converged",
        addParams: 0,
        mapParams: 0,
        formulasToSet: 0,
        connectorAction: "keep",
        planHash: "sha256:4d8e71c309fa",
      },
    },
  ];

  // Real 42 Heat Pump families from HP.json
  hpMigratorRaw.FilterFamilies.IncludeNames.Equaling.forEach((name, idx) => {
    const isCellar = name.startsWith("CellarCool");
    const isSuz = name.includes("SUZ");
    const isRefused = idx === 7; // Mitsubishi_MUFZ-KJ: realistic refusal case
    const isDriftBlocked = idx === 14; // Mitsubishi_MXZ-SM48NAMHZ-U1: disk/project hash drift
    const isAlreadyDone = idx % 9 === 0;
    const voltage = isSuz || idx % 3 === 0 ? "208 V" : "240 V";
    const mca = (12.5 + (idx % 7) * 4.5).toFixed(1);
    const va = Math.round(Number(voltage.slice(0, 3)) * Number(mca) * 0.8);

    rows.push({
      id: `hp-${idx}`,
      name,
      category: "Mechanical Equipment",
      vendor: isCellar ? "CellarCool" : "Mitsubishi",
      presetIds: ["HP", "BASE"],
      typeCount: 2 + (idx % 5),
      placedCount: idx < 18 ? 1 + (idx % 4) : 0,
      sharedParamCoverage: isAlreadyDone ? 100 : 28 + ((idx * 11) % 45),
      hasElectricalConnector: isAlreadyDone || idx % 4 === 0,
      hasStandardFormulas: isAlreadyDone,
      diskDrift: isDriftBlocked
        ? "project-override"
        : idx % 5 === 0
          ? "no-rfa-on-disk"
          : idx % 3 === 0
            ? "project-override"
            : "synced",
      values: {
        PE_G___TagInstance: isAlreadyDone ? "HP-#" : "ME-#",
        PE_E___Voltage: voltage,
        PE_E___MCA: `${mca} A`,
        PE_E___NumberOfPoles: "2",
        PE_E___ApparentPower: isAlreadyDone ? `${va} VA` : "—",
        PE_M_Fan_AirFlow: `${450 + (idx % 6) * 200} CFM`,
      },
      patchPlan: isRefused
        ? {
            status: "refused",
            addParams: 14,
            mapParams: 4,
            formulasToSet: 2,
            connectorAction: "create",
            planHash: `sha256:hp${idx.toString(16).padStart(2, "0")}refused`,
            refusalReason:
              "Existing non-shared parameter `Voltage` is locked by nested family `MUFZ_Cabinet_Sub` formula.",
            residue: [
              "PE_E___Voltage collision",
              "Nested sub-family not editable in single transaction",
            ],
          }
        : isDriftBlocked
          ? {
              status: "drift-blocked",
              addParams: 12,
              mapParams: 6,
              formulasToSet: 3,
              connectorAction: "rewire",
              planHash: `sha256:hp${idx.toString(16).padStart(2, "0")}drift`,
              refusalReason:
                "Loaded family hash changed in Revit since plan capture (someone edited `PE_E___MCA` on type `48NA`). Re-plan before apply.",
            }
          : isAlreadyDone
            ? {
                status: "converged",
                addParams: 0,
                mapParams: 0,
                formulasToSet: 0,
                connectorAction: "keep",
                planHash: `sha256:hp${idx.toString(16).padStart(2, "0")}ok00`,
              }
            : {
                status: "ready",
                addParams: 11 + (idx % 6),
                mapParams: 4 + (idx % 4),
                formulasToSet: 3,
                connectorAction: idx % 4 === 0 ? "rewire" : "create",
                planHash: `sha256:hp${idx.toString(16).padStart(2, "0")}a4f1`,
              },
    });
  });

  // Real 12 Fan families from Fan.json
  fanMigratorRaw.FilterFamilies.IncludeNames.Equaling.forEach((name, idx) => {
    const vendor = name.split(" ")[0] ?? "Vendor";
    const isBeta = name.includes("BETA");
    const isAlreadyDone = idx === 2 || idx === 5;
    rows.push({
      id: `fan-${idx}`,
      name,
      category: "Mechanical Equipment",
      vendor,
      presetIds: ["Fan", "BASE"],
      typeCount: 1 + (idx % 4),
      placedCount: 2 + (idx % 6),
      sharedParamCoverage: isAlreadyDone ? 100 : 35 + ((idx * 9) % 40),
      hasElectricalConnector: isAlreadyDone,
      hasStandardFormulas: isAlreadyDone,
      diskDrift: isBeta ? "no-rfa-on-disk" : idx % 4 === 0 ? "project-override" : "synced",
      values: {
        PE_G___TagInstance: isAlreadyDone ? "XF-#" : "EF-#",
        PE_E___Voltage: "120 V",
        PE_E___MCA: `${(0.8 + idx * 0.3).toFixed(1)} A`,
        PE_E___NumberOfPoles: "1",
        PE_E___ApparentPower: isAlreadyDone
          ? `${Math.round(120 * (0.8 + idx * 0.3) * 0.8)} VA`
          : "—",
        PE_M_Fan_AirFlow: `${80 + idx * 45} CFM`,
      },
      patchPlan: isBeta
        ? {
            status: "refused",
            addParams: 9,
            mapParams: 2,
            formulasToSet: 3,
            connectorAction: "create",
            planHash: `sha256:fn${idx.toString(16).padStart(2, "0")}beta`,
            refusalReason:
              "Family has no solid extrusion face on `Ref. Level` for automatic electrical connector placement.",
            residue: ["Electrical connector host face missing"],
          }
        : isAlreadyDone
          ? {
              status: "converged",
              addParams: 0,
              mapParams: 0,
              formulasToSet: 0,
              connectorAction: "keep",
              planHash: `sha256:fn${idx.toString(16).padStart(2, "0")}ok00`,
            }
          : {
              status: "ready",
              addParams: 8 + (idx % 5),
              mapParams: 3,
              formulasToSet: 3,
              connectorAction: "create",
              planHash: `sha256:fn${idx.toString(16).padStart(2, "0")}c9e2`,
            },
    });
  });

  return rows;
}

export const INITIAL_LOADED_FAMILIES: readonly LoadedFamilyRow[] = buildLoadedFamilies();

/** Minimal JSON Schema matching FamilyFoundry family.json top-level shape for CodeMirror Ajv linting. */
export const FAMILY_JSON_SCHEMA = JSON.stringify(
  {
    type: "object",
    required: ["family", "parameters", "types"],
    properties: {
      $schema: { type: "string" },
      family: {
        type: "object",
        required: ["name", "category"],
        properties: {
          name: { type: "string" },
          category: {
            type: "string",
            enum: ["MechanicalEquipment", "AirTerminals", "DuctAccessories", "PlumbingFixtures"],
          },
          template: { type: "string" },
          placement: { type: "string", enum: ["OneLevelBased", "FaceBased", "WorkPlaneBased"] },
        },
      },
      parameters: { type: "object" },
      types: { type: "object" },
      refPlanes: { type: "object" },
      refLines: { type: "object" },
      dimensions: { type: "object" },
      forms: { type: "object" },
      nested: { type: "object" },
      connectors: { type: "object" },
    },
  },
  null,
  2,
);

/** Parse numeric inches from a Revit string like `"60.6in"`, `"34.0in"`, `"2in"`, `"1.625ft"`. */
export function parseInches(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  const ftMatch = /^(-?\d+(?:\.\d+)?)\s*ft$/i.exec(trimmed);
  if (ftMatch) return Number(ftMatch[1]) * 12;
  const inMatch = /^(-?\d+(?:\.\d+)?)\s*(?:in|")?$/i.exec(trimmed);
  if (inMatch) return Number(inMatch[1]);
  return fallback;
}
