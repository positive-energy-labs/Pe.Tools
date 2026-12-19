/**
 * Traversal-invariant canonical capture projection and fast streaming digest.
 *
 * Strips only wall-clock read timing (`document.readAt`, `document.elapsedMs`, `walk.elapsedMs`,
 * `parameterCohorts[*].basis`) and Revit traversal accidents (unordered collection iteration order,
 * BFS-arrival `walk.candidates[*].candidateIds` already present in the final graph, and traversal-
 * dependent `loop:*` closing-element choice — while physical adjacency in `nodes`/`segments` stays
 * complete). Preserves all geometry order, physical measurements, search bounds, omissions, unread
 * peers, truncation, store state, and cohort ownership/membership/completeness.
 */
import type { CalcSnapshot } from "./input-snapshot.ts";

const cmpStr = (a: string | null | undefined, b: string | null | undefined) => {
  const x = a ?? "";
  const y = b ?? "";
  return x < y ? -1 : x > y ? 1 : 0;
};
const cmpNum = (a: number | null | undefined, b: number | null | undefined) => {
  const x = a ?? -Infinity;
  const y = b ?? -Infinity;
  return x < y ? -1 : x > y ? 1 : 0;
};
const cmpBool = (a: boolean | null | undefined, b: boolean | null | undefined) =>
  (a ? 1 : 0) - (b ? 1 : 0);

const sortNums = (values: readonly number[]) => [...values].sort((a, b) => a - b);
const sortStrs = (values: readonly string[]) => [...values].sort(cmpStr);

type DuctRef = { elementId: number; connector: number };
const sortRefs = (values: readonly DuctRef[]) =>
  [...values].sort((a, b) => a.elementId - b.elementId || a.connector - b.connector);

function sortConnectors<T extends { index: number }>(connectors: readonly T[]): T[] {
  return [...connectors].sort((a, b) => a.index - b.index);
}

function sortFacts<
  T extends {
    key: string;
    value?: number | null;
    text?: string | null;
    unit: string;
    provenance: string;
  },
>(facts: readonly T[]): T[] {
  return [...facts].sort(
    (a, b) =>
      cmpStr(a.key, b.key) ||
      cmpStr(a.text, b.text) ||
      cmpNum(a.value, b.value) ||
      cmpStr(a.unit, b.unit) ||
      cmpStr(a.provenance, b.provenance),
  );
}

function canonicalNear(near: NonNullable<NonNullable<CalcSnapshot["issues"]>[number]["near"]>) {
  return {
    ports: [...near.ports].sort((a, b) => a.elementId - b.elementId || a.connector - b.connector),
    faces: [...near.faces].sort(
      (a, b) =>
        cmpStr(a.kind, b.kind) ||
        a.elementId - b.elementId ||
        cmpNum(a.connector, b.connector) ||
        cmpNum(a.atFt, b.atFt) ||
        cmpNum(a.gapIn, b.gapIn),
    ),
    bodies: [...near.bodies].sort(
      (a, b) =>
        a.segmentId - b.segmentId || cmpNum(a.gapIn, b.gapIn) || cmpNum(a.tapGapIn, b.tapGapIn),
    ),
  };
}

function canonicalAirflowCandidates<
  T extends {
    slot: string;
    where: string;
    shared: boolean;
    have: number;
    of: number;
    groups: readonly { groupId: string; have: number; of: number }[];
  },
>(items: readonly T[]) {
  return items
    .map((item) => ({
      ...item,
      groups: [...item.groups].sort((a, b) => cmpStr(a.groupId, b.groupId)),
    }))
    .sort(
      (a, b) => cmpStr(a.slot, b.slot) || cmpStr(a.where, b.where) || cmpBool(a.shared, b.shared),
    );
}

/**
 * Canonical capture projection for content identity: strips volatile read timing and traversal
 * accidents while keeping every physical measurement, geometry sequence, search bound, omission,
 * and parameter-cohort fact.
 */
export function canonicalCapture(snapshot: CalcSnapshot): unknown {
  const finalIds = new Set<number>();
  for (const n of snapshot.nodes) finalIds.add(n.id);
  for (const s of snapshot.segments) finalIds.add(s.id);

  const { readAt: _readAt, elapsedMs: _docElapsedMs, ...doc } = snapshot.document;
  const full = snapshot as CalcSnapshot & {
    coordinateEncoding?: unknown;
    levels?: readonly { id: number }[];
    groups?: readonly {
      id: string;
      rootIds: readonly number[];
      classifications: readonly string[];
      systemNames: readonly string[];
      issueIds: readonly string[];
    }[];
    flows?: readonly { segmentId: number }[];
    layers?: readonly { key: string }[];
    systems?: readonly {
      id: number;
      sections: readonly { number: number; elementIds: readonly number[] }[];
    }[];
    storeError?: unknown;
    storeReplacement?: unknown;
    phases?: {
      order: readonly string[];
      views: readonly { phase?: string | null; filter?: string | null; count: number }[];
    } | null;
    airflowCandidates?:
      | readonly {
          slot: string;
          where: string;
          shared: boolean;
          have: number;
          of: number;
          groups: readonly { groupId: string; have: number; of: number }[];
        }[]
      | null;
    fanFlowCandidates?:
      | readonly {
          slot: string;
          where: string;
          shared: boolean;
          have: number;
          of: number;
          groups: readonly { groupId: string; have: number; of: number }[];
        }[]
      | null;
    vocabulary?: unknown;
  };

  return {
    ...(full.coordinateEncoding !== undefined
      ? { coordinateEncoding: full.coordinateEncoding }
      : {}),
    document: doc,
    ...(full.levels !== undefined ? { levels: [...full.levels].sort((a, b) => a.id - b.id) } : {}),
    ...(full.groups !== undefined
      ? {
          groups: full.groups
            .map((g) => ({
              ...g,
              rootIds: sortNums(g.rootIds),
              classifications: sortStrs(g.classifications),
              systemNames: sortStrs(g.systemNames),
              // Traversal-dependent loop closer ids are omitted; physical cycles live in nodes/segments.
              issueIds: sortStrs(g.issueIds.filter((id) => !id.startsWith("loop:"))),
            }))
            .sort((a, b) => cmpStr(a.id, b.id)),
        }
      : {}),
    nodes: snapshot.nodes
      .map((n) => ({
        ...n,
        connectors: sortConnectors(n.connectors),
        facts: sortFacts(n.facts),
      }))
      .sort((a, b) => a.id - b.id),
    segments: snapshot.segments
      .map((s) => ({
        ...s,
        // Polyline remains ordered; connectors are unordered by index.
        connectors: sortConnectors(s.connectors),
      }))
      .sort((a, b) => a.id - b.id),
    ...(full.flows !== undefined
      ? { flows: [...full.flows].sort((a, b) => a.segmentId - b.segmentId) }
      : {}),
    ...(snapshot.issues !== undefined
      ? {
          issues: snapshot.issues
            .filter((i) => i.kind !== "loop")
            .map((i) => ({
              ...i,
              ...(i.near != null ? { near: canonicalNear(i.near) } : {}),
            }))
            .sort((a, b) => cmpStr(a.id, b.id)),
        }
      : {}),
    ...(full.layers !== undefined
      ? { layers: [...full.layers].sort((a, b) => cmpStr(a.key, b.key)) }
      : {}),
    ...(full.systems !== undefined
      ? {
          systems: full.systems
            .map((sys) => ({
              ...sys,
              sections: sys.sections
                .map((sec) => ({ ...sec, elementIds: sortNums(sec.elementIds) }))
                .sort((a, b) => a.number - b.number),
            }))
            .sort((a, b) => a.id - b.id),
        }
      : {}),
    slots: snapshot.slots,
    ...(snapshot.store !== undefined ? { store: snapshot.store } : {}),
    ...(full.storeError !== undefined ? { storeError: full.storeError } : {}),
    ...(full.storeReplacement !== undefined ? { storeReplacement: full.storeReplacement } : {}),
    ...(full.phases !== undefined
      ? {
          phases:
            full.phases == null
              ? full.phases
              : {
                  order: full.phases.order,
                  views: [...full.phases.views].sort(
                    (a, b) =>
                      cmpStr(a.phase, b.phase) || cmpStr(a.filter, b.filter) || a.count - b.count,
                  ),
                },
        }
      : {}),
    ...(full.airflowCandidates !== undefined
      ? {
          airflowCandidates:
            full.airflowCandidates == null
              ? full.airflowCandidates
              : canonicalAirflowCandidates(full.airflowCandidates),
        }
      : {}),
    ...(full.fanFlowCandidates !== undefined
      ? {
          fanFlowCandidates:
            full.fanFlowCandidates == null
              ? full.fanFlowCandidates
              : canonicalAirflowCandidates(full.fanFlowCandidates),
        }
      : {}),
    ...(snapshot.walk !== undefined
      ? {
          walk:
            snapshot.walk == null
              ? snapshot.walk
              : (() => {
                  const {
                    elapsedMs: _walkElapsedMs,
                    candidates,
                    unreadPeers,
                    ...rest
                  } = snapshot.walk;
                  return {
                    ...rest,
                    ...(unreadPeers !== undefined ? { unreadPeers: sortRefs(unreadPeers) } : {}),
                    ...(candidates !== undefined
                      ? {
                          candidates: candidates
                            .map((c) => ({
                              ...c,
                              // Candidate IDs already present in the final graph depend on BFS arrival order.
                              candidateIds: sortNums(
                                c.candidateIds.filter((id) => !finalIds.has(id)),
                              ),
                            }))
                            .sort((a, b) => a.elementId - b.elementId || a.connector - b.connector),
                        }
                      : {}),
                  };
                })(),
        }
      : {}),
    ...(snapshot.tolerances !== undefined ? { tolerances: snapshot.tolerances } : {}),
    ...(snapshot.reach !== undefined
      ? {
          reach:
            snapshot.reach == null
              ? snapshot.reach
              : {
                  ...snapshot.reach,
                  ...(snapshot.reach.unreadPeers !== undefined
                    ? { unreadPeers: sortRefs(snapshot.reach.unreadPeers) }
                    : {}),
                },
        }
      : {}),
    ...(snapshot.parameterCohorts !== undefined
      ? {
          parameterCohorts:
            snapshot.parameterCohorts == null
              ? snapshot.parameterCohorts
              : snapshot.parameterCohorts
                  .map(({ basis: _cohortBasis, members, ...cohort }) => ({
                    ...cohort,
                    members: [...members].sort(
                      (a, b) => a.elementId - b.elementId || cmpStr(a.uniqueId, b.uniqueId),
                    ),
                  }))
                  .sort(
                    (a, b) =>
                      cmpStr(a.parameter, b.parameter) ||
                      cmpStr(a.owner.kind, b.owner.kind) ||
                      a.owner.id - b.owner.id,
                  ),
        }
      : {}),
    ...(full.vocabulary !== undefined ? { vocabulary: full.vocabulary } : {}),
  };
}

const f64Buf = new ArrayBuffer(8);
const f64View = new Float64Array(f64Buf);
const u32View = new Uint32Array(f64Buf);

/**
 * Streaming dual-lane 64-bit FNV-1a over canonical key-sorted JSON structure.
 * Avoids intermediate deep clones, giant concatenated JSON strings, per-number stringification,
 * and per-character BigInt math.
 */
export function hashCanonical(root: unknown): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;

  const mixU32 = (v: number) => {
    h1 = Math.imul(h1 ^ (v & 0xff), 0x01000193) >>> 0;
    h1 = Math.imul(h1 ^ ((v >>> 8) & 0xff), 0x01000193) >>> 0;
    h1 = Math.imul(h1 ^ ((v >>> 16) & 0xff), 0x01000193) >>> 0;
    h1 = Math.imul(h1 ^ (v >>> 24), 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ v, 0x85ebca6b) >>> 0;
  };
  const mixTag = (b: number) => {
    h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (b + 0x9e), 0x85ebca6b) >>> 0;
  };
  const mixStr = (s: string) => {
    const len = s.length;
    mixU32(len);
    for (let i = 0; i < len; i++) {
      const ch = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ ((ch * 31) ^ i), 0x85ebca6b) >>> 0;
    }
  };

  const walk = (value: unknown): void => {
    if (value === null || value === undefined) {
      mixTag(0x01);
      return;
    }
    switch (typeof value) {
      case "boolean":
        mixTag(value ? 0x02 : 0x03);
        return;
      case "number": {
        if (!Number.isFinite(value)) {
          mixTag(0x01);
          return;
        }
        mixTag(0x04);
        // Normalize -0 to +0 to match JSON.stringify semantics; hash exact IEEE-754 bits.
        f64View[0] = value === 0 ? 0 : value;
        mixU32(u32View[0]!);
        mixU32(u32View[1]!);
        return;
      }
      case "string":
        mixTag(0x05);
        mixStr(value);
        return;
      case "object": {
        if (Array.isArray(value)) {
          mixTag(0x06);
          for (let i = 0; i < value.length; i++) {
            const item = value[i];
            walk(item === undefined ? null : item);
          }
          mixTag(0x07);
          return;
        }
        mixTag(0x08);
        const rec = value as Record<string, unknown>;
        const keys = Object.keys(rec);
        const n = keys.length;
        if (n > 1) {
          let sorted = true;
          for (let i = 1; i < n; i++) {
            if (keys[i - 1]! > keys[i]!) {
              sorted = false;
              break;
            }
          }
          if (!sorted) keys.sort();
        }
        for (let i = 0; i < n; i++) {
          const k = keys[i]!;
          const v = rec[k];
          if (v === undefined) continue;
          mixStr(k);
          mixTag(0x3a);
          walk(v);
        }
        mixTag(0x09);
        return;
      }
      default:
        mixTag(0x01);
    }
  };

  walk(root);
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

/** Deterministic content hash of unchanged canonical capture bytes (blind to read time, key order, traversal accidents, and criteria). */
export const captureIdentity = (snapshot: CalcSnapshot): string =>
  hashCanonical(canonicalCapture(snapshot));
