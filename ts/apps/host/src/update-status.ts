import {
  INSTALL_FAILED,
  updateEvidence,
  type FinalUpdateOutcome,
  type UpdateLifecycle,
  type UpdateOutcome,
  type UpdateProgress,
  type UpdateResult,
  type UpdateVerdict,
} from "@pe/host-contracts/agent";
import { z } from "zod";

import { type Envelope, type UpdateReceipt } from "@pe/host-contracts/pe-revit-contract";
import { basename } from "node:path";

import type { HistoryEntry, StoredUpdate } from "./update-record.ts";

import type { UpdateFact } from "./update-reader-contract.ts";
import { type Admission, type leg, type Receipt, type ReceiptLeg } from "./update-record.ts";

type UpdateEvidence = z.infer<typeof updateEvidence>;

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
function legStage(name: z.infer<typeof leg>["name"]): number {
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

const verdicts = {
  admission: { refused: "failed" },
  download: { ok: "succeeded", failed: "failed" },
  stop: { ok: "succeeded", failed: "failed" },
  failure: { failed: "failed" },
  handoff: { ok: "succeeded" },
  install: {
    none: "not-attempted",
    started: "not-confirmed",
    ok: "succeeded",
    failed: "failed",
    refused: "not-attempted",
    unobserved: "not-confirmed",
  },
  relaunch: { waiting: "not-confirmed", ok: "succeeded", failed: "failed" },
  reopen: { ok: "succeeded", failed: "failed" },
  successor: { ok: "succeeded", failed: "failed", unproven: "not-confirmed" },
  restore: { ok: "succeeded", incomplete: "failed" },
  timings: { failed: "failed" },
  done: { ok: "succeeded", warning: "not-confirmed" },
} as const satisfies {
  [Entry in ReceiptLeg as Entry["name"]]: Record<Entry["status"], UpdateVerdict>;
};

function recordedVerdict(entry: ReceiptLeg) {
  // Keep each lookup coupled to the schema for that leg.
  switch (entry.name) {
    case "admission":
      return verdicts.admission[entry.status];
    case "download":
      return verdicts.download[entry.status];
    case "failure":
      return verdicts.failure[entry.status];
    case "handoff":
      return verdicts.handoff[entry.status];
    case "install":
      return verdicts.install[entry.status];
    case "relaunch":
      return verdicts.relaunch[entry.status];
    case "successor":
      return verdicts.successor[entry.status];
    case "restore":
      return verdicts.restore[entry.status];
    case "timings":
      return verdicts.timings[entry.status];
    case "done":
      return verdicts.done[entry.status];
    case "stop":
      return verdicts.stop[entry.status];
    case "reopen":
      return verdicts.reopen[entry.status];
  }
}

const legVerdict = (entry: ReceiptLeg | undefined): UpdateVerdict =>
  entry ? recordedVerdict(entry) : "not-attempted";

export function settledState(record: Admission) {
  const { status } = interpretUpdate(record);
  return status === "pending" || status === "handoff" ? null : status;
}

/** Interpret the complete pinned SDK snapshot once, before projecting it to any surface. */
export function interpretUpdate(record: Admission): UpdateOutcome {
  const receipt = record.receipt;
  const details = evidence(record);
  const finish = (
    status: FinalUpdateOutcome["status"],
    reason = details.reason,
  ): FinalUpdateOutcome =>
    status === "ok"
      ? { status, evidence: { ...details, reason: null } }
      : {
          status,
          evidence: { ...details, reason: reason ?? "Pe.Tools could not prepare the update." },
        };
  if (!receipt)
    return record.launchFailure
      ? finish("failed", record.launchFailure)
      : { status: "pending", evidence: null };
  const install = receipt.legs.findLast(
    (entry): entry is Extract<z.infer<typeof leg>, { name: "install" }> => entry.name === "install",
  );
  if (receipt.state === "running") {
    return receipt.legs.some(({ name }) => name === "handoff") && !install
      ? { status: "handoff", evidence: details }
      : { status: "pending", evidence: details };
  }
  if (receipt.state === "abandoned")
    return finish("failed", "The installer stopped before reporting all results.");
  if (receipt.state === "refused")
    return finish("refused", "The installer declined to start the update.");
  if (install?.status === "refused")
    return finish("failed", "The installer declined to start the update.");
  if (install?.status === "unobserved")
    return finish("failed", "Tools could not confirm the installer result.");
  if (install?.status === "failed") return finish("failed", INSTALL_FAILED);
  if (receipt.state === "ok") {
    return receipt.outcome.restoration === "incomplete" ||
      receipt.legs.findLast(({ name }) => name === "done")?.status === "warning"
      ? finish("warning", "Pe.Tools installed the update, but recovery was incomplete.")
      : finish("ok");
  }
  return finish("failed");
}

function evidence(record: Admission): UpdateEvidence {
  const receipt = record.receipt;
  const legs = receipt?.legs ?? [];
  const last = (name: ReceiptLeg["name"], argument: string | null = null) =>
    legs.findLast((entry) => entry.name === name && entry.argument === argument);
  const status = (name: ReceiptLeg["name"], argument: string | null = null) =>
    last(name, argument)?.status;
  const install = legs.findLast(
    (entry): entry is Extract<ReceiptLeg, { name: "install" }> => entry.name === "install",
  );
  const sources = [
    ...new Set([
      ...(receipt?.reopen ?? []),
      ...legs.filter((leg) => leg.name === "reopen").map(({ argument }) => argument),
    ]),
  ];
  const reopenVerdicts = sources.map((source) => legVerdict(last("reopen", source)));
  // A missing stop leg does not say whether Revit exited independently.
  const closure = record.revits.map(({ pid, label }) => ({
    session: label,
    verdict:
      status("stop", String(pid)) === "ok"
        ? ("succeeded" as const)
        : status("stop", String(pid)) || legs.some(({ name }) => name === "stop")
          ? ("not-confirmed" as const)
          : ("not-attempted" as const),
  }));
  const documents = sources
    .filter((_, index) => reopenVerdicts[index] === "failed")
    .map(
      (name) =>
        record.reopenNames.find(({ source }) => source === name)?.title ??
        basename(name.replaceAll("\\", "/")),
    );
  let reason =
    record.launchFailure ??
    (install?.status === "refused" ? "The installer declined to start the update." : null);
  if (!reason && !install) {
    if (receipt?.state === "refused") reason = "The installer declined to start the update.";
    else if (status("download") === "failed")
      reason = "Tools could not download or verify the update.";
    else if (legs.some(({ name, status }) => name === "stop" && status === "failed"))
      reason = "Tools could not finish preparing Revit for the update.";
    else if (receipt?.state === "abandoned")
      reason = "The installer stopped before reporting all results.";
    else if (receipt?.state === "failed") reason = "Pe.Tools could not prepare the update.";
  }
  const context = { closure, reason };
  if (
    install?.status === "refused" ||
    install?.status === "none" ||
    (!legs.some(({ name }) => name === "handoff") && !install)
  )
    return { ...context, kind: install?.status === "none" ? "up-to-date" : "not-attempted" };
  const relaunch = legs.filter(({ name }) => name === "relaunch");
  const successor = legs.findLast(({ name }) => name === "successor");
  const restart =
    successor?.status === "failed" && /^pid \d+ /.test(successor.detail ?? "")
      ? "not-ready"
      : successor
        ? recordedVerdict(successor)
        : status("done")
          ? "not-attempted"
          : "not-confirmed";
  return {
    ...context,
    kind: "attempted",
    installation: install ? verdicts.install[install.status] : "not-confirmed",
    revitStart: relaunch.some(({ status }) => status === "failed")
      ? "failed"
      : !relaunch.length && (receipt?.restartYears.length || sources.length)
        ? "not-confirmed"
        : legVerdict(relaunch.at(-1)),
    reopening: documents.length
      ? { verdict: "failed", documents: [...new Set(documents)] }
      : {
          verdict: !sources.length
            ? "not-attempted"
            : reopenVerdicts.every((verdict) => verdict === "succeeded")
              ? "succeeded"
              : "not-confirmed",
        },
    restart,
  };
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
  const base = { ...attemptOf(record), revitWindows: record.revits.length };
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
          ({ status }) => status === "failed" || status === "refused" || status === "warning",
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
