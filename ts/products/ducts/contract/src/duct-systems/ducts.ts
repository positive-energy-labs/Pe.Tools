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
/** A deadhead has no encounter closer, so neither button nor staging can accept it. */
export function encounterPatches(
  issue: FanIssue,
  choice: "connect" | "ignore",
  doc: DuctsRouteDocument | null,
) {
  if (issue.closer.kind !== "encounter") throw Error("This encounter cannot be ruled");
  const e = issue.closer.encounter,
    key = `encounter:${e.elementId}:${e.connector}`;
  return cellPatches(["assumptions"], key, doc?.assumptions[key] ?? {}, {
    kind: "set",
    rung: { value: { kind: "verdict", verdict: choice } },
  });
}

/**
 * What `sheet.plan` and `sheet.apply` send; the host calls the native
 * `ducts.apply.plan` (Read) or `ducts.apply` (ModelWrite). Mirrors the generated `DuctsApply.Req.Request` field for field
 * (`tests/product.typecheck.ts` pins the two key sets to each other). Built by the web from the edited cells and Pe's own
 * lookup: one fitting row per instance of an edited rule under the rule's chosen table; the
 * equipment rows carry the complete claim, through the `requiredEsp` slot, and the flow rows the resolved
 * terminal flows (`terminalFlow` slot) and edited `equipmentFlows` (`fanFlow` slot).
 */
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
    /** R3: absent/null inherits; empty string is explicit none; otherwise the parameter name. */
    requiredEsp: z.string().trim().nullable().optional(),
    ratedEsp: z.string().trim().min(1).nullable().optional(),
    fanFlow: z.string().min(1).nullable().optional(),
    componentDrop: z.string().min(1).nullable().optional(),
    terminalDrop: optionalText,
    /** The fitting family's own coefficient parameter the Pe loss server reads (default Pe_C). */
    fittingCoefficient: z.string().min(1).nullable().optional(),
    /**
     * The terminal's design CFM parameter the snapshot reads and apply writes (default
     * PE_M_Grd_AirFlow); the built-in `Flow` is the connector's own flow.
     */
    terminalFlow: z.string().min(1).nullable().optional(),
  })
  .refine(
    (s) => !s.requiredEsp || s.requiredEsp.toLowerCase() !== s.ratedEsp?.toLowerCase(),
    "requiredEsp and ratedEsp name the same parameter",
  );
/** Pe server consumes host-priced leg results; Specific Coefficient freezes one export coefficient. */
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
  /** Resolved design flow per terminal in a priced group, written to the TerminalFlow slot (instance). */
  terminalFlows: z.array(writeFlow),
  /** Staged unit design flow, written to the FanFlow slot (instance first, then type). */
  equipmentFlows: z.array(writeFlow),
  /**
   * This apply's store entries (`DuctLossStore` v3). The native op overlays them per key on the
   * model's store (K3): a key omitted here keeps its stored entry; provenance records only writes
   * that land. `workRevision` is the model store's revision as read; an older one refuses as stale.
   */
  store: z.looseObject({
    /** Stored envelope version. Its five element maps use Revit UniqueId keys. */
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
    /** The rulings after this apply: `ignore` verdicts by issue or finding id (`rulings.ts`). */
    verdicts: z
      .record(z.string(), z.strictObject({ verdict: z.string().min(1), ruledAt: z.string() }))
      .optional(),
    /** Unit roles (`fan` or `passive`) a person ruled, by Revit UniqueId. */
    roles: z
      .record(elementKey, z.strictObject({ role: z.string().min(1), ruledAt: z.string() }))
      .optional(),
    slots: slotsSchema.nullable().optional(),
    workRevision: z.number().int().nonnegative().optional(),
    appliedAt: optionalText,
  }),
  /** Stored keys this apply removes; omission never deletes (native `DuctStoreDeletes`). */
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

/**
 * What `ducts.plan-heal` seals and `ducts.apply-heal` sends; `ducts.rehearse-heal` calls the native
 * `ducts.heal.preview`, apply `ducts.heal` (`DuctsHeal.Req.Request`); the plan calls neither. Each group is one transaction on apply. A group's
 * items are the route's Heal row (ducts-domain `heal.ts`), keys `elementId:connectorIndex`; a group
 * sent without items is planned by the host from a fresh snapshot with the same classifier, so an
 * agent names the group and reads the plan back.
 */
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

/**
 * What `ducts.plan-assign-fan` seals and `ducts.apply-assign-fan` sends; `ducts.rehearse-assign-fan` calls the native
 * `ducts.assign-fan.preview`, apply `ducts.assign-fan` (`DuctsAssignFan.Req.Request`): make the unit the base equipment
 * of the Revit system (`ducts.snapshot` systems[].id and an equipment node id).
 */
export const ductsAssignFanInputSchema = z.strictObject({
  systemId: z.number().int().positive(),
  unitId: z.number().int().positive(),
});
