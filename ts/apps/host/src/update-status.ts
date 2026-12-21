import {
  CLOSE_REVIT,
  type updateEvidence,
  type FinalUpdateOutcome,
  type UpdateLifecycle,
  type UpdateOutcome,
  type UpdateProgress,
  type UpdateResult,
} from "@pe/host-contracts/agent";
import type { z } from "zod";
import type { Envelope, UpdateReceipt } from "@pe/host-contracts/pe-revit-contract";
import type { UpdateFact } from "./update-reader-contract.ts";
import type { Admission, HistoryEntry, Receipt } from "./update-record.ts";

const UPDATE_EVIDENCE_MS = 30_000;
const RESULT_MS = 120_000;
export const bannerVisible = (shownAt: string | null | undefined, at: number) =>
  !shownAt || at - Date.parse(shownAt) < RESULT_MS;
export const previousResultsAt = (previous: readonly HistoryEntry[], at: number) =>
  previous.flatMap(({ record, abandoned }) =>
    settledState(record) && bannerVisible(record.bannerShownAtUtc, at)
      ? [{ result: resultOf(record), abandoned }]
      : [],
  );
export const after = (at: string, ms: number) => new Date(Date.parse(at) + ms).toISOString();
export function shortenWait(record: Admission, at: string): Admission {
  const deadline = after(at, UPDATE_EVIDENCE_MS);
  return {
    ...record,
    deadlineAtUtc: deadline < record.deadlineAtUtc ? deadline : record.deadlineAtUtc,
  };
}

export function settledState(record: Admission) {
  const { status } = interpretUpdate(record);
  return status === "pending" || status === "handoff" ? null : status;
}

/** Interpret the complete pinned SDK snapshot once, before projecting it to any surface. */
export function interpretUpdate(
  record: Pick<Admission, "receiptError" | "launchFailure" | "progress"> & {
    receipt: Pick<Receipt, "legs" | "state" | "outcome"> | null;
  },
): UpdateOutcome {
  const { progress, receipt, launchFailure, receiptError } = record;
  const beforeInstall = { kind: "not-attempted", reason: null } as const;
  if (!progress && !receipt)
    return launchFailure
      ? { status: "failed", evidence: { ...beforeInstall, reason: launchFailure } }
      : { status: "pending", evidence: null };

  const state = progress?.state ?? receipt!.state;
  const install = receipt?.legs.findLast((entry) => entry.name === "install");
  const successor = receipt?.legs.findLast((entry) => entry.name === "successor");
  const done = receipt?.legs.findLast((entry) => entry.name === "done");
  const handedOff = progress
    ? !!progress.stub && progress.phases.some((step) => step.phase === "handoff")
    : receipt?.legs.some(({ name, status }) => name === "handoff" && status === "ok");
  const exit = progress?.exitCode ?? install?.exitCode;
  const installed =
    (exit === 0 || exit === 3010) &&
    (progress
      ? !!progress.installer
      : install?.status === "ok" && receipt?.outcome.installation === "ok");
  // decodeUpdateProgress requires the full phase sequence and authenticated successor
  // for ok. A failed version check can still carry a measured host-start.
  const healthy = progress
    ? state === "ok"
    : successor?.status === "ok" && receipt?.outcome.successor === "ok";
  const installFailed = progress ? exit != null && !installed : install?.status === "failed";
  const attempted: z.infer<typeof updateEvidence> = {
    kind: "attempted",
    reason: null,
    installation: installed ? "succeeded" : installFailed ? "failed" : "not-confirmed",
    restart: healthy
      ? "succeeded"
      : successor?.status === "failed" ||
          (state === "failed" && progress?.code === "update.recovery-incomplete")
        ? "failed"
        : !successor && done
          ? "not-attempted"
          : "not-confirmed",
  };
  const evidence =
    (!handedOff && !install) || install?.status === "refused" || install?.status === "none"
      ? beforeInstall
      : attempted;
  if (state === "running")
    return {
      status:
        handedOff && !install && (!progress || progress.phases.at(-1)?.phase === "handoff")
          ? "handoff"
          : "pending",
      evidence,
    };
  const failed = (reason: string): FinalUpdateOutcome => ({
    status: "failed",
    evidence: { ...evidence, reason },
  });
  if (state === "abandoned") return failed("The installer stopped before reporting all results.");
  if (state === "refused")
    return {
      status: "refused",
      evidence: {
        ...evidence,
        reason:
          progress?.code === "update.revit-blocks" || receiptError === CLOSE_REVIT
            ? CLOSE_REVIT
            : "The installer declined the update. Check for updates again.",
      },
    };
  if (install?.status === "refused") return failed("The installer declined to start the update.");
  if (installFailed) return failed("The installer could not install the update.");
  if (!installed) {
    if (
      progress?.code === "update.download-failed" ||
      receipt?.legs.some((leg) => leg.name === "download" && leg.status === "failed")
    )
      return failed("Tools could not download or verify the update.");
    return failed(
      evidence.kind === "attempted"
        ? "Tools could not confirm the installer result."
        : "Pe.Tools could not prepare the update.",
    );
  }
  if (!healthy)
    return failed(
      "Pe.Tools could not verify the restarted app. Open Pe.Tools from the Start menu.",
    );
  if (state !== "ok" || (!progress && done?.status !== "ok" && done?.status !== "warning"))
    return failed("Pe.Tools could not confirm the final update result.");

  const verified = { kind: "attempted", installation: "succeeded", restart: "succeeded" } as const;
  return receipt?.outcome.restoration === "incomplete" || done?.status === "warning"
    ? {
        status: "warning",
        evidence: { ...verified, reason: "The update finished with a recovery warning." },
      }
    : { status: "ok", evidence: { ...verified, reason: null } };
}

function attemptOf(record: Admission) {
  return {
    requestId: record.requestId,
    version: record.candidate,
    startedAtUtc: record.admittedAtUtc,
    source: record.source,
  };
}

function finishedAt(record: Admission) {
  return (
    ((record.progress ?? record.receipt)?.state === "abandoned"
      ? null
      : (record.progress?.phases.at(-1)?.observedAtUtc ??
        record.receipt?.legs.at(-1)?.observedAtUtc)) ??
    record.receiptObservedAtUtc ??
    record.admittedAtUtc
  );
}

function elapsedBetween(from: string, to: string) {
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : null;
}

function resultOf(record: Admission): UpdateResult {
  const finishedAtUtc = finishedAt(record);
  const outcome = interpretUpdate(record);
  if (outcome.status === "pending" || outcome.status === "handoff")
    throw Error("An update result requires a terminal outcome.");
  return { ...attemptOf(record), state: "result", finishedAtUtc, outcome };
}

export function lifecycle(
  record: Admission,
  phase: UpdateProgress["state"],
  at: number,
  dismissed: boolean,
): UpdateLifecycle {
  const outcome = interpretUpdate(record);
  if (outcome.status !== "pending" && outcome.status !== "handoff") return resultOf(record);
  const base = attemptOf(record);
  if (phase === "handing-off" || phase === "host-stopping")
    return { ...base, state: phase, outcome };
  return {
    ...base,
    state: phase,
    dialog:
      at < Date.parse(record.deadlineAtUtc) ? "blocking" : dismissed ? "dismissed" : "dismissible",
    deadlineAtUtc: record.deadlineAtUtc,
    outcome,
  };
}

export function settledFact(record: Admission, state: FinalUpdateOutcome["status"]): UpdateFact {
  const finishedAtUtc = finishedAt(record);
  const failed = record.receipt?.legs.find(({ status }) =>
    ["failed", "refused", "unproven", "unobserved", "incomplete", "warning"].includes(status),
  );
  const exitCode = record.progress?.exitCode ?? failed?.exitCode ?? null;
  const phase =
    exitCode && exitCode !== 3010
      ? "install"
      : record.progress?.phases.findLast((step) => step.phase !== "done")?.phase;
  return {
    kind: "settled",
    requestId: record.requestId,
    state,
    version: record.candidate,
    fromVersion: record.fromVersion,
    finishedAtUtc,
    elapsedMs:
      record.sdkOnly || (record.progress ?? record.receipt)?.state === "abandoned"
        ? null
        : elapsedBetween(record.admittedAtUtc, finishedAtUtc),
    receipt: record.progress ?? record.receipt,
    detail: record.progress?.detail ?? record.receipt?.legs.at(-1)?.detail ?? null,
    automatic: record.sdkOnly ? null : record.source === "automatic",
    failedLeg: state === "ok" ? null : (failed?.name ?? phase ?? null),
    exitCode: state === "ok" ? null : exitCode,
  };
}

export function said(envelope: Envelope<unknown>) {
  return (
    envelope.diagnostics.map((d) => `${d.code}: ${d.detail}`).join("; ") ||
    `SDK exit ${envelope.exitCode}`
  );
}

export function failureDiagnostic(
  receipt: UpdateReceipt,
  envelope: Envelope<unknown>,
  response?: { code?: string | null; detail?: string | null },
) {
  if (
    receipt.state === "refused" &&
    (response?.code === "update.revit-blocks" ||
      envelope.diagnostics.some(({ code }) => code === "update.revit-blocks"))
  )
    return CLOSE_REVIT;
  if (receipt.state !== "failed" && receipt.state !== "abandoned") return null;
  if (response?.detail) return `${response.code ?? "update.failed"}: ${response.detail}`;
  return envelope.diagnostics.length ? said(envelope) : null;
}
