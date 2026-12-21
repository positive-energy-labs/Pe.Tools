import {
  attention,
  invocationOutcome,
  navigationSnapshotSchema,
  noticeRowSchema,
  routeAddress,
  type ActionReceipt,
  type Machine,
  type RegisterRow,
} from "@pe/host-contracts/agent";
import { z } from "zod";

import { summarizeFailure } from "@pe/host-contracts/failure-summary";
import type { OutwardSend } from "@pe/host-contracts/outward-sends";

type NoticeRow = z.infer<typeof noticeRowSchema>;

type NavigationSnapshot = z.infer<typeof navigationSnapshotSchema>;
type NavigationWork = NavigationSnapshot["works"][number];

/**
 * A row as built. Its revision is its source's own durable counter (a
 * receipt's revision, a Work's revision), so a host restart moves no revision and raises no card.
 */
type NoticeDraft = Omit<NoticeRow, "act"> & Partial<Pick<NoticeRow, "act">>;

export interface NoticeSources {
  /** Action receipts with their envelope's revision. */
  readonly receipts: readonly { readonly revision: number; readonly action: ActionReceipt }[];
  readonly works: readonly NavigationWork[];
  readonly machine: Machine | null;
  readonly outwardSends?: readonly OutwardSend[];
}

/** Outward sends stay visible for seven days. */
const OUTWARD_SEND_FOR_MS = 7 * 24 * 3_600_000;

/** Who admitted the action, in words: a principal, never a password. */
const callerWord = (caller: ActionReceipt["caller"]) =>
  caller.kind === "pea"
    ? "Pea"
    : caller.kind === "page"
      ? "a Page"
      : caller.kind === "external-mcp"
        ? caller.label
        : caller.kind;

const RECEIPT_GROUP: Partial<Record<ActionReceipt["state"], NoticeDraft["group"]>> = {
  unknown: "waits",
  incomplete: "waits",
  running: "working",
  failed: "failed",
};

function receiptRow({
  revision,
  action: receipt,
}: NoticeSources["receipts"][number]): NoticeDraft | null {
  const who = callerWord(receipt.caller);
  // A known refusal reads as stale or refused, with its reason. An incomplete act
  // whose last step was refused still waits on the person, because its earlier steps changed
  // something (an acquisition's local copies) that needs cleanup before it runs again.
  const last = receipt.steps?.at(-1);
  const refusedTail =
    receipt.state === "incomplete" && last?.state === "failed" && last.notDispatched === true;
  const refused = (receipt.state === "failed" && receipt.notDispatched === true) || refusedTail;
  const result = receipt.key === "instances.cleanup" && "result" in receipt ? receipt.result : null;
  const kept =
    result && typeof result === "object" && "kept" in result && Array.isArray(result.kept)
      ? result.kept.filter((path): path is string => typeof path === "string")
      : [];
  const group = RECEIPT_GROUP[receipt.state] ?? (kept.length ? "unread" : undefined);
  if (!group) return null;
  if (receipt.state === "running")
    return {
      key: `action:${receipt.id}`,
      group,
      revision,
      verb: receipt.state,
      what: receipt.key === "instances.open" ? "Opening model" : receipt.key,
      where: who,
      says:
        receipt.key === "instances.open"
          ? last?.key === "instances.open.start"
            ? "Starting Revit…"
            : "Waiting for the model to open in Revit…"
          : null,
      at: receipt.startedAt,
      url: null,
    };
  const failure =
    "error" in receipt
      ? summarizeFailure(receipt.error)
      : {
          summary:
            receipt.state === "succeeded"
              ? "Cleanup finished with kept files."
              : "The outcome is not known. Check Revit before running it again.",
          door: null,
          detail: null,
        };
  return {
    key: `action:${receipt.id}`,
    group,
    revision,
    verb: refused
      ? invocationOutcome(receipt).state === "stale"
        ? "stale"
        : "refused"
      : receipt.state,
    what: receipt.key,
    where: who,
    says: `${refused && "error" in receipt ? receipt.error : failure.summary}${refusedTail ? " Earlier steps already changed something; clean up before running it again." : ""}`,
    at: receipt.startedAt,
    // The failure's door is the row's address; a receipt itself has no page yet.
    url: failure.door
      ? `${routeAddress("settings").link({ section: failure.door.section })}${failure.door.hash ? `#${failure.door.hash}` : ""}`
      : null,
    ...(failure.door ? {} : { refusal: "No address yet: this receipt has no page" }),
    ...(failure.detail || kept.length
      ? {
          detail: [failure.detail, kept.length ? `kept: ${kept.join(", ")}` : null]
            .filter(Boolean)
            .join("\n"),
        }
      : {}),
  };
}

function nativeTouchedRows(receipt: ActionReceipt): NoticeDraft[] {
  return receipt.steps.flatMap((step): NoticeDraft[] => {
    if ((step.transport !== "bridge" && !("opReceipt" in step)) || step.state === "running")
      return [];
    if (
      step.transport === "bridge" &&
      !step.touched &&
      (step.bridgeReply === "missing-touched" || step.bridgeReply === "invalid-touched")
    )
      return [
        {
          key: `native:${step.id}`,
          group: "failed" as const,
          revision: 0,
          verb: step.bridgeReply,
          what: step.key,
          where: callerWord(receipt.caller),
          says:
            step.bridgeReply === "missing-touched"
              ? "Revit answered without a touched value. Its document changes were not reported."
              : "Revit answered with an invalid touched value. Its document changes could not be decoded.",
          at: receipt.startedAt,
          url: null,
          refusal: "No address yet: this receipt has no page",
        },
      ];
    const failedWrite = step.touched?.kind === "wrote" && step.state !== "succeeded";
    if (
      !step.touched ||
      (!failedWrite && !["restoreFailed", "unknown"].includes(step.touched.kind))
    )
      return [];
    const touched = step.touched;
    return [
      {
        // One card per native step, even when the parent receipt advances after its terminal.
        key: `native:${step.id}`,
        group: "failed" as const,
        revision: 0,
        verb: touched.kind,
        what: step.key,
        where: callerWord(receipt.caller),
        says:
          touched.kind === "restoreFailed"
            ? "Revit could not restore the captured view. Check its view settings."
            : touched.kind === "wrote"
              ? "Revit changed the document even though this step did not succeed. Check Revit before running it again."
              : touched.kind === "unknown" && touched.reason === "process-exit"
                ? "Revit exited before answering. It may have changed the model; the outcome is unknown."
                : "The native call's changes are unknown. Check Revit before running it again.",
        detail: JSON.stringify(touched),
        at: receipt.startedAt,
        url: null,
        refusal: "No address yet: this receipt has no page",
      },
    ];
  });
}

/** Project current Register items from the owner snapshots and the publication clock. */
function identify(
  row: NoticeDraft,
  source?: NoticeSources["receipts"][number],
  threadId: string | null = null,
): RegisterRow {
  const action = source?.action;
  return {
    ...row,
    act: row.act ?? null,
    threadId,
    author: action?.caller ?? null,
    target: action?.target ?? null,
    delivery:
      row.group === "working" || row.verb === "review"
        ? "quiet"
        : row.group === "waits"
          ? "ask"
          : "terminal",
  };
}

export function buildRuns(sources: NoticeSources, now: number): RegisterRow[] {
  const rows: RegisterRow[] = [
    ...(sources.machine ? attention(sources.machine) : []).map((line) =>
      identify({
        key: `machine:${line}`,
        group: "waits" as const,
        revision: 0,
        verb: "machine",
        what: line,
        where: "this computer",
        says: null,
        at: null,
        url: routeAddress("settings").link(),
      }),
    ),
    ...sources.receipts.flatMap((receipt) => {
      const caller = receipt.action.caller;
      const threadId = caller.kind === "pea" ? caller.thread : null;
      const parent = receiptRow(receipt);
      return [
        ...(parent ? [identify(parent, receipt, threadId)] : []),
        ...nativeTouchedRows(receipt.action).map((row) => identify(row, receipt, threadId)),
      ];
    }),
    ...(sources.outwardSends ?? [])
      .filter((send) => now - Date.parse(send.at) <= OUTWARD_SEND_FOR_MS)
      .map((send) =>
        identify({
          key: "outward:" + send.id,
          group: "unread",
          revision: 0,
          verb: "sent",
          what: send.file,
          where: send.service,
          says:
            send.payer === "unknown"
              ? `Sent ${send.file} to ${send.service} (${send.pages}).`
              : `Attempted to send ${send.file} to ${send.service} (${send.pages}). Payer: ${send.payer === "firm-key" ? "firm key" : "personal key"}.`,
          at: send.at,
          url: null,
        }),
      ),
    // Staged Work includes human edits and scope choices; it carries no proposal-actor count.
    ...sources.works
      .filter((work) => work.staged > 0)
      .map((work) =>
        identify({
          key: `work:${work.id}`,
          group: "waits" as const,
          revision: work.revision ?? 0,
          verb: "review",
          what: work.label,
          where: work.context,
          says: `${work.staged} staged change${work.staged === 1 ? "" : "s"} to review`,
          at: null,
          url: work.url,
          ...(work.url ? {} : { refusal: work.reason ?? "No resumable destination" }),
        }),
      ),
  ];
  return rows;
}
