import { z } from "zod";
import { CALC_READ, CALC_DETAIL_READ, CALC_BREAKDOWN_READ } from "./fan-calc.ts";
import { uniqueIdSchema } from "@pe/host-contracts/agent/subject-ref";
import { documentKeySchema } from "@pe/host-contracts/agent/target";
import { DUCT_UNIT_KINDS, FAN_BLOCKER_KINDS } from "../vocabulary.neutral.ts";
import {
  fanClaimSchema,
  fanCloserSchema,
  legEvidenceSchema,
  fanParameterCohortSchema,
  fanEspValuesSchema,
} from "./fans-inputs.ts";
export * from "../duct-inputs.ts";
import {
  DUCTS_CRITERIA_CELLS,
  elementAddress,
  ductsInputsSchema,
  ductFirmLineSchema,
  calcNoteSchema,
} from "../duct-inputs.ts";
import { elementId, fittingPricingSchema } from "./fitting-pricing.ts";
export {
  fittingPricingSchema,
  proposedPathSchema,
  type FittingPricing,
} from "./fitting-pricing.ts";

const portIndex = z.number().int().nonnegative();
const detail = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("legs"), pathId: z.string().min(1) }),
  z.strictObject({ kind: z.literal("elements") }),
  z.strictObject({ kind: z.literal("inputs") }),
  z.strictObject({ kind: z.literal("worksheet") }),
]);
const common = {
  target: documentKeySchema,
  basis: z.string().min(1).optional(),
  detail: detail.optional(),
};
export const ductsCalcRequestSchema = z.discriminatedUnion("mode", [
  z.strictObject({ ...common, mode: z.literal("fan"), unitId: elementId, portIndex }),
  z.strictObject({
    ...common,
    mode: z.literal("chain"),
    start: z.strictObject({ elementId, connector: portIndex.optional() }),
    end: z.strictObject({ elementId }),
    direction: z.enum(["supply", "return"]),
  }),
]);
export type DuctsCalcRequest = z.infer<typeof ductsCalcRequestSchema>;
export const ductsRosterRequestSchema = z.strictObject({
  target: documentKeySchema,
  mark: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Equipment mark, e.g. MA-1. Returns only the ports whose mark matches (case-insensitive). Omit for the whole roster.",
    ),
});

export const GUIDE_CALC_READS = {
  calc: CALC_READ,
  detail: CALC_DETAIL_READ,
  breakdown: CALC_BREAKDOWN_READ,
} as const;

const CELL_TARGETS = `Each edit is {"target": {"at": "cell", "product", "cell", "subject"}, "value"}; {"target", "clear": true} takes it back. Criteria cells take no subject.

| To set | product | cell | subject | value |
| --- | --- | --- | --- | --- |
| Terminal airflow, cfm | fans | flows | the terminal's subject | 150 |
| Terminal drop | fans | terminalDrops | the terminal's subject | {"inWg": 0.05} |
| Part or fitting drop | fans | componentDrops | the part's subject | {"inWg": 0.1} |
| Unit airflow, cfm | fans | equipmentFlows | the unit's subject | 1200 |
| Unit rated ESP | fans | ratedEsp | the unit's subject | {"inWg": 0.5} |
| Fan or passive unit | fans | roles | the unit's subject | {"role": "fan"} |
| Join two ends, or refuse to | duct-systems | assumptions | join:<uniqueId>:<connector>\\|<uniqueId>:<connector>, lower uniqueId first | {"kind": "verdict", "verdict": "connect"} or "ignore" |
| Cap an open end | duct-systems | assumptions | open-end:<uniqueId>:<connector> | {"kind": "verdict", "verdict": "capped"} |
| Drop of one proposed path | duct-systems | assumptions | component-drop:<fitting key> | {"kind": "component-drop", "inWg": 0.1} |
| What a unit family is | duct-systems | kinds | ["<family>","<type>"] | {"kind": "fan-coil"} |
| Table a loss rule reads | duct-systems | rules | the rule key | {"table": "<table id>"} |
| Rule for a family no rule matches | duct-systems | ruleAssignments | the family name | {"rule": "<rule key>"} |
| Project criterion | duct-systems | ${Object.keys(DUCTS_CRITERIA_CELLS).join(", ")} | none | a number; splitPolicy is "even" or "proportional" |`;

export const FAN_CALC_GUIDE = {
  summary:
    "Read one fan's pressure-drop calc. Each number is a sum along a path; an incomplete known subtotal is never required ESP.",
  walk: [
    "Read route:reads.value (read fans.roster) with {target: <document key>, mark}: it returns only the ports whose mark matches, case-insensitive. Use the row's unitId and portIndex; marks are not unique, so several rows can return, and no row means no fan port carries that mark. Omit mark only when the whole roster is wanted. A family or type name (Fantech MUAS 10, Greenheck ESD-403) identifies a product, not the unit the person named; match the mark. Suggestions remain unconfirmed until the engineer rules.",
    'For a pressure-drop or ESP question about one identified fan, show its worksheet beside the conversation unless the user wants an answer only. Use pe_do with key "route:fans.open", documentKey equal to the roster target and input {fan: {kind: "ids", ids: [code], active: code}}. Build code as "UniqueId:<uniqueId>#port:<portIndex>" from that roster row. Open once, then continue the calculation even if the view is unavailable.',
    `Read route:reads.value (read ${GUIDE_CALC_READS.detail}) with {target, mode: 'fan', unitId, portIndex}. For a named start and end, use mode 'chain', start {elementId, connector?}, end {elementId}, and asserted direction 'supply' or 'return'. A chain makes no fan ESP claim.`,
    "Read the sheet's blockers back to the person with their element and connector, effect on the total, and closer. Report known subtotal, completeness, and required ESP exactly as returned. Never call an incomplete path critical.",
    "The calc read takes no edits and writes nothing. Stage a value on the cell that owns it, then read the calc again.",
    CELL_TARGETS,
    "Every blocker, path end, leg and inputs row carries label, elementId and subject. Cite an element to the person as its label and #elementId, for example 40 · #1403787, and edit it with its subject.",
    "A heal proposal is accepted or rejected as the join ruling above, never a Revit heal. An open end ruled capped is neither an end nor a blocker. The path drop row is only for a path through a proposed tee, tap or transition. Assumed ESP uses the continued walk; flow and pricing gaps still withhold it. The inputs detail returns every resolved value with its source (run, Work, model, firm, default, none), units, version and missing/invalid status, and its fittings census names each fitting's key, rule, table and candidates. A 'sibling-fan' end is another fan sharing the trunk, priced to the junction and carrying none of this fan's flow.",
    'Stage a terminal airflow with pe_do key route:fans.edit, documentKey, expectedRevision (the revision pe_read route:fans returns) and input {"edits": [{"target": {"at": "cell", "product": "fans", "cell": "flows", "subject": "UniqueId:<uniqueId>"}, "value": <cfm>}]}. When the person gives an element number, pe_read key op:revit.resolve.references with documentKey and input {"referenceText": "<element number>", "handleKinds": ["Element"], "compact": true}; the uniqueId is candidates[0].handle.uniqueId.',
    "Use the returned next handles with the same target, mode, and basis to read a path's legs, walked elements, or inputs and provenance. A stale response means read a new overview; never reuse a handle against a different basis.",
    `Read ${GUIDE_CALC_READS.calc} with {target, fan: ["UniqueId:<uniqueId>#port:<portIndex>"]} for the fan editor projection and ${GUIDE_CALC_READS.breakdown} for runs and sections. Required ESP is a result, never staged.`,
    "Read inputs detail for the full closer notes and candidates. Propose a sourced default or a basis-bound previewed heal for a blocker, with its effect on the total. Use only an available typed preview/write contract and the returned candidate. If that door is unavailable, report it as owed; do not substitute old group heals. After an authorized change, read a new sheet and report its measured effect. Unknown effects stay unknown until recomputed.",
  ],
  never: [
    "Never grep raw snapshots or analysis artifacts for pressure drop.",
    "Never elect groups, assign a system fan, or use circuit calculations, or network totals as the pressure-drop path.",
    "Never compute pressure drop by hand or rebuild the engine in scripts.",
    "Never write required ESP from an incomplete calc or confuse a fan's rated ESP with its required ESP.",
  ],
} as const;
const fanRef = z.object({ unitId: elementId, portIndex });
const fan = fanRef.extend({
  ...elementAddress,
  elementId: elementId.optional(),
  mark: z.string(),
  ratedEspInWg: z.number().nullable(),
  inletPortIndex: portIndex.nullable(),
  dischargePortIndex: portIndex,
  directionMismatch: z
    .object({ discharge: portIndex, networkDischarge: portIndex, evidence: z.string() })
    .nullable(),
  flowCfm: z.number().nullable(),
});
const pathEnd = z.object({
  kind: z.enum(["terminal", "open-end", "roster-fan-port", "joins-other-fan", "sibling-fan"]),
  ...elementAddress,
  connector: portIndex.optional(),
  fan: fanRef.nullable().optional(),
  tiedFans: z.array(fanRef).optional(),
});
const sideTotals = z.object({
  worstPath: z.number().nullable(),
  knownInWg: z.number(),
  assumedInWg: z.number().nullable(),
  allowanceInWg: z.number(),
  telFt: z.number(),
  frictionRatePer100: z.number().nullable(),
});
const totals = z.object({
  supply: sideTotals,
  return: sideTotals,
  requiredEspInWg: z.number().nullable(),
  requiredEspAssumedInWg: z.number().nullable(),
});
const leg = z.object({
  evidence: legEvidenceSchema,
  id: z.string(),
  ...elementAddress,
  kind: z.enum(["duct", "fitting", "accessory", "equipment", "terminal"]),
  inConnector: portIndex.optional(),
  outConnector: portIndex.optional(),
  flowCfm: z.number().nullable(),
  flowSource: z.string().nullable(),
  velocityFpm: z.number().nullable(),
  lossInWg: z.number().nullable(),
  lossSource: z.object({ kind: z.enum(["friction", "rule", "drop", "default"]), ref: z.string() }),
  equivalentFt: z.number().nullable(),
});
const healProposal = z.object({
  kind: z.enum(["join", "tap", "tee", "transition"]),
  from: z.object({ elementId, connector: portIndex, point: z.array(z.number()).length(3) }),
  to: z.object({
    elementId,
    connector: portIndex.nullable(),
    point: z.array(z.number()).length(3),
  }),
  pair: z.tuple([z.string(), z.string()]),
  gapIn: z.number().nonnegative(),
  fittingChange: z.boolean(),
  replaces: z.object({ elementId }).optional(),
  risk: z.string(),
  assumedLegs: z.array(leg),
});
const blocker = z.object({
  id: z.string(),
  kind: z.enum(FAN_BLOCKER_KINDS),
  typedCloser: fanCloserSchema.optional(),
  ...elementAddress,
  connector: portIndex.optional(),
  effectInWg: z.number().nullable(),
  closer: z.enum(["default", "heal", "ruling"]),
  proposal: healProposal.optional(),
  owner: fanRef.optional(),
  causedBy: z.string().optional(),
  fitting: z.string().optional(),
});
const pathSummary = z.object({
  pathId: z.string(),
  end: pathEnd,
  knownInWg: z.number(),
  legCount: z.number().int(),
  blockerIds: z.array(z.string()),
});
const rankedSide = z.object({
  paths: z.array(pathSummary).max(5),
  rest: z.number().int().nonnegative(),
});
const responseBase = { target: documentKeySchema, basis: z.string() };
const side = z.enum(["supply", "return"]);
const calcBreakdownSection = z.object({
  id: z.string(),
  side,
  legIds: z.array(z.string()),
  runIds: z.array(z.string()),
  cfm: z.number().nullable(),
  knownInWg: z.number(),
  unpricedLegs: z.number().int().nonnegative(),
  telFt: z.number(),
  maxFpm: z.number().nullable(),
  overLegIds: z.array(z.string()),
});
const calcBreakdownRun = z.object({
  id: z.string(),
  side,
  end: pathEnd,
  legIds: z.array(z.string()),
  sectionIds: z.array(z.string()),
  cfm: z.number().nullable(),
  telFt: z.number(),
  knownInWg: z.number(),
  complete: z.boolean(),
  residualInWg: z.number().nullable(),
  critical: z.boolean(),
  maxFpm: z.number().nullable(),
  overLegIds: z.array(z.string()),
});
const calcBreakdownSide = z.object({
  runs: z.array(calcBreakdownRun),
  sections: z.array(calcBreakdownSection),
  worstKnownInWg: z.number().nullable(),
  elementSections: z.record(z.string(), z.array(z.string())),
});
export const ductsCalcOverviewSchema = z.object({
  claim: fanClaimSchema.optional(),
  espValues: fanEspValuesSchema.optional(),
  cohorts: z.array(fanParameterCohortSchema).optional(),
  ...responseBase,
  kind: z.literal("overview"),
  mode: z.enum(["fan", "chain"]),
  fan: fan.nullable(),
  totals: totals.nullable(),
  paths: z.object({ supply: rankedSide, return: rankedSide }),
  blockers: z.array(blocker),
  assumedBlockers: z.array(blocker),
  next: z.object({
    hint: z.string(),
    legs: z.array(detail.options[0]),
    elements: detail.options[1],
    inputs: detail.options[2],
    calcBreakdown: detail.options[3],
  }),
});
export const ductsCalcResponseSchema = z.discriminatedUnion("kind", [
  ductsCalcOverviewSchema,
  z.object({ ...responseBase, kind: z.literal("legs"), pathId: z.string(), legs: z.array(leg) }),
  z.object({
    ...responseBase,
    kind: z.literal("elements"),
    walkedElementIds: z.array(elementId),
    beyond: z.array(
      z.object({
        unitId: elementId,
        mark: z.string(),
        elementIds: z.array(elementId),
        cuts: z.array(
          z.object({ id: elementId, from: z.array(z.number()), at: z.array(z.number()) }),
        ),
      }),
    ),
  }),
  z.object({
    ...responseBase,
    kind: z.literal("worksheet"),
    limits: z.object({
      supplyFpm: z.number(),
      returnFpm: z.number(),
      supplySource: z.string(),
      returnSource: z.string(),
    }),
    supply: calcBreakdownSide,
    return: calcBreakdownSide,
    legs: z.record(z.string(), leg),
  }),
  z.object({
    ...responseBase,
    kind: z.literal("inputs"),
    inputs: ductsInputsSchema,
    firm: ductFirmLineSchema,
    ends: z.array(pathEnd),
    fittings: z.array(fittingPricingSchema),
    tableTitles: z.record(z.string(), z.string()),
    notes: z.array(calcNoteSchema),
    blockers: z.array(
      blocker.omit({ closer: true }).extend({
        detail: z.string(),
        closer: z.object({
          kind: z.enum(["default", "heal", "ruling"]),
          note: z.string(),
          candidate: z
            .object({
              toElementId: elementId,
              toConnector: portIndex.nullable(),
              gapIn: z.number(),
              pair: z.tuple([z.string(), z.string()]),
            })
            .optional(),
          crossing: z
            .object({
              toElementId: elementId,
              toConnector: portIndex,
              distanceIn: z.number(),
              classes: z.tuple([z.string(), z.string()]),
              pair: z.tuple([z.string(), z.string()]),
            })
            .optional(),
        }),
      }),
    ),
  }),
]);
export type DuctsCalcResponse = z.infer<typeof ductsCalcResponseSchema>;
export type DuctsCalcOverview = z.infer<typeof ductsCalcOverviewSchema>;
export const ductsRosterResponseSchema = z.object({
  target: documentKeySchema,
  slots: z.array(
    z.object({
      slot: z.string(),
      covered: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
    }),
  ),
  activeSlot: z.string(),
  rows: z.array(
    z.object({
      unitId: elementId,
      uniqueId: uniqueIdSchema,
      portIndex,
      mark: z.string(),
      level: z.string().nullable().optional(),
      system: z.string().nullable().optional(),
      kind: z.enum(DUCT_UNIT_KINDS),
      side: z.enum(["supply", "return", "exhaust", "outdoor"]),
      ratedEspInWg: z.number().nullable(),
      confirmed: z.boolean().optional(),
      blockerCount: z.number().int().optional(),
      requiredEspInWg: z.number().nullable().optional(),
      requiredEspAssumedInWg: z.number().nullable().optional(),
      complete: z.boolean().optional(),
    }),
  ),
});
export type DuctsRosterResponse = z.infer<typeof ductsRosterResponseSchema>;
