import { z } from "zod";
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
const reach = z.object({
  lengthFt: z.number(),
  cfm: z.number(),
  lossInWg: z.number().nullable(),
});
const straightLoss = z.object({
  elementId,
  lossInWg: z.number().nullable(),
  ref: z.string(),
});
export type Reach = z.infer<typeof reach>;
export type StraightLoss = z.infer<typeof straightLoss>;
const leg = z.object({
  reaches: z.array(reach).optional(),
  straightLosses: z.array(straightLoss).optional(),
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
  calculationBasis: z.string().optional(),
  claim: fanClaimSchema.optional(),
  espValues: fanEspValuesSchema.optional(),
  cohorts: z.array(fanParameterCohortSchema).optional(),
  ...responseBase,
  kind: z.literal("overview"),
  warnings: z.array(z.string()).optional(),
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
