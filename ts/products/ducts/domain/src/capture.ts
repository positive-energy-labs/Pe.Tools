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

declare const CAPTURE_BRAND: unique symbol;

/**
 * Opaque nominal brand so structural object spread (`{ ...capture }`) strips the private brand at
 * compile time, while the module-private `issuedDigests` ledger rejects unissued copies (`spread`,
 * `structuredClone`, spoofed `digest`) at runtime.
 */
declare class IssuedCapture {
  private readonly [CAPTURE_BRAND]: true;
  readonly digest: string;
}

/** Branded, deeply frozen canonical capture carrying its immutable content digest. */
export type Capture<T extends CalcSnapshot = DuctSnapshot> = Readonly<T> & IssuedCapture;

// Shared across ESM/CJS dual-instantiation of this module (e.g. jiti `tryNative: true`) while
// remaining non-enumerable and non-reconfigurable; never satisfied by object spread, structuredClone,
// or caller-supplied `digest` properties.
const LEDGER_KEY = Symbol.for("pe.ducts.capture.issuedDigests.v1");
const issuedDigests: WeakMap<object, string> = (() => {
  const host = globalThis as Record<PropertyKey, unknown>;
  const existing = host[LEDGER_KEY];
  if (existing instanceof WeakMap) return existing as WeakMap<object, string>;
  const map = new WeakMap<object, string>();
  Object.defineProperty(host, LEDGER_KEY, {
    value: map,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return map;
})();

export const isCapture = <T extends CalcSnapshot>(value: T): value is Capture<T> =>
  typeof value === "object" && value !== null && issuedDigests.has(value);

/** Verify that `value` is an actual `Capture` instance issued by `toCapture(...)`; reject copies. */
export function requireCapture<T extends CalcSnapshot>(value: Capture<T>): Capture<T> {
  if (typeof value !== "object" || value === null || !issuedDigests.has(value)) {
    throw new TypeError(
      "expected an issued Capture created via toCapture(...); copies and spreads are rejected",
    );
  }
  return value;
}

/** Read the authoritative digest from the private issuance ledger, never from a caller property. */
export function captureDigestOf(value: Capture<CalcSnapshot>): string {
  const digest = typeof value === "object" && value !== null ? issuedDigests.get(value) : undefined;
  if (!digest) {
    throw new TypeError(
      "expected an issued Capture created via toCapture(...); copies and spreads are rejected",
    );
  }
  return digest;
}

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

function assertValidPeer(peer: unknown): void {
  if (typeof peer !== "object" || peer === null) {
    throw new TypeError("invalid DuctPeer: expected an object");
  }
  const { kind, target } = peer as { kind?: unknown; target?: unknown };
  if (kind === "vacant" || kind === "unresolved") {
    if (target != null) {
      throw new TypeError(`invalid DuctPeer: kind '${kind}' must not carry a target`);
    }
    return;
  }
  if (kind === "element" || kind === "excluded") {
    if (
      typeof target !== "object" ||
      target === null ||
      typeof (target as { elementId?: unknown }).elementId !== "number" ||
      !Number.isFinite((target as { elementId: number }).elementId) ||
      typeof (target as { connector?: unknown }).connector !== "number" ||
      !Number.isFinite((target as { connector: number }).connector)
    ) {
      throw new TypeError(
        `invalid DuctPeer: kind '${kind}' requires a numeric { elementId, connector } target`,
      );
    }
    return;
  }
  throw new TypeError(`invalid DuctPeer: unknown kind '${String(kind)}'`);
}

function sortConnectors<T extends { index: number; peer?: unknown }>(
  connectors: readonly T[],
): T[] {
  const out = new Array<T>(connectors.length);
  for (let i = 0; i < connectors.length; i++) {
    const c = connectors[i]!;
    if ("peer" in c) assertValidPeer(c.peer);
    out[i] = cloneValue(c);
  }
  return out.sort((a, b) => a.index - b.index);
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

const STR_HASH_CACHE_LIMIT = 1024;
const strHashCache = new Map<string, readonly [number, number]>();

function hashStringPair(s: string): readonly [number, number] {
  const cached = strHashCache.get(s);
  if (cached) return cached;
  const len = s.length;
  let s1 = Math.imul(0x811c9dc5 ^ len, 0x01000193) >>> 0;
  let s2 = Math.imul(0x050c5d1f ^ len, 0x85ebca6b) >>> 0;
  for (let i = 0; i < len; i++) {
    const ch = s.charCodeAt(i);
    s1 = Math.imul(s1 ^ ch, 0x01000193) >>> 0;
    s2 = Math.imul(s2 ^ ((ch * 31) ^ i), 0x85ebca6b) >>> 0;
  }
  const pair: readonly [number, number] = [s1, s2];
  if (len <= 64 && strHashCache.size < STR_HASH_CACHE_LIMIT) strHashCache.set(s, pair);
  return pair;
}

/**
 * Dual-lane 64-bit structural hash over canonical JSON values.
 * Arrays are hashed in exact index order (preserving ordered geometry and chronology);
 * object key-value pairs are combined commutatively (sum + xor of avalanched pair hashes)
 * so object hashing is mathematically invariant under any key permutation with zero
 * `Object.keys()` array allocations and zero per-object `.sort()` calls.
 */
export function hashCanonical(root: unknown, omitTimingPaths = false): string {
  // Returns two 32-bit hash lanes via module-free out slots (no tuple allocation per node).
  let r1 = 0;
  let r2 = 0;

  const evalNode = (value: unknown, scope: 0 | 1 | 2 | 3): void => {
    if (value === null || value === undefined) {
      r1 = 0x9e3779b1;
      r2 = 0x85ebca77;
      return;
    }
    switch (typeof value) {
      case "boolean":
        if (value) {
          r1 = 0xc2b2ae3d;
          r2 = 0x27d4eb2f;
        } else {
          r1 = 0x165667b1;
          r2 = 0x9e3779b9;
        }
        return;
      case "number": {
        if (!Number.isFinite(value)) {
          r1 = 0x9e3779b1;
          r2 = 0x85ebca77;
          return;
        }
        f64View[0] = value === 0 ? 0 : value;
        const lo = u32View[0]!;
        const hi = u32View[1]!;
        r1 = Math.imul(0x243f6a88 ^ lo, 0x01000193) >>> 0;
        r1 = Math.imul(r1 ^ hi, 0x85ebca6b) >>> 0;
        r2 = Math.imul(0x85a308d3 ^ hi, 0x85ebca6b) >>> 0;
        r2 = Math.imul(r2 ^ lo, 0xc2b2ae35) >>> 0;
        return;
      }
      case "string": {
        const pair = hashStringPair(value);
        r1 = Math.imul(0x517cc1b7 ^ pair[0], 0x01000193) >>> 0;
        r2 = Math.imul(0x27d4eb2f ^ pair[1], 0x85ebca6b) >>> 0;
        return;
      }
      case "object": {
        if (Array.isArray(value)) {
          const len = value.length;
          let a1 = Math.imul(0x811c9dc5 ^ len, 0x01000193) >>> 0;
          let a2 = Math.imul(0x050c5d1f ^ len, 0x85ebca6b) >>> 0;
          const itemScope: 0 | 1 | 2 | 3 = scope === 3 ? 3 : 0;
          for (let i = 0; i < len; i++) {
            const item = value[i];
            evalNode(item === undefined ? null : item, itemScope);
            a1 = Math.imul(a1 ^ r1, 0x01000193) >>> 0;
            a2 = Math.imul(a2 ^ (r2 + i), 0x85ebca6b) >>> 0;
          }
          r1 = a1;
          r2 = a2;
          return;
        }
        const rec = value as Record<string, unknown>;
        const isRoot = omitTimingPaths && value === root;
        let sum1 = 0;
        let sum2 = 0;
        let xor1 = 0;
        let xor2 = 0;
        let count = 0;
        for (const k in rec) {
          if (omitTimingPaths) {
            if (scope === 1 && (k === "readAt" || k === "elapsedMs")) continue;
            if (scope === 2 && k === "elapsedMs") continue;
            if (scope === 3 && k === "basis") continue;
          }
          const v = rec[k];
          if (v === undefined) continue;
          const nextScope: 0 | 1 | 2 | 3 = isRoot
            ? k === "document"
              ? 1
              : k === "walk"
                ? 2
                : k === "parameterCohorts"
                  ? 3
                  : 0
            : 0;
          evalNode(v, nextScope);
          const kp = hashStringPair(k);
          // Avalanche key + value lanes together before commutative accumulation.
          let p1 = Math.imul(kp[0] ^ r1, 0x85ebca6b) >>> 0;
          p1 = Math.imul(p1 ^ (p1 >>> 13) ^ r2, 0xc2b2ae35) >>> 0;
          let p2 = Math.imul(kp[1] ^ r2, 0xc2b2ae35) >>> 0;
          p2 = Math.imul(p2 ^ (p2 >>> 16) ^ r1, 0x85ebca6b) >>> 0;
          sum1 = (sum1 + p1) >>> 0;
          sum2 = (sum2 + p2) >>> 0;
          xor1 = (xor1 ^ p1) >>> 0;
          xor2 = (xor2 ^ p2) >>> 0;
          count++;
        }
        let o1 = Math.imul(0x6c62272e ^ count, 0x01000193) >>> 0;
        o1 = Math.imul(o1 ^ sum1, 0x85ebca6b) >>> 0;
        o1 = Math.imul(o1 ^ xor2, 0xc2b2ae35) >>> 0;
        let o2 = Math.imul(0x9e3779b9 ^ count, 0x85ebca6b) >>> 0;
        o2 = Math.imul(o2 ^ sum2, 0xc2b2ae35) >>> 0;
        o2 = Math.imul(o2 ^ xor1, 0x01000193) >>> 0;
        r1 = o1;
        r2 = o2;
        return;
      }
      default:
        r1 = 0x9e3779b1;
        r2 = 0x85ebca77;
    }
  };

  evalNode(root, 0);
  return `${r1.toString(16).padStart(8, "0")}${r2.toString(16).padStart(8, "0")}`;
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
  // The read's native write evidence (raze MAP R4) rides on the capture, frozen with it, so the write can send it back
  // unchanged. It stays outside the digest: it names the opening it was read in (open fence, revision), so two reads of
  // one unchanged model in different openings would otherwise get different identities.
  const evidence = (snapshot as { evidence?: unknown }).evidence;
  if (evidence !== undefined) canonical["evidence"] = cloneValue(evidence);
  // Non-enumerable digest so JSON serialization and strict response decoders see pure snapshot fields;
  // authoritative identity lives in the module-private `issuedDigests` ledger.
  Object.defineProperty(canonical, "digest", {
    value: digest,
    enumerable: false,
    writable: false,
    configurable: false,
  });

  const frozen = deepFreeze(canonical as unknown as Capture<T>);
  issuedDigests.set(frozen, digest);
  return frozen;
}
