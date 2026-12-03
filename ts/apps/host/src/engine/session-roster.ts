import { isActiveRun, type SessionRef, type SessionRow } from "@pe/agent-contracts/pea-session";
import { DateTime } from "effect";
import type * as Wire from "./wire.ts";

type Thread = typeof Wire.Thread.Type;
type ShellThread = typeof Wire.ShellThread.Type;

export const phase = (status: typeof Wire.Run.Type.status) =>
  status === "preparing" ? "starting" : status;

// T3 v0.1.13 ThreadSettlementService.isSnoozed. A new request or failure can wake a thread
// before its deadline, without clearing the stored snooze.
const effectiveSnooze = (thread: ShellThread, now: number) => {
  const { snoozedAt, snoozedUntil, pendingRuntimeRequest: request, latestRunCompletedAt } = thread;
  if (!snoozedUntil || DateTime.toEpochMillis(snoozedUntil) <= now) return;
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return;
  if (
    request &&
    (request.kind !== "user_input" ||
      !snoozedAt ||
      DateTime.isGreaterThan(request.createdAt, snoozedAt))
  )
    return;
  const failedAt = latestRunCompletedAt === undefined ? thread.updatedAt : latestRunCompletedAt;
  if (
    (thread.activityRunStatus ?? thread.status) === "failed" &&
    (!snoozedAt || (failedAt && DateTime.isGreaterThan(failedAt, snoozedAt)))
  )
    return;
  return snoozedUntil;
};

// T3's sidebar also wakes a parent when a local side chat or subagent needs the person.
export function sessionRows(
  threads: ReadonlyMap<SessionRef, ShellThread>,
  now: number,
  engineOf: (instanceId: string) => SessionRow["engine"],
) {
  const parentsWithRequests = new Set<SessionRef>();
  for (const child of threads.values()) {
    const request = child.pendingRuntimeRequest;
    let parent = child.lineage.parentThreadId;
    if (!request || !parent || request.kind === "auth_refresh") continue;
    if (child.lineage.sideChat) {
      parentsWithRequests.add(parent);
      continue;
    }
    const live =
      child.activityRunStatus === undefined
        ? child.status !== "idle" && (child.status === "preparing" || isActiveRun(child.status))
        : child.activityRunStatus !== null;
    if (
      child.lineage.relationshipToParent !== "subagent" ||
      child.creationSource === "provider" ||
      !live ||
      (request.kind === "user_input" && !request.userOnly)
    )
      continue;
    const seen = new Set([child.id]);
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      parentsWithRequests.add(parent);
      const lineage: ShellThread["lineage"] | undefined = threads.get(parent)?.lineage;
      parent =
        lineage?.relationshipToParent === "subagent" || lineage?.sideChat
          ? lineage.parentThreadId
          : null;
    }
  }
  return Array.from(threads.values(), (thread) =>
    sessionRow(
      thread,
      parentsWithRequests.has(thread.id) ? undefined : effectiveSnooze(thread, now),
      engineOf(thread.modelSelection.instanceId),
    ),
  );
}

export const sessionKind = (thread: Thread): SessionRow["kind"] =>
  thread.delegatedFrom ? "delegated" : (thread.lineage.relationshipToParent ?? "thread");

const sessionRow = (
  thread: ShellThread,
  snoozedUntil: DateTime.Utc | undefined,
  engine: SessionRow["engine"],
): SessionRow => {
  const runtime = thread.activityRunStatus ?? thread.status;
  const archiveBlocked =
    runtime === "preparing" ||
    runtime === "starting" ||
    runtime === "running" ||
    (runtime === "queued" && thread.activeRunId !== null);
  return {
    ref: thread.id,
    title: thread.title,
    root: thread.lineage.rootThreadId,
    ...(thread.lineage.parentThreadId ? { parent: thread.lineage.parentThreadId } : {}),
    kind: sessionKind(thread),
    phase: thread.status === "idle" ? "idle" : phase(thread.status),
    updatedAt: thread.updatedAt,
    ...(engine ? { engine } : {}),
    archived: thread.archivedAt !== null,
    pinned: thread.pinnedAt != null,
    shelf: snoozedUntil ? "snoozed" : thread.settledOverride === "settled" ? "settled" : "active",
    ...(snoozedUntil ? { snoozedUntil } : {}),
    autoSettle: thread.autoSettleDisabledAt == null,
    ...(archiveBlocked ? { archiveBlocked: true } : {}),
  };
};
