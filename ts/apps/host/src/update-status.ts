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
import type { Envelope, UpdateReceipt } from "@pe/host-contracts/pe-revit-contract";
import { basename } from "node:path";
import type { z } from "zod";
import type { UpdateFact } from "./update-reader-contract.ts";
import {
  legSpec,
  type Admission,
  type HistoryEntry,
  type Receipt,
  type ReceiptLeg,
  type StoredUpdate,
} from "./update-record.ts";

type UpdateEvidence = z.infer<typeof updateEvidence>;

const UPDATE_EVIDENCE_MS = 30_000;
const RESULT_MS = 120_000;
const DECLINED = "The installer declined to start the update.";
const ABANDONED = "The installer stopped before reporting all results.";
const PREPARE_FAILED = "Pe.Tools could not prepare the update.";

export const bannerVisible = (shownAt: string | null | undefined, at: number) =>
  !shownAt || at - Date.parse(shownAt) < RESULT_MS;
export const after = (at: string, ms: number) => new Date(Date.parse(at) + ms).toISOString();
export function shortenWait(record: Admission, at: string): Admission {
  const deadline = after(at, UPDATE_EVIDENCE_MS);
  return deadline < record.deadlineAtUtc ? { ...record, deadlineAtUtc: deadline } : record;
}

const receiptStage = (receipt: Receipt) =>
  Math.max(-1, ...receipt.legs.map(({ name }) => legSpec[name].stage));
const recordedVerdict = (entry: ReceiptLeg): UpdateVerdict =>
  (legSpec[entry.name].verdicts as Record<string, UpdateVerdict>)[entry.status]!;
const legVerdict = (entry: ReceiptLeg | undefined): UpdateVerdict =>
  entry ? recordedVerdict(entry) : "not-attempted";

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
export function interpretUpdate(record: Admission): UpdateOutcome {
  const receipt = record.receipt;
  if (!receipt && !record.launchFailure) return { status: "pending", evidence: null };
  const legs = receipt?.legs ?? [];
  const install = legs.findLast(
    (entry): entry is Extract<ReceiptLeg, { name: "install" }> => entry.name === "install",
  );
  const details = evidence(record, legs, install);
  const finish = (
    status: FinalUpdateOutcome["status"],
    reason = details.reason,
  ): FinalUpdateOutcome =>
    status === "ok"
      ? { status, evidence: { ...details, reason: null } }
      : { status, evidence: { ...details, reason: reason ?? PREPARE_FAILED } };
  if (!receipt) return finish("failed", record.launchFailure);
  if (receipt.state === "running")
    return legs.some(({ name }) => name === "handoff") && !install
      ? { status: "handoff", evidence: details }
      : { status: "pending", evidence: details };
  if (receipt.state === "abandoned") return finish("failed", ABANDONED);
  if (receipt.state === "refused") return finish("refused", DECLINED);
  if (install?.status === "refused") return finish("failed", DECLINED);
  if (install?.status === "unobserved")
    return finish("failed", "Tools could not confirm the installer result.");
  if (install?.status === "failed") return finish("failed", INSTALL_FAILED);
  if (receipt.state === "ok")
    return receipt.outcome.restoration === "incomplete" ||
      legs.findLast(({ name }) => name === "done")?.status === "warning"
      ? finish("warning", "Pe.Tools installed the update, but recovery was incomplete.")
      : finish("ok");
  return finish("failed");
}

function evidence(
  record: Admission,
  legs: readonly ReceiptLeg[],
  install: Extract<ReceiptLeg, { name: "install" }> | undefined,
): UpdateEvidence {
  const receipt = record.receipt;
  const last = (name: ReceiptLeg["name"], argument: string | null = null) =>
    legs.findLast((entry) => entry.name === name && entry.argument === argument);
  const status = (name: ReceiptLeg["name"], argument: string | null = null) =>
    last(name, argument)?.status;
  const hasStop = legs.some(({ name }) => name === "stop");
  // A missing stop leg does not say whether Revit exited independently.
  const closure: UpdateEvidence["closure"] = record.revits.map(({ pid, label }) => {
    const stop = status("stop", String(pid));
    return {
      session: label,
      verdict: stop === "ok" ? "succeeded" : stop || hasStop ? "not-confirmed" : "not-attempted",
    };
  });
  const reason =
    record.launchFailure ??
    (install?.status === "refused"
      ? DECLINED
      : !install
        ? status("download") === "failed"
          ? "Tools could not download or verify the update."
          : legs.some(({ name, status: s }) => name === "stop" && s === "failed")
            ? "Tools could not finish preparing Revit for the update."
            : null
        : null);
  const context = { closure, reason };
  if (
    install?.status === "refused" ||
    install?.status === "none" ||
    (!legs.some(({ name }) => name === "handoff") && !install)
  )
    return { ...context, kind: install?.status === "none" ? "up-to-date" : "not-attempted" };
  const sources = [
    ...new Set([
      ...(receipt?.reopen ?? []),
      ...legs.filter((entry) => entry.name === "reopen").map(({ argument }) => argument),
    ]),
  ];
  const reopened = sources.map((source) => [source, legVerdict(last("reopen", source))] as const);
  const failedDocs = [
    ...new Set(
      reopened
        .filter(([, verdict]) => verdict === "failed")
        .map(
          ([name]) =>
            record.reopenNames.find(({ source }) => source === name)?.title ??
            basename(name.replaceAll("\\", "/")),
        ),
    ),
  ];
  const relaunch = legs.filter(({ name }) => name === "relaunch");
  const successor = legs.findLast(({ name }) => name === "successor");
  return {
    ...context,
    kind: "attempted",
    installation: install ? legSpec.install.verdicts[install.status] : "not-confirmed",
    revitStart: relaunch.some(({ status: s }) => s === "failed")
      ? "failed"
      : !relaunch.length && (receipt?.restartYears.length || sources.length)
        ? "not-confirmed"
        : legVerdict(relaunch.at(-1)),
    reopening: failedDocs.length
      ? { verdict: "failed", documents: failedDocs }
      : {
          verdict: !sources.length
            ? "not-attempted"
            : reopened.every(([, verdict]) => verdict === "succeeded")
              ? "succeeded"
              : "not-confirmed",
        },
    restart:
      successor?.status === "failed" && /^pid \d+ /.test(successor.detail ?? "")
        ? "not-ready"
        : successor
          ? recordedVerdict(successor)
          : status("done")
            ? "not-attempted"
            : "not-confirmed",
  };
}

const attemptOf = (record: Admission) => ({
  requestId: record.requestId,
  version: record.candidate,
  startedAtUtc: record.admittedAtUtc,
  source: record.source,
});

const finishedAt = (record: Admission) =>
  (record.receipt?.state === "abandoned" ? null : record.receipt?.legs.at(-1)?.observedAtUtc) ??
  record.receiptObservedAtUtc ??
  record.admittedAtUtc;

const toResult = (record: Admission, outcome: FinalUpdateOutcome): UpdateResult => ({
  ...attemptOf(record),
  state: "result",
  finishedAtUtc: finishedAt(record),
  outcome,
});

export const previousResultsAt = (previous: readonly HistoryEntry[], at: number) =>
  previous.flatMap(({ record, abandoned }) => {
    if (!bannerVisible(record.bannerShownAtUtc, at)) return [];
    const outcome = interpretUpdate(record);
    return outcome.status === "pending" || outcome.status === "handoff"
      ? []
      : [{ result: toResult(record, outcome), abandoned }];
  });

export function lifecycle(
  record: Admission,
  phase: UpdateProgress["state"],
  at: number,
  dismissed: boolean,
): UpdateLifecycle {
  const outcome = interpretUpdate(record);
  if (outcome.status !== "pending" && outcome.status !== "handoff")
    return toResult(record, outcome);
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
  const ms = Date.parse(finishedAt(record)) - Date.parse(record.admittedAtUtc);
  return {
    kind: "settled",
    requestId: record.requestId,
    state,
    version: record.candidate,
    fromVersion: record.fromVersion,
    elapsedMs:
      record.sdkOnly || record.receipt?.state === "abandoned" || !Number.isFinite(ms) || ms < 0
        ? null
        : Math.round(ms),
    receipt: record.receipt,
    detail: record.receipt?.legs.at(-1)?.detail ?? null,
    automatic: record.sdkOnly ? null : record.source === "automatic",
    failedLeg: failed?.name ?? null,
    exitCode: failed?.exitCode ?? null,
  };
}

export const said = (envelope: Envelope<unknown>) =>
  envelope.diagnostics.map((d) => `${d.code}: ${d.detail}`).join("; ") ||
  `SDK exit ${envelope.exitCode}`;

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
