import {
  attention,
  invocationOutcome,
  routeAddress,
  scriptHoldResultSchema,
  type ActionReceipt,
  type Machine,
  type NavigationWork,
  type NoticeRow,
  type RegisterRow,
} from "@pe/agent-contracts";
import { DateTime } from "effect";
import type { SessionRef, SessionRow, SessionView } from "@pe/agent-contracts/pea-session";
import { summarizeFailure } from "@pe/host-contracts/failure-summary";
import type { StoredNotice } from "@pe/host-contracts/kinds";
import { EARLIER_WORK_PLACE, FIRM_HOME_PLACE, SETTING_WRITE_PLACE } from "./stored-notice-facts.ts";

/**
 * A row as built. Its revision is its source's own durable counter (a thread's last seq, a
 * receipt's revision, a Work's revision), so a host restart moves no revision and raises no card.
 */
type NoticeDraft = Omit<NoticeRow, "act"> & Partial<Pick<NoticeRow, "act">>;

export interface NoticeSources {
  readonly threads: readonly SessionRow[];
  readonly views?: ReadonlyMap<SessionRef, SessionView>;
  /** Action receipts with their envelope's revision. */
  readonly receipts: readonly { readonly revision: number; readonly action: ActionReceipt }[];
  readonly works: readonly NavigationWork[];
  readonly machine: Machine | null;
  /** `notices(machine)`: files refused as kept or discarded. */
  readonly stored: readonly StoredNotice[];
  /** False clears the live warning after the roots owner recovers; the durable audit remains. */
  readonly firmHomeUnavailable?: boolean;
}

/** A host-restart death leaves the feed after this long; Pea's thread list still holds it. */
const INTERRUPTED_FOR_MS = 24 * 3_600_000;
/** A held act leaves the feed after this long; its receipt still holds it. */
const HELD_FOR_MS = 24 * 3_600_000;

function threadRow(
  session: SessionRow,
  view: SessionView | undefined,
  now: number,
): NoticeDraft | null {
  const run = view?.runs.at(-1);
  const at = DateTime.formatIso(session.updatedAt);
  const revision = DateTime.toEpochMillis(session.updatedAt);
  const row = (group: NoticeDraft["group"], verb: string, says: string | null): NoticeDraft => ({
    key: `thread:${session.ref}${run ? `:${run.ref.turn}` : ""}`,
    group,
    revision,
    verb,
    what: session.title,
    where: view?.model.provider ?? "",
    says,
    at,
    url: routeAddress("chat").link({}, { thread: session.ref }),
  });
  if (["queued", "starting", "running"].includes(session.phase))
    return row("working", session.phase, null);
  if (session.phase === "waiting") return row("waits", "waiting", run?.reason ?? null);
  if (session.phase === "interrupted")
    return now - revision > INTERRUPTED_FOR_MS
      ? null
      : {
          ...row("interrupted", "interrupted", run?.reason ?? null),
          act: { kind: "resume", threadId: session.ref },
        };
  if (session.phase === "failed") {
    const failure = summarizeFailure(run?.reason ?? "The run failed.");
    return {
      ...row("failed", "failed", failure.summary),
      ...(failure.detail ? { detail: failure.detail } : {}),
    };
  }
  if (run?.phase !== "completed") return null;
  const says = view?.items
    .flatMap((item) =>
      item.kind === "assistant" && item.run.turn === run.ref.turn ? [item.text] : [],
    )
    .join("\n")
    .trim();
  return { ...row("unread", "done", says || null), act: { kind: "reply", threadId: session.ref } };
}

/** A stored-file notice leaves the feed after this long; its line stays, so it is never posted twice. */
const STORED_FOR_MS = 7 * 24 * 3_600_000;

/** A file that did not decode: discarded, or "can't read, kept" (ADR 0039 rule 1). */
function storedRow(
  notice: StoredNotice,
  now: number,
  firmHomeUnavailable?: boolean,
): NoticeDraft | null {
  if (
    firmHomeUnavailable === false &&
    notice.place === FIRM_HOME_PLACE &&
    notice.reason.startsWith("Firm home unavailable at ")
  )
    return null;
  // ponytail: a fixed window and no dismiss door; add a dismiss act when a person asks for one.
  if (now - Date.parse(notice.at) > STORED_FOR_MS) return null;
  if (notice.class === "sent")
    return {
      key: `stored:${notice.path}:${notice.sha256}`,
      group: "unread",
      revision: 0,
      verb: "sent",
      what: notice.path,
      where: notice.place,
      says: notice.reason,
      at: notice.at,
      url: null,
    };
  const kept = notice.class === "keep";
  if (notice.place === EARLIER_WORK_PLACE)
    return {
      key: `stored:${notice.path}:${notice.sha256}`,
      group: "failed",
      revision: 0,
      verb: "kept",
      what: notice.place,
      where: "this computer",
      says: notice.reason,
      at: notice.at,
      url: null,
      refusal: "This version no longer reads this folder",
      detail: notice.path,
    };
  if (notice.place === "Earlier Pea conversations")
    return {
      key: `stored:${notice.path}:${notice.sha256}`,
      group: "unread",
      revision: 0,
      verb: "kept",
      what: notice.place,
      where: "this computer",
      says: notice.reason,
      at: notice.at,
      url: null,
      detail: notice.path,
    };
  if (notice.place === SETTING_WRITE_PLACE)
    return {
      key: `stored:${notice.path}:${notice.sha256}`,
      group: "unread",
      revision: 0,
      verb: "saved",
      what: notice.place,
      where: notice.path,
      // The reason carries the writer and prior bytes; detail links the saved action.
      says: notice.reason,
      at: notice.at,
      url: routeAddress("settings").link(),
      detail: notice.reason.match(/Receipt [^.]+\./)?.[0],
      visibleDetail: notice.reason.match(/Receipt [^.]+\./)?.[0],
    };
  if (notice.place === FIRM_HOME_PLACE)
    return {
      key: `stored:${notice.path}:${notice.sha256}`,
      group: "failed",
      revision: 0,
      verb: "not found",
      what: notice.place,
      where: "this computer",
      says: notice.reason,
      at: notice.at,
      url: null,
      refusal:
        "Nothing to open: firm Pods, Pages, Catalogs, Settings and keys are off until it is found",
      detail: notice.reason,
    };
  return {
    key:
      `stored:${notice.path}:${notice.sha256}` +
      (notice.documentKey ? ":" + notice.documentKey : ""),
    group: "failed",
    // A model recovery identifies the document as well as the shared backup.
    revision: 0,
    verb: kept ? "kept" : "discarded",
    what: notice.place,
    where: "this computer",
    says: notice.documentKey
      ? notice.reason
      : kept
        ? `Can't read, kept: ${notice.reason}`
        : `Could not be read, so it was discarded: ${notice.reason}`,
    at: notice.at,
    url: null,
    refusal: notice.documentKey
      ? undefined
      : kept
        ? "No address yet: fix or remove the file by hand"
        : "Nothing to open: the file is gone",
    detail: notice.path,
  };
}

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

export function receiptHold(receipt: ActionReceipt) {
  const scriptResult =
    "result" in receipt
      ? receipt.result
      : "evidence" in receipt
        ? receipt.evidence?.result
        : undefined;
  const resultHeld =
    receipt.key === "scripting.execute"
      ? scriptHoldResultSchema.safeParse(scriptResult).data
      : undefined;
  const heldRefusal = receipt.refusal?.kind === "held" ? receipt.refusal : null;
  const origin = heldRefusal?.identity.origin ?? resultHeld?.heldDetails?.origin;
  return { heldRefusal, resultHeld, origin };
}

function receiptRow(
  { revision, action: receipt }: NoticeSources["receipts"][number],
  now: number,
  hold: ReturnType<typeof receiptHold>,
  threadLink: string | null,
): NoticeDraft | null {
  const pin = receipt.basis?.kind === "person-pin" ? receipt.basis : null;
  const who = pin ? `Page ${pin.page}, as the person who pinned it` : callerWord(receipt.caller);
  // A held act (ADR 0038) is one row that waits on the person, in its own words, never a failure.
  // A held send's one row is its `held` source, which carries Confirm; its receipt adds no second.
  const { heldRefusal, resultHeld, origin } = hold;
  if (heldRefusal || resultHeld)
    return now - Date.parse(receipt.startedAt) > HELD_FOR_MS
      ? null
      : {
          key: `action:${receipt.id}`,
          group: "waits",
          revision,
          verb: "held",
          what: receipt.key,
          where: who,
          says: resultHeld?.held ?? heldRefusal?.message ?? null,
          at: receipt.startedAt,
          url: threadLink,
          ...(threadLink
            ? {}
            : {
                refusal: origin
                  ? "The original chat is unavailable"
                  : "Nothing to open: do this in Revit or the web app yourself",
              }),
        };
  // A known refusal is not a human hold and reads as stale or refused, with its reason. An incomplete act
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
  const group = RECEIPT_GROUP[receipt.state] ?? (kept.length || pin ? "unread" : undefined);
  if (!group) return null;
  const failure =
    "error" in receipt
      ? summarizeFailure(receipt.error)
      : {
          summary:
            receipt.state === "succeeded"
              ? pin
                ? "Finished on the document this person pinned."
                : "Cleanup finished with kept files."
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
    if (!step.touched || !["restoreFailed", "unauthorized", "unknown"].includes(step.touched.kind))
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
            : touched.kind === "unauthorized"
              ? "Revit changed the document outside the permitted scope."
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
    basis: action?.basis ?? null,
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
  const threads = new Set<string>(sources.threads.map(({ ref }) => ref));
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
    ...sources.threads
      .filter((thread) => !thread.archived)
      .flatMap((thread) => {
        const row = threadRow(thread, sources.views?.get(thread.ref), now);
        return row ? [identify(row, undefined, thread.ref)] : [];
      }),
    ...sources.receipts.flatMap((receipt) => {
      const hold = receiptHold(receipt.action);
      const caller = receipt.action.caller;
      const threadId = hold.origin?.threadId ?? (caller.kind === "pea" ? caller.thread : null);
      const origin = hold.origin?.threadId;
      const threadLink =
        origin && threads.has(origin) ? routeAddress("chat").link({}, { thread: origin }) : null;
      const parent = receiptRow(receipt, now, hold, threadLink);
      return [
        ...(parent ? [identify(parent, receipt, threadId)] : []),
        ...nativeTouchedRows(receipt.action).map((row) => identify(row, receipt, threadId)),
      ];
    }),
    ...sources.stored.flatMap((notice) => {
      const row = storedRow(notice, now, sources.firmHomeUnavailable);
      return row ? [identify(row)] : [];
    }),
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
