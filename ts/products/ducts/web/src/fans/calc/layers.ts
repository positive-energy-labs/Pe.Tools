import { damageLayers } from "@pe/web-kernel/scene/damage";
import { inkOf } from "@pe/web-kernel/scene/ink";
import { markFrame, markLines } from "@pe/web-kernel/scene/marks";
import type { Layer3D, SceneMeshes } from "@pe/web-kernel/scene/types";
import type { DuctsDesign } from "@pe/ducts-contract/duct-systems/ducts";
import type { DuctsCalcOverview } from "@pe/ducts-contract/fans/calc-read";
import type { DuctSnapshot } from "@pe/ducts-domain/types";
import { findingLayers, findingShapes, type FindingShapes } from "../../finding-layers.ts";
import type { StageIssue } from "@pe/ducts-domain/stage-issue";
import type { Detail } from "./model.ts";
import { isConsequence, presentIds, type CalcBlocker } from "./tiers.ts";

type Kind = DuctsCalcOverview["blockers"][number]["kind"];
const DAMAGE: ReadonlySet<Kind> = new Set([
  "unknown-drop",
  "no-flow",
  "flow-mismatch",
  "not-priced",
  "implausible-loss",
  "equipment-pairing",
  "backflow",
  "direction-mismatch",
]);
const CENTRELINE: ReadonlyMap<Kind, { dashed: boolean }> = new Map([
  ["shared-leg", { dashed: false }],
  ["class-change", { dashed: false }],
  ["not-priced", { dashed: true }],
  ["implausible-loss", { dashed: true }],
]);
const FACE: ReadonlySet<Kind> = new Set(["open-end", "inferred-join"]);

type Edge = readonly [readonly number[], readonly number[]];
const CROSS = 0.25;

export interface CalcLayerInput {
  snapshot: DuctSnapshot;
  work: DuctsDesign | null;
  inputs: Detail<"inputs"> | null;
  blockers: readonly CalcBlocker[];
  meshes: SceneMeshes | null;
  worstPathIds: ReadonlySet<number>;
  focus: ReadonlySet<number>;
}

export const blockerElements = (blocker: CalcBlocker): number[] => [
  ...new Set(
    [
      blocker.elementId,
      blocker.closer.candidate?.toElementId,
      blocker.proposal?.to.elementId,
    ].filter((id): id is number => id != null),
  ),
];

export function calcIssues(
  blockers: readonly CalcBlocker[],
  shapes: FindingShapes | null,
): (StageIssue & { causedBy?: string })[] {
  const partsOf = (ids: readonly number[]) =>
    shapes
      ? [
          ...shapes.outlines,
          ...shapes.bars,
          ...shapes.missedBars,
          ...shapes.overhang,
          ...shapes.boxes,
        ]
          .filter((part) => ids.includes(part.elementId))
          .map((part) => part.finding)
      : [];
  const present = presentIds(blockers);
  return blockers.map((blocker) => {
    const ids = blockerElements(blocker);
    return {
      key: blocker.id,
      ids,
      findings: [...new Set([blocker.id, ...(FACE.has(blocker.kind) ? partsOf(ids) : [])])],
      damage: DAMAGE.has(blocker.kind) ? blocker.kind : null,
      ...(isConsequence(blocker, present) ? { causedBy: blocker.causedBy! } : {}),
    };
  });
}

function blockerShapes(
  snapshot: DuctSnapshot,
  work: DuctsDesign | null,
  blockers: readonly CalcBlocker[],
  inputs: Detail<"inputs"> | null,
  focus: ReadonlySet<number>,
): FindingShapes {
  const faced = blockers.filter((b) => FACE.has(b.kind));
  const elements = new Set(faced.flatMap(blockerElements));
  if (!elements.size) return { outlines: [], bars: [], missedBars: [], overhang: [], boxes: [] };
  const all = findingShapes(snapshot, new Set(), work, focus);
  const accepted = new Set(
    (inputs?.inputs.rulings.joins ?? [])
      .filter((ruling) => ruling.verdict === "accept")
      .map((ruling) => ruling.pair.join("|")),
  );
  const pairOf = (elementId: number) => {
    const blocker = faced.find((b) => blockerElements(b).includes(elementId));
    return blocker?.proposal?.pair ?? blocker?.closer.candidate?.pair ?? null;
  };
  const own = <T extends { elementId: number }>(parts: T[]) =>
    parts.filter((part) => elements.has(part.elementId));
  return {
    outlines: own(all.outlines),
    bars: own(all.bars),
    missedBars: own(all.missedBars),
    overhang: own(all.overhang),
    boxes: own(all.boxes).map((box) => {
      const pair = pairOf(box.elementId);
      return { ...box, ghost: !(pair && accepted.has(pair.join("|"))) };
    }),
  };
}

function centrelines(snapshot: DuctSnapshot) {
  const segments = new Map(snapshot.segments.map((s) => [s.id, s.polyline]));
  const nodes = new Map(snapshot.nodes.map((n) => [n.id, n.point]));
  return (id: number): Edge[] => {
    const line = segments.get(id);
    if (line) return line.slice(1).map((q, i) => [line[i]!, q] as const);
    const point = nodes.get(id);
    return point
      ? [0, 1, 2].map(
          (axis) =>
            [
              point.map((v, k) => (k === axis ? v - CROSS : v)),
              point.map((v, k) => (k === axis ? v + CROSS : v)),
            ] as const,
        )
      : [];
  };
}

const hash = (value: unknown) => {
  let h = 0;
  for (const c of JSON.stringify(value)) h = (h * 31 + c.charCodeAt(0)) | 0;
  return h;
};

function centrelineLayers(snapshot: DuctSnapshot, blockers: readonly CalcBlocker[]) {
  const edgesOf = centrelines(snapshot);
  return blockers.flatMap((blocker): Layer3D[] => {
    const style = CENTRELINE.get(blocker.kind);
    const edges = style ? edgesOf(blocker.elementId) : [];
    if (!style || !edges.length) return [];
    return [
      {
        key: `sheet-leg:${blocker.id}:${hash(edges)}`,
        targets: [{ key: blocker.id, elementId: blocker.elementId }],
        findings: [blocker.id],
        build: (group) =>
          void group.add(
            markLines(edges, inkOf(style.dashed ? "ink-2" : "viz-3"), {
              weight: 1.8,
              dash: style.dashed ? { size: 0.12, gap: 0.08 } : undefined,
            }),
          ),
        frame: markFrame,
      },
    ];
  });
}

function worstPathLayer(snapshot: DuctSnapshot, worstPathIds: ReadonlySet<number>): Layer3D | null {
  if (!worstPathIds.size) return null;
  const edgesOf = centrelines(snapshot);
  const edges = [...worstPathIds].flatMap(edgesOf);
  if (!edges.length) return null;
  return {
    key: `sheet-worst:${hash([...worstPathIds].sort((a, b) => a - b))}`,
    findings: [],
    targets: [],
    build: (group) => void group.add(markLines(edges, inkOf("ink"), { weight: 2.5 })),
    frame: markFrame,
  };
}

export function calcLayers(input: CalcLayerInput): Layer3D[] {
  const shapes = blockerShapes(
    input.snapshot,
    input.work,
    input.blockers,
    input.inputs,
    input.focus,
  );
  const issues = calcIssues(input.blockers, shapes);
  const worst = worstPathLayer(input.snapshot, input.worstPathIds);
  return [
    ...(worst ? [worst] : []),
    ...centrelineLayers(input.snapshot, input.blockers),
    ...findingLayers(shapes, issues),
    ...(input.meshes ? damageLayers(input.meshes, issues) : []),
  ];
}
