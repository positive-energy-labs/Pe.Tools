import { fanSystems } from "@pe/ducts-contract/fan-scope.neutral";
import { toCapture, type Capture } from "./capture.ts";
import { peerTarget } from "./kernel/inferred-joins.ts";
import type { DuctSnapshot } from "./types.ts";

export function portWalkSystems(
  snapshot: Pick<DuctSnapshot, "nodes" | "segments">,
  unitId: number,
  portIndex: number,
  roster: readonly { name: string }[],
): string[] {
  const unit = snapshot.nodes.find((node) => node.id === unitId);
  const startPort = unit?.connectors.find((connector) => connector.index === portIndex);
  if (!startPort) return fanSystems(snapshot, roster);
  const startPeer = peerTarget(startPort);
  if (!startPeer) return [];

  const nodesById = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const segmentsById = new Map(snapshot.segments.map((segment) => [segment.id, segment]));
  const visited = new Set<number>([unitId]);
  const reachedSegments: DuctSnapshot["segments"][number][] = [];
  const queue: number[] = [startPeer.elementId];

  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const segment = segmentsById.get(id);
    if (segment) {
      reachedSegments.push(segment);
      for (const connector of segment.connectors) {
        const peer = peerTarget(connector);
        if (peer && !visited.has(peer.elementId)) {
          queue.push(peer.elementId);
        }
      }
      continue;
    }
    const node = nodesById.get(id);
    if (node) {
      for (const connector of node.connectors) {
        const peer = peerTarget(connector);
        if (peer && !visited.has(peer.elementId)) {
          queue.push(peer.elementId);
        }
      }
    }
  }

  return fanSystems({ segments: reachedSegments }, roster);
}

export type NetworkSnapshot = DuctSnapshot & {
  sourceVersion?: string;
  systemReads?: { completed: number[]; missing: number[] };
};

export function systemReadCoverage(snapshot: NetworkSnapshot | null, roster: DuctSnapshot) {
  const completed = new Set(
    snapshot?.systemReads?.completed ?? snapshot?.systems.map((system) => system.id),
  );
  const missing = new Set(snapshot?.systemReads?.missing);
  const absent = roster.systems.filter(
    (system) => completed.has(system.id) && missing.has(system.id),
  );
  const empty = roster.systems.filter(
    (system) =>
      completed.has(system.id) &&
      !missing.has(system.id) &&
      !snapshot?.groups.some((group) => group.systemNames.includes(system.name)),
  );
  return {
    read: completed.size,
    of: roster.systems.length,
    report: [
      absent.length
        ? `${absent.length} systems returned nothing: ${absent.map((system) => system.name).join(", ")}`
        : null,
      empty.length
        ? `${empty.length} systems have no duct network: ${empty.map((system) => system.name).join(", ")}`
        : null,
    ]
      .filter(Boolean)
      .join(" · "),
  };
}

// TODO: 2026-12-21 Retry smaller batches if sixteen systems on one shared network exceed the 16 MiB frame.
export const SYSTEMS_PER_READ = 16;

export const nextSystemsRead = (
  wanted: readonly number[],
  read: ReadonlySet<number>,
  size = SYSTEMS_PER_READ,
): number[] => [...new Set(wanted)].filter((id) => !read.has(id)).slice(0, size);

const byKey = <T>(items: Iterable<T>, key: (item: T) => string | number) => [
  ...new Map([...items].map((item) => [key(item), item] as const)).values(),
];

type Candidates = NonNullable<DuctSnapshot["airflowCandidates"]>;

const mergeCandidates = (lists: readonly (Candidates | null | undefined)[]): Candidates | null => {
  if (lists.every((list) => list == null)) return null;
  const merged = new Map<string, Candidates[number]>();
  for (const candidate of lists.flatMap((list) => list ?? [])) {
    const key = `${candidate.where}:${candidate.slot}`;
    const prior = merged.get(key);
    merged.set(
      key,
      prior
        ? {
            ...prior,
            have: prior.have + candidate.have,
            of: prior.of + candidate.of,
            groups: byKey([...prior.groups, ...candidate.groups], (g) => g.groupId),
          }
        : candidate,
    );
  }
  return [...merged.values()].sort(
    (a, b) => b.have - a.have || a.slot.localeCompare(b.slot) || a.where.localeCompare(b.where),
  );
};

type Coverage = Pick<DuctSnapshot, "walk" | "reach">;
type Walk = NonNullable<Coverage["walk"]>;
export const BLIND_PART = {
  ref: { elementId: -1, connector: -1 },
  reason: "read-failed" as const,
};
const refKey = (p: { elementId: number; connector: number }) => `${p.elementId}:${p.connector}`;
const uncoveredKey = (u: { ref: { elementId: number; connector: number }; reason: string }) =>
  `${u.ref.elementId}:${u.ref.connector}:${u.reason}`;
// TODO: 2026-12-21 Deduplicate shared duct counts before reporting totals as unique across multiple walks.
export function mergeCoverage(parts: readonly Coverage[]): Coverage {
  const walks = parts.flatMap((p) => (p.walk ? [p.walk] : []));
  const reaches = parts.flatMap((p) => (p.reach ? [p.reach] : []));
  const blind = parts.some((p) => p.walk == null && p.reach == null);
  const walk = walks.reduce<Walk | undefined>(
    (a, w) =>
      a
        ? {
            ...w,
            hops: a.hops + w.hops,
            elementsReached: a.elementsReached + w.elementsReached,
            openEnds: a.openEnds + w.openEnds,
            candidates: byKey([...a.candidates, ...w.candidates], refKey),
            truncated: a.truncated || w.truncated,
            elapsedMs: a.elapsedMs + w.elapsedMs,
            uncoveredPeers: byKey([...a.uncoveredPeers, ...w.uncoveredPeers], uncoveredKey),
          }
        : w,
    undefined,
  );
  return {
    walk: walk ?? parts.at(-1)?.walk,
    reach:
      reaches.length || blind
        ? {
            complete: !blind && reaches.every((r) => r.complete),
            uncoveredPeers: byKey(
              [...reaches.flatMap((r) => r.uncoveredPeers), ...(blind ? [BLIND_PART] : [])],
              uncoveredKey,
            ),
          }
        : parts.at(-1)?.reach,
  };
}

export function mergeSnapshotsRaw(parts: readonly DuctSnapshot[]): DuctSnapshot | null {
  const last = parts.at(-1);
  if (!last) return null;
  if (parts.length === 1) return last;
  const layers = new Map<string, DuctSnapshot["layers"][number]>();
  for (const layer of parts.flatMap((p) => p.layers)) {
    const prior = layers.get(layer.key);
    layers.set(
      layer.key,
      prior
        ? {
            ...prior,
            coverage: {
              have: prior.coverage.have + layer.coverage.have,
              of: prior.coverage.of + layer.coverage.of,
            },
          }
        : layer,
    );
  }
  const readAt = parts.map((p) => p.document.readAt).sort();
  return {
    ...last,
    ...mergeCoverage(parts),
    document: {
      ...last.document,
      readAt: readAt.at(-1)!,
      elapsedMs: parts.reduce((sum, p) => sum + p.document.elapsedMs, 0),
    },
    groups: byKey(
      parts.flatMap((p) => p.groups),
      (g) => g.id,
    ).sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1))),
    nodes: byKey(
      parts.flatMap((p) => p.nodes),
      (n) => n.id,
    ),
    segments: byKey(
      parts.flatMap((p) => p.segments),
      (s) => s.id,
    ),
    flows: byKey(
      parts.flatMap((p) => p.flows),
      (f) => f.segmentId,
    ),
    issues: byKey(
      parts.flatMap((p) => p.issues),
      (i) => i.id,
    ),
    layers: [...layers.values()],
    systems: byKey(
      parts.flatMap((p) => p.systems),
      (s) => s.id,
    ).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    airflowCandidates: mergeCandidates(parts.map((p) => p.airflowCandidates)),
    fanFlowCandidates: mergeCandidates(parts.map((p) => p.fanFlowCandidates)),
  };
}

export function mergeSnapshots(parts: readonly DuctSnapshot[]): Capture<DuctSnapshot> | null {
  const merged = mergeSnapshotsRaw(parts);
  return merged ? toCapture(merged) : null;
}
