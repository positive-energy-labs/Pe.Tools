/**
 * Cut-sheet provenance sidecar for Magic Aire HCB + CAP tooltip provenance + live Revit honesty.
 *
 * Real: LlamaParse job (`fixtures/hcb-submittal.json`), page dimensions & block boxes (`block`),
 * real page renders (`page-6.jpg`, `page-7.jpg`), and every table value.
 * Refined: per-cell and callout boxes (`refined`, drawn dashed) inside LlamaParse blocks.
 * Letter Reuse Guard: explicit cross-table letter collisions (`p.6 A ≠ p.7 A`, `p.5 J ≠ p.6 J`).
 */
import submittalRaw from "./fixtures/hcb-submittal.json?raw";
import page6Url from "./fixtures/page-6.jpg?url";
import page7Url from "./fixtures/page-7.jpg?url";
import { isCapSpec, isHcbSpec, type FamilySpec } from "./model";

export interface Region {
  readonly page: number;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  /** `block`: LlamaParse's own box. `refined`: a tighter cell/callout box inside a block. */
  readonly source: "block" | "refined";
}

interface SubmittalBlock {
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
  blocks: readonly SubmittalBlock[];
};

export const PAGE_IMAGE: Readonly<Record<number, string>> = {
  6: page6Url,
  7: page7Url,
};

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

const blockRegion = (id: string): Region => {
  const b = SUBMITTAL.blocks.find((x) => x.id === id);
  if (!b || !b.bboxes[0]) return { page: 6, x: 0, y: 0, w: 100, h: 100, source: "block" };
  return { page: b.page, ...b.bboxes[0], source: "block" };
};

/** Page renders are 1624px wide representing 595.32pt PDF width. */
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
  readonly means: string;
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

const makeRow = (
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

const makeDimLetters = (
  page: number,
  reading: Readonly<Record<string, readonly [means: string, param: string | null]>>,
): LetterDef[] =>
  Object.entries(reading).map(([letter, [means, param]]) => ({
    letter,
    heading: DIM_HEAD[letter] ?? letter,
    means,
    param,
    column: page === 6 ? P6_COLS[letter] : undefined,
    callout: page === 6 && P6_CALLOUT[letter] ? at(6, ...P6_CALLOUT[letter]!) : undefined,
  }));

const COMMON_DIM = {
  A: ["Cabinet Depth (along airflow)", "PE_G_Dim_Length1"],
  B: ["Cabinet Width (across airflow)", "PE_G_Dim_Width1"],
  C: ["Cabinet Height", "PE_G_Dim_Height1"],
  D: ["Hanger knockout inset", null],
  E: ["Return opening width", "Return Opening Width"],
  F: ["Return opening height", "Return Opening Height"],
  G: ["Control box, down from top", "Control Box Top Offset"],
  H: ["Control box, in from side", "Control Box Side Offset"],
} as const satisfies Record<string, readonly [string, string | null]>;

export const TABLES: readonly SheetTable[] = [
  {
    id: "p5",
    page: 5,
    title: "Dimensions HCB04-20",
    region: blockRegion("p5-i2"),
    letters: makeDimLetters(5, {
      ...COMMON_DIM,
      J: ["Supply opening, down from top", "Supply Opening Top Offset"],
      K: ["Supply opening, in from side", "Supply Opening Side Offset"],
      L: ["Supply opening height", "Supply Opening Height"],
      M: ["Supply opening width", "Supply Opening Width"],
    }),
    rows: [
      makeRow(
        "HCB04/06",
        ["HCB 04", "HCB 06"],
        "38.1 30.3 14.0 2.6 21.9 12.2 0.8 1.0 0.8 10.8 8.2 8.5",
      ),
      makeRow(
        "HCB08/12",
        ["HCB 08", "HCB 12"],
        "38.1 37.8 18.0 2.1 27.5 16.2 2.8 0.7 1.2 14.6 10.5 8.5",
      ),
      makeRow(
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
    region: blockRegion("p6-i2"),
    letters: makeDimLetters(6, {
      ...COMMON_DIM,
      J: ["Supply opening height", "Supply Opening Height"],
      K: ["Supply opening, in from side", "Supply Opening Side Offset"],
      L: ["Supply opening, up from bottom", null],
      M: ["Supply opening width", "Supply Opening Width"],
    }),
    rows: [
      makeRow(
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
    region: blockRegion("p7-i2"),
    letters: (
      [
        ["A", "Blower/motor clearance", "Blower/Motor Clr Length", null, [444, 1169]],
        [
          "B",
          "Blower/motor clearance",
          "Blower/Motor Clr Out",
          "Clearance Side Depth",
          [612, 1077],
        ],
        ["C", "Filter clearance", "Filter Clr Depth", null, [1495, 908]],
        ["D", "Filter clearance", "Filter Clr Width", null, [1290, 851]],
      ] as const
    ).map(([letter, heading, means, param, c]) => ({
      letter,
      heading,
      means,
      param,
      column: P7_COLS[letter],
      callout: at(7, c[0], c[1]),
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

/** Explicit Neon-style Letter Reuse Guard pairs surfaced upfront above the PDF canvas. */
export interface LetterGuardPair {
  readonly letter: string;
  readonly left: { readonly tableId: string; readonly page: number; readonly label: string };
  readonly right: { readonly tableId: string; readonly page: number; readonly label: string };
}

export const LETTER_REUSE_GUARD: readonly LetterGuardPair[] = [
  {
    letter: "A",
    left: { tableId: "p6", page: 6, label: "Cabinet Depth" },
    right: { tableId: "p7", page: 7, label: "Blower/Motor Clr Length" },
  },
  {
    letter: "B",
    left: { tableId: "p6", page: 6, label: "Cabinet Width" },
    right: { tableId: "p7", page: 7, label: "Blower/Motor Clr Out" },
  },
  {
    letter: "C",
    left: { tableId: "p6", page: 6, label: "Cabinet Height" },
    right: { tableId: "p7", page: 7, label: "Filter Clr Depth" },
  },
  {
    letter: "J",
    left: { tableId: "p5", page: 5, label: "Supply Top Offset" },
    right: { tableId: "p6", page: 6, label: "Supply Height" },
  },
  {
    letter: "L",
    left: { tableId: "p5", page: 5, label: "Supply Height" },
    right: { tableId: "p6", page: 6, label: "Supply From Bottom" },
  },
];

export const letterKey = (table: string, letter: string) => `${table}:${letter}`;
export type LetterMap = Readonly<Record<string, string | null>>;

export const DEFAULT_LETTERS: LetterMap = Object.fromEntries(
  TABLES.flatMap((t) => t.letters.map((l) => [letterKey(t.id, l.letter), l.param])),
);

export const cellRegion = (t: SheetTable, r: SheetRow, l: LetterDef): Region =>
  l.column && r.band ? px(t.page, l.column[0], r.band[0], l.column[1], r.band[1]) : t.region;

export const letterRegions = (t: SheetTable, letter: string): readonly Region[] => {
  const l = t.letters.find((x) => x.letter === letter);
  if (!l) return [];
  const out: Region[] = [];
  if (l.callout) out.push(l.callout);
  for (const r of t.rows) {
    if (l.column && r.band) out.push(cellRegion(t, r, l));
  }
  return out;
};

export type EvidenceKind = "cited" | "derived" | "estimated" | "ungrounded";

export interface Evidence {
  readonly kind: EvidenceKind;
  readonly mark: string;
  readonly page?: number;
  readonly basis: string;
  readonly region?: Region;
  readonly callout?: Region;
  readonly table?: string;
  readonly letter?: string;
  readonly sheet?: string;
  /** true = agrees with PDF; false = differs; null = not machine-checked. */
  readonly agrees: boolean | null;
}

export const KIND_LABEL: Readonly<Record<EvidenceKind, string>> = {
  cited: "CITED",
  derived: "DERIVED",
  estimated: "ESTIMATED",
  ungrounded: "UNGROUNDED",
};

const isHcb3040 = (type: string) => /30|40/.test(type);
type FixedEvidenceFn = (type: string) => Omit<Evidence, "agrees"> & { agrees?: boolean | null };

const fixedOn6 =
  (text: string, cx: number, cy: number, rx = 34, ry = 20): FixedEvidenceFn =>
  (type) =>
    isHcb3040(type)
      ? {
          kind: "cited",
          mark: "p.6",
          page: 6,
          sheet: text,
          basis: `printed on p.6 drawing as ${text}`,
          region: at(6, cx, cy, rx, ry),
        }
      : {
          kind: "estimated",
          mark: "est",
          page: 5,
          basis: `${text} printed on p.6; carried to p.5 (no p.5 render in fixture)`,
        };

const textOnly =
  (page: number, what: string): FixedEvidenceFn =>
  () => ({
    kind: "cited",
    mark: `p.${page}`,
    page,
    basis: `${what} (LlamaParse text only)`,
    agrees: null,
  });

const est =
  (basis: string, page?: number, region?: Region): FixedEvidenceFn =>
  () => ({ kind: "estimated", mark: "est", basis, page, region });

const ungrounded =
  (basis: string): FixedEvidenceFn =>
  () => ({ kind: "ungrounded", mark: "?", basis });

const mixingPage = (type: string) => (/04|06|08|12/.test(type) ? 8 : 10);
const mixingBox =
  (letter: string, what: string): FixedEvidenceFn =>
  (type) =>
    textOnly(mixingPage(type), `mixing box table ${letter}, ${what}`)(type);

const FIXED_HCB: Readonly<Record<string, FixedEvidenceFn>> = {
  "Control Box Height": fixedOn6("12.5", 577, 1412),
  "Control Box Width": fixedOn6("8.5", 576, 1530),
  "Control Box Depth": fixedOn6("5.3", 1456, 1189),
  "Drain Connection Size": fixedOn6('3/4" FPT', 418, 1716, 112, 40),
  "Drain Offset From Return": est("scaled from front view; sheet prints no dimension", 6),
  "Drain Elevation": est("scaled from front view; sheet prints no dimension", 6),
  "Return Opening Top Offset": est("scaled from rear view; sheet prints no dimension", 6),
  "Clearance Electrical Width": () => ({
    kind: "cited",
    mark: "p.7",
    page: 7,
    sheet: "11.0",
    basis: "printed on p.7 top view as 11.0",
    region: at(7, 760, 1509, 40, 20),
  }),
  "Clearance Electrical Depth": () => ({
    kind: "cited",
    mark: "p.7",
    page: 7,
    sheet: "41.0",
    basis: "printed on p.7 top view as 41.0",
    region: at(7, 648, 1393, 40, 20),
  }),
  "Clearance Bottom Depth": est(
    "p.7 note 6 asks for condensate trap depth with no number",
    7,
    px(7, 95, 2040, 1487, 2066),
  ),
  "Mixing Box Model": mixingBox("MODEL", "model"),
  "Mixing Box Length": mixingBox("A", "unit outline length"),
  "Mixing Box Width": mixingBox("B", "unit outline width"),
  "Mixing Box Height": mixingBox("C", "unit outline height"),
  "Mixing Box Duct Width": mixingBox("D", "duct width"),
  "Mixing Box Duct Height": mixingBox("E", "duct height"),
  "Mixing Box Opening Inset": textOnly(8, "printed on mixing box drawing as 4.7"),
  PE_M_Fan_AirFlow: textOnly(4, "physical data, nominal airflow"),
  PE_M_PerfCool_CapacityRated: textOnly(4, "physical data, nominal capacity"),
  PE_M_Fan_Filter: textOnly(4, "physical data, filter"),
  PE_E___Voltage: ungrounded("per order from Magic 4 selection; submittal prints none"),
  PE_E___MCA: ungrounded("electrical MCA not printed in HCB dimensional submittal"),
  PE_E___MOCP: ungrounded("electrical MOCP not printed in HCB dimensional submittal"),
  PE_E___FLA: ungrounded("electrical FLA not printed in HCB dimensional submittal"),
  PE_E___Phase: ungrounded("per order from Magic 4 selection; submittal prints none"),
  PE_E___Frequency: ungrounded("per order from Magic 4 selection; submittal prints none"),
  PE_G___Manufacturer: textOnly(1, "cover"),
  PE_G___Description: textOnly(1, "cover"),
  PE_G___Model: textOnly(3, "model nomenclature"),
  PE_G___URL: textOnly(1, "submittal source link"),
};

const sameNumber = (sheet: string, spec: string | undefined) =>
  spec !== undefined && Math.abs(parseFloat(sheet) - parseFloat(spec)) < 0.005;

export function evidenceOf(
  spec: FamilySpec,
  letters: LetterMap,
  param: string,
  type: string,
  value: string | undefined,
  flaggedEstimated: ReadonlySet<string> = new Set(),
  isLive = false,
): Evidence {
  if (flaggedEstimated.has(param)) {
    return {
      kind: "estimated",
      mark: "est",
      basis: "flagged estimated during Proof Sheet audit",
      agrees: null,
    };
  }
  const def = spec.parameters[param];
  if (def?.formula) {
    return { kind: "derived", mark: "fx", basis: `formula: ${def.formula}`, agrees: null };
  }
  if (isLive) {
    return {
      kind: value ? "ungrounded" : "ungrounded",
      mark: value ? "revit" : "?",
      basis: value
        ? "captured from live Revit · no submittal PDF attached"
        : "blank in live Revit · no submittal PDF attached",
      agrees: null,
    };
  }
  if (isCapSpec(spec)) {
    return capEvidence(def?.tooltip, value);
  }
  if (!isHcbSpec(spec)) {
    return {
      kind: "ungrounded",
      mark: "?",
      basis: "no submittal sidecar attached",
      agrees: null,
    };
  }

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
        basis: `${t.title}, col ${l.letter} (${l.means}), row ${r.label}`,
        region: cellRegion(t, r, l),
        callout: l.callout,
        table: t.id,
        letter: l.letter,
        sheet,
        agrees: value === undefined ? false : sameNumber(sheet, value),
      };
    }
  }

  if (param === "Supply Opening Top Offset" && isHcb3040(type)) {
    const t = TABLES[1]!;
    const c = t.rows[0]!.cells;
    const derived = parseFloat(c.C!) - parseFloat(c.J!) - parseFloat(c.L!);
    const lDef = t.letters.find((l) => l.letter === "L")!;
    return {
      kind: "derived",
      mark: "p.6 C−J−L",
      page: 6,
      basis: `derived from bottom dim L: C ${c.C} − J ${c.J} − L ${c.L} = ${derived.toFixed(1)}`,
      region: cellRegion(t, t.rows[0]!, lDef),
      callout: lDef.callout,
      table: "p6",
      letter: "L",
      sheet: derived.toFixed(1),
      agrees: sameNumber(derived.toFixed(1), value),
    };
  }

  const fixed = FIXED_HCB[param]?.(type);
  if (fixed) {
    return {
      ...fixed,
      agrees:
        fixed.agrees !== undefined
          ? fixed.agrees
          : fixed.kind === "cited" && fixed.sheet && /^[\d.]+$/.test(fixed.sheet)
            ? sameNumber(fixed.sheet, value)
            : null,
    };
  }

  return {
    kind: "ungrounded",
    mark: "?",
    basis: value === undefined ? "blank · no submittal source" : "no submittal citation recorded",
    agrees: null,
  };
}

function capEvidence(tooltip: string | undefined, value: string | undefined): Evidence {
  const estMatch = tooltip?.match(/ESTIMATED[:,]?\s*([^.]*)/);
  if (estMatch) {
    return {
      kind: "estimated",
      mark: "est",
      basis: estMatch[1] || "marked ESTIMATED in spec tooltip",
      agrees: null,
    };
  }
  const citeMatch = tooltip?.match(/(\d{4}) p\.(\d+)/);
  if (citeMatch) {
    return {
      kind: "cited",
      mark: `p.${citeMatch[2]}`,
      basis: `CAP submittal ${citeMatch[1]} p.${citeMatch[2]} (tooltip citation)`,
      agrees: null,
    };
  }
  if (tooltip?.startsWith("Derived")) {
    return { kind: "derived", mark: "drv", basis: tooltip, agrees: null };
  }
  return {
    kind: "ungrounded",
    mark: "?",
    basis: value === undefined ? "blank · no source" : "no source in tooltip",
    agrees: null,
  };
}

export interface Proposal {
  readonly id: string;
  readonly type: string;
  readonly param: string;
  readonly value: string;
  readonly evidence: Evidence;
  readonly why: string;
}

const P6_ROW_LABEL = px(6, 203, 1950, 323, 2025);

const AUTHORED_HCB_PROPOSALS: readonly Proposal[] = [
  {
    id: "hcb40-model",
    type: "HCB 40",
    param: "PE_G___Model",
    value: "HCB40",
    why: "p.6 row label covers HCB30 and HCB40",
    evidence: {
      kind: "cited",
      mark: "p.6",
      page: 6,
      sheet: "HCB40",
      basis: "row label of p.6 table",
      region: P6_ROW_LABEL,
      agrees: null,
    },
  },
  {
    id: "hcb40-airflow",
    type: "HCB 40",
    param: "PE_M_Fan_AirFlow",
    value: "4000 CFM",
    why: "p.4 physical data lists 4000 CFM for size 40",
    evidence: {
      kind: "cited",
      mark: "p.4",
      page: 4,
      sheet: "4000",
      basis: "physical data, nominal airflow (text only)",
      agrees: null,
    },
  },
  {
    id: "hcb40-capacity",
    type: "HCB 40",
    param: "PE_M_PerfCool_CapacityRated",
    value: "120000 Btu/h",
    why: "p.4 physical data lists 120000 BTU/HR for size 40",
    evidence: {
      kind: "cited",
      mark: "p.4",
      page: 4,
      sheet: "120000",
      basis: "physical data, nominal capacity (text only)",
      agrees: null,
    },
  },
  {
    id: "hcb40-mixing-model",
    type: "HCB 40",
    param: "Mixing Box Model",
    value: "MBB40H",
    why: "inferred from MBB<size>H pattern of other 7 types",
    evidence: {
      kind: "estimated",
      mark: "est",
      basis: "pattern from sibling types; not printed in table",
      agrees: null,
    },
  },
];

export function proposalsOf(spec: FamilySpec, letters: LetterMap): readonly Proposal[] {
  if (!isHcbSpec(spec)) return [];
  const out: Proposal[] = [];
  for (const t of TABLES) {
    for (const r of t.rows) {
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
            why: `blank on ${type}; printed in ${t.title} col ${l.letter}`,
            evidence: evidenceOf(spec, letters, param, type, value),
          });
        }
      }
    }
  }
  return [...out, ...AUTHORED_HCB_PROPOSALS];
}

export function letterConflicts(letters: LetterMap): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const a of TABLES) {
    for (const la of a.letters) {
      for (const b of TABLES) {
        if (a === b) continue;
        const lb = b.letters.find((x) => x.letter === la.letter);
        if (!lb) continue;
        const [pa, pb] = [letters[letterKey(a.id, la.letter)], letters[letterKey(b.id, lb.letter)]];
        if (pa !== pb || la.means !== lb.means) {
          out.set(letterKey(a.id, la.letter), `p.${b.page} ${lb.letter} = ${lb.means}`);
        }
      }
    }
  }
  return out;
}
