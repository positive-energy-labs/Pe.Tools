import type { DiscoveryMachine } from "./discovery-machine.ts";
import {
  DocumentHoldingsSchema,
  PublicSessionObservationSchema,
  SeatDialogSnapshotSchema,
  TrackedDocumentSummarySchema,
  UpdateProgressPhaseSchema,
  UpdaterExecutionOutcomeSchema,
  UpdaterStatusSnapshotSchema,
  type SeatDialogSnapshot,
  type UpdateProgressPhase,
  type UpdaterExecutionOutcome,
} from "../sdk-contract.ts";
import { z } from "zod";
import { DOCUMENT_IDENTITY_AUTHORITY } from "../contracts/index.ts";
import type { NativeNotice } from "../native-adapter.ts";
import { documentKeySchema, documentLineageEventSchema, openFenceSchema } from "./document-key.ts";

export const mapSdkCustody = (custody: string): "controlled" | "observed" =>
  custody === "operator" || custody === "controlled" ? "controlled" : "observed";

export const machineLegSchema = z
  .object({
    observedAtUtc: z.string().nullable(),
    attemptedAtUtc: z.string().nullable(),
    error: z.string().nullable(),
  })
  .readonly();

const processSchema = z.object({
  pid: z.number().int(),
  processStartUtc: z.string(),
});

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
    sourceRoot: z.string().nullable(),
    uptimeSeconds: z.number(),
    canonicalUrl: z.string(),
    peers: z.array(machinePeerSchema).readonly(),
  })
  .readonly();

const machineAttachmentDocumentSchema = z
  .object({
    session: z.string().min(1),
    openId: z.string().min(1),
    title: z.string(),
    key: documentKeySchema.nullable().optional(),
    fence: openFenceSchema.nullable(),
    address: z.string().nullable(),
    isFamilyDocument: z.boolean(),
    isActive: z.boolean(),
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

const revitDialogSchema = SeatDialogSnapshotSchema.and(
  z.object({
    addin: z.object({ name: z.string(), location: z.string(), ours: z.boolean() }).optional(),
  }),
);
export type RevitDialog = z.infer<typeof revitDialogSchema>;

const machineSessionRowSchema = PublicSessionObservationSchema.and(
  z
    .object({
      custody: z.enum(["controlled", "observed"]),
      execution: z
        .object({
          allowed: z.boolean(),
          detail: z.string().nullable(),
        })
        .optional(),
      dialogs: z.array(revitDialogSchema).readonly().nullable().optional(),
      dialogsUnread: z.string().nullable().optional(),
    })
    .loose(),
).readonly();

export const machineSessionSchema = z
  .object({
    row: machineSessionRowSchema,
    attachment: machineAttachmentSchema.nullable(),
    documents: z.array(TrackedDocumentSummarySchema).readonly().nullable(),
    documentsLeg: machineLegSchema,
    holdings: z.array(DocumentHoldingsSchema).readonly().nullable(),
    holdingsLeg: machineLegSchema,
  })
  .readonly();

const machineUpdateSchema = z
  .object({
    check: UpdaterExecutionOutcomeSchema.nullable(),
    status: UpdaterStatusSnapshotSchema.nullable(),
    phase: UpdateProgressPhaseSchema.nullable(),
    currentVersion: z.string().nullable(),
    planLeg: machineLegSchema,
    statusLeg: machineLegSchema,
    automatic: z.boolean(),
    applyRefusal: z.string().nullable().optional(),
    pausedVersion: z.string().nullable().optional(),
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
export type Machine = z.infer<typeof machineSchema>;
export type MachineNotice = NativeNotice;

export const updateInProgress = (phase: UpdateProgressPhase | null): boolean =>
  phase === "waiting-pid" ||
  phase === "checking-blockers" ||
  phase === "installing" ||
  phase === "relaunching";

type OfferedUpdate = UpdaterExecutionOutcome & {
  readonly targetSemVer: string;
  readonly planId: string;
};

export function isOfferedUpdate(check: UpdaterExecutionOutcome | null): check is OfferedUpdate {
  return check !== null && !!check.targetSemVer && !!check.planId;
}

const CLOSE_REVIT = "Close Revit to update Pe.Tools, then check for updates again.";

export function updatePlanRefusal(check: UpdaterExecutionOutcome | null): string | null {
  if (!check || check.ok) return null;
  if (
    check.errorCode === "REVIT_RUNNING" ||
    check.errorCode === "update.revit-blocks" ||
    /revit/i.test(check.message ?? "")
  )
    return CLOSE_REVIT;
  return check.message ?? "This update is blocked. Check for updates again.";
}

export function updateFailure(update: Machine["update"]): string | null {
  if (update.phase === "failed") {
    return (
      update.status?.latestReceipts?.install?.detail ??
      update.status?.latestReceipts?.launch?.detail ??
      update.status?.latestReceipts?.successorHealth?.detail ??
      update.check?.message ??
      "The update failed."
    );
  }
  return update.applyRefusal ?? null;
}

export const planWaits = (machine: Pick<Machine, "update">): OfferedUpdate | null => {
  const { check, phase, status } = machine.update;
  if (!isOfferedUpdate(check) || updateInProgress(phase)) return null;
  const receipt = status?.latestReceipts;
  const sameCompletedOffer =
    receipt != null &&
    (receipt.planId === check.planId ||
      (receipt.install?.targetSemVer != null &&
        receipt.install.targetSemVer === check.targetSemVer)) &&
    (receipt.successorHealth?.healthy === true ||
      (!receipt.successorHealth && receipt.install?.succeeded === true));
  if (sameCompletedOffer) return null;
  if (phase === "succeeded" && !receipt) return null;
  return check;
};

export function dialogWords(dialogs: readonly SeatDialogSnapshot[]) {
  const w = dialogs.find((x) => x.isModal) ?? dialogs[0];
  if (!w) return "a dialog";
  const title = w.title.trim();
  const body = w.bodyText.trim();
  const named = title ? `"${title}"` : "a dialog";
  const says = body ? `${named}: "${body}"` : `${named}, whose text could not be read`;
  const buttons = w.buttons.map((button) => button.text.trim()).filter(Boolean);
  return `${says} (window ${w.hwndHex}${buttons.length ? `, buttons: ${buttons.join(", ")}` : ""})`;
}

export function attention(machine: Machine | DiscoveryMachine): string[] {
  const out: string[] = [];
  const plan = planWaits(machine);
  if (plan) out.push(updatePlanRefusal(plan) ?? `Update ${plan.targetSemVer} waits for you`);
  else {
    const failure = updateFailure(machine.update);
    if (failure) out.push(failure);
  }
  for (const session of machine.revit.sessions ?? [])
    if (session.row.dialogs?.length)
      out.push(`Revit ${session.row.revitMajorYear} waits on ${dialogWords(session.row.dialogs)}`);
  return out;
}
