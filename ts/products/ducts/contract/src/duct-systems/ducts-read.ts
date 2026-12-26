import { DUCT_UNIT_ROLES } from "../duct-inputs.ts";
import { ductFirmLineSchema } from "../duct-inputs.ts";
import { inferenceReadSchema, effectiveDuctsReadSchema } from "./ducts-pricing-read.ts";
import { z } from "zod";
import { settingTiersSchema } from "@pe/host-contracts/agent/tiered-setting";
import { nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import { documentKeySchema } from "@pe/host-contracts/agent/target";
import { ductsDocumentSchema, ductSlotSourcesSchema } from "../system-work.ts";
import { fansDocumentSchema } from "../fans/fans.ts";
import { ductsFanCalcSchema } from "../fans/fan-calc-data.ts";
import { ductFindingSchema, DUCT_INFERENCE_GRADES } from "./ducts-pricing-read.ts";
import { catalogTableSchema } from "../duct-catalog.ts";
import { ductsInputsSchema } from "../fans/calc-read.ts";
import { fansCalcData } from "../fans/product.ts";
import {
  decisionKeySchema,
  decisionSchema,
  decisionsReadingSchema,
  decisionSubjectSchema,
  inputsCheckSchema,
  sha256Schema,
  type ReadingName,
} from "@pe/host-contracts/agent";
import { stateCellSchema } from "@pe/host-contracts/agent/slots";

const numberOrNull = z.number().nullable();
export const ductsPriceRow = z.object({
  id: z.number(),
  kind: z.enum(["friction", "fitting", "tap-branch", "tap-straight", "terminal"]),
  dp: numberOrNull,
  desc: z.string(),
  rule: z.string().optional(),
  leg: z.enum(["C", "Cb", "Cs", "ps"]).optional(),
  source: catalogTableSchema.shape.source.optional(),
  finding: z
    .enum([
      "catalog-missing-link",
      "catalog-missing-table",
      "catalog-input",
      "catalog-out-of-range",
      "no-rule",
    ])
    .optional(),
  inputs: z
    .object({
      res: z.enum(["Co", "Cb", "Cs"]),
      x: z.number(),
      y: z.number().optional(),
      xLabel: z.string(),
      yLabel: z.string().optional(),
      notes: z.array(z.string()).optional(),
    })
    .optional(),
  implausible: z
    .object({
      coefficient: z.number(),
      res: z.enum(["Co", "Cb", "Cs"]),
      fpm: z.number(),
      cfm: z.number(),
      reasons: z.array(z.enum(["drop", "velocity"])),
    })
    .optional(),
  table: z.string().optional(),
  c: z.number().optional(),
  pv: z.number().optional(),
  fpm: z.number().optional(),
  lengthFt: z.number().optional(),
  roughnessFt: z.number().optional(),
  rate: z.number().optional(),
  eqFt: numberOrNull.optional(),
  family: z.string().optional(),
  staticInWg: numberOrNull.optional(),
  revitDp: z.number().optional(),
  notes: z.array(z.string()).optional(),
  error: z.string().optional(),
});
const splitPart = z.object({ dp: z.number(), ids: z.array(z.number()), unpriced: z.number() });
const split = z.object({
  rows: z.array(ductsPriceRow).readonly(),
  unit: splitPart,
  duct: splitPart,
  terminal: splitPart,
  groups: z.array(
    z.object({
      key: z.string(),
      part: z.enum(["unit", "duct", "terminal"]),
      element: z.enum(["duct", "fitting", "unit", "terminal"]),
      label: z.string(),
      dp: z.number(),
      ids: z.array(z.number()),
      unpriced: z.number(),
    }),
  ),
});
const provisional = z
  .object({
    worst: z.enum(DUCT_INFERENCE_GRADES),
    count: z.number(),
    findingIds: z.array(z.string()),
  })
  .nullable();
const systemRow = z.object({
  key: z.string(),
  name: z.string(),
  kind: z.literal("system"),
  groups: z.array(z.string()),
  classification: z.string().nullable(),
  sub: z.string(),
  rating: numberOrNull,
  total: numberOrNull,
  fanless: z.boolean(),
  blocked: z.boolean(),
  id: numberOrNull,
  self: numberOrNull,
  ft: numberOrNull,
  selfFt: numberOrNull,
  rate: numberOrNull,
  unpriced: numberOrNull,
  split: split.nullable(),
  level: numberOrNull,
  scale: numberOrNull,
  critical: numberOrNull,
  provisional,
  terminal: numberOrNull,
  children: z.array(z.never()),
});
export const ductsOverviewData = z.object({ rows: z.array(systemRow), sourceVersion: z.string() });
export const ductsRosterArgs = z.object({ target: documentKeySchema });
export const DUCTS_SYSTEM_MAX = 512;
export const DUCTS_DETAIL_LIMIT = 16;
export const ductDetailLimitMessage = `Open up to ${DUCTS_DETAIL_LIMIT} systems at a time from the Systems list.`;
export const ductsNetworkArgs = ductsRosterArgs.extend({
  system: z.array(z.string()).max(DUCTS_SYSTEM_MAX),
});
export const ductsNetworkData = nativeResponseSchema("ducts.snapshot.walk").and(
  z.object({
    sourceVersion: z.string(),
    slotSources: ductSlotSourcesSchema.optional(),
    systemReads: z.object({ completed: z.array(z.number()), missing: z.array(z.number()) }),
  }),
);
export const ductsRosterData = nativeResponseSchema("ducts.snapshot.roster").and(
  z.object({
    sourceVersion: z.string(),
    rows: z.array(systemRow),
    slotSources: ductSlotSourcesSchema.optional(),
  }),
);
const record = <T extends z.ZodType>(schema: T) => z.record(z.string(), schema);
export const ductTerminalFlowSourceSchema = z.union([
  z.enum(["override", "revit"]),
  z.templateLiteral(["rooms:", z.string()]),
]);
export const ductEquipmentFlowSourceSchema = z.enum(["override", "revit", "derived"]);
export type DuctTerminalFlowSource = z.infer<typeof ductTerminalFlowSourceSchema>;
export type DuctEquipmentFlowSource = z.infer<typeof ductEquipmentFlowSourceSchema>;
const flow = z.object({
  cfm: numberOrNull,
  source: ductTerminalFlowSourceSchema.nullable(),
  finding: z.literal("no-flow").optional(),
});
const equipmentFlow = z.object({
  cfm: numberOrNull,
  source: ductEquipmentFlowSourceSchema.nullable(),
  grilles: z.number().optional(),
});
export const ROOMS_CFM = "rooms.cfm" satisfies ReadingName;
const roomTerminals = z.object({
  room: decisionSubjectSchema,
  label: z.string(),
  level: z.string().nullable(),
  cfm: numberOrNull,
  decision: sha256Schema.nullable(),
  author: z.enum(["human", "pea"]).optional(),
  review: z.string().nullable(),
  terminals: z.array(
    z.object({
      terminal: decisionSubjectSchema,
      name: z.string(),
      share: z.number(),
      cfm: numberOrNull,
    }),
  ),
  recorded: z.boolean(),
  contested: z.boolean(),
  saw: z.array(sha256Schema),
  blocked: z.string().nullable(),
  notes: z.array(z.string()),
});
export type RoomTerminals = z.infer<typeof roomTerminals>;
export const roomTerminalsData = z.object({
  reason: z.string().nullable(),
  rooms: z.array(roomTerminals),
  unplaced: z.array(z.string()),
});
const { basis, fingerprints } = decisionSchema.options[0].shape;
const rulingEvidence = z.object({ basis, fingerprints });
export type RulingEvidence = z.infer<typeof rulingEvidence>;
const rulingReview = z.object({
  ruling: sha256Schema,
  check: inputsCheckSchema,
  now: rulingEvidence.nullable(),
  rebind: z
    .object({
      key: decisionKeySchema,
      to: z.string(),
      saw: z.array(sha256Schema),
      held: z.boolean(),
      now: rulingEvidence,
    })
    .nullable(),
});
export type RulingReview = z.infer<typeof rulingReview>;
export type DuctsPriceRow = z.infer<typeof ductsPriceRow>;
export const ductsPricingData = z.object({
  fanRows: fansCalcData.shape.rows,
  design: fansDocumentSchema.extend(ductsDocumentSchema.shape),
  network: ductsNetworkData,
  ductSystemsWork: ductsDocumentSchema,
  decisions: decisionsReadingSchema,
  rulingReviews: z.array(rulingReview),
  roomTerminals: z.array(roomTerminals),
  fansWork: fansDocumentSchema,
  catalogFindings: z.array(z.string()),
  criteria: ductsInputsSchema.shape.criteria,
  firm: ductFirmLineSchema,
  settings: z.record(z.string(), settingTiersSchema),
  calcs: z.array(ductsFanCalcSchema),
  survey: z.object({
    snapshot: nativeResponseSchema("ducts.snapshot.walk"),
    flows: record(flow),
    equipmentFlows: record(equipmentFlow),
    roles: record(
      z.object({
        role: z.enum(DUCT_UNIT_ROLES),
        why: z.enum(["ruled", "proposed"]),
        reason: z.string(),
      }),
    ),
    findings: z.array(ductFindingSchema),
    effective: effectiveDuctsReadSchema,
  }),
  analysis: z.object({
    heal: z.object({
      groups: z.array(
        z.object({
          group: z.string(),
          items: z.array(
            z.object({
              key: z.string(),
              kind: z.enum(["cap", "join"]),
              how: z.enum(["cap", "connect", "union", "extend"]),
              end: z.string(),
              other: z.string().optional(),
              gapIn: z.number(),
              ids: z.array(z.number()),
              covers: z.array(z.string()),
            }),
          ),
        }),
      ),
      covered: z.array(z.string()),
      hard: record(
        z.object({ ids: z.array(z.number()), covers: z.array(z.string()), note: z.string() }),
      ),
    }),
    notes: record(z.object({ fix: z.number(), set: z.number() })),
    systems: z.array(systemRow),
    inference: inferenceReadSchema,
  }),
  cells: z.array(stateCellSchema).default([]),
});
export type DuctsNetworkData = z.infer<typeof ductsNetworkData>;
export type DuctsPricingData = z.infer<typeof ductsPricingData>;
