import {
  ductsPricingData,
  type DuctsPricingData,
} from "@pe/ducts-contract/duct-systems/ducts-read";
import { serveSetting, type SettingTierRead } from "@pe/host-contracts/agent/tiered-setting";
import { stagedValues, type DuctsDesign } from "@pe/ducts-contract/system-work";
import type { Calc } from "@pe/ducts-contract/fans/fan-calc";
import { fanSubjectCells } from "@pe/ducts-contract/work-cells.neutral";
import { DEFAULT_DESIGN_FRICTION_RATE } from "./equivalent-length.ts";
import { healPlan } from "../heal.ts";
import { inferJoints } from "../proximity.ts";
import { withStoredRulings } from "../rulings.ts";
import { survey, type Survey } from "../survey.ts";
import { systemList } from "./system-list.ts";
import { systemNotes } from "./system-list-search.ts";
import { toCapture } from "../capture.ts";
import type { DuctSnapshot } from "../types.ts";
import { workElementId } from "../work-subject.ts";
import { z } from "zod";

const REFUSES_OUTSIDE = {
  terminalDrops: true,
  componentDrops: true,
  flows: false,
  equipmentFlows: false,
  ratedEsp: false,
  roles: false,
} satisfies Record<(typeof fanSubjectCells)[number], boolean>;

interface PricingValue {
  calcs: readonly Calc[];
  survey: Pick<Survey, "snapshot" | "flows" | "equipmentFlows" | "roles" | "findings"> & {
    effective: ReturnType<typeof stagedValues> & {
      designFriction: number;
      parameters: DuctsPricingData["survey"]["effective"]["parameters"];
    };
  };
  analysis: {
    heal: ReturnType<typeof healPlan>;
    notes: ReturnType<typeof systemNotes>;
    systems: ReturnType<typeof systemList>;
    inference: ReturnType<typeof inferJoints>;
  };
}

export function pricingValue(
  rawSnapshot: DuctSnapshot,
  calcs: readonly Calc[],
  design: DuctsDesign,
  settings: readonly SettingTierRead[] = [],
): PricingValue {
  const snapshot = toCapture(rawSnapshot);
  const stored = withStoredRulings(design, snapshot.store, snapshot) ?? design;
  const surveyed = survey(snapshot, design);
  const heal = healPlan(snapshot, design);
  const edit = stagedValues(stored, stored);
  for (const cell of fanSubjectCells)
    if (REFUSES_OUTSIDE[cell])
      for (const key of Object.keys(edit[cell])) workElementId(snapshot, key);
  return {
    calcs,
    survey: {
      snapshot: surveyed.snapshot,
      flows: surveyed.flows,
      equipmentFlows: surveyed.equipmentFlows,
      roles: surveyed.roles,
      findings: surveyed.findings,
      effective: {
        ...edit,
        designFriction:
          serveSetting(
            settings,
            ["project", "firm"],
            ["designFriction"],
            z.number().positive(),
            DEFAULT_DESIGN_FRICTION_RATE,
          ).value ?? DEFAULT_DESIGN_FRICTION_RATE,
        parameters: Object.fromEntries(
          Object.entries(snapshot.slots).filter(([, value]) => value != null),
        ),
      },
    },
    analysis: {
      heal,
      notes: systemNotes(surveyed, design, heal),
      systems: systemList(surveyed.snapshot, calcs),
      inference: inferJoints(snapshot, 1, stored),
    },
  };
}

const jsonLeaf = z.json();
function wire(value: unknown): z.infer<ReturnType<typeof z.json>> {
  if (value instanceof Map)
    return Object.fromEntries([...value].map(([key, item]) => [String(key), wire(item)]));
  if (value instanceof Set) return [...value].map(wire);
  if (Array.isArray(value)) return value.map(wire);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, wire(item)]),
    );
  return jsonLeaf.parse(value);
}
export const pricingWire = (
  value: PricingValue,
): Pick<DuctsPricingData, "calcs" | "survey" | "analysis"> =>
  ductsPricingData.pick({ calcs: true, survey: true, analysis: true }).parse(wire(value));
