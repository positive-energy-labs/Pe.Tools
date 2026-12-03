import { historyOf, captureVisit, type Visit } from "#/route/address-transport";
import { useEffect, useMemo, useState } from "react";
import { useRouter, useRouterState } from "@tanstack/react-router";
import type { SessionRef, SessionRow } from "@pe/agent-contracts/pea-session";
import { Button } from "@pe/kit/lang/button";
import { emptyListState, useList } from "@pe/kit/lang/collection";
import { ListView, type ListRowParts } from "@pe/kit/lang/list-view";
import { Scroll } from "@pe/kit/lang/scroll";
import { Work } from "@pe/kit/lang/work";
import { useRevealPane } from "@pe/kit/lang/pane-reveal";
import { DateTime } from "effect";
import type { ChatHandle } from "./owner-ports";
import { useSessionAddress } from "./session-address";
import { useSessionRoster } from "#/workbench/session-reading";
import { useShellNavigation } from "#/shell/kernel-root";
import {
  documentsLabel,
  leadWork,
  resumeWork,
  useThreadWorks,
  workHint,
} from "#/workbench/thread-work";
import { RunMark, runSays, runState } from "@pe/kit/lang/outcome";
import { ProviderMark } from "#/components/lang/provider-mark";
import { currentRegister, useShellCut } from "#/navigation/notice-feed";
import { Ellipsis } from "lucide-react";
import { SessionActions, type SessionActionTarget } from "./session-actions";

const rosterKey = (row: SessionRow) => row.ref;
const rosterSearch = (row: SessionRow) => ({ text: [row.title, row.kind, row.phase, row.ref] });
const rosterSorts = {
  title: (row: SessionRow) => row.title.toLocaleLowerCase(),
  recent: (row: SessionRow) => -DateTime.toEpochMillis(row.updatedAt),
};
const working = (phase: SessionRow["phase"]) =>
  phase === "queued" || phase === "starting" || phase === "running";

const needsAttention = (row: SessionRow) =>
  working(row.phase) || row.phase === "waiting" || row.phase === "failed";

/** A row's lead mark. A read, settled chat is calm and draws nothing; the row prints no status word. */
function rowState(row: SessionRow, unread: boolean) {
  const state = runState(row.phase === "idle" ? "completed" : row.phase, unread);
  return state === "done" ? null : state;
}

/** What the Register says of each chat's latest run: whether it is unread (the one read fact
 *  Threads and the Desk share) and, for a run that failed or stopped, why in words. */
export function useThreadRegister() {
  const register = currentRegister(useShellCut());
  return useMemo(() => {
    const rows = (register?.rows ?? []).filter(
      (row) => row.threadId !== null && row.key === `thread:${row.threadId}`,
    );
    return {
      unread: new Set(register?.replies.map((reply) => reply.threadId)),
      reasons: new Map(
        rows.flatMap((row) =>
          row.threadId !== null &&
          (row.group === "failed" || row.group === "interrupted") &&
          row.says
            ? [[row.threadId, row.says] as const]
            : [],
        ),
      ),
    };
  }, [register]);
}

const STAMP = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
/** Compact age for the row's trail: now, 5m, 3h, 2d. The hover carries the exact stamp. */
function age(at: SessionRow["updatedAt"], now: number) {
  const minutes = Math.max(0, Math.floor((now - DateTime.toEpochMillis(at)) / 60_000));
  return minutes < 1
    ? "now"
    : minutes < 60
      ? `${minutes}m`
      : minutes < 1440
        ? `${Math.floor(minutes / 60)}h`
        : `${Math.floor(minutes / 1440)}d`;
}

/** Re-render once a minute so ages stay true between roster changes. */
function useMinute() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

type ThreadPage = Pick<ChatHandle["page"], "query"> & {
  read(): Pick<ReturnType<ChatHandle["page"]["read"]>, "threadSearch" | "threadSort">;
};

export function ThreadsDrawing({ ctx }: { ctx: { page: ThreadPage } }) {
  const { rows, reading, remote } = useSessionRoster();
  const works = useThreadWorks();
  const { unread, reasons } = useThreadRegister();
  const navigation = useShellNavigation();
  const history = historyOf(useRouter());
  const [refusals, setRefusals] = useState(new Map<SessionRef, string>());
  const rowWork = (row: SessionRow): Partial<ListRowParts> & { hint?: string } => {
    const work = works.of.get(row.ref);
    if (!work) return {};
    const gap = work.gaps?.links
      ? "Its saved Work links couldn’t be read"
      : work.gaps?.unreadable
        ? `${work.gaps.unreadable} saved Work ${work.gaps.unreadable === 1 ? "record" : "records"} couldn’t be read`
        : null;
    const lead = leadWork(work);
    const documentLabel = documentsLabel(work);
    // A gap takes the second line when nothing else would; beside listed Work it joins the hover.
    if (gap && !lead && !documentLabel)
      return { lines: 2, hint: gap, sub: <span className="truncate text-ink-2">{gap}</span> };
    const press = async (visit: Visit) => {
      if (!lead || !navigation) return;
      const document = work.documents.find(({ id }) => id === lead.documentId);
      const resumed = works.demo ? undefined : await resumeWork(lead.id);
      if (!visit.current()) return;
      const reason = resumed?.reason;
      setRefusals((previous) => {
        const next = new Map(previous);
        if (reason) next.set(row.ref, reason);
        else next.delete(row.ref);
        return next;
      });
      await navigation.work(
        visit,
        row.ref,
        lead.route,
        resumed,
        lead.documentId && document?.availability !== "open"
          ? {
              documentId: lead.documentId,
              document: document?.name ?? null,
              intent: lead.intent,
              unfinished: lead.unfinished,
            }
          : undefined,
      );
    };
    return {
      // The hint joins the row's own hover (title, state, time) rather than replacing it.
      hint: [workHint(work, row.title), gap, refusals.get(row.ref)].filter(Boolean).join(" · "),
      lines: documentLabel || (lead && navigation) ? 2 : 1,
      sub: (
        <>
          {documentLabel ? <span className="truncate">{documentLabel}</span> : null}
          {lead && navigation ? (
            <Button
              label={`Open ${lead.intent}`}
              kind="quiet"
              onClick={(event) => {
                event.stopPropagation();
                void press(captureVisit(history));
              }}
            >
              {lead.intent}
              {lead.unfinished ? ` · ${lead.unfinished} unfinished` : ""}
            </Button>
          ) : null}
        </>
      ),
    };
  };
  const { ref, open } = useSessionAddress();
  const reveal = useRevealPane();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const { threadSearch: search, threadSort: sort } = ctx.page.read();
  const pick = (session: SessionRef) => {
    open(session);
    reveal("chat");
  };
  return (
    <>
      {reading.state === "failed" ? <p role="alert">{reading.message}</p> : null}
      {reading.state === "stale" ? <p role="status">Session roster disconnected</p> : null}
      {reading.state === "loading" ? <Work pending label="Reading sessions" /> : null}
      <SessionList
        rows={rows}
        rowWork={rowWork}
        unread={unread}
        reasons={reasons}
        selected={ref}
        onPick={pick}
        canOrganize={remote && reading.state === "ready"}
        persist={{
          scope: pathname,
          search,
          sort,
          onChange: (threadSearch, threadSort) => ctx.page.query({ threadSearch, threadSort }),
        }}
      />
    </>
  );
}

export function SessionList({
  rows,
  selected,
  onPick,
  persist,
  rowWork,
  unread = new Set(),
  reasons = new Map(),
  canOrganize = false,
}: {
  rows: readonly SessionRow[];
  /** Chats with an unread finished run (`useThreadRegister`). */
  unread?: ReadonlySet<string>;
  /** Why a chat's latest run failed or stopped, in words (`useThreadRegister`). */
  reasons?: ReadonlyMap<string, string>;
  selected?: SessionRef;
  onPick: (session: SessionRef) => void;
  rowWork?: (row: SessionRow) => Partial<ListRowParts> & { hint?: string };
  canOrganize?: boolean;
  persist?: Parameters<typeof useList<SessionRow, "recent" | "title">>[0]["persist"];
}) {
  const [target, setTarget] = useState<SessionActionTarget>();
  const now = useMinute();
  const listed = useMemo(
    () =>
      rows.filter(({ parent, kind }) => !parent || (kind !== "delegated" && kind !== "subagent")),
    [rows],
  );
  const targetRow = canOrganize && listed.find((row) => row.ref === target?.session);
  const list = useList<SessionRow, "recent" | "title">({
    items: listed,
    keyOf: rosterKey,
    persist,
    groups: {
      of: (row) =>
        row.archived
          ? "Archived"
          : row.shelf === "snoozed"
            ? "Snoozed"
            : row.shelf === "settled"
              ? "Settled"
              : row.pinned
                ? "Pinned"
                : "Active",
      order: ["Pinned", "Active", "Snoozed", "Settled", "Archived"],
    },
    search: rosterSearch,
    sorts: rosterSorts,
    fields: {
      scope: {
        kind: "text",
        read: (row) => (row.archived ? "archived" : "all"),
        values: ["all", "attention", "archived"],
        match: (row, scope) =>
          scope === "archived"
            ? row.archived
            : scope === "attention"
              ? !row.archived && needsAttention(row)
              : scope === "all" && (!row.archived || row.ref === selected),
      },
      state: {
        kind: "text",
        read: (row) =>
          working(row.phase)
            ? "working"
            : row.phase === "waiting" || row.phase === "failed"
              ? row.phase
              : "idle",
        values: ["working", "waiting", "failed", "idle"],
      },
    },
    state: { ...emptyListState<"recent" | "title">(), selected: selected ? [selected] : [] },
    onPick: (row) => onPick(row.ref),
  });

  useEffect(() => {
    if (selected) list.reveal(selected);
    // Reveal only on a navigation, so editing a filter never moves the list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);
  return (
    <Scroll>
      <ListView
        list={list}
        aria-label="Threads"
        search="always"
        row={(row) => {
          const state = rowState(row, unread.has(row.ref));
          const { hint, ...work } = rowWork?.(row) ?? {};
          // Why the run failed or stopped, in words under the mark; listed Work keeps the second line.
          const reason =
            state === "failed" || state === "stopped" ? reasons.get(row.ref) : undefined;
          return {
            label: row.title,
            // The kind is identity, not state; archived rows sit in their own group.
            ...(row.kind === "thread" ? {} : { aside: row.kind }),
            title: [
              row.title,
              state && runSays(state),
              STAMP.format(DateTime.toDate(row.updatedAt)),
              reason,
              hint,
            ]
              .filter(Boolean)
              .join(" · "),
            failed: row.phase === "failed",
            lead: <RunMark state={state} />,
            meta: (
              <span className="inline-flex items-center gap-1.5">
                <time dateTime={DateTime.formatIso(row.updatedAt)}>{age(row.updatedAt, now)}</time>
                {row.engine ? <ProviderMark harness={row.engine} /> : null}
              </span>
            ),
            ...work,
            ...(reason && (work.lines ?? 1) < 2
              ? { lines: 2, sub: <span className="truncate text-ink-2">{reason}</span> }
              : {}),
            ...(canOrganize
              ? {
                  onContextMenu: (event) => {
                    event.preventDefault();
                    setTarget({ session: row.ref, anchor: event.currentTarget });
                  },
                  actions: (
                    <Button
                      label={`Actions for ${row.title}`}
                      icon={Ellipsis}
                      onClick={(event) => {
                        setTarget({ session: row.ref, anchor: event.currentTarget });
                      }}
                    />
                  ),
                }
              : {}),
          };
        }}
        empty={{ message: "No sessions here", exit: "Clear your search or start a new thread" }}
      />
      <SessionActions
        target={targetRow && target ? { ...target, row: targetRow } : undefined}
        close={() => setTarget(undefined)}
      />
    </Scroll>
  );
}
