import { nativeResponseDefinitionSchema } from "@pe/host-contracts/native-schemas";
import type { DuctsApplyPlan } from "@pe/host-contracts/generated";
import {
  ductsDocumentSchema,
  ductSystemNameCells,
  type DuctsRouteDocument,
} from "../system-work.ts";
import { fanSubjectCells } from "../fans/product.ts";
import { z } from "zod";
import { uniqueIdSchema } from "@pe/host-contracts/agent";
import { cellPatches } from "@pe/host-contracts/agent/draft";
import type { FanIssue } from "../fans/fans-inputs.ts";
import { criteriaLayer, criteriaMeta } from "../duct-inputs.ts";

import type { Author } from "@pe/host-contracts/agent/draft";
import type { FansDocument } from "../fans/fans.ts";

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

export type DuctsDesign = DuctsRouteDocument & FansDocument;
export const ductsDesign = (ducts: DuctsRouteDocument | null, fans: FansDocument): DuctsDesign => ({
  ...fans,
  ...(ducts ?? ductsDocumentSchema.parse({})),
});

export type StagedCell<V> = { value: V; by: "human" | "pea"; ref: string } | InvalidStagedCell;
export type InvalidStagedCell = { invalid: string; ref: string };
type Work = "fans" | "duct-systems";
type Stored<V = unknown> = {
  invalid?: string;
  edit?: { value?: V; by?: Author; ref?: string } | null;
};
type Segment<V = unknown> = Readonly<Record<string, Stored<V> | undefined>>;
type ValueIn<S> = S extends Segment<infer V> ? V : never;
export const stagedOf = <V>(work: Work, segment: string, cells: Segment<V>) =>
  Object.fromEntries<StagedCell<V>>(
    Object.entries(cells).flatMap(([key, cell]): [string, StagedCell<V>][] => {
      if (cell?.invalid)
        return [[key, { invalid: cell.invalid, ref: `work:${work}/${segment}/${key}` }]];
      const edit = cell?.edit;
      return edit?.value === undefined || (edit.by !== "human" && edit.by !== "pea")
        ? []
        : [
            [
              key,
              {
                value: edit.value,
                by: edit.by,
                ref: edit.ref?.trim() ? edit.ref : `work:${work}/${segment}/${key}`,
              },
            ],
          ];
    }),
  );
const bareOf = <V>(_work: Work, _segment: string, cells: Segment<V>) =>
  Object.fromEntries(
    Object.entries(cells).flatMap(([key, cell]): [string, V][] =>
      cell?.edit?.value === undefined ? [] : [[key, cell.edit.value]],
    ),
  );

export function families<D, K extends keyof D & string>(
  read: typeof stagedOf,
  work: Work,
  doc: D | null,
  names: readonly K[],
): { [S in K]: Record<string, StagedCell<ValueIn<D[S]>>> };
export function families<D, K extends keyof D & string>(
  read: typeof bareOf,
  work: Work,
  doc: D | null,
  names: readonly K[],
): { [S in K]: Record<string, ValueIn<D[S]>> };
export function families(
  read: (work: Work, segment: string, cells: Segment) => unknown,
  work: Work,
  doc: Readonly<Record<string, Segment>> | null,
  names: readonly string[],
) {
  return Object.fromEntries(names.map((name) => [name, read(work, name, doc?.[name] ?? {})]));
}

export function stagedDucts(doc: DuctsRouteDocument | null, fans: FansDocument) {
  return {
    criteria: criteriaLayer(doc ?? {}),
    criteriaMeta: criteriaMeta(doc ?? {}),
    ...families(stagedOf, "duct-systems", doc, ductSystemNameCells),
    ...families(stagedOf, "fans", fans, fanSubjectCells),
    labelParameter: doc?.labelParameter?.edit?.value ?? null,
    workingPhase: doc?.workingPhase?.edit?.value ?? null,
  };
}

export function stagedValues(doc: DuctsRouteDocument | null, fans: FansDocument) {
  return {
    ...stagedDucts(doc, fans),
    ...families(bareOf, "duct-systems", doc, ductSystemNameCells),
    ...families(bareOf, "fans", fans, fanSubjectCells),
  };
}

export const workingPhaseOf = (doc: DuctsRouteDocument | null) =>
  doc?.workingPhase?.edit?.value ?? null;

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
