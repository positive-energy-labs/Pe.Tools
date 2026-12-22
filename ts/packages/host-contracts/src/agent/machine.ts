import { z } from "zod";
import { DOCUMENT_IDENTITY_AUTHORITY } from "../contracts/index.ts";
import {
  machineSessionObservationSchema,
  machineUpdatePlanSchema,
  sdkSchema,
  type MachineUpdatePlan,
} from "../decoders.ts";
import type { NativeNotice } from "../native-adapter.ts";
import { documentKeySchema, documentLineageEventSchema, openFenceSchema } from "./document-key.ts";

export const machineLegSchema = z
  .object({
    observedAtUtc: z.string().nullable(),
    attemptedAtUtc: z.string().nullable(),
    error: z.string().nullable(),
  })
  .readonly();
const processSchema = sdkSchema("ProcessIdentity").pick({ pid: true, processStartUtc: true });
export const machinePeerSchema = z
  .object({
    serviceName: z.string(),
    instanceId: z.string(),
    version: z.string(),
    sourceRoot: z.string().nullable(),
    process: processSchema,
    url: z.string(),
    reachable: z.boolean(),
  })
  .readonly();
export const machineHostSchema = z
  .object({
    runtimeMatch: z.enum(["verified", "disconnected", "unknown", "refused"]).optional(),
    runtimeRefusal: z.string().nullable().optional(),
    installedRoot: z.string().nullable().optional(),
    serviceName: z.string(),
    instanceId: z.string(),
    version: z.string(),
    payload: z.enum(["installed", "checkout"]),
    process: processSchema,
    port: z.number(),
    startedBy: z.enum(["login", "icon", "command"]).nullable(),
    autostart: z.enum(["on", "off", "disabled-in-windows"]).nullable(),
    redirectionTrust: z.enum(["enforced", "audit", "off"]).nullable(),
    sourceRoot: z.string().nullable(),
    uptimeSeconds: z.number(),
    canonicalUrl: z.string(),
    peers: z.array(machinePeerSchema).readonly(),
  })
  .readonly();

export const machineAccessSchema = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("pea"), acquisition: z.string() }),
    z.object({ kind: z.literal("read") }),
  ])
  .readonly();
export const machineAttachmentDocumentSchema = z
  .object({
    session: z.string().min(1),
    openId: z.string().min(1),
    title: z.string(),
    key: documentKeySchema.nullable().optional(),
    fence: openFenceSchema.nullable(),
    address: z.string().nullable(),
    isFamilyDocument: z.boolean(),
    isActive: z.boolean(),
    access: machineAccessSchema,
  })
  .readonly();
export const machineAttachmentSchema = z
  .object({
    session: z.string(),
    pid: z.number(),
    processStartUtcUnixMs: z.number().nullable(),
    documentIdentity: z.literal(DOCUMENT_IDENTITY_AUTHORITY).nullable(),
    documents: z.array(machineAttachmentDocumentSchema).readonly().nullable(),
    lineage: z.array(documentLineageEventSchema).readonly().optional(),
  })
  .readonly();
export const machineSessionSchema = z
  .object({
    whose: z.enum(["you", "pea"]),
    row: machineSessionObservationSchema,
    attachment: machineAttachmentSchema.nullable(),
    documents: z
      .array(
        z.union([
          sdkSchema("DocumentInfo"),
          sdkSchema("SessionDocument").extend({ persistence: z.null() }),
        ]),
      )
      .readonly()
      .nullable(),
    documentsLeg: machineLegSchema,
    holdings: z.array(sdkSchema("DocumentHoldings")).readonly().nullable(),
    holdingsLeg: machineLegSchema,
  })
  .readonly();
export const updateSurfaceSchema = z.enum(["web", "pwa", "tray", "revit-pane", "revit-strip"]);
export const updateSourceSchema = z.union([updateSurfaceSchema, z.enum(["automatic", "command"])]);

const updateAttempt = z.object({
  requestId: z.string(),
  version: z.string().nullable(),
  startedAtUtc: z.string(),
  source: updateSourceSchema,
});
const wait = updateAttempt.extend({
  state: z.enum(["preparing", "host-starting"]),
  dialog: z.enum(["blocking", "dismissible", "dismissed"]),
  deadlineAtUtc: z.string(),
});
const handoff = updateAttempt.strict().extend({ state: z.enum(["handing-off", "host-stopping"]) });
const attempted = z.strictObject({
  kind: z.literal("attempted"),
  reason: z.string().nullable(),
  installation: z.enum(["succeeded", "failed", "not-confirmed"]),
  restart: z.enum(["succeeded", "failed", "not-confirmed", "not-attempted"]),
});
export const updateEvidence = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("not-attempted"), reason: z.string().nullable() }),
  attempted,
]);
const verified = attempted.extend({
  installation: z.literal("succeeded"),
  restart: z.literal("succeeded"),
});
const waitingOutcome = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending"), evidence: updateEvidence.nullable() }),
  z.object({ status: z.literal("handoff"), evidence: updateEvidence }),
]);
const evidenceWithReason = z.intersection(updateEvidence, z.object({ reason: z.string() }));
const finalOutcome = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    evidence: verified.extend({ reason: z.null() }),
  }),
  z.object({ status: z.literal("failed"), evidence: evidenceWithReason }),
  z.object({ status: z.literal("refused"), evidence: evidenceWithReason }),
  z.object({ status: z.literal("warning"), evidence: verified.extend({ reason: z.string() }) }),
]);
const updateOutcome = z.union([waitingOutcome, finalOutcome]);
export type UpdateOutcome = z.infer<typeof updateOutcome>;
export type FinalUpdateOutcome = z.infer<typeof finalOutcome>;
const updateResult = updateAttempt.extend({
  state: z.literal("result"),
  finishedAtUtc: z.string(),
  outcome: finalOutcome,
});
const updateLifecycleSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("idle") }),
  z.object({ state: z.literal("unavailable"), reason: z.string() }),
  wait.extend({ outcome: waitingOutcome }),
  handoff.extend({ outcome: waitingOutcome }),
  updateResult,
]);
export type UpdateLifecycle = z.infer<typeof updateLifecycleSchema>;
export type UpdateProgress = Extract<UpdateLifecycle, { outcome: z.infer<typeof waitingOutcome> }>;
export type UpdateResult = z.infer<typeof updateResult>;
export const updateInProgress = (state: UpdateLifecycle): state is UpdateProgress =>
  state.state === "preparing" ||
  state.state === "host-starting" ||
  state.state === "handing-off" ||
  state.state === "host-stopping";
export function updateAppReady(state: UpdateProgress) {
  const evidence = state.outcome.evidence;
  return (
    evidence?.kind === "attempted" &&
    evidence.installation === "succeeded" &&
    evidence.restart === "succeeded"
  );
}

export const machineUpdateSchema = z
  .object({
    plan: machineUpdatePlanSchema.nullable(),
    receipt: sdkSchema("UpdateReceipt").nullable(),
    requestId: z.string().nullable(),
    admittedPlanId: z.string().nullable(),
    planLeg: machineLegSchema,
    receiptLeg: machineLegSchema,
    automatic: z.boolean(),
    lifecycle: updateLifecycleSchema,
    showUpdateResult: z.boolean(),
    applyRefusal: z.string().nullable().optional(),
    pausedVersion: z.string().nullable().optional(),
    previousResults: z.array(z.object({ result: updateResult, abandoned: z.boolean() })).optional(),
  })
  .readonly();
export const machineSchema = z
  .object({
    observedAtUtc: z.string(),
    host: machineHostSchema.nullable(),
    revit: z
      .object({
        years: z.array(z.number()).readonly().nullable(),
        sessions: z.array(machineSessionSchema).readonly().nullable(),
        unclassifiedAttachments: z.array(machineAttachmentSchema).readonly(),
      })
      .readonly(),
    update: machineUpdateSchema,
    legs: z.record(z.string(), machineLegSchema).readonly(),
  })
  .readonly();
export type MachineSession = z.infer<typeof machineSessionSchema>;
const durationMs = z.number().int().nonnegative();
export const updateTimingSchema = z.object({
  phase: z.string(),
  status: z.enum(["measured", "failed", "skipped", "unobserved"]),
  observedAtUtc: z.string().nullable(),
  durationMs: durationMs.nullable(),
  detail: z.string().nullable(),
  fileCount: durationMs.nullable(),
});
export const updateTimingReportSchema = z.object({
  requestId: z.uuid(),
  timings: z.array(updateTimingSchema),
  installerActions: z.array(z.object({ name: z.string(), durationMs })),
});
export type UpdateTimingReport = z.infer<typeof updateTimingReportSchema>;
export type Machine = z.infer<typeof machineSchema>;
export type MachineNotice = NativeNotice;

type OfferedUpdatePlan = MachineUpdatePlan & { available: true; latest: string };
export function isOfferedUpdate(plan: MachineUpdatePlan): plan is OfferedUpdatePlan {
  return plan.available && !!plan.latest;
}

export function updateFailure(outcome: UpdateOutcome): string | null {
  return outcome.status === "failed" || outcome.status === "refused"
    ? outcome.evidence.reason
    : null;
}

export const planWaits = (machine: Machine): OfferedUpdatePlan | null => {
  const plan = machine.update.plan;
  return plan &&
    isOfferedUpdate(plan) &&
    machine.update.admittedPlanId !== plan.planId &&
    !updateInProgress(machine.update.lifecycle) &&
    machine.update.lifecycle.state !== "unavailable"
    ? plan
    : null;
};

export const CLOSE_REVIT = "Close Revit to update Pe.Tools, then check for updates again.";

export function updatePlanRefusal({
  blockers,
}: Pick<MachineUpdatePlan, "blockers">): string | null {
  if (blockers.some(({ code }) => code === "update.revit-blocks")) return CLOSE_REVIT;
  return blockers.length ? "This update is blocked. Check for updates again." : null;
}

export function attention(machine: Machine): string[] {
  const out: string[] = [];
  const plan = planWaits(machine);
  if (plan) out.push(updatePlanRefusal(plan) ?? `Update ${plan.latest} waits for you`);
  else if (machine.update.lifecycle.state === "result") {
    const failure = updateFailure(machine.update.lifecycle.outcome);
    if (failure) out.push(failure);
  }
  for (const session of machine.revit.sessions ?? [])
    if (session.row.case === "controlled-active" && session.row.dialogs)
      out.push(`Revit ${session.row.year} shows a dialog`);
  return out;
}
