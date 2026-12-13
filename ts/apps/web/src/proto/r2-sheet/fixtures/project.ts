/**
 * Round 2 Values fixture project: a stand-in for one open Revit model shared across Sheet, Loom,
 * and Loaded Families lenses. Parameters, element types, elements, loaded-family disk-drift status,
 * sheet placements, and two parsed PDFs with bounding boxes (including the 38.2 vs 33.2 MCA check).
 * Nothing here reaches a Host or a model; Live Revit mode replaces this completely with real ops.
 */

export type Home = "instance" | "type";

export interface ParamDef {
  readonly home: Home;
  readonly kind: "text" | "number";
  readonly unit?: string;
  /** False: the firm standard names it but this project has no such parameter yet. */
  readonly inProject?: false;
}

const text = (home: Home): ParamDef => ({ home, kind: "text" });
const num = (home: Home, unit?: string): ParamDef => ({ home, kind: "number", unit });

export const PARAMS: Readonly<Record<string, ParamDef>> = {
  PE_G___TagInstance: text("instance"),
  PE_G___Description: text("type"),
  PE_G___Manufacturer: text("type"),
  PE_G___Model: text("type"),
  PE_G___Location: text("instance"),
  PE_G___Serves: text("instance"),
  PE_G___NotesInstance: text("instance"),
  PE_G___Building: text("instance"),
  PE_G___RefrigerantType: { home: "type", kind: "text", inProject: false },
  PE_M_Fan_AirFlowDesign: num("instance", "CFM"),
  PE_M_Fan_ExternalStaticPressure: num("instance", "in. w.g."),
  PE_M_Fan_Filter: text("type"),
  PE_E___Voltage: num("type", "V"),
  PE_E___Phase: num("type"),
  PE_E___MCA: num("type", "A"),
  PE_E___MOCP: num("type", "A"),
  PE_M_HP_HeatingCapacity47: num("type", "MBH"),
  PE_M_HP_COP47: num("type"),
  PE_M_HP_CoolingCapacity95: num("type", "MBH"),
  PE_M_HP_EER95: num("type"),
  PE_G___Length: num("type", "in"),
  PE_G___Width: num("type", "in"),
  PE_G___Height: num("type", "in"),
  PE_G___WeightOperating: num("type", "lb"),
  PE_M_Grd_AirFlow: num("instance", "CFM"),
  PE_M_Grd_ExternalStaticPressure: num("instance", "in. w.g."),
  PE_M_Grd_OpenLength: num("type", "in"),
  PE_M_Grd_OpenWidth: num("type", "in"),
  PE_M_Grd_DeviceLength: num("type", "in"),
  PE_M_Grd_DeviceWidth: num("type", "in"),
  PE_M_Grd_NeckLength: num("type", "in"),
  PE_M_Grd_NeckWidth: num("type", "in"),
  PE_M_Grd_RoughOpenLength: num("type", "in"),
  PE_M_Grd_RoughOpenWidth: num("type", "in"),
  PE_M_Grd_MinFreeArea: num("type", "sq ft"),
};

/**
 * How many loaded families in the project currently lack a given firm parameter (powers the
 * Loom void-cell → `/proto-r2-standards?adopt=<paramName>` handoff).
 */
export const PARAM_MISSING_FAMILIES: Readonly<Record<string, number>> = {
  PE_E___Voltage: 17,
  PE_E___Phase: 17,
  PE_E___MCA: 17,
  PE_E___MOCP: 17,
  PE_G___RefrigerantType: 14,
  PE_M_Fan_Filter: 9,
  PE_M_HP_HeatingCapacity47: 11,
  PE_M_HP_COP47: 11,
  PE_M_HP_CoolingCapacity95: 11,
  PE_M_HP_EER95: 11,
  PE_G___WeightOperating: 6,
  PE_G___Length: 4,
  PE_G___Width: 4,
  PE_G___Height: 4,
};

export interface ElType {
  readonly id: string;
  readonly familyName: string;
  readonly typeName: string;
  readonly category: string;
  /** The human name of the type: `family : type`. Raw ids never reach the page. */
  readonly name: string;
  readonly params: Readonly<Record<string, string>>;
  /** Firm parameters absent on this family (renders as a void cell with Standards handoff). */
  readonly missingParams?: readonly string[];
}

export interface El {
  readonly id: string;
  readonly typeId: string;
  readonly params: Readonly<Record<string, string>>;
}

export interface LoadedFamilyMeta {
  readonly familyName: string;
  readonly category: string;
  readonly typeIds: readonly string[];
  /** True when the project's loaded family differs from the firm .rfa on disk (`≠ disk`). */
  readonly differsFromDisk?: boolean;
  readonly diskNote?: string;
  readonly diskPath?: string;
}

const types: ElType[] = [];
const els: El[] = [];
const MECH = "Mechanical Equipment";
const AIR = "Air Terminals";

const addType = (
  id: string,
  category: string,
  familyName: string,
  typeName: string,
  params: Record<string, string>,
  missingParams?: readonly string[],
) =>
  types.push({
    id,
    familyName,
    typeName,
    category,
    name: `${familyName} : ${typeName}`,
    params,
    missingParams,
  });

const place = (typeId: string, tag: string, params: Record<string, string> = {}) =>
  els.push({
    id: `el:${tag}:${els.length}`,
    typeId,
    params: { PE_G___TagInstance: tag, ...params },
  });

const equip = (
  desc: string,
  mfr: string,
  model: string,
  elec: readonly [v: string, ph: string, mca: string, mocp: string],
  size: readonly [l: string, w: string, h: string, lb: string],
  more: Record<string, string> = {},
): Record<string, string> => ({
  PE_G___Description: desc,
  PE_G___Manufacturer: mfr,
  PE_G___Model: model,
  PE_E___Voltage: elec[0],
  PE_E___Phase: elec[1],
  PE_E___MCA: elec[2],
  PE_E___MOCP: elec[3],
  PE_G___Length: size[0],
  PE_G___Width: size[1],
  PE_G___Height: size[2],
  PE_G___WeightOperating: size[3],
  ...more,
});

/* ------------------------------------------------------------------ fans (Fan.json, FR) */

addType(
  "fan:sq100",
  MECH,
  "Fan - Inline",
  "SQ-100 exhaust",
  equip(
    "Inline exhaust fan",
    "Halvorsen Air",
    "SQ-100-VG",
    ["120", "1", "1.4", "15"],
    ["19", "19", "16", "58"],
    { PE_M_Fan_Filter: "" },
  ),
);
addType(
  "fan:csp390",
  MECH,
  "Fan - Ceiling",
  "CSP-A390 exhaust",
  equip(
    "Ceiling exhaust fan",
    "Halvorsen Air",
    "CSP-A390",
    ["120", "1", "2.1", "15"],
    ["14", "12", "10", "22"],
    { PE_M_Fan_Filter: "" },
  ),
);
addType(
  "fan:bsq120",
  MECH,
  "Fan - Inline",
  "BSQ-120 supply",
  equip(
    "Inline supply fan",
    "Halvorsen Air",
    "BSQ-120-5",
    ["120", "1", "5.8", "15"],
    ["28", "24", "22", "121"],
    { PE_M_Fan_Filter: "MERV 8" },
  ),
);
addType(
  "fan:cube141",
  MECH,
  "Fan - Upblast",
  "CUBE-141 kitchen exhaust",
  equip(
    "Upblast kitchen exhaust fan",
    "Halvorsen Air",
    "CUBE-141-7",
    ["208", "3", "3.9", "15"],
    ["30", "30", "27", "143"],
    { PE_M_Fan_Filter: "" },
  ),
);
addType(
  "fan:wq110",
  MECH,
  "Fan - Ceiling",
  "WQ-110 bath exhaust",
  equip(
    "Bath exhaust fan",
    "Tamarack",
    "WQ-110",
    ["120", "1", "0.3", "15"],
    ["10", "10", "8", "9"],
    { PE_M_Fan_Filter: "" },
  ),
);

const fan = (
  typeId: string,
  tag: string,
  location: string,
  serves: string,
  cfm: string,
  esp: string,
  notes = "",
) =>
  place(typeId, tag, {
    PE_G___Location: location,
    PE_G___Serves: serves,
    PE_M_Fan_AirFlowDesign: cfm,
    PE_M_Fan_ExternalStaticPressure: esp,
    PE_G___NotesInstance: notes,
  });

fan("fan:sq100", "F-1", "Ceiling space 112", "Restrooms L1", "450", "0.50");
fan("fan:sq100", "F-2", "Ceiling space 212", "Restrooms L2", "450", "0.50");
fan(
  "fan:sq100",
  "F-3",
  "Ceiling space 118",
  "Janitor + storage",
  "300",
  "0.50",
  "Interlock with lighting",
);
fan("fan:sq100", "F-4", "Attic", "Laundry 204", "400", "0.375");
fan("fan:csp390", "F-5", "Ceiling 106", "Break room 106", "150", "0.25");
fan("fan:csp390", "F-6", "Ceiling 121", "Copy room 121", "120", "0.25");
fan("fan:csp390", "F-7", "Ceiling 208", "Wellness 208", "110", "0.25");
fan("fan:bsq120", "F-8", "Mech room 104", "Corridor makeup L1", "1200", "0.75", "VFD by div. 26");
fan("fan:bsq120", "F-9", "Mech room 204", "Corridor makeup L2", "950", "0.75", "VFD by div. 26");
fan("fan:cube141", "F-10", "Roof", "Kitchen hood KH-1", "1800", "0.75", "Grease duct, 18 in curb");
fan("fan:wq110", "F-11", "Ceiling 131", "Restroom 131", "80", "0.20");
fan("fan:wq110", "F-12", "Ceiling 132", "Restroom 132", "80", "0.20");
fan("fan:wq110", "F-13", "Ceiling 231", "Restroom 231", "80", "0.20");
fan("fan:wq110", "F-14", "Ceiling 232", "Shower 232", "110", "0.20");
// Same type as F-1..F-4, listed on Range Hood Fan Schedule (reaches 6 elements across 2 schedules).
fan("fan:sq100", "FR-1", "Ceiling space 140", "Range hood, unit 1A", "300", "0.40");
fan("fan:sq100", "FR-2", "Ceiling space 240", "Range hood, unit 2A", "300", "0.40");

/* ------------------------------------------------------------------ air to water heat pumps */

const blank = equip("", "", "", ["", "", "", ""], ["", "", "", ""]);
const awhp = (id: string, tons: string) =>
  addType(id, MECH, "Heat Pump - Air to Water", `${tons} ton`, {
    ...blank,
    PE_G___Description: `Air to water heat pump, ${tons} ton`,
    PE_M_HP_HeatingCapacity47: "",
    PE_M_HP_COP47: "",
    PE_M_HP_CoolingCapacity95: "",
    PE_M_HP_EER95: "",
  });

awhp("awhp:5", "5");
awhp("awhp:3", "3");
awhp("awhp:8", "8");

const yard = (typeId: string, tag: string, location: string, serves: string) =>
  place(typeId, tag, {
    PE_G___Location: location,
    PE_G___Serves: serves,
    PE_G___NotesInstance: "",
  });

yard("awhp:5", "AWHP-1", "Grade, north yard", "Hydronic loop HL-1");
yard("awhp:5", "AWHP-2", "Grade, north yard", "Hydronic loop HL-1");
yard("awhp:3", "AWHP-3", "Roof", "DHW preheat");
yard("awhp:8", "AWHP-4", "Grade, east yard", "Hydronic loop HL-2");
yard("awhp:8", "AWHP-5", "Grade, east yard", "Hydronic loop HL-2");
yard("awhp:8", "AWHP-6", "Grade, east yard", "Hydronic loop HL-2");

/* ------------------------------------------------------------------ air terminals (Grd.json) */

const grd = (
  id: string,
  familyName: string,
  typeName: string,
  desc: string,
  model: string,
  open: readonly [string, string],
  face: readonly [string, string],
  neck: readonly [string, string],
  area: string,
) =>
  addType(
    id,
    AIR,
    familyName,
    typeName,
    {
      PE_G___Description: desc,
      PE_G___Manufacturer: "Calder",
      PE_G___Model: model,
      PE_M_Grd_OpenLength: open[0],
      PE_M_Grd_OpenWidth: open[1],
      PE_M_Grd_DeviceLength: face[0],
      PE_M_Grd_DeviceWidth: face[1],
      PE_M_Grd_NeckLength: neck[0],
      PE_M_Grd_NeckWidth: neck[1],
      PE_M_Grd_RoughOpenLength: open[0],
      PE_M_Grd_RoughOpenWidth: open[1],
      PE_M_Grd_MinFreeArea: area,
    },
    ["PE_E___Voltage", "PE_E___Phase", "PE_E___MCA", "PE_E___MOCP"],
  );

grd(
  "grd:plq24",
  "Supply Diffuser - Plaque",
  "24x24, 8 neck",
  "Square plaque supply diffuser",
  "PLQ-24-8",
  ["22.5", "22.5"],
  ["23.75", "23.75"],
  ["8", "8"],
  "0.31",
);
grd(
  "grd:plq12-6",
  "Supply Diffuser - Plaque",
  "12x12, 6 neck",
  "Square plaque supply diffuser",
  "PLQ-12-6",
  ["10.5", "10.5"],
  ["11.75", "11.75"],
  ["6", "6"],
  "0.17",
);
grd(
  "grd:plq12-8",
  "Supply Diffuser - Plaque",
  "12x12, 8 neck",
  "Square plaque supply diffuser",
  "PLQ-12-8",
  ["10.5", "10.5"],
  ["11.75", "11.75"],
  ["8", "8"],
  "0.17",
);
grd(
  "grd:ecr2412",
  "Return Grille - Eggcrate",
  "24x12",
  "Eggcrate return grille",
  "ECR-2412",
  ["22.25", "10.25"],
  ["23.75", "11.75"],
  ["22", "10"],
  "1.42",
);
grd(
  "grd:ecr1212",
  "Return Grille - Eggcrate",
  "12x12",
  "Eggcrate return grille",
  "ECR-1212",
  ["10.25", "10.25"],
  ["11.75", "11.75"],
  ["10", "10"],
  "0.64",
);
grd(
  "grd:exg106",
  "Exhaust Grille - Louvered",
  "10x6",
  "Louvered exhaust grille",
  "EXG-106",
  ["10.25", "6.25"],
  ["11.75", "7.75"],
  ["10", "6"],
  "0.29",
);
grd(
  "grd:lsd48",
  "Linear Slot Diffuser",
  "48, 2 slot",
  "Linear slot supply diffuser",
  "LSD-48-2",
  ["48", "4.5"],
  ["48", "5"],
  ["10", "3"],
  "0.22",
);
grd(
  "grd:trg2014",
  "Transfer Grille",
  "20x14",
  "Sight-proof transfer grille",
  "TRG-2014",
  ["20.25", "14.25"],
  ["21.75", "15.75"],
  ["20", "14"],
  "1.05",
);

const terminals = (typeId: string, tag: string, flows: readonly string[], esp: string) =>
  flows.forEach((cfm) =>
    place(typeId, tag, {
      PE_M_Grd_AirFlow: cfm,
      PE_M_Grd_ExternalStaticPressure: esp,
      PE_G___NotesInstance: "",
      PE_G___Building: "A",
    }),
  );
const times = (n: number, value: string) => Array<string>(n).fill(value);

terminals("grd:plq24", "SD-1", [...times(8, "150"), ...times(4, "200")], "0.05");
terminals("grd:plq12-6", "SD-2", times(5, "100"), "0.04");
terminals("grd:plq12-8", "SD-2", times(3, "100"), "0.04");
terminals("grd:ecr2412", "RG-1", times(9, "300"), "0.03");
terminals("grd:ecr1212", "RG-2", times(5, "150"), "0.03");
terminals("grd:exg106", "EG-1", [...times(4, "75"), ...times(2, "50")], "0.04");
terminals("grd:lsd48", "LD-1", times(4, "180"), "0.06");
terminals("grd:trg2014", "TG-1", times(3, ""), "");

/* ------------------------------------------------------------------ seeded plant + disk-drift families */

function seeded(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = seeded(20261213);
const between = (lo: number, hi: number, step = 1) =>
  String(Math.round((lo + rand() * (hi - lo)) / step) * step);
const fixed = (lo: number, hi: number, digits: number) => (lo + rand() * (hi - lo)).toFixed(digits);

const ROOMS = [
  "Mech room 104",
  "Mech room 204",
  "Roof",
  "Ceiling space 115",
  "Basement B02",
  "Grade, east yard",
];
const LOOPS = [
  "Hydronic loop HL-1",
  "Hydronic loop HL-2",
  "DHW preheat",
  "Level 1 east",
  "Level 2 west",
  "Corridor makeup",
];

// Explicit Mitsubishi_SVZ-KP & PEAD_A families (for Loaded Families `≠ disk` & Loom VRF/HP continuity)
addType(
  "mitsu:svz24",
  MECH,
  "Mitsubishi_SVZ-KP",
  "SVZ-KP24NA",
  equip(
    "Multi-position air handler, 2 ton",
    "Mitsubishi Electric",
    "SVZ-KP24NA",
    ["208", "1", "4.3", "15"],
    ["21", "21", "43", "119"],
    {
      PE_M_Fan_Filter: "MERV 13",
      PE_M_HP_HeatingCapacity47: "27.0",
      PE_M_HP_COP47: "3.64",
      PE_M_HP_CoolingCapacity95: "24.0",
      PE_M_HP_EER95: "11.8",
    },
  ),
);
addType(
  "mitsu:svz36",
  MECH,
  "Mitsubishi_SVZ-KP",
  "SVZ-KP36NA",
  equip(
    "Multi-position air handler, 3 ton",
    "Mitsubishi Electric",
    "SVZ-KP36NA",
    ["208", "1", "5.8", "15"],
    ["21", "25", "54", "145"],
    {
      PE_M_Fan_Filter: "MERV 13",
      PE_M_HP_HeatingCapacity47: "38.0",
      PE_M_HP_COP47: "3.42",
      PE_M_HP_CoolingCapacity95: "36.0",
      PE_M_HP_EER95: "11.2",
    },
  ),
);
place("mitsu:svz24", "HP-1", {
  PE_G___Location: "Closet 108",
  PE_G___Serves: "Zone 1A",
  PE_M_Fan_AirFlowDesign: "800",
  PE_M_Fan_ExternalStaticPressure: "0.50",
  PE_G___NotesInstance: "",
});
place("mitsu:svz24", "HP-2", {
  PE_G___Location: "Closet 208",
  PE_G___Serves: "Zone 2A",
  PE_M_Fan_AirFlowDesign: "800",
  PE_M_Fan_ExternalStaticPressure: "0.50",
  PE_G___NotesInstance: "",
});
place("mitsu:svz36", "HP-3", {
  PE_G___Location: "Mech room 104",
  PE_G___Serves: "Zone 1B",
  PE_M_Fan_AirFlowDesign: "1200",
  PE_M_Fan_ExternalStaticPressure: "0.60",
  PE_G___NotesInstance: "",
});
place("mitsu:svz36", "HP-4", {
  PE_G___Location: "Mech room 204",
  PE_G___Serves: "Zone 2B",
  PE_M_Fan_AirFlowDesign: "1200",
  PE_M_Fan_ExternalStaticPressure: "0.60",
  PE_G___NotesInstance: "",
});

addType(
  "mitsu:pead18",
  MECH,
  "PEAD_A",
  "PEAD-A18AA8",
  equip(
    "Horizontal-ducted VRF indoor unit",
    "Mitsubishi Electric",
    "PEAD-A18AA8",
    ["208", "1", "1.9", "15"],
    ["35", "29", "10", "64"],
    { PE_M_Fan_Filter: "MERV 8" },
  ),
  ["PE_M_HP_COP47", "PE_M_HP_EER95"],
);
addType(
  "mitsu:pead30",
  MECH,
  "PEAD_A",
  "PEAD-A30AA8",
  equip(
    "Horizontal-ducted VRF indoor unit",
    "Mitsubishi Electric",
    "PEAD-A30AA8",
    ["208", "1", "2.6", "15"],
    ["43", "29", "10", "77"],
    { PE_M_Fan_Filter: "MERV 8" },
  ),
  ["PE_M_HP_COP47", "PE_M_HP_EER95"],
);
for (let i = 0; i < 6; i++) {
  place(i < 3 ? "mitsu:pead18" : "mitsu:pead30", `IUV-${i + 1}`, {
    PE_G___Location: i < 3 ? `Ceiling 10${i + 1}` : `Ceiling 20${i - 2}`,
    PE_G___Serves: i < 3 ? `Office L1-${i + 1}` : `Office L2-${i - 2}`,
    PE_M_Fan_AirFlowDesign: i < 3 ? "550" : "900",
    PE_M_Fan_ExternalStaticPressure: "0.30",
    PE_G___NotesInstance: "",
  });
}

// Buffer tank & Pump — Buffer Tank intentionally lacks Electrical params (void cells in Loom!)
addType(
  "bt:120",
  MECH,
  "Buffer Tank - Hydronic",
  "BT-120 gal",
  {
    PE_G___Description: "Hydronic buffer tank, 120 gal",
    PE_G___Manufacturer: "Kestrel Thermal",
    PE_G___Model: "BT-120",
    PE_G___Length: "28",
    PE_G___Width: "28",
    PE_G___Height: "64",
    PE_G___WeightOperating: "1180",
  },
  ["PE_E___Voltage", "PE_E___Phase", "PE_E___MCA", "PE_E___MOCP"],
);
place("bt:120", "BT-1", {
  PE_G___Location: "Mech room 104",
  PE_G___Serves: "Hydronic loop HL-1",
  PE_G___NotesInstance: "Seismic straps",
});

const PLANT: readonly (readonly [string, string, string, string, number, number])[] = [
  ["B-", "Condensing boiler", "Kestrel Thermal", "KB-", 2, 2],
  ["DH-", "Ducted dehumidifier", "Aridus", "DD-", 1, 1],
  ["ERV-", "Energy recovery ventilator", "Zephyr Works", "ERV-", 3, 2],
  ["FS-", "Fan speed controller", "Halvorsen Air", "VSC-", 3, 3],
  ["IUH-", "Hydronic fan coil", "Zephyr Works", "FCU-", 4, 2],
  ["MA-", "Makeup air unit", "Zephyr Works", "MAU-", 1, 1],
  ["P-", "Inline circulator", "Brightwater", "ILC-", 4, 2],
  ["WAHP-", "Water to air heat pump", "Northwind Hydronics", "NW-WA", 2, 2],
  ["WWHP-", "Water to water heat pump", "Northwind Hydronics", "NW-WW", 2, 1],
];

for (const [prefix, noun, mfr, stem, count, perType] of PLANT) {
  for (let i = 0; i < count; i++) {
    const k = Math.floor(i / perType);
    const typeId = `gen:${prefix}${k}`;
    if (i % perType === 0) {
      const size = between(18, 96, 6);
      const isController = prefix === "FS-";
      addType(
        typeId,
        MECH,
        noun,
        `${stem}${size}`,
        equip(
          noun,
          mfr,
          `${stem}${size}`,
          [
            rand() > 0.5 ? "208" : "120",
            rand() > 0.6 ? "3" : "1",
            fixed(2, 48, 1),
            between(15, 60, 5),
          ],
          [between(18, 60, 2), between(12, 36, 2), between(16, 72, 2), between(40, 620, 5)],
          {
            PE_M_Fan_Filter: prefix === "MA-" || prefix === "ERV-" ? "MERV 13" : "",
            PE_M_HP_HeatingCapacity47: fixed(24, 96, 1),
            PE_M_HP_COP47: fixed(3.1, 4.2, 2),
            PE_M_HP_CoolingCapacity95: fixed(22, 90, 1),
            PE_M_HP_EER95: fixed(9.8, 12.4, 1),
          },
        ),
        isController ? ["PE_G___WeightOperating", "PE_M_Fan_Filter"] : undefined,
      );
    }
    place(typeId, `${prefix}${i + 1}`, {
      PE_G___Location: ROOMS[Math.floor(rand() * ROOMS.length)]!,
      PE_G___Serves: LOOPS[Math.floor(rand() * LOOPS.length)]!,
      PE_M_Fan_AirFlowDesign: between(200, 2400, 50),
      PE_M_Fan_ExternalStaticPressure: fixed(0.2, 1, 2),
      PE_G___NotesInstance: "",
    });
  }
}

// Kitchen hood: in project, no firm spec yet (demonstrates Capture Spec)
addType(
  "kh:1",
  MECH,
  "Kitchen Hood",
  "Type I, 8 ft",
  equip(
    "Type I kitchen hood, 8 ft",
    "Halvorsen Air",
    "KH-I-96",
    ["120", "1", "1.2", "15"],
    ["96", "54", "24", "410"],
    { PE_M_Fan_Filter: "Baffle" },
  ),
);
place("kh:1", "KH-1", {
  PE_G___Location: "Kitchen 150",
  PE_G___Serves: "Cook line",
  PE_M_Fan_AirFlowDesign: "1800",
  PE_M_Fan_ExternalStaticPressure: "0.75",
  PE_G___NotesInstance: "",
});
place("kh:1", "KH-2", {
  PE_G___Location: "Kitchen 250",
  PE_G___Serves: "Cook line",
  PE_M_Fan_AirFlowDesign: "1600",
  PE_M_Fan_ExternalStaticPressure: "0.75",
  PE_G___NotesInstance: "",
});

export const TYPES: ReadonlyMap<string, ElType> = new Map(types.map((t) => [t.id, t]));
export const ELEMENTS: readonly El[] = els;

const DISK_DRIFT: Readonly<Record<string, { note: string; path: string }>> = {
  "Mitsubishi_SVZ-KP": {
    note: "Disk .rfa has updated MCA formula & MERV 13 connector fix (2026-12-08)",
    path: "FirmLibrary/Mechanical/HeatPumps/Mitsubishi_SVZ-KP.rfa",
  },
  PEAD_A: {
    note: "Disk .rfa adds PE_M_HP_COP47 & PE_M_HP_EER95 shared params",
    path: "FirmLibrary/Mechanical/VRF/PEAD_A.rfa",
  },
  "Buffer Tank - Hydronic": {
    note: "Missing firm PE_E___* electrical stubs required by Mechanical Loom",
    path: "FirmLibrary/Mechanical/Hydronic/Buffer Tank - Hydronic.rfa",
  },
};

export const LOADED_FAMILIES: readonly LoadedFamilyMeta[] = [
  ...Map.groupBy(types, (t) => t.familyName),
]
  .map(([familyName, famTypes]): LoadedFamilyMeta => {
    const drift = DISK_DRIFT[familyName];
    return {
      familyName,
      category: famTypes[0]!.category,
      typeIds: famTypes.map((t) => t.id),
      differsFromDisk: Boolean(drift),
      diskNote: drift?.note,
      diskPath: drift?.path,
    };
  })
  .toSorted((a, b) => a.familyName.localeCompare(b.familyName));

/* ------------------------------------------------------------------ sheets */

export const SHEETS: Readonly<Record<string, readonly string[]>> = {
  "Fan Schedule": ["M-601"],
  "Air to Water Heat Pump Schedule": ["M-601"],
  "Air to Water Heat Pump Performance Schedule": ["M-602"],
  "Grilles, Registers, and Diffusers Schedule": ["M-603"],
  "Range Hood Fan Schedule": ["M-601"],
  "Boiler Schedule": ["M-602"],
  "Buffer Tank Schedule": ["M-602"],
  "Pump Schedule": ["M-602"],
  "Heat Pump Schedule": ["M-601", "M-701"],
  "Energy and Heat Recovery Ventilator Schedule": ["M-601"],
  "Unit Heater Schedule": ["M-602"],
  "VRF Indoor Unit Schedule": ["M-604"],
  "Hydronic Indoor Unit Schedule": ["M-604"],
  "Kitchen Hood Schedule": ["M-605"],
};

/* ------------------------------------------------------------------ parsed PDFs with bounding boxes */

export interface PdfItem {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly text: string;
  readonly size: number;
  readonly strong?: boolean;
  readonly markup?: boolean;
}

export interface PdfDoc {
  readonly id: string;
  readonly file: string;
  readonly title: string;
  readonly pageLabel: string;
  readonly page: readonly [number, number];
  readonly items: readonly PdfItem[];
  readonly rules: readonly (readonly [x1: number, y1: number, x2: number, y2: number])[];
}

export interface PdfReading {
  readonly doc: string;
  readonly item: string;
  readonly subject: { readonly type: string } | { readonly tag: string };
  readonly param: string;
  readonly value: string;
  readonly confidence: number;
}

const pdfItem = (
  id: string,
  x: number,
  y: number,
  t: string,
  size = 8,
  more: Partial<PdfItem> = {},
): PdfItem => ({
  id,
  x,
  y,
  w: Math.max(10, t.length * size * 0.56 + 4),
  h: size + 5,
  text: t,
  size,
  ...more,
});

function sheetTable(
  prefix: string,
  top: number,
  cols: readonly (readonly [key: string, label: string, x: number])[],
  rows: readonly Readonly<Record<string, string>>[],
) {
  const items: PdfItem[] = cols.map(([key, label, x]) =>
    pdfItem(`${prefix}:head:${key}`, x, top, label, 6.5, { strong: true }),
  );
  const rules: [number, number, number, number][] = [[36, top + 13, 576, top + 13]];
  rows.forEach((row, r) => {
    const y = top + 20 + r * 20;
    for (const [key, , x] of cols)
      if (row[key]) items.push(pdfItem(`${prefix}:${row.id}:${key}`, x, y, row[key]!, 8));
    rules.push([36, y + 15, 576, y + 15]);
  });
  return { items, rules };
}

const AWHP_COLS = [
  ["model", "MODEL", 40],
  ["heat", "HEATING MBH @47°F", 108],
  ["cop", "COP", 196],
  ["cool", "COOLING MBH @95°F", 228],
  ["eer", "EER", 316],
  ["volts", "V / PH", 348],
  ["mca", "MCA", 402],
  ["mocp", "MOCP", 436],
  ["size", "L x W x H (IN)", 474],
  ["lb", "LB", 548],
] as const;

const AWHP_ROWS = [
  {
    id: "036",
    model: "NW-AW036",
    heat: "36.4",
    cop: "3.61",
    cool: "33.8",
    eer: "10.9",
    volts: "208/1",
    mca: "24.6",
    mocp: "35",
    size: "44 x 17 x 39",
    lb: "286",
  },
  {
    id: "060",
    model: "NW-AW060",
    heat: "59.8",
    cop: "3.48",
    cool: "55.2",
    eer: "10.4",
    volts: "208/1",
    mca: "38.2",
    mocp: "50",
    size: "44 x 17 x 55",
    lb: "371",
  },
  {
    id: "096",
    model: "NW-AW096",
    heat: "94.1",
    cop: "3.32",
    cool: "88.6",
    eer: "10.1",
    volts: "208/3",
    mca: "41.7",
    mocp: "60",
    size: "52 x 20 x 61",
    lb: "548",
  },
] as const;

const awhpTable = sheetTable("aw", 150, AWHP_COLS, AWHP_ROWS);

const FAN_COLS = [
  ["tag", "TAG", 40],
  ["serves", "SERVES", 84],
  ["cfm", "CFM", 250],
  ["esp", "ESP (IN. W.G.)", 310],
  ["notes", "NOTES", 410],
] as const;

const FAN_ROWS = [
  {
    id: "F-8",
    tag: "F-8",
    serves: "Corridor makeup L1",
    cfm: "1200",
    esp: "0.75",
    notes: "VFD by div. 26",
  },
  {
    id: "F-9",
    tag: "F-9",
    serves: "Corridor makeup L2",
    cfm: "950",
    esp: "0.75",
    notes: "VFD by div. 26",
  },
  {
    id: "F-10",
    tag: "F-10",
    serves: "Kitchen hood KH-1",
    cfm: "1800",
    esp: "0.75",
    notes: "Grease duct, 18 in curb",
  },
] as const;

const fanTable = sheetTable("fm", 150, FAN_COLS, FAN_ROWS);

export const PDFS: readonly PdfDoc[] = [
  {
    id: "awhp-submittal",
    file: "23 81 46 AWHP submittal.pdf",
    title: "Air to water heat pump submittal, page 3 of 14",
    pageLabel: "p.3",
    page: [612, 420],
    items: [
      pdfItem("aw:brand", 36, 44, "NORTHWIND HYDRONICS", 14, { strong: true }),
      pdfItem("aw:series", 36, 68, "NW-AW Series · Air to Water Heat Pump · Submittal Data", 9),
      pdfItem(
        "aw:rating",
        36,
        112,
        "Ratings per AHRI 550/590. Heating at 47 °F ambient, 110 °F leaving water. Cooling at 95 °F ambient.",
        6.5,
      ),
      ...awhpTable.items,
      pdfItem(
        "aw:note:1",
        300,
        300,
        "AWHP-1, AWHP-2 = AW060.  AWHP-4, -5, -6 = AW096.  AWHP-3 = AW036.",
        8.5,
        { markup: true },
      ),
      pdfItem("aw:note:2", 300, 318, "Confirm MCA with EE before release.  — RJ", 8.5, {
        markup: true,
      }),
      pdfItem("aw:foot", 36, 392, "Submittal 23 81 46-01 · Rev B · Northwind Hydronics", 6.5),
    ],
    rules: awhpTable.rules,
  },
  {
    id: "fan-markup",
    file: "M-601 fan schedule markup.pdf",
    title: "M-601 Fan Schedule, reviewer markup",
    pageLabel: "M-601",
    page: [612, 300],
    items: [
      pdfItem("fm:title", 36, 44, "FAN SCHEDULE", 13, { strong: true }),
      pdfItem(
        "fm:sheet",
        36,
        66,
        "Sheet M-601 · issued for coordination · reviewer markup overlaid",
        8,
      ),
      ...fanTable.items,
      pdfItem("fm:pen:F-8:cfm", 272, 164, "1350", 9, { markup: true }),
      pdfItem("fm:pen:F-9:cfm", 272, 184, "1100", 9, { markup: true }),
      pdfItem("fm:pen:F-10:esp", 340, 204, "1.0", 9, { markup: true }),
      pdfItem("fm:pen:F-10:notes", 410, 222, "+ add curb adapter CA-18", 8.5, { markup: true }),
      pdfItem(
        "fm:pen:why",
        250,
        250,
        "Corridor makeup revised per pressurization calc 12/02.  — RJ",
        8.5,
        { markup: true },
      ),
    ],
    rules: fanTable.rules,
  },
];

const awhpReadings = (
  typeId: string,
  row: (typeof AWHP_ROWS)[number],
  mca: readonly [string, number],
): PdfReading[] => {
  const [volts, phase] = row.volts.split("/") as [string, string];
  const [l, w, h] = row.size.split(" x ") as [string, string, string];
  const at = (key: string, param: string, value: string, confidence = 0.97): PdfReading => ({
    doc: "awhp-submittal",
    item: key === "brand" ? "aw:brand" : `aw:${row.id}:${key}`,
    subject: { type: typeId },
    param,
    value,
    confidence,
  });
  return [
    at("brand", "PE_G___Manufacturer", "Northwind Hydronics", 0.99),
    at("model", "PE_G___Model", row.model, 0.99),
    at("heat", "PE_M_HP_HeatingCapacity47", row.heat),
    at("cop", "PE_M_HP_COP47", row.cop),
    at("cool", "PE_M_HP_CoolingCapacity95", row.cool),
    at("eer", "PE_M_HP_EER95", row.eer),
    at("volts", "PE_E___Voltage", volts, 0.94),
    at("volts", "PE_E___Phase", phase, 0.94),
    at("mca", "PE_E___MCA", mca[0], mca[1]),
    at("mocp", "PE_E___MOCP", row.mocp),
    at("size", "PE_G___Length", l, 0.92),
    at("size", "PE_G___Width", w, 0.92),
    at("size", "PE_G___Height", h, 0.92),
    at("lb", "PE_G___WeightOperating", row.lb),
  ];
};

/**
 * What Pea read. One box was intentionally misread: the printed page shows `38.2`
 * and the parser returned `33.2` at confidence `0.61` so reviewers catch it immediately.
 */
export const READINGS: readonly PdfReading[] = [
  ...awhpReadings("awhp:5", AWHP_ROWS[1], ["33.2", 0.61]),
  ...awhpReadings("awhp:3", AWHP_ROWS[0], ["24.6", 0.97]),
  ...awhpReadings("awhp:8", AWHP_ROWS[2], ["41.7", 0.96]),
  {
    doc: "fan-markup",
    item: "fm:pen:F-8:cfm",
    subject: { tag: "F-8" },
    param: "PE_M_Fan_AirFlowDesign",
    value: "1350",
    confidence: 0.91,
  },
  {
    doc: "fan-markup",
    item: "fm:pen:F-9:cfm",
    subject: { tag: "F-9" },
    param: "PE_M_Fan_AirFlowDesign",
    value: "1100",
    confidence: 0.9,
  },
  {
    doc: "fan-markup",
    item: "fm:pen:F-10:esp",
    subject: { tag: "F-10" },
    param: "PE_M_Fan_ExternalStaticPressure",
    value: "1.0",
    confidence: 0.84,
  },
  {
    doc: "fan-markup",
    item: "fm:pen:F-10:notes",
    subject: { tag: "F-10" },
    param: "PE_G___NotesInstance",
    value: "Grease duct, 18 in curb, curb adapter CA-18",
    confidence: 0.72,
  },
];
