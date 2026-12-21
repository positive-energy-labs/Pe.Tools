import type { DuctNode, EncodingFacts, Issue, Segment, SegmentFacts } from "./encoding.tsx";
import type { Leg, Place, SubjectCut } from "./legs.ts";
import { runsOf, type Calc } from "@pe/ducts-domain/calc-runs";
import { snapshotById } from "@pe/ducts-domain/readiness";
import type { DuctSnapshot } from "@pe/ducts-domain/types";
import { drawnGraph, type DuctGraph } from "@pe/ducts-domain/drawn-graph";

type Level = DuctSnapshot["levels"][number];

interface NodeFacts extends EncodingFacts {
  node: DuctNode;
  issues: readonly Issue[];
}

export interface Scene {
  graphOf: (ids: Iterable<number>) => DuctGraph;
  segments: readonly SegmentFacts[];
  nodes: readonly NodeFacts[];
  issues: readonly Issue[];
  subject?: SubjectDrawn;
}

export interface DuctIndex {
  snapshot: DuctSnapshot;
  levels: readonly Level[];
  flows: ReadonlyMap<number, number>;
  issuesOf: ReadonlyMap<number, Issue[]>;
  segmentsOf: ReadonlyMap<string, Segment[]>;
  nodesOf: ReadonlyMap<string, DuctNode[]>;
  levelAt: (z: number) => Level | null;
  levelOf: (issue: Issue) => number | null;
  loss: ReadonlyMap<number, number>;
}

const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

const lossCache = new WeakMap<object, Map<number, number>>();

function lossesOf(calcs: readonly Calc[]): Map<number, number> {
  const cached = lossCache.get(calcs);
  if (cached) return cached;
  const losses = new Map<number, number>();
  for (const run of runsOf(calcs)) {
    const own = new Map<number, number>();
    for (const row of run.rows)
      if (row.dp != null) own.set(row.id, (own.get(row.id) ?? 0) + row.dp);
    for (const [id, dp] of own) losses.set(id, Math.max(losses.get(id) ?? 0, dp));
  }
  lossCache.set(calcs, losses);
  return losses;
}

export function indexOf(
  snapshot: DuctSnapshot,
  priced: { calcs: readonly Calc[] } | null = null,
): DuctIndex {
  const levels = [...snapshot.levels].sort((a, b) => a.elevationFt - b.elevationFt);
  const flows = new Map(snapshot.flows.map((flow) => [flow.segmentId, flow.cfm]));
  const issuesOf = new Map<number, Issue[]>();
  for (const issue of snapshot.issues)
    if (issue.elementId != null) push(issuesOf, issue.elementId, issue);
  const segmentsOf = new Map<string, Segment[]>();
  for (const segment of snapshot.segments) push(segmentsOf, segment.groupId ?? "", segment);
  const nodesOf = new Map<string, DuctNode[]>();
  const nodeById = new Map(snapshot.nodes.map((node) => [node.id, node]));
  for (const node of snapshot.nodes) if (node.groupId) push(nodesOf, node.groupId, node);
  for (const group of snapshot.groups)
    for (const root of group.rootIds) {
      const node = nodeById.get(root);
      if (node) push(nodesOf, group.id, node);
    }
  const segmentLevel = new Map(snapshot.segments.map((s) => [s.id, s.levelId ?? null]));
  const levelAt = (z: number) =>
    [...levels].reverse().find((level) => level.elevationFt <= z + 0.5) ?? null;
  const levelOf = (issue: Issue) => {
    const id = issue.elementId;
    const own = id == null ? null : (segmentLevel.get(id) ?? nodeById.get(id)?.levelId ?? null);
    return own ?? (issue.point ? (levelAt(issue.point[2]!)?.id ?? null) : null);
  };
  const loss = priced ? lossesOf(priced.calcs) : new Map<number, number>();
  return { snapshot, levels, flows, issuesOf, segmentsOf, nodesOf, levelAt, levelOf, loss };
}

const pointOf = (index: DuctIndex, id: number) =>
  index.loss.has(id) ? { drop: index.loss.get(id)! } : undefined;

export function sceneOf(
  index: DuctIndex,
  groups: readonly string[],
  keepLevel: (levelId: number | null) => boolean,
  members?: ReadonlySet<number>,
): Scene {
  const segments: SegmentFacts[] = groups
    .flatMap((group) => index.segmentsOf.get(group) ?? [])
    .filter(
      (segment) => (!members || members.has(segment.id)) && keepLevel(segment.levelId ?? null),
    )
    .map((segment) => ({
      segment,
      derivedCfm: index.flows.get(segment.id) ?? null,
      issues: index.issuesOf.get(segment.id) ?? [],
      pressure: pointOf(index, segment.id),
    }));
  const nodes: NodeFacts[] = [
    ...new Map(
      groups.flatMap((group) => index.nodesOf.get(group) ?? []).map((node) => [node.id, node]),
    ).values(),
  ]
    .filter((node) => (!members || members.has(node.id)) && keepLevel(node.levelId ?? null))
    .map((node) => ({
      node,
      issues: index.issuesOf.get(node.id) ?? [],
      pressure: pointOf(index, node.id),
    }));
  const drawn = new Set(
    groups
      .flatMap((group) => [
        ...(index.segmentsOf.get(group) ?? []),
        ...(index.nodesOf.get(group) ?? []),
      ])
      .map((element) => element.id),
  );
  const issues = index.snapshot.issues.filter(
    (issue) =>
      drawn.has(issue.elementId) &&
      (!members || members.has(issue.elementId)) &&
      issue.point &&
      keepLevel(index.levelOf(issue)),
  );
  return { segments, nodes, issues, graphOf: (ids) => drawnGraph(index.snapshot, ids) };
}

export interface SubjectDrawn {
  cut: SubjectCut;
  legOf: ReadonlyMap<number, Leg>;
  placeOf: ReadonlyMap<number, Place>;
  pointOf: (id: number) => number[] | null;
  gaps: readonly { after: number; before: number; from: number[]; to: number[] }[];
  inferred: readonly (SubjectCut["inferred"][number] & { from: number[]; to: number[] })[];
  omissions: readonly { after: number; before: number; skipped: number[]; line: number[][] }[];
  levels: readonly Level[];
  levelAt: ReadonlyMap<number, number | null>;
}

export function subjectScene(index: DuctIndex, ids: readonly number[], cut: SubjectCut): Scene {
  const { nodes: nodeById, segments: segmentById } = snapshotById(index.snapshot);
  const legOf = new Map<number, Leg>();
  for (const leg of cut.legs) for (const id of leg.ids) legOf.set(id, leg);
  const placeOf = new Map<number, Place>();
  for (const place of cut.nodes) if (!placeOf.has(place.id)) placeOf.set(place.id, place);
  const facts = (id: number) => ({
    issues: index.issuesOf.get(id) ?? [],
    pressure: pointOf(index, id),
    leg: legOf.get(id) ?? null,
  });
  const segments: SegmentFacts[] = ids.flatMap((id) => {
    const segment = segmentById.get(id);
    return segment
      ? [{ segment, derivedCfm: index.flows.get(segment.id) ?? null, ...facts(id) }]
      : [];
  });
  const nodes: NodeFacts[] = ids.flatMap((id) => {
    const node = nodeById.get(id);
    return node ? [{ node, ...facts(id) }] : [];
  });
  const point = (id: number): number[] | null => {
    const node = nodeById.get(id);
    if (node) return node.point ?? null;
    const line = segmentById.get(id)?.polyline;
    return line ? (line[Math.floor((line.length - 1) / 2)] ?? null) : null;
  };
  const levelAt = new Map<number, number | null>([
    ...segments.map((f) => [f.segment.id, f.segment.levelId ?? null] as const),
    ...nodes.map((f) => [f.node.id, f.node.levelId ?? null] as const),
  ]);
  const levels = new Set(levelAt.values());
  const span = <T extends { after: number; before: number }>(item: T) => {
    const from = segmentById.get(item.after)?.polyline.at(-1) ?? nodeById.get(item.after)?.point;
    const to = segmentById.get(item.before)?.polyline[0] ?? nodeById.get(item.before)?.point;
    return from && to ? [{ ...item, from, to }] : [];
  };
  const gaps = cut.gaps.flatMap(span);
  const inferred = cut.inferred.flatMap(span);
  const omissions = cut.omissions.map(({ after, before, skipped }) => {
    const line: number[][] = [];
    const near = (p: number[]) => {
      const last = line.at(-1);
      return last ? Math.hypot(...p.map((v, i) => v - last[i]!)) : 0;
    };
    for (const id of [after, ...skipped, before]) {
      const poly = segmentById.get(id)?.polyline;
      const node = nodeById.get(id)?.point;
      if (poly?.length)
        line.push(...(near(poly.at(-1)!) < near(poly[0]!) ? [...poly].reverse() : poly));
      else if (node) line.push(node);
    }
    return { after, before, skipped, line };
  });
  return {
    graphOf: (ids) => drawnGraph(index.snapshot, ids),
    segments,
    nodes,
    issues: [],
    subject: {
      cut,
      legOf,
      placeOf,
      pointOf: point,
      gaps,
      inferred,
      omissions,
      levels: index.levels.filter((level) => levels.has(level.id)),
      levelAt,
    },
  };
}
