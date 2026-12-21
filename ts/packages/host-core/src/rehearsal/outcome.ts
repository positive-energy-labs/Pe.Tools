import {
  documentKeySchema,
  openFenceSchema,
  trialIdentitySchema,
  type OpenFence,
} from "@pe/host-contracts/agent";
import { nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import type { RehearsalNativeRun } from "@pe/host-contracts/generated";
import type { OpResponseOf } from "@pe/host-contracts/operation-types";
import { z } from "zod";
import { workInputRefSchema } from "../selection/schema.ts";

export const rehearsalSha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const sha256Schema = rehearsalSha256Schema;

export const savedFileIdentitySchema = z.strictObject({
  path: z.string().min(1),
  year: z.int().positive(),
  sizeBytes: z.int().nonnegative(),
  mtimeMs: z.number().finite().nonnegative(),
  sha256: sha256Schema,
});
export type SavedFileIdentity = z.infer<typeof savedFileIdentitySchema>;

export const sameSavedFile = (a: SavedFileIdentity, b: SavedFileIdentity): boolean =>
  a.path === b.path &&
  a.year === b.year &&
  a.sizeBytes === b.sizeBytes &&
  a.mtimeMs === b.mtimeMs &&
  a.sha256 === b.sha256;

const rehearsalBindingFieldSchema = z.enum([
  "run",
  "alternative",
  "revision",
  "document",
  "opening",
  "recipe",
]);
export type RehearsalBindingField = z.infer<typeof rehearsalBindingFieldSchema>;

const rehearsalBindingMismatchSchema = z.strictObject({
  field: rehearsalBindingFieldSchema,
  expected: z.unknown(),
  actual: z.unknown(),
});
export type RehearsalBindingMismatch = z.infer<typeof rehearsalBindingMismatchSchema>;

export type RehearsalOutcome = RehearsalNativeRun.Res.Response;
export type RehearsalAnswer = OpResponseOf<"rehearsal.run">;
export const decodeRehearsalOutcome = (raw: unknown) =>
  nativeResponseSchema("rehearsal.native-run").safeParse(raw);

const rehearsalStateSchema = z.enum([
  "confirmed",
  "cancelled",
  "refused",
  "incident",
]) satisfies z.ZodType<RehearsalOutcome["state"]>;
export type RehearsalState = RehearsalOutcome["state"];
export type RehearsalMethod = NonNullable<RehearsalOutcome["method"]>;
const alternativeRefSchema = z.strictObject({ id: z.uuid(), revision: z.int().nonnegative() });
export type RehearsalAlternative = z.infer<typeof alternativeRefSchema>;
const asWritten = <T>() => z.custom<T>((value) => value !== null && typeof value === "object");

export const trialElementsSchema = z.strictObject({
  uniqueIds: z.array(z.string().min(1)),
  elementIds: z.array(z.int()),
});
export type TrialElements = z.infer<typeof trialElementsSchema>;

export const rehearsalRunBaseSchema = z.strictObject({
  run: z.uuid(),
  document: documentKeySchema,
  alternative: alternativeRefSchema,
  recipeSha256: sha256Schema,
  inputs: z.array(workInputRefSchema),
  method: z
    .enum(["in-place", "detached-worker"])
    .nullable() satisfies z.ZodType<RehearsalMethod | null>,
  savedFile: savedFileIdentitySchema.nullable(),
  state: rehearsalStateSchema,
  claimed: rehearsalStateSchema,
  reason: z.string().nullable(),
  documentKey: z.string(),
  openingFence: asWritten<RehearsalAnswer["openingFence"]>(),
  route: asWritten<RehearsalAnswer["route"]>(),
  restoration: asWritten<RehearsalAnswer["restoration"]>(),
  systems: z.array(asWritten<RehearsalAnswer["systems"][number]>()),
  createdUniqueIds: z.array(trialIdentitySchema),
  createdElementIds: z.array(trialIdentitySchema),
  epoch: asWritten<NonNullable<RehearsalAnswer["epoch"]>>().nullish(),
  ductHeal: asWritten<NonNullable<RehearsalAnswer["ductHeal"]>>().nullish(),
  ductAssignFan: asWritten<NonNullable<RehearsalAnswer["ductAssignFan"]>>().nullish(),
  placementReport: z.string().nullish(),
  placementDraft: z.strictObject({ generation: z.uuid(), digest: z.string().min(1) }).nullish(),
  observationId: sha256Schema.nullable(),
  seq: z.int().positive(),
  recordedMs: z.int().nonnegative(),
});

export const checkSavedFileInvariant = (
  row: { readonly method: RehearsalMethod | null; readonly savedFile: SavedFileIdentity | null },
  ctx: z.RefinementCtx,
) => {
  if (row.method === "detached-worker" && row.savedFile === null) {
    ctx.addIssue({
      code: "custom",
      path: ["savedFile"],
      message: "Detached worker rehearsals must record an immutable savedFile identity.",
    });
  }
  if (row.method === "in-place" && row.savedFile !== null) {
    ctx.addIssue({
      code: "custom",
      path: ["savedFile"],
      message: "In-place session rehearsals must not carry a detached savedFile identity.",
    });
  }
};

const rehearsalRunSchema = rehearsalRunBaseSchema.superRefine(checkSavedFileInvariant);
export type RehearsalRun = z.infer<typeof rehearsalRunSchema>;

export const rehearsalBindingIncidentSchema = z.strictObject({
  run: z.uuid(),
  document: documentKeySchema,
  alternative: alternativeRefSchema,
  ranIn: z.enum(["session", "worker"]),
  openingFence: openFenceSchema.nullable() satisfies z.ZodType<OpenFence | null>,
  savedFile: savedFileIdentitySchema.nullable(),
  expectedRecipeSha256: sha256Schema.nullable(),
  inputs: z.array(workInputRefSchema),
  reported: z.strictObject({
    run: z.string(),
    alternative: alternativeRefSchema.nullable(),
    documentKey: z.string(),
    openingFence: asWritten<RehearsalAnswer["openingFence"]>(),
    recipeSha256: z.string(),
    state: rehearsalStateSchema,
    method: z.enum(["in-place", "detached-worker"]).nullable(),
    restorationConfirmed: z.boolean(),
    reason: z.string().nullable(),
  }),
  mismatches: z.array(rehearsalBindingMismatchSchema).min(1),
  reason: z.string().min(1),
  recordedMs: z.int().nonnegative(),
});
export type RehearsalBindingIncident = z.infer<typeof rehearsalBindingIncidentSchema>;

export const keptAnswer = (row: RehearsalRun): RehearsalAnswer => {
  const { epoch, ductHeal, ductAssignFan, placementReport, placementDraft } = row;
  const answer = {
    run: row.run,
    recipeSha256: row.recipeSha256,
    alternative: row.alternative,
    documentKey: row.documentKey,
    openingFence: row.openingFence,
    method: row.method,
    state: row.state,
    route: row.route,
    restoration: row.restoration,
    systems: row.systems,
    region: null,
    createdUniqueIds: row.createdUniqueIds,
    createdElementIds: row.createdElementIds,
    reason: row.reason,
    ...(epoch === undefined ? {} : { epoch }),
    ...(ductHeal === undefined ? {} : { ductHeal }),
    ...(ductAssignFan === undefined ? {} : { ductAssignFan }),
    ...(placementReport === undefined ? {} : { placementReport }),
    ...(placementDraft === undefined ? {} : { placementDraft }),
  } satisfies RehearsalAnswer;
  const named: [Exclude<keyof RehearsalAnswer, keyof typeof answer>] extends [never]
    ? true
    : never = true;
  return named && answer;
};

const ELEMENT_GEOMETRY = "modified-element-geometry";

export const standingOf = (
  outcome: Pick<RehearsalAnswer, "state" | "reason" | "method" | "route" | "restoration">,
): { readonly state: RehearsalState; readonly reason: string | null } => {
  const reason = outcome.reason ?? null;
  const r = outcome.restoration;
  const unrestored = [
    r.rollbackSucceeded === false
      ? "rollback failed"
      : r.opened && r.rollbackSucceeded !== true && "rollback not proven",
    ...r.residue.map((x) => (x.uniqueId ? `${x.kind} ${x.uniqueId}` : x.kind)),
  ].filter((d): d is string => d !== false);
  if (outcome.state !== "confirmed") {
    if (outcome.state === "incident" || unrestored.length === 0)
      return { state: outcome.state, reason };
    return {
      state: "incident",
      reason: `Revit reported ${outcome.state} with uncertain restoration: ${r.reason ?? unrestored.join(", ")}.`,
    };
  }
  const doubt = [
    outcome.method == null && "no method ran",
    outcome.route.kind === "refused" && `route refused (${outcome.route.reason})`,
    !r.opened && "no rehearsal group opened",
    !r.confirmed && "restoration not confirmed",
    !r.checksPerformed.includes(ELEMENT_GEOMETRY) && `no ${ELEMENT_GEOMETRY} check`,
  ]
    .filter((d): d is string => d !== false)
    .concat(unrestored);
  if (doubt.length === 0) return { state: "confirmed", reason };
  return {
    state: "incident",
    reason: `Revit claimed confirmed with uncertain restoration: ${r.reason ?? doubt.join(", ")}.`,
  };
};
