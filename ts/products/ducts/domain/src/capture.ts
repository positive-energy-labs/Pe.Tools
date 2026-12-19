/**
 * Single canonical, immutable, frozen measured capture shared by traversal, pricing, planning,
 * write evidence, and identity.
 *
 * `toCapture(decoded)` sorts every unordered collection by stable identity while preserving all
 * ordered geometry and chronology (`polyline`, `point`, `facing`, `widthAxis`, `inline.ports`,
 * `phases.order`, `criticalPath`, `tapPoint`). It computes `digest` once over the canonical
 * capture minus exactly four volatile timing paths (`document.readAt`, `document.elapsedMs`,
 * `walk.elapsedMs`, `parameterCohorts[*].basis`) while retaining those timing fields on the
 * returned object for provenance and same-instant write checks.
 *
 * Every decision entry point reads the frozen `Capture`, so identity hashes exactly what
 * decisions consume and in-place mutation fails immediately.
 */
import type { CalcSnapshot } from "./input-snapshot.ts";
import type { DuctSnapshot } from "./types.ts";

const CAPTURE = Symbol("ducts.capture");

/** Branded, deeply frozen canonical capture carrying its immutable content digest. */
export type Capture<T extends CalcSnapshot = DuctSnapshot> = Readonly<T> & {
  readonly [CAPTURE]: true;
  readonly digest: string;
};

export const isCapture = <T extends CalcSnapshot>(value: T): value is Capture<T> =>
  typeof value === "object" &&
  value !== null &&
  CAPTURE in value &&
  (value as Capture<T>)[CAPTURE] === true;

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

type UncoveredPeerLike = {
  ref: { elementId: number; connector: number };
  reason: string;
};

const sortUncoveredPeers = <T extends UncoveredPeerLike>(values: readonly T[]): T[] =>
  [...values]
    .map((u) => ({ ...u, ref: { ...u.ref } }))
    .sort(
      (a, b) =>
        a.ref.elementId - b.ref.elementId ||
        a.ref.connector - b.ref.connector ||
        cmpStr(a.reason, b.reason),
    );

function cloneValue<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const len = value.length;
    const out = new Array(len);
    for (let i = 0; i < len; i++) out[i] = cloneValue(value[i]);
    return Object.freeze(out) as unknown as T;
  }
  const rec = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k in rec) {
    const v = rec[k];
    if (v !== undefined) out[k] = cloneValue(v);
  }
  return Object.freeze(out) as T;
}

function cloneFieldsWithout<T extends object>(
  rec: T,
  skipA: string,
  skipB?: string,
  skipC?: string,
  skipD?: string,
): T {
  const src = rec as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k in src) {
    if (k === skipA || k === skipB || k === skipC || k === skipD) continue;
    const v = src[k];
    if (v !== undefined) out[k] = cloneValue(v);
  }
  return out as T;
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) deepFreeze(value[i]);
  } else {
    const rec = value as Record<string, unknown>;
    for (const k of Object.keys(rec)) deepFreeze(rec[k]);
  }
  return Object.freeze(value);
}

function sortConnectors<T extends { index: number }>(connectors: readonly T[]): T[] {
  return connectors.map((c) => cloneValue(c)).sort((a, b) => a.index - b.index);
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
  return facts
    .map((f) => cloneValue(f))
    .sort(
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
    ports: (near.ports ?? [])
      .map((p) => cloneValue(p))
      .sort((a, b) => a.elementId - b.elementId || a.connector - b.connector),
    faces: (near.faces ?? [])
      .map((f) => cloneValue(f))
      .sort(
        (a, b) =>
          cmpStr(a.kind, b.kind) ||
          a.elementId - b.elementId ||
          cmpNum(a.connector, b.connector) ||
          cmpNum(a.atFt, b.atFt) ||
          cmpNum(a.gapIn, b.gapIn),
      ),
    bodies: (near.bodies ?? [])
      .map((b) => cloneValue(b))
      .sort(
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
      ...cloneValue(item),
      groups: item.groups.map((g) => ({ ...g })).sort((a, b) => cmpStr(a.groupId, b.groupId)),
    }))
    .sort(
      (a, b) => cmpStr(a.slot, b.slot) || cmpStr(a.where, b.where) || cmpBool(a.shared, b.shared),
    );
}

const f64Buf = new ArrayBuffer(8);
const f64View = new Float64Array(f64Buf);
const u32View = new Uint32Array(f64Buf);

/**
 * Streaming dual-lane 64-bit FNV-1a over canonical key-sorted JSON structure.
 * Avoids intermediate deep clones, giant concatenated JSON strings, per-number stringification,
 * and per-character BigInt math.
 */
export function hashCanonical(root: unknown, omitTimingPaths = false): string {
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

  // Explicit 4-path timing exclusion list (cold-design §1):
  //   depth 1 parent "document" -> skip "readAt", "elapsedMs"
  //   depth 1 parent "walk" -> skip "elapsedMs"
  //   depth 2 parent "parameterCohorts" (array item) -> skip "basis"
  const walk = (value: unknown, scope: 0 | 1 | 2 | 3): void => {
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
          const itemScope = scope === 3 ? 3 : 0;
          for (let i = 0; i < value.length; i++) {
            const item = value[i];
            walk(item === undefined ? null : item, itemScope);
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
          if (omitTimingPaths) {
            if (scope === 1 && (k === "readAt" || k === "elapsedMs")) continue;
            if (scope === 2 && k === "elapsedMs") continue;
            if (scope === 3 && k === "basis") continue;
          }
          const v = rec[k];
          if (v === undefined) continue;
          mixStr(k);
          mixTag(0x3a);
          const nextScope: 0 | 1 | 2 | 3 =
            omitTimingPaths && value === root
              ? k === "document"
                ? 1
                : k === "walk"
                  ? 2
                  : k === "parameterCohorts"
                    ? 3
                    : 0
              : 0;
          walk(v, nextScope);
        }
        mixTag(0x09);
        return;
      }
      default:
        mixTag(0x01);
    }
  };

  walk(root, 0);
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

/**
 * Canonicalize a decoded snapshot into the single deeply-frozen `Capture` value shared by
 * traversal, pricing, planning, write evidence, and identity.
 *
 * Idempotent in O(1) when passed an already-frozen `Capture`.
 */
export function toCapture<T extends CalcSnapshot>(snapshot: T): Capture<T> {
  if (isCapture(snapshot)) return snapshot;

  const full = snapshot as T & {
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

  const canonical: Record<string, unknown> = {
    ...(full.coordinateEncoding !== undefined
      ? { coordinateEncoding: cloneValue(full.coordinateEncoding) }
      : {}),
    document: cloneValue(snapshot.document),
    ...(full.levels !== undefined
      ? { levels: full.levels.map((l) => cloneValue(l)).sort((a, b) => a.id - b.id) }
      : {}),
    ...(full.groups !== undefined
      ? {
          groups: full.groups
            .map((g) => ({
              ...cloneFieldsWithout(g, "rootIds", "classifications", "systemNames", "issueIds"),
              rootIds: sortNums(g.rootIds),
              classifications: sortStrs(g.classifications),
              systemNames: sortStrs(g.systemNames),
              issueIds: sortStrs(g.issueIds),
            }))
            .sort((a, b) => cmpStr(a.id, b.id)),
        }
      : {}),
    nodes: snapshot.nodes
      .map((n) => ({
        ...cloneFieldsWithout(n, "connectors", "facts"),
        connectors: sortConnectors(n.connectors),
        facts: sortFacts(n.facts),
      }))
      .sort((a, b) => a.id - b.id),
    segments: snapshot.segments
      .map((s) => ({
        ...cloneFieldsWithout(s, "connectors"),
        // Polyline remains ordered; connectors are unordered by index.
        connectors: sortConnectors(s.connectors),
      }))
      .sort((a, b) => a.id - b.id),
    ...(full.flows !== undefined
      ? { flows: full.flows.map((f) => cloneValue(f)).sort((a, b) => a.segmentId - b.segmentId) }
      : {}),
    ...(snapshot.issues !== undefined
      ? {
          issues: snapshot.issues
            .map((i) => ({
              ...cloneFieldsWithout(i, "near", "loopMembers"),
              ...(i.near != null ? { near: canonicalNear(i.near) } : {}),
              ...("loopMembers" in i && Array.isArray(i.loopMembers)
                ? { loopMembers: sortNums(i.loopMembers) }
                : {}),
            }))
            .sort((a, b) => cmpStr(a.id, b.id)),
        }
      : {}),
    ...(full.layers !== undefined
      ? { layers: full.layers.map((l) => cloneValue(l)).sort((a, b) => cmpStr(a.key, b.key)) }
      : {}),
    ...(full.systems !== undefined
      ? {
          systems: full.systems
            .map((sys) => ({
              ...cloneFieldsWithout(sys, "sections"),
              sections: sys.sections
                .map((sec) => ({
                  ...cloneFieldsWithout(sec, "elementIds"),
                  elementIds: sortNums(sec.elementIds),
                }))
                .sort((a, b) => a.number - b.number),
            }))
            .sort((a, b) => a.id - b.id),
        }
      : {}),
    ...(snapshot.slots !== undefined ? { slots: cloneValue(snapshot.slots) } : {}),
    ...(snapshot.store !== undefined ? { store: cloneValue(snapshot.store) } : {}),
    ...(full.storeError !== undefined ? { storeError: cloneValue(full.storeError) } : {}),
    ...(full.storeReplacement !== undefined
      ? { storeReplacement: cloneValue(full.storeReplacement) }
      : {}),
    ...(full.phases !== undefined
      ? {
          phases:
            full.phases == null
              ? full.phases
              : {
                  order: [...full.phases.order],
                  views: full.phases.views
                    .map((v) => cloneValue(v))
                    .sort(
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
                  const { candidates, uncoveredPeers, ...rest } = snapshot.walk;
                  return {
                    ...cloneValue(rest),
                    ...(uncoveredPeers !== undefined
                      ? { uncoveredPeers: sortUncoveredPeers(uncoveredPeers) }
                      : {}),
                    ...(candidates !== undefined
                      ? {
                          candidates: candidates
                            .map((c) => ({
                              ...cloneValue(c),
                              candidateIds: sortNums(c.candidateIds),
                            }))
                            .sort((a, b) => a.elementId - b.elementId || a.connector - b.connector),
                        }
                      : {}),
                  };
                })(),
        }
      : {}),
    ...(snapshot.tolerances !== undefined ? { tolerances: cloneValue(snapshot.tolerances) } : {}),
    ...(snapshot.reach !== undefined
      ? {
          reach:
            snapshot.reach == null
              ? snapshot.reach
              : {
                  ...cloneValue(snapshot.reach),
                  ...(snapshot.reach.uncoveredPeers !== undefined
                    ? { uncoveredPeers: sortUncoveredPeers(snapshot.reach.uncoveredPeers) }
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
                  .map((cohort) => ({
                    ...cloneValue(cohort),
                    members: cohort.members
                      .map((m) => ({ ...m }))
                      .sort((a, b) => a.elementId - b.elementId || cmpStr(a.uniqueId, b.uniqueId)),
                  }))
                  .sort(
                    (a, b) =>
                      cmpStr(a.parameter, b.parameter) ||
                      cmpStr(a.owner.kind, b.owner.kind) ||
                      a.owner.id - b.owner.id,
                  ),
        }
      : {}),
    ...(full.vocabulary !== undefined ? { vocabulary: cloneValue(full.vocabulary) } : {}),
  };

  const digest = hashCanonical(canonical, true);
  // Non-enumerable brand and digest so JSON serialization and strict response decoders see pure snapshot fields.
  Object.defineProperty(canonical, CAPTURE, {
    value: true,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  Object.defineProperty(canonical, "digest", {
    value: digest,
    enumerable: false,
    writable: false,
    configurable: false,
  });

  return deepFreeze(canonical as unknown as Capture<T>);
}
