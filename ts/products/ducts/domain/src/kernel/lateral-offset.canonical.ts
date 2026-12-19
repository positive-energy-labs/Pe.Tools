/**
 * Test support: the maximum-lateral-offset answer for one duct model under the four canonical
 * conditions (default, firm 0.75, Work 2 over firm 0.75, Work cleared), as one JSON string. Node,
 * Chromium and a Revit readback each run this same code over their own copy of the model, so equal
 * strings mean equal answers. Element ids are named by role, never by Revit id, so a readback of a
 * model Revit numbered differently compares byte for byte.
 */
import {
  DUCTS_DEFAULT_CRITERIA,
  type DuctsCriteriaLayer,
  type DuctsFirm,
} from "@pe/ducts-contract/duct-inputs";
import { toCapture } from "../capture.ts";
import type { WorkLayer } from "../calc/inputs.ts";
import { buildCalc } from "../fans/calc/build.ts";
import { resolveInputs } from "../fans/calc/index.ts";
import { suggestRoster } from "../roster.ts";
import { stamped } from "../test-inputs.ts";
import type { DuctSnapshot } from "../types.ts";
import { REVIT_FLOW_SLOT } from "./terminal-flow.ts";

/** Which element plays which part: the fan coil and the two supply ducts whose ends face. */
export interface LateralRoles {
  fan: number;
  upstream: number;
  downstream: number;
}

const firmAt = (maxLateralOffsetIn?: number): DuctsFirm => ({
  version: "canonical",
  criteria: {
    ...structuredClone(DUCTS_DEFAULT_CRITERIA),
    ...(maxLateralOffsetIn != null ? { maxLateralOffsetIn } : {}),
  },
  served: { maxLateralOffsetIn: maxLateralOffsetIn != null ? "firm" : "default" },
});
const workAt = (criteria?: DuctsCriteriaLayer): WorkLayer | null =>
  criteria ? stamped(criteria) : null;

const LATERAL_CONDITIONS = [
  ["default", firmAt(), null],
  ["firm", firmAt(0.75), null],
  ["work", firmAt(0.75), workAt({ maxLateralOffsetIn: 2 })],
  ["cleared", firmAt(0.75), workAt({})],
] as const;

export function lateralOffsetAnswers(snapshot: DuctSnapshot, roles: LateralRoles): string {
  const capture = toCapture(snapshot);
  const role = (text: string) =>
    text
      .replaceAll(`${roles.upstream}:`, "upstream:")
      .replaceAll(`${roles.downstream}:`, "downstream:")
      .replaceAll(`${roles.fan}:`, "fan:");
  const { fans, suggestions } = suggestRoster(capture);
  return JSON.stringify(
    LATERAL_CONDITIONS.map(([name, firm, work]) => {
      const inputs = resolveInputs({
        snapshot: capture,
        firm,
        work,
        terminalFlow: { slot: REVIT_FLOW_SLOT, ref: "canonical" },
      });
      const calc = buildCalc({
        snapshot: capture,
        grids: {},
        inputs,
        roster: [...fans, ...suggestions],
        fan: { unitId: roles.fan, portIndex: 0 },
      });
      const { value, source, author, units } = inputs.criteria.maxLateralOffsetIn;
      return {
        name,
        criterion: { value, source, author, units },
        claim: calc.claim.kind,
        requiredEspInWg: calc.totals.requiredEspInWg,
        blockers: calc.blockers.map((b) => role(`${b.id} ${b.detail}`)).sort(),
        notes: calc.notes
          .filter((n) => n.kind === "auto-join")
          .map((n) => role(n.text))
          .sort(),
      };
    }),
  );
}
