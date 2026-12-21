import { useContext } from "react";
import { DuctsOwner } from "../pane-context.tsx";
import { stableFanKey } from "../../calc/model.ts";
import { fansLink } from "@pe/ducts-contract/fans/link";
import { LeaderDiagram } from "../leader-diagram";
import { observedElements, useNativeObservation } from "@pe/web-kernel/revit/observation";
import { hint, revit } from "./words.tsx";
import { reaches, runsOf, worstRun, type RunScope } from "@pe/ducts-domain/calc-runs";

import type { Priced } from "./priced.ts";
import { fmtFt } from "./bar.tsx";

export interface FanFact {
  key: string;
  unit: number;
  role: string;
  esp: number;
  complete: boolean;
  claim: string;
  blockers: number;
  cfm: number | null;
  tel: number | null;
  says: string;
  end: string;
}

export function fanFacts(priced: Priced | null, scope: RunScope | null): FanFact[] {
  if (!priced || !scope) return [];
  const runs = runsOf(priced.calcs);
  return priced.calcs.flatMap((calc) => {
    const unit = calc.fan.unitId;
    if (!runs.some((r) => r.unit === unit && r.port === calc.fan.portIndex && reaches(r, scope)))
      return [];
    const run = worstRun(priced.calcs, scope.terminals, calc.fan);
    const blockers = calc.blockers.length;
    const held = blockers ? ` · ${blockers} blocker${blockers === 1 ? "" : "s"}` : "";
    const complete = calc.claim.kind === "complete";
    const esp = calc.claim.kind === "complete" ? calc.claim.requiredEspInWg : calc.claim.knownInWg;
    const tel = run?.tel ?? null;
    const shared = calc.encounters.length ? " · meets another fan" : "";
    return {
      key: `${unit}:${calc.fan.portIndex}`,
      unit,
      end: shared.slice(3),
      esp,
      complete,
      claim: calc.claim.kind,
      cfm: calc.fan.flowCfm,
      tel,
      blockers,
      role: complete ? "fan" : `fan · ${calc.claim.kind}${held}`,
      says: `${calc.fan.flowCfm ?? "no"} cfm · TEL ${fmtFt(tel)} ft · ${complete ? "ESP" : "known"} ${esp.toFixed(3)} in-wg${shared}`,
    };
  });
}

export function FanFacts({
  facts,
  nameOf,
}: {
  facts: readonly FanFact[];
  nameOf: (id: number) => string;
}) {
  const observation = useNativeObservation();
  const owner = useContext(DuctsOwner);
  const search = owner?.search ?? {};
  const roster = owner?.fanRoster ?? [];
  if (!facts.length) return null;
  const scale = Math.max(...facts.map((fact) => fact.esp), 0);
  return (
    <div data-e-fans="">
      {facts.map((fact) => {
        const share = scale > 0 ? fact.esp / scale : 0;
        return (
          <LeaderDiagram
            key={fact.key}
            label={nameOf(fact.unit)}
            items={[
              {
                key: String(fact.unit),
                at: [share / 2],
                size: share,
                label: (
                  <span {...revit(observedElements(observation, [fact.unit]))} {...hint(fact.says)}>
                    <a
                      href={fansLink(
                        roster.filter((row) => row.unitId === fact.unit).map(stableFanKey),
                        search,
                      )}
                    >
                      {nameOf(fact.unit)}
                    </a>{" "}
                    <span className="text-ink-2">
                      {fact.role} {fact.end}
                    </span>
                  </span>
                ),
                value: (
                  <>
                    {fact.cfm ?? "\u2014"} cfm &middot; {fmtFt(fact.tel)} ft &middot;{" "}
                    {fact.complete ? "" : "known "}
                    {fact.esp.toFixed(3)} in-wg
                  </>
                ),
              },
            ]}
          />
        );
      })}
    </div>
  );
}
