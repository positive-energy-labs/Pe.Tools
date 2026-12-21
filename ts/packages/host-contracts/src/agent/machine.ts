import { z } from "zod";
import { DOCUMENT_IDENTITY_AUTHORITY } from "../contracts/index.ts";
import {
  machineSessionObservationSchema,
  machineUpdatePlanSchema,
  sdkSchema,
  type MachineUpdatePlan,
} from "../decoders.ts";
import type { NativeNotice } from "../native-adapter.ts";
import type { UpdateBlocker } from "../sdk-contract.ts";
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
    // FOOTGUN: Windows RedirectionGuard can prevent child processes from traversing user junctions.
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
const progress = updateAttempt.extend({ revitWindows: z.number().int().nonnegative() });
const wait = progress.extend({
  state: z.enum(["preparing", "host-starting"]),
  dialog: z.enum(["blocking", "dismissible", "dismissed"]),
  deadlineAtUtc: z.string(),
});
const handoff = progress.strict().extend({ state: z.enum(["handing-off", "host-stopping"]) });
const updateVerdictSchema = z.enum(["succeeded", "failed", "not-confirmed", "not-attempted"]);
export type UpdateVerdict = z.infer<typeof updateVerdictSchema>;
const resultContext = z.strictObject({
  closure: z.array(z.object({ session: z.string(), verdict: updateVerdictSchema })),
  reason: z.string().nullable(),
});
export const updateEvidence = z.discriminatedUnion("kind", [
  resultContext.extend({ kind: z.literal("up-to-date") }),
  resultContext.extend({ kind: z.literal("not-attempted") }),
  resultContext.extend({
    kind: z.literal("attempted"),
    installation: updateVerdictSchema.exclude(["not-attempted"]),
    revitStart: updateVerdictSchema,
    reopening: z.discriminatedUnion("verdict", [
      z.strictObject({ verdict: z.literal("failed"), documents: z.array(z.string()).min(1) }),
      z.strictObject({ verdict: updateVerdictSchema.exclude(["failed"]) }),
    ]),
    restart: z.union([updateVerdictSchema, z.literal("not-ready")]),
  }),
]);
const waitingOutcome = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending"), evidence: updateEvidence.nullable() }),
  z.object({ status: z.literal("handoff"), evidence: updateEvidence }),
]);
const evidenceWithReason = z.intersection(updateEvidence, z.object({ reason: z.string() }));
const finalOutcome = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    evidence: z.intersection(updateEvidence, z.object({ reason: z.null() })),
  }),
  z.object({ status: z.literal("failed"), evidence: evidenceWithReason }),
  z.object({ status: z.literal("refused"), evidence: evidenceWithReason }),
  z.object({ status: z.literal("warning"), evidence: evidenceWithReason }),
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
export type UpdateProgress = Extract<UpdateLifecycle, { revitWindows: number }>;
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

export const INSTALL_FAILED = "The installer could not install the update.";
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

export function blockersOf(
  plan: MachineUpdatePlan,
): { blocker: UpdateBlocker; revit: MachineUpdatePlan["revits"][number] | null }[] {
  const same = (a: UpdateBlocker, b: UpdateBlocker) => a.code === b.code && a.detail === b.detail;
  const held = plan.revits.flatMap((revit) =>
    revit.blockers.map((blocker) => ({ blocker, revit })),
  );
  const loose = plan.blockers
    .filter((blocker) => !held.some((row) => same(row.blocker, blocker)))
    .map((blocker) => ({ blocker, revit: null }));
  return [...held, ...loose];
}

const blockedBy = (plan: MachineUpdatePlan) => {
  const first = blockersOf(plan)[0];
  return (
    first?.revit?.documents.find((document) => document.isModified)?.title ??
    (first?.revit ? `Revit ${first.revit.year}` : (first?.blocker.code ?? "a blocker"))
  );
};

export function attention(machine: Machine): string[] {
  const out: string[] = [];
  const plan = planWaits(machine);
  if (plan && plan.blockers.length) out.push(`Update ${plan.latest} blocked by ${blockedBy(plan)}`);
  else if (plan) out.push(`Update ${plan.latest} waits for you`);
  else if (
    machine.update.lifecycle.state === "result" &&
    updateFailure(machine.update.lifecycle.outcome)
  )
    out.push("Update failed");
  for (const session of machine.revit.sessions ?? [])
    if (session.row.case === "controlled-active" && session.row.dialogs)
      out.push(`Revit ${session.row.year} shows a dialog`);
  return out;
}
