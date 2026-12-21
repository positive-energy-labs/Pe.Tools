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
import type {
  Admission,
  HistoryEntry,
  Receipt,
  ReceiptLeg,
  StoredUpdate,
} from "./update-record.ts";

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

// Both the apply reply and journal carry snapshots of the same request.
function legStage(name: ReceiptLeg["name"]): number {
  switch (name) {
    case "download":
      return 0;
    case "admission":
      return 1;
    case "stop":
      return 2;
    case "failure":
      return 3;
    case "handoff":
      return 4;
    case "install":
      return 5;
    case "relaunch":
    case "reopen":
    case "successor":
    case "restore":
    case "timings":
      return 6; // Restoration and successor health are observed independently.
    case "done":
      return 7;
  }
}

function receiptStage(receipt: Receipt) {
  return Math.max(-1, ...receipt.legs.map(({ name }) => legStage(name)));
}

export function mergeReceipt(
  record: Admission,
  receipt: Receipt,
  at: string,
  receiptError: string | null,
): Admission {
  if (settledState(record)) return record;
  const held = record.receipt;
  if (held && receipt.state === "running") {
    const stage = receiptStage(receipt) - receiptStage(held);
    if (stage < 0 || (stage === 0 && receipt.legs.length < held.legs.length)) return record;
    if (JSON.stringify(held) === JSON.stringify(receipt) && record.receiptError === receiptError)
      return record;
  }
  return { ...record, receipt, receiptObservedAtUtc: at, receiptError };
}

export function settledState(record: Admission) {
  const { status } = interpretUpdate(record);
  return status === "pending" || status === "handoff" ? null : status;
}

/** Interpret the complete pinned SDK snapshot once, before projecting it to any surface. */
export function interpretUpdate(
  record: Pick<Admission, "receiptError" | "launchFailure"> & {
    receipt: Pick<Receipt, "legs" | "state" | "outcome"> | null;
  },
): UpdateOutcome {
  const { receipt, launchFailure, receiptError } = record;
  const beforeInstall = { kind: "not-attempted", reason: null } as const;
  if (!receipt)
    return launchFailure
      ? { status: "failed", evidence: { ...beforeInstall, reason: launchFailure } }
      : { status: "pending", evidence: null };

  const { legs, outcome, state } = receipt;
  const install = legs.findLast((entry) => entry.name === "install");
  const successor = legs.findLast((entry) => entry.name === "successor");
  const done = legs.findLast((entry) => entry.name === "done");
  const handedOff = legs.some(({ name }) => name === "handoff");
  // In 0.7.43–47, even a failed health probe can produce state "ok" and done "warning".
  // Only the SDK's successor leg attests the authenticated probe for the new host PID.
  const installed =
    install?.status === "ok" &&
    (install.exitCode === 0 || install.exitCode === 3010) &&
    outcome.installation === "ok";
  const healthy = successor?.status === "ok" && outcome.successor === "ok";
  const attempted: z.infer<typeof updateEvidence> = {
    kind: "attempted",
    reason: null,
    installation: installed
      ? "succeeded"
      : install?.status === "failed"
        ? "failed"
        : "not-confirmed",
    restart: healthy
      ? "succeeded"
      : successor?.status === "failed"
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
      status: handedOff && !install ? "handoff" : "pending",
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
          receiptError === CLOSE_REVIT
            ? CLOSE_REVIT
            : "The installer declined the update. Check for updates again.",
      },
    };
  if (install?.status === "refused") return failed("The installer declined to start the update.");
  if (install?.status === "failed") return failed("The installer could not install the update.");
  if (!installed) {
    if (legs.some((leg) => leg.name === "download" && leg.status === "failed"))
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
  if (state !== "ok" || !done) return failed("Pe.Tools could not confirm the final update result.");

  const verified = { kind: "attempted", installation: "succeeded", restart: "succeeded" } as const;
  return outcome.restoration === "incomplete" || done.status === "warning"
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
    (record.receipt?.state === "abandoned" ? null : record.receipt?.legs.at(-1)?.observedAtUtc) ??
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

function settledFact(record: Admission, state: FinalUpdateOutcome["status"]): UpdateFact {
  const failed =
    state === "ok"
      ? undefined
      : record.receipt?.legs.find(
          ({ status }) =>
            status === "failed" ||
            status === "refused" ||
            status === "unproven" ||
            status === "unobserved" ||
            status === "incomplete" ||
            status === "warning",
        );
  return {
    kind: "settled",
    requestId: record.requestId,
    state,
    version: record.candidate,
    fromVersion: record.fromVersion,
    elapsedMs:
      record.sdkOnly || record.receipt?.state === "abandoned"
        ? null
        : elapsedBetween(record.admittedAtUtc, finishedAt(record)),
    receipt: record.receipt,
    detail: record.receipt?.legs.at(-1)?.detail ?? null,
    automatic: record.sdkOnly ? null : record.source === "automatic",
    failedLeg: failed?.name ?? null,
    exitCode: failed?.exitCode ?? null,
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

export function announceSettlements(
  fact: ((fact: UpdateFact) => void) | undefined,
  before: StoredUpdate | undefined,
  after: StoredUpdate | undefined,
) {
  if (!fact || !after) return;
  const records = (state: StoredUpdate | undefined) => [
    ...(state && "requestId" in state ? [state] : []),
    ...(state?.previous ?? []).map(({ record }) => record),
  ];
  const prior = new Map(records(before).map((record) => [record.requestId, settledState(record)]));
  // Loading after a restart can replay a fact. Receipt export deduplicates by request ID.
  for (const record of records(after)) {
    const status = settledState(record);
    if (status && status !== prior.get(record.requestId)) fact(settledFact(record, status));
  }
}
