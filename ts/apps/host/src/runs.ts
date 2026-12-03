import {
  attention,
  invocationOutcome,
  replyPreview,
  routeAddress,
  scriptHoldResultSchema,
  type ActionReceipt,
  type Machine,
  type NavigationWork,
  type NoticeRow,
  type RegisterRow,
} from "@pe/agent-contracts";
import { DateTime } from "effect";
import {
  sessionLaneEngine,
  type SessionRef,
  type SessionRow,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import { summarizeFailure } from "@pe/host-contracts/failure-summary";
import type { OutwardSend } from "@pe/host-contracts/outward-sends";
import type { ChatReplyView } from "./replies.ts";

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
  readonly outwardSends?: readonly OutwardSend[];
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
  // One key per chat. A finished run's revision is its own end, so a rename or any other update to
  // the chat moves nothing and a read run stays read; a live run follows the chat's updates.
  const ended = run?.endedAt ?? run?.startedAt;
  const live = ["queued", "starting", "running", "waiting"].includes(session.phase);
  const revision = DateTime.toEpochMillis(!live && ended ? ended : session.updatedAt);
  const row = (group: NoticeDraft["group"], verb: string, says: string | null): NoticeDraft => ({
    key: `thread:${session.ref}`,
    group,
    revision,
    verb,
    what: session.title,
    where: view ? (sessionLaneEngine(view.model.lane) ?? "") : "",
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
  if (!view || run?.phase !== "completed") return null;
  return {
    ...row("unread", "done", replyText(view, run.ref.turn)),
    act: { kind: "reply", threadId: session.ref },
  };
}

/** The opening of one run's reply (`replyPreview`): what Pea said in it, or null. */
const replyText = (view: SessionView, turn: string) =>
  replyPreview(
    view.items
      .flatMap((item) => (item.kind === "assistant" && item.run.turn === turn ? [item.text] : []))
      .join("\n"),
  ) || null;

/**
 * The chat roster with each chat's runs as the host can see them now, for what is unread of it
 * (`replies.ts`). A chat whose view the host has not read has no runs, so it keeps what it had. A
 * run with none of Pea's words is not a reply.
 */
export function chatReplies(
  threads: readonly SessionRow[],
  views: ReadonlyMap<SessionRef, SessionView>,
): ChatReplyView[] {
  return threads.flatMap((session) => {
    const view = views.get(session.ref);
    return [
      {
        threadId: session.ref,
        what: session.title.slice(0, 300),
        url: routeAddress("chat").link({}, { thread: session.ref }),
        runs:
          view?.runs.map(({ ref, ordinal, phase, endedAt }) => {
            const says = phase === "completed" && endedAt ? replyText(view, ref.turn) : null;
            return {
              id: ref.turn,
              ordinal,
              reply: says && endedAt ? { at: DateTime.toEpochMillis(endedAt), says } : null,
            };
          }) ?? null,
      },
    ];
  });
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
): NoticeDraft | null {
  const who = callerWord(receipt.caller);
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
          url: origin ? routeAddress("chat").link({}, { thread: origin.threadId }) : null,
          ...(origin
            ? {}
            : { refusal: "Nothing to open: do this in Revit or the web app yourself" }),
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
  const group = RECEIPT_GROUP[receipt.state] ?? (kept.length ? "unread" : undefined);
  if (!group) return null;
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
        if (!row) return [];
        const identified = identify(row, undefined, thread.ref);
        // A finished chat's notice is its unread reply (`chatReplies`), never this row.
        return [
          row.group === "unread" ? { ...identified, delivery: "quiet" as const } : identified,
        ];
      }),
    ...sources.receipts.flatMap((receipt) => {
      const hold = receiptHold(receipt.action);
      const caller = receipt.action.caller;
      const threadId = hold.origin?.threadId ?? (caller.kind === "pea" ? caller.thread : null);
      const parent = receiptRow(receipt, now, hold);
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
