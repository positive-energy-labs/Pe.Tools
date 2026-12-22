import { legendWord, type LegendWord } from "./legend";
import type { Blocks } from "@pe/ducts-domain/issues";
import type { DuctInferenceGrade } from "@pe/ducts-contract/finding";
import { ISSUE_KINDS } from "./issues.tsx";
import type { DuctSnapshot } from "@pe/ducts-domain/types";
import type { Leg } from "./legs.ts";

export type Segment = DuctSnapshot["segments"][number];
export type DuctNode = DuctSnapshot["nodes"][number];
export type Issue = DuctSnapshot["issues"][number];

interface PressurePoint {
  drop: number | null;
}

export interface EncodingFacts {
  segment?: Segment;
  derivedCfm?: number | null;
  issues: readonly Issue[];
  pressure?: PressurePoint;
  leg?: Leg | null;
}
export interface SegmentFacts extends EncodingFacts {
  segment: Segment;
  derivedCfm: number | null;
}

export interface Stroke {
  ink: string;
  width: number;
  dash: DashRole | null;
}

interface Bin {
  word: LegendWord;
  says: string;
  stroke: Stroke;
}

export interface Quantity {
  unit: string;
  digits: number;
  of: ReadonlyMap<number, number>;
  min: number | null;
  max: number | null;
  maxId: number | null;
  edges: readonly number[];
}

export type ScaleKind = "plain" | "categorical" | "sequential" | "weight" | "flow";

export interface Encoding {
  key: EncodingKey;
  label: string;
  says: string;
  kind: ScaleKind;
  layer: string | null;
  bins: Record<string, Bin>;
  bin: (facts: EncodingFacts) => string;
  nodes?: boolean;
  quantity?: Quantity;
  arrow?: (facts: EncodingFacts) => 1 | -1 | null;
}

export type DashRole = "seam" | "reference" | "void";
export const ink = (role: string) => `var(--${role})`;
export const dashOf = (role: DashRole | null | undefined) =>
  role ? ink(`dash-${role}`) : undefined;

const MISSING: Stroke = { ink: ink("ink-mute"), width: 1.25, dash: "void" };
const CLEAN_INK = ink("ink-2");
const PLAIN: Stroke = { ink: CLEAN_INK, width: 2, dash: null };

const RAMP = [45, 62, 80, 100, 155] as const;
const rampInk = (role: string, step: number) =>
  step <= 100
    ? `color-mix(in oklab, ${ink(role)} ${step}%, ${ink("page")})`
    : `color-mix(in oklab, ${ink("ink")} ${step - 100}%, ${ink(role)})`;
const rampOf = (role: string, n: number) =>
  Array.from({ length: n }, (_, i) =>
    rampInk(role, RAMP[n === 1 ? RAMP.length - 1 : Math.round((i * (RAMP.length - 1)) / (n - 1))]!),
  );

export const formatQuantity = (q: Pick<Quantity, "digits">, n: number) => {
  if (q.digits === 0) return String(Math.round(n));
  if (n === 0 || Math.abs(n) >= 1) return n.toFixed(q.digits);
  return n.toFixed(Math.max(q.digits, 1 - Math.floor(Math.log10(Math.abs(n)))));
};

const round2 = (n: number) => (n === 0 ? 0 : Number(n.toPrecision(2)));

function quantileEdges(values: readonly number[], n: number): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length < 2) return [];
  const edges: number[] = [];
  for (let i = 1; i < n; i++) {
    const edge = round2(sorted[Math.floor((i * sorted.length) / n)]!);
    if (edge > sorted[0]! && edge <= sorted.at(-1)! && edge > (edges.at(-1) ?? -Infinity))
      edges.push(edge);
  }
  return edges;
}

export interface GroupFacts {
  segments: readonly SegmentFacts[];
  nodes: readonly (EncodingFacts & { node: { id: number } })[];
}

function quantityOf(
  facts: GroupFacts,
  read: (f: EncodingFacts) => number | null | undefined,
  nodes: boolean,
  unit: string,
  digits: number,
): Quantity {
  const of = new Map<number, number>();
  for (const f of facts.segments) {
    const v = read(f);
    if (v != null) of.set(f.segment.id, v);
  }
  if (nodes)
    for (const f of facts.nodes) {
      const v = read(f);
      if (v != null) of.set(f.node.id, v);
    }
  let maxId: number | null = null;
  for (const [id, v] of of) if (maxId == null || v > of.get(maxId)!) maxId = id;
  const values = [...of.values()];
  return {
    unit,
    digits,
    of,
    min: values.length ? Math.min(...values) : null,
    max: maxId == null ? null : of.get(maxId)!,
    maxId,
    edges: [],
  };
}

function binsOf(
  quantity: Quantity,
  edges: readonly number[],
  strokes: readonly Stroke[],
  missing: string,
): Record<string, Bin> {
  const { unit } = quantity;
  const f = (n: number) => formatQuantity(quantity, n);
  const lows = [quantity.min ?? 0, ...edges];
  const highs = [...edges, quantity.max ?? edges.at(-1) ?? 0];
  const bins: Record<string, Bin> = {};
  strokes.forEach((stroke, i) => {
    bins[`b${i}`] = {
      word: legendWord(`${f(lows[i]!)}–${f(highs[i]!)} ${unit}`),
      says: `from ${f(lows[i]!)} up to ${f(highs[i]!)} ${unit}`,
      stroke,
    };
  });
  bins.missing = { word: legendWord("no value"), says: missing, stroke: MISSING };
  return bins;
}

const binIndex = (edges: readonly number[], value: number) => {
  const i = edges.findIndex((edge) => value < edge);
  return `b${i === -1 ? edges.length : i}`;
};

interface QuantitySpec {
  role: string;
  label: string;
  says: string;
  layer: string | null;
  unit: string;
  digits: number;
  missing: string;
  read: (facts: EncodingFacts) => number | null | undefined;
  nodes?: boolean;
}

const SEQUENTIAL: Record<"velocity" | "revit-pressure-drop" | "pressure-drop", QuantitySpec> = {
  velocity: {
    role: "viz-1",
    label: "velocity (Revit)",
    says: "Velocity as Revit reports it (RBS_VELOCITY): five equal-count steps of one hue, darkest at the system's max",
    layer: "revit-flow",
    unit: "fpm",
    digits: 0,
    missing: "Revit reports no velocity: the segment is outside a calculated system",
    read: ({ segment }) => segment?.revit.velocityFpm,
  },
  "revit-pressure-drop": {
    role: "viz-5",
    label: "pressure drop (Revit)",
    says: "Pressure drop as Revit reports it, friction only: five equal-count steps of one hue, darkest at the system's max",
    layer: "revit-pressure",
    unit: "in-wg",
    digits: 3,
    missing: "Revit reports no pressure drop on this segment",
    read: ({ segment }) => segment?.revit.pressureDropInWg,
  },
  "pressure-drop": {
    role: "viz-5",
    label: "loss (Pe)",
    says: "Pe's priced loss per element as Revit holds it now (friction intervals add; a fitting or terminal shows its largest leg): five equal-count steps, darkest at the system's max",
    layer: null,
    unit: "in-wg",
    digits: 3,
    missing: "Pe prices no loss on this element",
    read: ({ pressure }) => pressure?.drop,
    nodes: true,
  },
};

function sequential(key: keyof typeof SEQUENTIAL, facts: GroupFacts): Encoding {
  const spec = SEQUENTIAL[key];
  const counted = quantityOf(facts, spec.read, spec.nodes ?? false, spec.unit, spec.digits);
  const edges = quantileEdges([...counted.of.values()], RAMP.length);
  const quantity = { ...counted, edges };
  const strokes = rampOf(spec.role, edges.length + 1).map(
    (ink): Stroke => ({ ink, width: 3, dash: null }),
  );
  return {
    key,
    kind: "sequential",
    label: spec.label,
    says: spec.says,
    layer: spec.layer,
    nodes: spec.nodes,
    quantity,
    bins: binsOf(quantity, edges, strokes, spec.missing),
    bin: (f) => {
      const value = spec.read(f);
      return value == null ? "missing" : binIndex(edges, value);
    },
  };
}

const equivalentIn = (segment: Segment): number | null => {
  if (segment.diameterIn != null) return segment.diameterIn;
  const a = segment.widthIn;
  const b = segment.heightIn;
  return a != null && b != null ? (1.3 * (a * b) ** 0.625) / (a + b) ** 0.25 : null;
};

const SIZE_WIDTHS = [1.5, 3, 5.5] as const;

function size(facts: GroupFacts): Encoding {
  const read = ({ segment }: EncodingFacts) => (segment ? equivalentIn(segment) : null);
  const counted = quantityOf(facts, read, false, "in", 1);
  const edges = quantileEdges([...counted.of.values()], SIZE_WIDTHS.length);
  const quantity = { ...counted, edges };
  const widths = SIZE_WIDTHS.slice(SIZE_WIDTHS.length - (edges.length + 1));
  return {
    key: "size",
    kind: "weight",
    label: "size",
    says: "Line weight is the duct's equivalent round diameter (a rectangle's by Huebscher): three equal-count steps",
    layer: null,
    quantity,
    bins: binsOf(
      quantity,
      edges,
      widths.map((width): Stroke => ({ ink: CLEAN_INK, width, dash: null })),
      "the snapshot carries no size for this segment",
    ),
    bin: (f) => {
      const value = read(f);
      return value == null ? "missing" : binIndex(edges, value);
    },
  };
}

function flow(facts: GroupFacts, directions: ReadonlyMap<number, 1 | -1>): Encoding {
  const read = ({ segment, derivedCfm }: EncodingFacts) => derivedCfm ?? segment?.revit.flowCfm;
  const quantity = quantityOf(facts, read, false, "cfm", 0);
  const arrow = ({ segment }: EncodingFacts) =>
    segment ? (directions.get(segment.id) ?? null) : null;
  return {
    key: "flow",
    kind: "flow",
    label: "flow",
    says: "Arrows run with the air, out from the fan's port along the walk (against it on a return or exhaust); dashed where the walk cannot say",
    layer: "pass1-flow",
    quantity,
    arrow,
    bins: {
      known: {
        word: legendWord("with the air"),
        says: "the walk from the fan reached it; the arrow points downstream",
        stroke: PLAIN,
      },
      unknown: {
        word: legendWord("direction unknown"),
        says: "the walk from the fan never reached it, or the system names no direction",
        stroke: { ink: CLEAN_INK, width: 2, dash: "seam" },
      },
    },
    bin: (f) => (arrow(f) == null ? "unknown" : "known"),
  };
}

const WORST: readonly Blocks[] = ["walkable", "budgetable", "none"];
const worstBlocks = (issues: readonly Issue[]): Blocks | null =>
  WORST.find((blocks) => issues.some((issue) => ISSUE_KINDS[issue.kind].blocks === blocks)) ?? null;

const toneInk = (tone?: string) => ink(tone ?? "ink-2");
const blocksInk = (blocks: Blocks) =>
  toneInk(Object.values(ISSUE_KINDS).find((info) => info.blocks === blocks)!.color.tone);

const fixed = (): Record<"none" | "health" | "legs" | "provenance", Encoding> => ({
  none: {
    key: "none",
    kind: "plain",
    label: "none",
    says: "Every segment in plain ink: the drawing without a reading",
    layer: null,
    bins: {
      plain: { word: legendWord("segment"), says: "a segment of this system", stroke: PLAIN },
    },
    bin: () => "plain",
  },
  health: {
    key: "health",
    kind: "categorical",
    label: "health",
    says: "Each segment in the ink of its worst issue's class, heavier the worse; clean segments thin and plain",
    layer: "issues",
    bins: {
      walkable: {
        word: legendWord("blocks walking"),
        says: "an issue on it keeps a walk from the root from reaching every terminal",
        stroke: { ink: blocksInk("walkable"), width: 5, dash: null },
      },
      budgetable: {
        word: legendWord("blocks the budget"),
        says: "an issue on it leaves a static or a drop unknown",
        stroke: { ink: blocksInk("budgetable"), width: 3.5, dash: null },
      },
      none: {
        word: legendWord("advisory"),
        says: "an advisory issue only; it blocks nothing",
        stroke: { ink: blocksInk("none"), width: 2, dash: "seam" },
      },
      clean: {
        word: legendWord("no issue"),
        says: "no issue names this segment",
        stroke: { ink: CLEAN_INK, width: 1.5, dash: null },
      },
    },
    bin: (facts) => worstBlocks(facts.issues) ?? "clean",
  },
  legs: {
    key: "legs",
    kind: "categorical",
    label: "legs",
    says: "The subject's legs at full weight, cut at equipment, accessories, terminals, caps and level crossings; an element the cut put on no leg is a place or a gap edge",
    layer: null,
    bins: {
      leg: {
        word: legendWord("on a leg"),
        says: "a subject element inside one leg",
        stroke: { ink: CLEAN_INK, width: 3.5, dash: null },
      },
      off: {
        word: legendWord("off every leg"),
        says: "a subject element the cut placed on no leg: a place, or the edge of a gap",
        stroke: { ink: ink("ink-mute"), width: 2, dash: "seam" },
      },
    },
    bin: ({ leg }) => (leg ? "leg" : "off"),
  },
  provenance: {
    key: "provenance",
    kind: "categorical",
    label: "provenance",
    says: "Where the segment's flow comes from: Revit's calculation, the pass-1 walk, or geometry only",
    layer: null,
    bins: {
      "revit-reported": {
        word: legendWord("Revit-reported"),
        says: "Revit reports flow on this segment",
        stroke: { ink: ink("viz-1"), width: 2.5, dash: null },
      },
      derived: {
        word: legendWord("derived only"),
        says: "no Revit flow; the pass-1 walk derived one",
        stroke: { ink: ink("viz-5"), width: 2.5, dash: null },
      },
      geometry: {
        word: legendWord("geometry only"),
        says: "size and length only: neither Revit nor pass 1 knows its flow",
        stroke: MISSING,
      },
    },
    bin: ({ segment, derivedCfm }) =>
      segment?.revit.flowCfm != null
        ? "revit-reported"
        : derivedCfm != null
          ? "derived"
          : "geometry",
  },
});

export const ENCODING_KEYS = [
  "none",
  "health",
  "size",
  "flow",
  "velocity",
  "revit-pressure-drop",
  "pressure-drop",
  "legs",
  "provenance",
] as const;
export type EncodingKey = (typeof ENCODING_KEYS)[number];

const EMPTY: GroupFacts = { segments: [], nodes: [] };

export function encodingFor(
  key: string,
  facts: GroupFacts = EMPTY,
  directions: ReadonlyMap<number, 1 | -1> = new Map(),
): Encoding {
  switch (key) {
    case "velocity":
    case "revit-pressure-drop":
    case "pressure-drop":
      return sequential(key, facts);
    case "size":
      return size(facts);
    case "flow":
      return flow(facts, directions);
    case "none":
    case "legs":
    case "provenance":
      return fixed()[key];
    default:
      return fixed().health;
  }
}

export const strokeOf = (encoding: Encoding, facts: EncodingFacts): Stroke =>
  encoding.bins[encoding.bin(facts)]!.stroke;

export const nodeInk = (encoding: Encoding, issues: readonly Issue[]) => {
  const worst = encoding.key === "health" ? worstBlocks(issues) : null;
  return worst ? blocksInk(worst) : CLEAN_INK;
};

export const inferredInk = ({
  grade,
  confirmed,
}: {
  grade: DuctInferenceGrade;
  confirmed: boolean;
}) =>
  confirmed || grade === "near-miss"
    ? ink("ink-2")
    : toneInk(grade === "anomalous" ? "alarm" : "caution");

export const issueInk = (issue: Issue) => toneInk(ISSUE_KINDS[issue.kind].color.tone);
