/**
 * The cut-sheet provenance sidecar for the Magic Aire HCB spec (prototype fixture).
 *
 * Real: the LlamaParse job, page sizes and block bounding boxes (`fixtures/hcb-submittal.json`),
 * the two page renders, and every table value (transcribed from the real blocks).
 * Authored for this round: the letter → parameter reading, and the cell / callout regions inside
 * a block (LlamaParse returns block boxes only; a region marked `refined` stands in for a
 * host-side cell segmenter). Agreement with the spec is computed, never asserted.
 */
import submittalRaw from "./fixtures/hcb-submittal.json?raw";
import page6 from "./fixtures/page-6.jpg?url";
import page7 from "./fixtures/page-7.jpg?url";
import { HCB, type FamilySpec } from "./model";

export interface Region {
  readonly page: number;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  /** `block`: LlamaParse's own box. `refined`: a fixture cell/callout box inside one. */
  readonly source: "block" | "refined";
}
interface Block {
  readonly id: string;
  readonly page: number;
  readonly kind: string;
  readonly md: string;
  readonly bboxes: readonly { x: number; y: number; w: number; h: number }[];
}
export const SUBMITTAL = JSON.parse(submittalRaw) as {
  jobId: string;
  fileName: string;
  pages: readonly { page: number; width: number; height: number }[];
  blocks: readonly Block[];
};
export const PAGE_IMAGE: Readonly<Record<number, string>> = { 6: page6, 7: page7 };
export const PAGE_TITLE: Readonly<Record<number, string>> = {
  4: "Physical data",
  5: "Dimensions · HCB04-20",
  6: "Dimensions · HCB30-40",
  7: "Service clearances · HCB04-40",
  8: "Mixing box · bottom O/A",
  9: "Mixing box · top O/A",
  10: "Mixing box · bottom O/A (16-40)",
  11: "Mixing box · top O/A (16-40)",
};
export const PAGES = [4, 5, 6, 7, 8, 9, 10, 11] as const;
export const blocksOf = (page: number) => SUBMITTAL.blocks.filter((b) => b.page === page);

const block = (id: string): Region => {
  const b = SUBMITTAL.blocks.find((x) => x.id === id)!;
  return { page: b.page, ...b.bboxes[0]!, source: "block" };
};
/** Measured on the 1624 px wide page render; the page is 595.32 pt wide. */
const PT = 595.32 / 1624;
const px = (page: number, x0: number, y0: number, x1: number, y1: number): Region => ({
  page,
  x: x0 * PT,
  y: y0 * PT,
  w: (x1 - x0) * PT,
  h: (y1 - y0) * PT,
  source: "refined",
});
const at = (page: number, cx: number, cy: number, rx = 26, ry = 22) =>
  px(page, cx - rx, cy - ry, cx + rx, cy + ry);

export interface LetterDef {
  readonly letter: string;
  readonly heading: string;
  /** What the letter measures on this table's drawing, in plain words. */
  readonly means: string;
  /** Pea's reading: the family parameter this letter fills, or null when the family models none. */
  readonly param: string | null;
  readonly callout?: Region;
  readonly column?: readonly [number, number];
}
export interface SheetRow {
  readonly label: string;
  readonly types: readonly string[];
  readonly cells: Readonly<Record<string, string>>;
  readonly band?: readonly [number, number];
}
export interface SheetTable {
  readonly id: string;
  readonly page: number;
  readonly title: string;
  readonly region: Region;
  readonly letters: readonly LetterDef[];
  readonly rows: readonly SheetRow[];
}

const DIM_HEAD: Readonly<Record<string, string>> = {
  A: "Depth",
  B: "Width",
  C: "Height",
  D: "Unit mtg",
  E: "Return opening",
  F: "Return opening",
  G: "Control box",
  H: "Control box",
  J: "Supply opening",
  K: "Supply opening",
  L: "Supply opening",
  M: "Supply opening",
};
const row = (
  label: string,
  types: string[],
  values: string,
  band?: [number, number],
): SheetRow => ({
  label,
  types,
  band,
  cells: Object.fromEntries(values.split(" ").map((v, i) => ["ABCDEFGHJKLM"[i]!, v])),
});

/** Column x-bounds of the page 6 table, in render px. */
const P6_COLS: Readonly<Record<string, [number, number]>> = {
  A: [323, 439],
  B: [439, 548],
  C: [548, 657],
  D: [657, 744],
  E: [744, 826],
  F: [826, 905],
  G: [905, 989],
  H: [989, 1057],
  J: [1057, 1141],
  K: [1141, 1234],
  L: [1234, 1327],
  M: [1327, 1420],
};
const P6_CALLOUT: Readonly<Record<string, [number, number]>> = {
  A: [852, 678],
  B: [584, 451],
  C: [743, 1025],
  D: [814, 205],
  E: [412, 878],
  F: [126, 1025],
  G: [861, 1243],
  H: [559, 1244],
  J: [1090, 1468],
  K: [745, 1681],
  L: [1299, 1595],
  M: [923, 1603],
};
const P7_COLS: Readonly<Record<string, [number, number]>> = {
  A: [547, 704],
  B: [704, 816],
  C: [816, 944],
  D: [944, 1075],
};

const dims = (
  page: number,
  reading: Readonly<Record<string, readonly [means: string, param: string | null]>>,
): LetterDef[] =>
  Object.entries(reading).map(([letter, [means, param]]) => ({
    letter,
    heading: DIM_HEAD[letter]!,
    means,
    param,
    column: page === 6 ? P6_COLS[letter] : undefined,
    callout: page === 6 ? at(6, ...P6_CALLOUT[letter]!) : undefined,
  }));

const COMMON = {
  A: ["cabinet depth, along airflow", "PE_G_Dim_Length1"],
  B: ["cabinet width, across airflow", "PE_G_Dim_Width1"],
  C: ["cabinet height", "PE_G_Dim_Height1"],
  D: ["hanger knockout inset", null],
  E: ["return opening width", "Return Opening Width"],
  F: ["return opening height", "Return Opening Height"],
  G: ["control box, down from top", "Control Box Top Offset"],
  H: ["control box, in from side", "Control Box Side Offset"],
} as const satisfies Record<string, readonly [string, string | null]>;

export const TABLES: readonly SheetTable[] = [
  {
    id: "p5",
    page: 5,
    title: "Dimensions HCB04-20",
    region: block("p5-i2"),
    letters: dims(5, {
      ...COMMON,
      J: ["supply opening, down from top", "Supply Opening Top Offset"],
      K: ["supply opening, in from side", "Supply Opening Side Offset"],
      L: ["supply opening height", "Supply Opening Height"],
      M: ["supply opening width", "Supply Opening Width"],
    }),
    rows: [
      row(
        "HCB04/06",
        ["HCB 04", "HCB 06"],
        "38.1 30.3 14.0 2.6 21.9 12.2 0.8 1.0 0.8 10.8 8.2 8.5",
      ),
      row(
        "HCB08/12",
        ["HCB 08", "HCB 12"],
        "38.1 37.8 18.0 2.1 27.5 16.2 2.8 0.7 1.2 14.6 10.5 8.5",
      ),
      row(
        "HCB16/20",
        ["HCB 16", "HCB 20"],
        "42.1 46.3 22.0 2.1 35.9 20.2 4.8 1.0 1.0 15.6 13.8 14.9",
      ),
    ],
  },
  {
    id: "p6",
    page: 6,
    title: "Dimensions HCB30-40",
    region: block("p6-i2"),
    letters: dims(6, {
      ...COMMON,
      J: ["supply opening height", "Supply Opening Height"],
      K: ["supply opening, in from side", "Supply Opening Side Offset"],
      L: ["supply opening, up from bottom", null],
      M: ["supply opening width", "Supply Opening Width"],
    }),
    rows: [
      row(
        "HCB30 HCB40",
        ["HCB 30", "HCB 40"],
        "60.6 59.3 34.0 2.1 47.9 32.2 4.2 0.0 16.3 22.4 9.7 13.4",
        [1950, 2025],
      ),
    ],
  },
  {
    id: "p7",
    page: 7,
    title: "Service clearances HCB04-40",
    region: block("p7-i2"),
    letters: [
      ["A", "Blower/motor clearance", "blower service zone, along the unit", null, [444, 1169]],
      [
        "B",
        "Blower/motor clearance",
        "blower service zone, out from the side",
        "Clearance Side Depth",
        [612, 1077],
      ],
      ["C", "Filter clearance", "filter pull zone thickness", null, [1495, 908]],
      ["D", "Filter clearance", "filter pull zone, out from the side", null, [1290, 851]],
    ].map(([letter, heading, means, param, c]) => ({
      letter: letter as string,
      heading: heading as string,
      means: means as string,
      param: param as string | null,
      column: P7_COLS[letter as string],
      callout: at(7, ...(c as [number, number])),
    })),
    rows: (
      [
        ["HCB04/06", ["HCB 04", "HCB 06"], "18.0 36.0 6.0 30.0", [1650, 1691]],
        ["HCB08/12", ["HCB 08", "HCB 12"], "20.0 36.0 6.0 36.0", [1691, 1731]],
        ["HCB16/20", ["HCB 16", "HCB 20"], "23.0 36.0 6.0 30.0", [1731, 1768]],
        ["HCB30/40", ["HCB 30", "HCB 40"], "30.0 36.0 4.0 36.0", [1768, 1803]],
      ] as const
    ).map(([label, types, values, band]) => ({
      label,
      types,
      band,
      cells: Object.fromEntries(values.split(" ").map((v, i) => ["ABCD"[i]!, v])),
    })),
  },
];

export const letterKey = (table: string, letter: string) => `${table}:${letter}`;
export type LetterMap = Readonly<Record<string, string | null>>;
export const DEFAULT_LETTERS: LetterMap = Object.fromEntries(
  TABLES.flatMap((t) => t.letters.map((l) => [letterKey(t.id, l.letter), l.param])),
);

export const cellRegion = (t: SheetTable, r: SheetRow, l: LetterDef): Region =>
  l.column && r.band ? px(t.page, l.column[0], r.band[0], l.column[1], r.band[1]) : t.region;

export type EvidenceKind = "cited" | "estimated" | "derived" | "formula" | "ungrounded" | "firm";
export interface Evidence {
  readonly kind: EvidenceKind;
  /** The short mark text: `p.6 J`, `est`, `ƒ`. */
  readonly mark: string;
  readonly page?: number;
  readonly basis: string;
  readonly region?: Region;
  readonly callout?: Region;
  readonly table?: string;
  readonly letter?: string;
  /** What the sheet prints, when it prints a value. */
  readonly sheet?: string;
  /** true: sheet and spec agree; false: they differ; null: not machine-checked. */
  readonly agrees: boolean | null;
}

const P56 = (types: string) => /30|40/.test(types);
type Fixed = (type: string) => Omit<Evidence, "agrees"> & { agrees?: boolean | null };
const carried = (what: string): Omit<Evidence, "agrees"> => ({
  kind: "estimated",
  mark: "est",
  page: 5,
  basis: `${what} is printed on the p.6 drawing; the p.5 drawing has no render in this fixture, so it is carried over unverified`,
});
const fixedOn6 =
  (text: string, cx: number, cy: number, rx = 34, ry = 20): Fixed =>
  (type) =>
    P56(type)
      ? {
          kind: "cited",
          mark: "p.6",
          page: 6,
          sheet: text,
          basis: `printed on the p.6 drawing as ${text}`,
          region: at(6, cx, cy, rx, ry),
        }
      : carried(text);
const textOnly =
  (page: number, what: string): Fixed =>
  () => ({
    kind: "cited",
    mark: `p.${page}`,
    page,
    basis: `${what} (LlamaParse text only; no page render in this fixture)`,
    region: undefined,
    agrees: null,
  });
const estimated =
  (basis: string, page?: number, region?: Region): Fixed =>
  () => ({ kind: "estimated", mark: "est", basis, page, region });
const ungrounded =
  (basis: string): Fixed =>
  () => ({ kind: "ungrounded", mark: "?", basis });
const firm =
  (basis: string): Fixed =>
  () => ({ kind: "firm", mark: "firm", basis });

const mixing = (type: string) => (/04|06|08|12/.test(type) ? 8 : 10);
const mixingBox =
  (letter: string, what: string): Fixed =>
  (type) =>
    textOnly(mixing(type), `mixing box table ${letter}, ${what}`)(type);

const FIXED: Readonly<Record<string, Fixed>> = {
  "Control Box Height": fixedOn6("12.5", 577, 1412),
  "Control Box Width": fixedOn6("8.5", 576, 1530),
  "Control Box Depth": fixedOn6("5.3", 1456, 1189),
  "Drain Connection Size": fixedOn6('3/4" FPT', 418, 1716, 112, 40),
  "Drain Offset From Return": estimated(
    "scaled from the front view; the sheet prints no dimension",
    6,
  ),
  "Drain Elevation": estimated("scaled from the front view; the sheet prints no dimension", 6),
  "Return Opening Top Offset": estimated(
    "scaled from the rear view; the sheet prints no dimension",
    6,
  ),
  "Clearance Electrical Width": () => ({
    kind: "cited",
    mark: "p.7",
    page: 7,
    sheet: "11.0",
    basis: "printed on the p.7 top view as 11.0",
    region: at(7, 760, 1509, 40, 20),
  }),
  "Clearance Electrical Depth": () => ({
    kind: "cited",
    mark: "p.7",
    page: 7,
    sheet: "41.0",
    basis: "printed on the p.7 top view as 41.0",
    region: at(7, 648, 1393, 40, 20),
  }),
  "Clearance Bottom Depth": estimated(
    "note 6 asks for condensate trap depth and gives no number",
    7,
    px(7, 95, 2040, 1487, 2066),
  ),
  "Mixing Box Model": mixingBox("MODEL", "model"),
  "Mixing Box Length": mixingBox("A", "unit outline length"),
  "Mixing Box Width": mixingBox("B", "unit outline width"),
  "Mixing Box Height": mixingBox("C", "unit outline height"),
  "Mixing Box Duct Width": mixingBox("D", "duct width"),
  "Mixing Box Duct Height": mixingBox("E", "duct height"),
  "Mixing Box Opening Inset": textOnly(8, "printed on the mixing box drawing as 4.7"),
  PE_M_Fan_AirFlow: textOnly(4, "physical data, nominal airflow"),
  PE_M_PerfCool_CapacityRated: textOnly(4, "physical data, nominal capacity"),
  PE_M_Fan_Filter: textOnly(4, "physical data, filter"),
  PE_E___Voltage: ungrounded("per order from the Magic 4 selection; the submittal prints none"),
  PE_E___Phase: ungrounded("per order from the Magic 4 selection; the submittal prints none"),
  PE_E___Frequency: ungrounded("per order from the Magic 4 selection; the submittal prints none"),
  PE_G___Manufacturer: textOnly(1, "cover"),
  PE_G___Description: textOnly(1, "cover"),
  PE_G___Model: textOnly(3, "model nomenclature"),
  PE_G___URL: firm("link to the submittal this family was read from"),
  PE_G___TagInstance: firm("firm tag convention"),
  PE_G___NotesType: firm("author's note"),
};

const same = (sheet: string, spec: string | undefined) =>
  spec !== undefined && Math.abs(parseFloat(sheet) - parseFloat(spec)) < 0.005;

/** Where one cell's value comes from, under the current letter reading. */
export function evidenceOf(
  spec: FamilySpec,
  letters: LetterMap,
  param: string,
  type: string,
  value: string | undefined,
): Evidence {
  const def = spec.parameters[param];
  if (def?.formula) return { kind: "formula", mark: "ƒ", basis: def.formula, agrees: null };
  if (spec.family.name !== HCB.family.name) return capEvidence(def?.tooltip, value);
  for (const t of TABLES) {
    const r = t.rows.find((x) => x.types.includes(type));
    if (!r) continue;
    for (const l of t.letters) {
      if (letters[letterKey(t.id, l.letter)] !== param) continue;
      const sheet = r.cells[l.letter]!;
      return {
        kind: "cited",
        mark: `p.${t.page} ${l.letter}`,
        page: t.page,
        basis: `${t.title}, column ${l.letter} (${l.means}), row ${r.label}`,
        region: cellRegion(t, r, l),
        callout: l.callout,
        table: t.id,
        letter: l.letter,
        sheet,
        agrees: value === undefined ? false : same(sheet, value),
      };
    }
  }
  // Page 6 prints the supply opening from the bottom (L); the family holds it from the top.
  if (param === "Supply Opening Top Offset" && P56(type)) {
    const t = TABLES[1]!;
    const c = t.rows[0]!.cells;
    const derived = parseFloat(c.C!) - parseFloat(c.J!) - parseFloat(c.L!);
    return {
      kind: "derived",
      mark: "p.6 C−J−L",
      page: 6,
      basis: `the sheet gives the opening from the bottom: C ${c.C} − J ${c.J} − L ${c.L} = ${derived.toFixed(1)}`,
      region: cellRegion(t, t.rows[0]!, t.letters.find((l) => l.letter === "L")!),
      callout: t.letters.find((l) => l.letter === "L")!.callout,
      table: "p6",
      letter: "L",
      sheet: derived.toFixed(1),
      agrees: same(derived.toFixed(1), value),
    };
  }
  const fixed = FIXED[param]?.(type);
  if (fixed)
    return {
      ...fixed,
      agrees:
        fixed.agrees !== undefined
          ? fixed.agrees
          : fixed.kind === "cited" && fixed.sheet && /^[\d.]+$/.test(fixed.sheet)
            ? same(fixed.sheet, value)
            : null,
    };
  if (value === undefined)
    return { kind: "ungrounded", mark: "?", basis: "no value, no source", agrees: null };
  return {
    kind: "ungrounded",
    mark: "?",
    basis: "no source recorded for this value",
    agrees: null,
  };
}

/** The CAP spec carries its provenance in parameter tooltips (`ESTIMATED: …`, `3230 p.12`). */
function capEvidence(tooltip: string | undefined, value: string | undefined): Evidence {
  const est = tooltip?.match(/ESTIMATED[:,]?\s*([^.]*)/);
  if (est)
    return {
      kind: "estimated",
      mark: "est",
      basis: est[1] || "marked ESTIMATED by the author",
      agrees: null,
    };
  const cite = tooltip?.match(/(\d{4}) p\.(\d+)/);
  if (cite)
    return {
      kind: "cited",
      mark: `p.${cite[2]}`,
      basis: `submittal ${cite[1]} page ${cite[2]} (no cut sheet attached in this fixture)`,
      agrees: null,
    };
  if (tooltip?.startsWith("Derived"))
    return { kind: "derived", mark: "drv", basis: tooltip, agrees: null };
  return {
    kind: "ungrounded",
    mark: "?",
    basis: value === undefined ? "no value, no source" : "no source recorded for this value",
    agrees: null,
  };
}

/** One row of Pea's review queue: a value Pea would stage, with the evidence it stands on. */
export interface Proposal {
  readonly id: string;
  readonly type: string;
  readonly param: string;
  readonly value: string;
  readonly evidence: Evidence;
  readonly why: string;
}

const P6_ROW_LABEL = px(6, 203, 1950, 323, 2025);
const AUTHORED: readonly Proposal[] = [
  {
    id: "hcb40-model",
    type: "HCB 40",
    param: "PE_G___Model",
    value: "HCB40",
    why: "the p.6 row covers HCB30 and HCB40",
    evidence: {
      kind: "cited",
      mark: "p.6",
      page: 6,
      sheet: "HCB40",
      basis: "row label of the p.6 table",
      region: P6_ROW_LABEL,
      agrees: null,
    },
  },
  {
    id: "hcb40-airflow",
    type: "HCB 40",
    param: "PE_M_Fan_AirFlow",
    value: "4000 CFM",
    why: "physical data lists 4000 CFM for size 40",
    evidence: {
      kind: "cited",
      mark: "p.4",
      page: 4,
      sheet: "4000",
      basis: "physical data, nominal airflow (text only in this fixture)",
      agrees: null,
    },
  },
  {
    id: "hcb40-capacity",
    type: "HCB 40",
    param: "PE_M_PerfCool_CapacityRated",
    value: "120000 Btu/h",
    why: "physical data lists 120000 BTU/HR for size 40",
    evidence: {
      kind: "cited",
      mark: "p.4",
      page: 4,
      sheet: "120000",
      basis: "physical data, nominal capacity (text only in this fixture)",
      agrees: null,
    },
  },
  {
    id: "hcb40-mixing-model",
    type: "HCB 40",
    param: "Mixing Box Model",
    value: "MBB40H",
    why: "follows the MBB<size>H pattern of the other seven types",
    evidence: {
      kind: "estimated",
      mark: "est",
      basis: "pattern from the other types; not read from a table",
      agrees: null,
    },
  },
];

/** Blank cells the sheet can fill (computed from the letter reading), then the authored extras. */
export function proposalsOf(spec: FamilySpec, letters: LetterMap): readonly Proposal[] {
  const out: Proposal[] = [];
  for (const t of TABLES)
    for (const r of t.rows)
      for (const l of t.letters) {
        const param = letters[letterKey(t.id, l.letter)];
        if (!param) continue;
        for (const type of r.types) {
          if (param in (spec.types[type] ?? {})) continue;
          const value = `${r.cells[l.letter]}in`;
          out.push({
            id: `${t.id}:${l.letter}:${type}`,
            type,
            param,
            value,
            why: `blank on ${type}; the sheet prints it`,
            evidence: evidenceOf(spec, letters, param, type, value),
          });
        }
      }
  return [...out, ...AUTHORED];
}

/** The same letter read two ways on two tables: the misread the letter ledger exists to catch. */
export function letterConflicts(letters: LetterMap): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const a of TABLES)
    for (const la of a.letters)
      for (const b of TABLES) {
        if (a === b) continue;
        const lb = b.letters.find((x) => x.letter === la.letter);
        if (!lb) continue;
        const [pa, pb] = [letters[letterKey(a.id, la.letter)], letters[letterKey(b.id, lb.letter)]];
        if (pa !== pb || la.means !== lb.means)
          out.set(letterKey(a.id, la.letter), `p.${b.page} ${lb.letter} = ${lb.means}`);
      }
  return out;
}
