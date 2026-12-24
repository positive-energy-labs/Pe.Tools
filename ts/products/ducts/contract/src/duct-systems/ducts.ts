import { nativeResponseDefinitionSchema } from "@pe/host-contracts/native-schemas";
import type { DuctsApplyPlan } from "@pe/host-contracts/generated";
import type { DuctsRouteDocument } from "../system-work.ts";
export {
  ductsDesign,
  stagedOf,
  families,
  stagedDucts,
  stagedValues,
  workingPhaseOf,
  type DuctsDesign,
  type InvalidStagedCell,
  type StagedCell,
} from "../system-work.ts";
import { z } from "zod";
import { uniqueIdSchema } from "@pe/host-contracts/agent/subject-ref";
import { cellPatches } from "@pe/host-contracts/agent/draft";
import type { FanIssue } from "../fans/fans-inputs.ts";
import { encounterKey } from "../finding-key.neutral.ts";
export function encounterPatches(
  issue: FanIssue,
  choice: "connect" | "ignore",
  doc: DuctsRouteDocument | null,
) {
  if (issue.closer.kind !== "encounter") throw Error("This encounter cannot be ruled");
  const key = encounterKey(issue.closer.encounter);
  return cellPatches(["assumptions"], key, doc?.assumptions[key] ?? {}, {
    kind: "set",
    rung: { value: { kind: "verdict", verdict: choice } },
  });
}

const optionalText = z.string().nullable().optional();
const elementKey = z
  .string()
  .refine((key) => uniqueIdSchema.safeParse(key).success, "Expected a Revit UniqueId");
const flowReceipts = z
  .record(
    elementKey,
    z.strictObject({
      cfm: z.number().nonnegative(),
      source: optionalText,
      appliedAt: z.string(),
      parameter: optionalText,
    }),
  )
  .optional();
const writeDrop = z.strictObject({
  id: z.number().int(),
  inWg: z.number().nonnegative(),
  source: optionalText,
});
const writeFlow = z.strictObject({
  slot: z.string().min(1).optional(),
  id: z.number().int(),
  cfm: z.number().nonnegative(),
  source: optionalText,
});
const slotsSchema = z
  .strictObject({
    requiredEsp: z.string().trim().nullable().optional(),
    ratedEsp: z.string().trim().min(1).nullable().optional(),
    fanFlow: z.string().min(1).nullable().optional(),
    componentDrop: z.string().min(1).nullable().optional(),
    terminalDrop: optionalText,
    fittingCoefficient: z.string().min(1).nullable().optional(),
    terminalFlow: z.string().min(1).nullable().optional(),
  })
  .refine(
    (s) => !s.requiredEsp || s.requiredEsp.toLowerCase() !== s.ratedEsp?.toLowerCase(),
    "requiredEsp and ratedEsp name the same parameter",
  );
export const DUCT_FITTING_METHODS = ["pe-server", "specific-coefficient"] as const;
export type DuctFittingMethod = (typeof DUCT_FITTING_METHODS)[number];
export const ownerBlobReplacementSchema =
  nativeResponseDefinitionSchema<DuctsApplyPlan.Res.OwnerBlobReplacement>(
    "ducts.apply.plan",
    "OwnerBlobReplacement",
  ).nullish();

export const ductsApplyInputSchema = z.strictObject({
  replacement: ownerBlobReplacementSchema,
  slots: slotsSchema.nullable().optional(),
  fittings: z.array(
    z
      .strictObject({
        id: z.number().int(),
        method: z.enum(DUCT_FITTING_METHODS),
        coefficient: z.number(),
        table: optionalText,
        inputs: optionalText,
        ruleKey: optionalText,
        results: z
          .array(
            z.strictObject({
              velocityPressureInWg: z.number().nonnegative(),
              coefficient: z.number(),
            }),
          )
          .min(1)
          .optional(),
      })
      .superRefine((fitting, ctx) => {
        if (fitting.method === "pe-server" && !fitting.results?.length)
          ctx.addIssue({
            code: "custom",
            path: ["results"],
            message: "Host-priced leg results are required",
          });
      }),
  ),
  terminals: z.array(writeDrop),
  components: z.array(writeDrop),
  equipment: z.array(
    z.strictObject({ id: z.number().int(), externalStaticInWg: z.number().nonnegative() }),
  ),
  terminalFlows: z.array(writeFlow),
  equipmentFlows: z.array(writeFlow),
  store: z.looseObject({
    version: z.number().int().optional(),
    rules: z.record(z.string(), z.strictObject({ table: optionalText })).optional(),
    instances: z
      .record(
        elementKey,
        z.strictObject({
          table: optionalText,
          inputs: optionalText,
          coefficient: z.number(),
          appliedAt: z.string(),
        }),
      )
      .optional(),
    terminals: z
      .record(
        elementKey,
        z.strictObject({
          inWg: z.number().nonnegative(),
          source: optionalText,
          appliedAt: z.string(),
        }),
      )
      .optional(),
    terminalFlows: flowReceipts,
    equipmentFlows: flowReceipts,
    verdicts: z
      .record(z.string(), z.strictObject({ verdict: z.string().min(1), ruledAt: z.string() }))
      .optional(),
    roles: z
      .record(elementKey, z.strictObject({ role: z.string().min(1), ruledAt: z.string() }))
      .optional(),
    slots: slotsSchema.nullable().optional(),
    workRevision: z.number().int().nonnegative().optional(),
    appliedAt: optionalText,
  }),
  storeDeletes: z
    .strictObject({
      rules: z.array(z.string()).optional(),
      instances: z.array(elementKey).optional(),
      terminals: z.array(elementKey).optional(),
      terminalFlows: z.array(elementKey).optional(),
      equipmentFlows: z.array(elementKey).optional(),
      verdicts: z.array(z.string()).optional(),
      roles: z.array(elementKey).optional(),
    })
    .optional(),
});
export type DuctsApplyInput = z.infer<typeof ductsApplyInputSchema>;

const connectorKey = z.string().regex(/^\d+:\d+$/);
export const ductsHealInputSchema = z.strictObject({
  groups: z
    .array(
      z.strictObject({
        group: z.string().min(1),
        items: z
          .array(
            z.strictObject({
              key: z.string().min(1),
              kind: z.enum(["cap", "join"]),
              end: connectorKey,
              other: connectorKey.optional(),
            }),
          )
          .optional(),
      }),
    )
    .min(1),
});

export const ductsAssignFanInputSchema = z.strictObject({
  systemId: z.number().int().positive(),
  unitId: z.number().int().positive(),
});
