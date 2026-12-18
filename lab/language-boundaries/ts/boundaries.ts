/**
 * The three competing boundaries over the SAME workload, isomorphic (Node or browser). Each takes already-loaded
 * inputs (the FC-4 capture as parsed JSON, the plenum as bytes) and, for Boundaries 2 and 3, an `rpc` that crosses to
 * the C# engine (a PESR child in Node, a relay fetch in the browser). Every crossing is counted and sized.
 *   B1 thin C# extractor + TS domain: zero crossings at run time; TS classifies, walks, prices, diffs, and queries space.
 *   B2 C# domain core + thin TS shell: one batched crossing; C# DuctHealth classifies, C# kernel walks/prices, C# Pe.Space queries.
 *   B3 hybrid: C# measures raw near physics and queries Pe.Space; TS owns the rules, walk, pricing, diff; C# guards the native apply.
 */
import { RULES, withGap, type Rules } from "./rules.ts";
import { compare, elementsOf, rawNearOf, run, rawPair, type RawNear, type Result } from "./kernel.ts";
import { buildBvh, decodePlenum, queryAll } from "./space.ts";

export const FAN = { unitId: 6034271, portIndex: 1 };
export const THRESHOLDS = [3, 4] as const;

export interface Crossing { op: string; requestBytes: number; responseBytes: number; chunkBytes: number; serializeMs: number; parseMs: number; wallMs: number; engineMs: number }
export type Rpc = (request: object, chunk?: { sha: string; bytes: Uint8Array }) => Promise<{ body: any; crossing: Crossing }>;

export interface Outcome {
  boundary: "B1" | "B2" | "B3";
  ducts: { results: Result[]; diff: ReturnType<typeof compare>; guard: any; rawCheck?: any; health?: any };
  space: { triangles: number; queries: number; hits: number; examined: number; digest: string; buildMs: number; queryMs: number; cached?: boolean };
  crossings: Crossing[];
  wallMs: number;
}

/** B1: everything after extraction is TS. The native apply guard is not reachable offline: it lives in Revit-only C#. */
export async function runB1(snapshot: any, plenumBytes: Uint8Array, rules: Rules = RULES): Promise<Outcome> {
  const t0 = performance.now();
  const byId = elementsOf(snapshot);
  const near = rawNearOf(snapshot.issues);
  const results = THRESHOLDS.map((g) => run(byId, near, FAN.unitId, FAN.portIndex, withGap(g, rules)));
  const rawCheck = rawPair(byId, "6034271:3", "6404729:4");
  const p = decodePlenum(plenumBytes);
  const b0 = performance.now();
  const bvh = buildBvh(p.tris);
  const buildMs = performance.now() - b0;
  const q = await queryAll(p, bvh);
  return {
    boundary: "B1",
    ducts: { results, diff: compare(results[0]!, results[1]!), rawCheck,
      guard: "unavailable offline: the native apply guard (DuctHealer.Join) lives in Pe.Revit.Global and needs a Revit Document" },
    space: { triangles: p.triCount, queries: p.queryCount, hits: q.hits, examined: q.examined, digest: q.digest, buildMs, queryMs: q.queryMs },
    crossings: [], wallMs: performance.now() - t0,
  };
}

/** B2: TS hands C# the capture and the mesh in one batched frame and renders what comes back. */
export async function runB2(snapshot: any, plenum: { sha: string; bytes: Uint8Array } | null, rpc: Rpc, cacheKey: string | null = "sa7"): Promise<Outcome> {
  const t0 = performance.now();
  const { body, crossing } = await rpc({
    op: "batch",
    requests: [
      { op: "ducts", snapshot, thresholds: THRESHOLDS, unitId: FAN.unitId, portIndex: FAN.portIndex },
      plenum ? { op: "space", chunk: plenum.sha, ...(cacheKey ? { cacheKey } : {}) } : { op: "space", cacheKey },
    ],
  }, plenum ?? undefined);
  const [ducts, space] = body.body as any[];
  return {
    boundary: "B2",
    ducts: { results: ducts.body.results, diff: ducts.body.diff, guard: ducts.body.guard, health: ducts.body.health },
    space: { ...pickSpace(space.body) },
    crossings: [crossing], wallMs: performance.now() - t0,
  };
}

/** B3: C# measures (near physics + Pe.Space) once; TS applies the forkable rules; C# guards the apply with the TS rule. */
export async function runB3(snapshot: any, plenum: { sha: string; bytes: Uint8Array } | null, rpc: Rpc, rules: Rules = RULES, cacheKey: string | null = "sa7"): Promise<Outcome> {
  const t0 = performance.now();
  const snapshotKey = "fc4";
  const first = await rpc({
    op: "batch",
    requests: [
      { op: "measure", snapshot, snapshotKey },
      plenum ? { op: "space", chunk: plenum.sha, ...(cacheKey ? { cacheKey } : {}) } : { op: "space", cacheKey },
    ],
  }, plenum ?? undefined);
  const [measured, space] = first.body.body as any[];
  const near = new Map<string, RawNear[]>((measured.body as any[]).map((m) => [m.key, m.ports]));
  const byId = elementsOf(snapshot);
  const results = THRESHOLDS.map((g) => run(byId, near, FAN.unitId, FAN.portIndex, withGap(g, rules)));
  const pairs = results.flatMap((r) => r.sides.flatMap((s) => [...s.autoJoins, ...s.proposals].map((j) => ({ from: j.from, to: j.to, healLimitIn: r.autoJoinGapIn }))));
  const second = await rpc({ op: "guard", snapshotKey, pairs });
  return {
    boundary: "B3",
    ducts: { results, diff: compare(results[0]!, results[1]!), guard: second.body.body },
    space: pickSpace(space.body),
    crossings: [first.crossing, second.crossing], wallMs: performance.now() - t0,
  };
}

const pickSpace = (s: any) => ({ triangles: s.triangles, queries: s.queries, hits: s.hits, examined: s.examined, digest: s.digest, buildMs: s.buildMs, queryMs: s.queryMs, cached: s.cached });

/** Deep equality with a relative float tolerance: the cross-language proof that two boundaries computed the same thing. */
export function sameNumbers(a: unknown, b: unknown, path = "$", tol = 1e-12): string[] {
  if (typeof a === "number" && typeof b === "number")
    return Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b)) ? [] : [`${path}: ${a} != ${b}`];
  if (Array.isArray(a) && Array.isArray(b))
    return a.length !== b.length ? [`${path}: length ${a.length} != ${b.length}`] : a.flatMap((x, i) => sameNumbers(x, b[i], `${path}[${i}]`, tol));
  if (a && b && typeof a === "object" && typeof b === "object") {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
    return keys.flatMap((k) => sameNumbers((a as any)[k], (b as any)[k], `${path}.${k}`, tol));
  }
  return a === b || (a == null && b == null) ? [] : [`${path}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`];
}
