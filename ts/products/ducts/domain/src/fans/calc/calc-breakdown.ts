import { whole } from "./encounters.ts";
import type { Leg, Calc, CalcPath, Side } from "./types.ts";

export interface CalcBreakdownLimits {
  maxFpm: Record<Side, number>;
}

export interface CalcBreakdownSection {
  id: string;
  side: Side;
  legIds: string[];
  runIds: string[];
  cfm: number | null;
  knownInWg: number;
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
  cfm: number | null;
  telFt: number;
  knownInWg: number;
  complete: boolean;
  residualInWg: number | null;
  critical: boolean;
  maxFpm: number | null;
  overLegIds: string[];
}

export interface CalcBreakdownSide {
  runs: CalcBreakdownRun[];
  sections: CalcBreakdownSection[];
  worstKnownInWg: number | null;
  elementSections: Record<string, string[]>;
}

export type CalcBreakdown = Record<Side, CalcBreakdownSide>;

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
    const certified = sheet.claim.kind === "complete" && delivering.length > 0;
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
