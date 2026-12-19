/**
 * The worksheet (ducts LEDGER 2026-10-29): one row per run, a path from the fan port to one end,
 * each opening into its sections. A section is a stretch of constant flow between junctions:
 * consecutive legs carried by the same set of runs, which is where the runs' centerlines, drawn
 * side by side, keep the same count. Pure over a built Sheet; the picture and the table read the
 * same ids (`run.id`, `section.id`).
 */
import { whole } from "./encounters.ts";
import type { Leg, Calc, CalcPath, Side } from "./types.ts";

/** Velocity above which a leg is "over" (the one thing the picture paints); firm defaults. */
export interface CalcBreakdownLimits {
  maxFpm: Record<Side, number>;
}

export interface CalcBreakdownSection {
  /** `${side}:${first leg id}`: a section is named by where it starts, walking from the fan. */
  id: string;
  side: Side;
  /** Walk order, from the fan. */
  legIds: string[];
  runIds: string[];
  cfm: number | null;
  knownInWg: number;
  /** Legs with no loss yet; the section's known sum excludes them. */
  unpricedLegs: number;
  complete: boolean;
  telFt: number;
  maxFpm: number | null;
  overLegIds: string[];
}

export interface CalcBreakdownRun {
  id: string;
  side: Side;
  end: CalcPath["end"];
  legIds: string[];
  sectionIds: string[];
  /** The flow delivered at the end: the last leg's. */
  cfm: number | null;
  telFt: number;
  knownInWg: number;
  complete: boolean;
  /** The worst delivering run's known loss minus this one's: what this run's balancing must burn. Delivering runs only. */
  residualInWg: number | null;
  /** The worst known delivering run on its side. */
  critical: boolean;
  maxFpm: number | null;
  overLegIds: string[];
}

export interface CalcBreakdownSide {
  runs: CalcBreakdownRun[];
  sections: CalcBreakdownSection[];
  /** The worst complete delivering run's loss; null while no branch on the side is complete (F1). */
  worstKnownInWg: number | null;
  /**
   * The sections each walked element sits in, the critical run's first (ducts LEDGER 2026-10-29, C):
   * a 3D pick on an element selects its first section and opens it under the critical run. A tee
   * crossed by two runs on different port pairs sits in two sections. Keys are element ids.
   */
  elementSections: Record<string, string[]>;
}

export type CalcBreakdown = Record<Side, CalcBreakdownSide>;

/**
 * A run that delivers this fan's air to a design end: a terminal, another fan's port it feeds, or
 * another fan's stream it joins (build.ts `carrying`). MUAS-1's supply ends at RV-15's and RV-7's
 * inlets and FC-23's return, no terminal at all, so a terminal-only worst read "—" over three
 * priced runs (UI5, 2026-10-29). Open ends and siblings deliver nothing and never set the worst.
 */
export const delivers = (end: Pick<CalcPath["end"], "kind">) =>
  end.kind === "terminal" || end.kind === "roster-fan-port" || end.kind === "joins-other-fan";

const sum = (legs: readonly Leg[], pick: (l: Leg) => number | null) =>
  legs.reduce((a, l) => a + (pick(l) ?? 0), 0);
const maxOf = (legs: readonly Leg[]) => {
  const v = legs.flatMap((l) => (l.velocityFpm == null ? [] : [l.velocityFpm]));
  return v.length ? Math.max(...v) : null;
};

export function calcBreakdown(
  sheet: Omit<Calc, "claim"> & { claim: import("@pe/ducts-contract/fans/fans-inputs").FanClaim },
  limits: CalcBreakdownLimits,
): CalcBreakdown {
  const side = (s: Side): CalcBreakdownSide => {
    const paths = sheet.paths.filter((p) => p.side === s);
    const leg = (id: string) => {
      const l = sheet.legs[id];
      if (!l) throw new Error(`worksheet: path names leg ${id}, which the sheet does not carry`);
      return l;
    };
    const over = (legs: readonly Leg[]) =>
      legs
        .filter((l) => l.velocityFpm != null && l.velocityFpm > limits.maxFpm[s])
        .map((l) => l.id);
    const seen = new Map<string, number>();
    const ids = paths.map((p) => {
      const base = `${s}:${p.end.kind}:${p.end.elementId}:${p.end.connector ?? ""}`;
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      return n ? `${base}#${n}` : base;
    });
    const carriers = new Map<string, string[]>();
    paths.forEach((p, i) =>
      p.legIds.forEach((id) => carriers.set(id, [...(carriers.get(id) ?? []), ids[i]!])),
    );
    const key = (id: string) => carriers.get(id)!.join("|");

    const sections = new Map<string, CalcBreakdownSection>();
    const sectionIds = paths.map((p) => {
      const mine: string[] = [];
      let open: CalcBreakdownSection | undefined;
      for (const id of p.legIds) {
        if (!open || key(open.legIds[0]!) !== key(id)) {
          const sid = `${s}:${id}`;
          open = sections.get(sid) ?? {
            id: sid,
            side: s,
            legIds: [],
            runIds: carriers.get(id)!,
            cfm: null,
            knownInWg: 0,
            unpricedLegs: 0,
            complete: false,
            telFt: 0,
            maxFpm: null,
            overLegIds: [],
          };
          sections.set(sid, open);
          mine.push(sid);
        }
        if (!open.legIds.includes(id)) open.legIds.push(id);
      }
      return mine;
    });
    for (const sec of sections.values()) {
      const legs = sec.legIds.map(leg);
      // The flow the section delivers, as a run's: its first leg may be the main piece up to the
      // tap the section leaves by, which carries the main's flow (build.ts, a duct leg's flow).
      sec.cfm = legs.at(-1)?.flowCfm ?? null;
      sec.knownInWg = sum(legs, (l) => l.lossInWg);
      sec.unpricedLegs = legs.filter((l) => l.lossInWg == null).length;
      sec.complete = legs.every((l) => l.lossInWg != null && l.flowCfm != null);
      sec.telFt = sum(legs, (l) => l.equivalentFt);
      sec.maxFpm = maxOf(legs);
      sec.overLegIds = over(legs);
    }

    const delivering = paths.filter((p) => delivers(p.end));
    const complete = (p: CalcPath) => whole(p, sheet.legs);
    // Only a `complete` claim certifies a residual or a critical run (P-033(d)); `to-boundary` does not, and no per-path test stands beside it.
    const certified = sheet.claim.kind === "complete" && delivering.length > 0;
    // F1 (2026-11-10): the worst is over complete branches only; a partial sum is no known loss.
    const known = delivering.filter(complete);
    const worst = known.length ? Math.max(...known.map((p) => p.knownInWg)) : null;
    const runs = paths.map((p, i): CalcBreakdownRun => {
      const legs = p.legIds.map(leg);
      const carries = delivers(p.end);
      return {
        id: ids[i]!,
        side: s,
        end: p.end,
        legIds: p.legIds,
        sectionIds: sectionIds[i]!,
        cfm: legs.at(-1)?.flowCfm ?? null,
        telFt: sum(legs, (l) => l.equivalentFt),
        knownInWg: p.knownInWg,
        complete: complete(p),
        residualInWg: certified && carries && worst != null ? worst - p.knownInWg : null,
        critical: certified && carries && p.knownInWg === worst,
        maxFpm: maxOf(legs),
        overLegIds: over(legs),
      };
    });
    const elementSections: Record<string, string[]> = {};
    for (const run of [...runs].sort((a, b) => Number(b.critical) - Number(a.critical)))
      for (const sid of run.sectionIds)
        for (const id of sections.get(sid)!.legIds) {
          const at = (elementSections[leg(id).elementId] ??= []);
          if (!at.includes(sid)) at.push(sid);
        }
    return { runs, sections: [...sections.values()], worstKnownInWg: worst, elementSections };
  };
  return { supply: side("supply"), return: side("return") };
}
