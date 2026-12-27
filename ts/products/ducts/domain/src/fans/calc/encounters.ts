import type { CoverageGap, Encounter, FanClaim } from "@pe/ducts-contract/fans/fans-inputs";
import { subjectKey } from "@pe/ducts-contract/finding-key.neutral";
import type { SourcedValue } from "@pe/host-contracts/agent/work-value";
import {
  coverageGaps,
  wholeCoverage,
  type Coverage,
  type WholeCoverage,
} from "../../calc/coverage.ts";
import type { FanPortRef, Leg, CalcPath, Side } from "./types.ts";

const COMPLETE = Symbol("complete claim");
export type CompleteClaim = Extract<FanClaim, { kind: "complete" }> & { readonly [COMPLETE]: true };
export type DomainClaim = CompleteClaim | Exclude<FanClaim, { kind: "complete" }>;
export const isCompleteClaim = (c: unknown): c is CompleteClaim =>
  typeof c === "object" && c !== null && COMPLETE in c && c[COMPLETE] === true;

type Reached = NonNullable<CalcPath["end"]["reached"]> | "unknown";
interface Policy {
  verdict: Encounter["verdict"];
  static: "none" | "host-calc";
  backflow: boolean;
}

export const ENCOUNTERS: Readonly<Record<`${Side}>${Reached}`, Policy>> = {
  "supply>inlet": { verdict: "accepted", static: "none", backflow: false },
  "supply>discharge": { verdict: "unruled", static: "host-calc", backflow: true },
  "return>inlet": { verdict: "accepted", static: "none", backflow: false },
  "return>discharge": { verdict: "accepted", static: "none", backflow: false },
  "supply>unknown": { verdict: "unruled", static: "none", backflow: false },
  "return>unknown": { verdict: "unruled", static: "none", backflow: false },
};

import { ENCOUNTER_KEY, type EncounterRuling } from "../../encounter-ruling.ts";
export { ENCOUNTER_KEY, type EncounterRuling } from "../../encounter-ruling.ts";
export const backflowId = (e: Pick<Encounter, "uniqueId" | "connector">) =>
  subjectKey("backflow", e, e.connector);

export interface Met {
  encounter: Encounter;
  policy: Policy;
  path: number;
}

export function encountersOf(
  fan: FanPortRef,
  paths: readonly CalcPath[],
  legs: Readonly<Record<string, Leg>>,
  elements: ReadonlyMap<number, { readonly uniqueId: string }>,
  rulings: readonly EncounterRuling[] = [],
): Met[] {
  return paths.flatMap((p, path): Met[] => {
    const host = p.end.fan;
    if (!host || host.unitId === fan.unitId) return [];
    const last = legs[p.legIds.at(-1) ?? ""];
    const elementId = last?.elementId ?? p.end.elementId;
    const element = elements.get(elementId);
    if (!element) throw Error(`The tie-in at element ${elementId} is not in this read`);
    const at = {
      elementId,
      uniqueId: element.uniqueId,
      connector: last?.outConnector ?? p.end.connector ?? 0,
    };
    const policy = ENCOUNTERS[`${p.side}>${p.end.reached ?? "unknown"}`];
    const ruled = rulings.find(
      (r) => r.at.uniqueId === at.uniqueId && r.at.connector === at.connector,
    );
    return [
      {
        path,
        policy,
        encounter: {
          fan: { unitId: fan.unitId, portIndex: fan.portIndex },
          host: { unitId: host.unitId, portIndex: host.portIndex },
          ...(p.end.tiedFans && p.end.tiedFans.length > 1
            ? {
                tiedHosts: p.end.tiedFans.map((f) => ({
                  unitId: f.unitId,
                  portIndex: f.portIndex,
                })),
              }
            : {}),
          ...at,
          side: p.side,
          verdict: ruled?.verdict ?? policy.verdict,
          static: { kind: "none" },
        },
      },
    ];
  });
}

export interface HostCalc {
  claim: FanClaim;
  esp?: { rated: SourcedValue<number> };
  network: string;
  paths: readonly CalcPath[];
  legs: Readonly<Record<string, Leg>>;
}

export function hostStatic(
  host: HostCalc | "absent" | "cycle",
  e: Encounter,
  network: string,
):
  | { inWg: number; basis: string; source: string }
  | CoverageGap
  | { kind: "backflow"; detail: string } {
  const gap = (kind: CoverageGap["kind"], why: string): CoverageGap => ({
    kind,
    elementId: e.elementId,
    ref: `host ${e.host.unitId}:${e.host.portIndex} ${why}`,
  });
  if (host === "cycle") return gap("cycle", "depends on this fan's own calc");
  if (host === "absent") return gap("host-calc", "has no calc");
  if (host.network !== network) return gap("host-calc", "calc is at a stale basis");
  if (host.claim.kind === "incomplete" && host.claim.coverage.some((g) => g.kind === "cycle"))
    return gap("cycle", "calc waits on this fan's own calc");
  if (host.claim.kind !== "complete") return gap("host-calc", `calc is ${host.claim.kind}`);
  const rated = host.esp?.rated;
  if (rated?.status === "invalid") return gap("host-calc", "rated ESP is invalid");
  const rating = rated?.status === "valid" ? rated.value : null;
  if (rating != null && (!Number.isFinite(rating) || rating < 0))
    return gap("host-calc", "rated ESP is invalid");
  if (rating != null && rating < host.claim.requiredEspInWg)
    return {
      kind: "backflow",
      detail: `host rated ESP ${rating} is below required ESP ${host.claim.requiredEspInWg}: backflow/deadhead`,
    };
  for (const p of host.paths) {
    if (p.side !== "supply") continue;
    const k = p.legIds.findIndex((id) => host.legs[id]?.elementId === e.elementId);
    if (k < 0) continue;
    const losses = p.legIds.slice(0, k).flatMap((id) => host.legs[id]?.lossInWg ?? []);
    if (losses.length < k) break;
    return {
      inWg: (rating ?? host.claim.requiredEspInWg) - losses.reduce((a, v) => a + v, 0),
      basis: host.claim.basis,
      source:
        rating == null
          ? "host required ESP minus loss to tie-in; assumes the host is balanced"
          : "host rated ESP minus loss to tie-in",
    };
  }
  return gap("host-calc", "calc does not reach the tie-in");
}

const priced = (l: Leg | undefined) => l?.lossInWg != null && l.flowCfm != null;
export const whole = (p: CalcPath, legs: Readonly<Record<string, Leg>>) =>
  p.blockerIds.length === 0 && p.legIds.every((id) => priced(legs[id]));

export function pricesBeyond(
  m: Met,
  paths: readonly CalcPath[],
  legs: Readonly<Record<string, Leg>>,
): boolean {
  const branch = paths[m.path];
  if (!branch) return false;
  const prefix = branch.legIds.slice(0, -1);
  return paths.some(
    (p) =>
      p.side === branch.side &&
      p.end.kind === "terminal" &&
      p.legIds.length > branch.legIds.length &&
      whole(p, legs) &&
      prefix.every((id, i) => p.legIds[i] === id) &&
      legs[p.legIds[prefix.length] ?? ""]?.elementId === m.encounter.elementId,
  );
}

export interface ClaimFacts {
  basis: string;
  paths: readonly CalcPath[];
  legs: Readonly<Record<string, Leg>>;
  blockingIds: readonly string[];
  coverage: Coverage;
  gaps: readonly CoverageGap[];
  met: readonly Met[];
  allowanceInWg: Record<Side, number>;
}
const SIDES: readonly Side[] = ["supply", "return"];

const complete = (_read: WholeCoverage, basis: string, requiredEspInWg: number): CompleteClaim => {
  const claim: CompleteClaim = {
    [COMPLETE]: true,
    kind: "complete",
    basis,
    requiredEspInWg,
    coverage: [],
    blockingIds: [],
  };
  return Object.defineProperty(claim, COMPLETE, { enumerable: false });
};

export function claimOf(f: ClaimFacts): DomainClaim {
  const coverage = [...coverageGaps(f.coverage), ...f.gaps];
  const blocking = new Set(f.blockingIds);
  const tieIn = new Map<number, number>();
  for (const m of f.met) {
    const e = m.encounter;
    if (e.verdict === "refused" || (m.policy.backflow && e.verdict === "unruled"))
      blocking.add(m.policy.backflow ? backflowId(e) : ENCOUNTER_KEY(e));
    if (e.static.kind === "host-calc")
      tieIn.set(m.path, pricesBeyond(m, f.paths, f.legs) ? 0 : e.static.inWg);
    else if (
      m.policy.static === "host-calc" &&
      e.verdict === "accepted" &&
      !coverage.some(
        (g) => g.elementId === e.elementId && (g.kind === "host-calc" || g.kind === "cycle"),
      )
    )
      coverage.push({ kind: "host-calc", elementId: e.elementId, ref: "tie-in static unresolved" });
  }
  f.paths.forEach((p) => {
    if (p.blockerIds.length) p.blockerIds.forEach((id) => blocking.add(id));
    else if (!whole(p, f.legs))
      for (const id of p.legIds)
        if (!priced(f.legs[id]))
          coverage.push({
            kind: "pricing",
            elementId: f.legs[id]?.elementId ?? null,
            ref: `leg ${id}`,
          });
  });
  const worst = (side: Side) => {
    const first = f.paths.findIndex((p) => p.side === side);
    return Math.max(
      ...f.paths.flatMap((p, i) =>
        p.side === side && (i === first || tieIn.has(i)) ? [p.knownInWg + (tieIn.get(i) ?? 0)] : [],
      ),
    );
  };
  for (const side of SIDES)
    if (!f.paths.some((p) => p.side === side))
      coverage.push({ kind: "pricing", elementId: null, ref: `no ${side} path` });
  const total = SIDES.reduce((a, side) => a + Math.max(0, worst(side)) + f.allowanceInWg[side], 0);
  const knownInWg = +(Number.isFinite(total) ? total : 0).toFixed(6);
  const unique = coverage.filter(
    (g, i) => coverage.findIndex((x) => x.kind === g.kind && x.ref === g.ref) === i,
  );
  const unruled = f.met.filter((m) => m.encounter.verdict === "unruled").map((m) => m.encounter);
  const boundaryIds = new Set(unruled.map(backflowId));
  const read = wholeCoverage(f.coverage);
  if (!read || unique.length || [...blocking].some((id) => !boundaryIds.has(id)))
    return {
      kind: "incomplete",
      basis: f.basis,
      knownInWg,
      coverage: unique,
      blockingIds: [...blocking],
    };
  const [boundary, ...more] = unruled;
  if (boundary)
    return {
      kind: "to-boundary",
      basis: f.basis,
      knownInWg,
      boundaries: [boundary, ...more],
      coverage: [],
      blockingIds: [...blocking],
    };
  if (!Number.isFinite(total) || total < 0)
    return {
      kind: "incomplete",
      basis: f.basis,
      knownInWg,
      coverage: [
        { kind: "pricing", elementId: null, ref: "required ESP is not a finite pressure" },
      ],
      blockingIds: [],
    };
  return complete(read, f.basis, knownInWg);
}
