import { systemsOf, systemScope } from "../system-scope.ts";
import { unitFlowsIn } from "../survey.ts";
import type { survey } from "../survey.ts";
import type { DuctsDesign } from "@pe/ducts-contract/duct-systems/ducts";
import { holding, triage, type TriageInput } from "./inbox-rows.ts";

export interface SystemNote {
  fix: number;
  set: number;
}

export function systemNotes(
  surveyed: ReturnType<typeof survey>,
  doc: DuctsDesign | null,
  heal: TriageInput["heal"],
): Map<string, SystemNote> {
  return new Map(
    systemsOf(surveyed.snapshot).map((system) => {
      const scope = systemScope(surveyed.snapshot, system.name);
      const { fix, set } = triage({
        snapshot: surveyed.snapshot,
        scope,
        findings: surveyed.findings,
        flows: surveyed.flows,
        equipmentFlows: unitFlowsIn(surveyed, scope.groups),
        roles: surveyed.roles,
        doc,
        heal,
      });
      return [system.name, { fix: holding(fix), set: set.length }];
    }),
  );
}
