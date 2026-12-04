import { z } from "zod";
import {
  machineSessionObservationSchema,
  machineUpdatePlanSchema,
  sdkSchema,
  type MachineUpdatePlan,
} from "@pe/host-contracts/decoders";
import { DOCUMENT_IDENTITY_AUTHORITY } from "@pe/host-contracts/contracts";
import type { NativeNotice } from "@pe/host-contracts/native-adapter";
import type { UpdateBlocker } from "@pe/host-contracts/pe-revit-contract";
import type { DiscoveryMachine } from "./discovery-machine.ts";
import { documentKeySchema, documentLineageEventSchema, openFenceSchema } from "./document-key.ts";
import { addressSchema, type TargetInventory } from "./target.ts";

/** Last confirmed data lives in the field; a failed attempt changes only this evidence. */
export const machineLegSchema = z
  .object({
    observedAtUtc: z.string().nullable(),
    attemptedAtUtc: z.string().nullable(),
    error: z.string().nullable(),
  })
  .readonly();

/** A retained answer predates this host or its latest failed attempt. */
export const keptMachineLegAt = (leg: MachineLeg | undefined) =>
  leg && (leg.attemptedAtUtc === null || leg.error !== null) ? leg.observedAtUtc : null;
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
    /** Host/Revit ownership only; never a code-freshness claim. */
    runtimeMatch: z.enum(["verified", "disconnected", "unknown", "refused"]).optional(),
    runtimeRefusal: z.string().nullable().optional(),
    installedRoot: z.string().nullable().optional(),
    serviceName: z.string(),
    instanceId: z.string(),
    version: z.string(),
    payload: z.enum(["installed", "checkout"]),
    process: processSchema,
    port: z.number(),
    /** The service record cannot distinguish login, icon and command launches. */
    startedBy: z.enum(["login", "icon", "command"]).nullable(),
    autostart: z.enum(["on", "off", "disabled-in-windows"]).nullable(),
    /** Enforced Windows RedirectionGuard also prevents harness children traversing user junctions. */
    redirectionTrust: z.enum(["enforced", "audit", "off"]).nullable(),
    sourceRoot: z.string().nullable(),
    uptimeSeconds: z.number(),
    canonicalUrl: z.string(),
    peers: z.array(machinePeerSchema).readonly(),
  })
  .readonly();

/** Host-owned access evidence (ADR 0017/0021): where a document came from, never a grant to write it. */
export const machineAccessSchema = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("pea"), acquisition: z.string() }),
    z.object({ kind: z.literal("read") }),
  ])
  .readonly();
/** One roster row: the session that reported it and the open lifetime it minted. */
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
/** Product socket evidence, not SDK custody. */
export const machineAttachmentSchema = z
  .object({
    session: z.string(),
    pid: z.number(),
    processStartUtcUnixMs: z.number().nullable(),
    /** Null means the payload has not attested SDK openId identity, so it cannot write. */
    documentIdentity: z.literal(DOCUMENT_IDENTITY_AUTHORITY).nullable(),
    documents: z.array(machineAttachmentDocumentSchema).readonly().nullable(),
    lineage: z.array(documentLineageEventSchema).readonly().optional(),
  })
  .readonly();
export const machineSessionSchema = z
  .object({
    /** Acquisition provenance, never write authority. */
    whose: z.enum(["you", "pea"]),
    row: machineSessionObservationSchema,
    attachment: machineAttachmentSchema.nullable(),
    /** Observed SDK documents have no persistence metadata. */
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
    /** Null is unread, never an empty holdings census. */
    holdings: z.array(sdkSchema("DocumentHoldings")).readonly().nullable(),
    holdingsLeg: machineLegSchema,
  })
  .readonly();
export const updateSurfaceSchema = z.enum(["web", "pwa", "tray", "revit-pane", "revit-strip"]);
export const updateSourceSchema = z.union([updateSurfaceSchema, z.enum(["automatic", "command"])]);
export type UpdateSource = z.infer<typeof updateSourceSchema>;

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
export const updateVerdictSchema = z.enum([
  "succeeded",
  "failed",
  "not-confirmed",
  "not-attempted",
]);
export type UpdateVerdict = z.infer<typeof updateVerdictSchema>;
const resultContext = z.strictObject({
  closure: z.array(z.object({ session: z.string(), verdict: updateVerdictSchema })),
  reason: z.string().nullable(),
});
const updateEvidence = z.discriminatedUnion("kind", [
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
export type UpdateEvidence = z.infer<typeof updateEvidence>;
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
/** Desired sharing intent never proves an active mapping. */
export const machineShareSchema = z
  .object({
    allowRemoteAdministration: z.boolean(),
    desired: z.enum(["off", "on"]),
    state: z.enum(["off", "on", "refused", "unknown", "needs-tailscale"]),
    url: z.string().nullable(),
    refusal: z.object({ code: z.string(), detail: z.string() }).readonly().nullable(),
    callers: z
      .array(
        z
          .object({ login: z.string(), lastAtUtc: z.string(), door: z.enum(["web", "pe", "mcp"]) })
          .readonly(),
      )
      .readonly(),
    refused: z
      .array(z.object({ atUtc: z.string(), code: z.string(), from: z.string() }).readonly())
      .readonly(),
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
    share: machineShareSchema.nullable(),
    legs: z.record(z.string(), machineLegSchema).readonly(),
  })
  .readonly();

export type MachineLeg = z.infer<typeof machineLegSchema>;
export type MachinePeer = z.infer<typeof machinePeerSchema>;
export type MachineHost = z.infer<typeof machineHostSchema>;
export type MachineAccess = z.infer<typeof machineAccessSchema>;
export type MachineAttachmentDocument = z.infer<typeof machineAttachmentDocumentSchema>;
export type MachineAttachment = z.infer<typeof machineAttachmentSchema>;
export type MachineSession = z.infer<typeof machineSessionSchema>;
export type MachineUpdate = z.infer<typeof machineUpdateSchema>;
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
export type MachineShare = z.infer<typeof machineShareSchema>;
export type Machine = z.infer<typeof machineSchema>;
/** The tray card's drawing input, built in the browser from a `NoticeRow`; the native adapter owns its wire contract. */
export type MachineNotice = NativeNotice;

/** Resolver view of the host's evidence; an unread or failed leg never proves absence. */
export function machineInventory(machine: Machine | DiscoveryMachine | undefined): TargetInventory {
  if (!machine || machine.revit.sessions === null) return { kind: "checking" };
  for (const key of ["sessions", "attachments"]) {
    const leg = machine.legs[key];
    if (leg?.error) return { kind: "failed", message: leg.error };
    if (!leg?.observedAtUtc) return { kind: "checking" };
  }
  const attachments = [
    ...machine.revit.sessions.flatMap((s) => (s.attachment ? [s.attachment] : [])),
    ...machine.revit.unclassifiedAttachments,
  ];
  return {
    kind: "ready",
    sessions: Object.fromEntries(
      attachments.map((attachment) => {
        const execution = machine.revit.sessions!.find(
          (s) => s.attachment?.session === attachment.session,
        )?.row.execution;
        return [
          attachment.session,
          attachment.documents === null
            ? { kind: "checking" }
            : execution?.allowed !== true
              ? {
                  kind: "failed",
                  message: execution?.detail ?? "Runtime ownership is not verified",
                }
              : {
                  kind: "ready",
                  values: attachment.documents.map((doc) => ({
                    openId: doc.openId,
                    key: doc.key ?? null,
                    fence: doc.fence,
                    address: addressSchema.safeParse(doc.address).data ?? null,
                    kind: doc.isFamilyDocument ? "family" : "project",
                  })),
                },
        ];
      }),
    ),
  };
}

/* What waits on the person in the Machine, in words: the notice feed's machine rows (host) and the
   Settings body (web) say the same sentences. */

/** The SDK only offers a release when it has a version to install. */
export type OfferedUpdatePlan = MachineUpdatePlan & { available: true; latest: string };
export function isOfferedUpdate(plan: MachineUpdatePlan): plan is OfferedUpdatePlan {
  return plan.available && !!plan.latest;
}

export const INSTALL_FAILED = "The installer could not install the update.";
export function updateFailure(outcome: UpdateOutcome): string | null {
  return outcome.status === "failed" || outcome.status === "refused"
    ? outcome.evidence.reason
    : null;
}

/** A plan that waits on this person: available, not yet admitted, nothing applying. */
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

/** `UpdateBlocker` has no pid: the Revit is the `plan.revits[]` row holding the same blocker. */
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

/** What waits on the person, in sentences. Providers never light it. */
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
  const share = machine.share;
  if (share?.state === "on" && share.refused.length)
    out.push(
      `${share.refused.length} share request${share.refused.length === 1 ? "" : "s"} refused`,
    );
  return out;
}
