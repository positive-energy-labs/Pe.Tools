import { useEffect, useMemo, useState } from "react";
import { useRouterState } from "@tanstack/react-router";
import type { SessionRef, SessionRow } from "@pe/agent-contracts/pea-session";
import { Button } from "@pe/kit/lang/button";
import { emptyListState, useList } from "@pe/kit/lang/collection";
import { ListView, type ListRowParts } from "@pe/kit/lang/list-view";
import { Scroll } from "@pe/kit/lang/scroll";
import { Work } from "@pe/kit/lang/work";
import { useRevealPane } from "@pe/kit/lang/pane-reveal";
import { DateTime } from "effect";
import { PaneActions } from "#/shell/contributions";
import type { ChatHandle } from "./owner-ports";
import { useSessionAddress } from "./session-address";
import { useSessionRoster } from "#/workbench/session-reading";
import { useShellNavigation } from "#/shell/kernel-root";
import {
  documentsLabel,
  leadWork,
  partialWork,
  resumeWork,
  useThreadWorks,
  workHint,
} from "#/workbench/thread-work";
import { TooltipHint } from "@pe/kit/lang/tooltip";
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

type ThreadPage = Pick<ChatHandle["page"], "query"> & {
  read(): Pick<ReturnType<ChatHandle["page"]["read"]>, "threadSearch" | "threadSort">;
};

export function ThreadsDrawing({ ctx }: { ctx: { page: ThreadPage } }) {
  const { rows, reading, remote } = useSessionRoster();
  const works = useThreadWorks();
  const partial = partialWork(works.snapshot);
  const navigation = useShellNavigation();
  const [refusals, setRefusals] = useState(new Map<SessionRef, string>());
  const rowWork = (row: SessionRow): Partial<ListRowParts> => {
    const work = works.of.get(row.ref);
    if (!work) return {};
    const lead = leadWork(work);
    const documentLabel = documentsLabel(work);
    const press = async () => {
      if (!lead || !navigation) return;
      const document = work.documents.find(({ id }) => id === lead.documentId);
      const resumed = works.demo ? undefined : await resumeWork(lead.id);
      const reason = resumed?.reason;
      setRefusals((previous) => {
        const next = new Map(previous);
        if (reason) next.set(row.ref, reason);
        else next.delete(row.ref);
        return next;
      });
      await navigation.work(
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
      title: [workHint(work, row.title), refusals.get(row.ref)].filter(Boolean).join(" · "),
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
                void press();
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
  const pick = (session?: SessionRef) => {
    open(session);
    reveal("chat");
  };
  return (
    <>
      <PaneActions pane="threads">
        <Button label="New thread" kind="quiet" onClick={() => pick()}>
          New thread
        </Button>
      </PaneActions>
      {reading.state === "failed" ? <p role="alert">{reading.message}</p> : null}
      {reading.state === "stale" ? <p role="status">Session roster disconnected</p> : null}
      {reading.state === "loading" ? <Work pending label="Reading sessions" /> : null}
      <SessionList
        rows={rows}
        rowWork={rowWork}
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
      {partial ? (
        <TooltipHint content={partial.hint}>
          <span role="status">{partial.line}</span>
        </TooltipHint>
      ) : null}
    </>
  );
}

export function SessionList({
  rows,
  selected,
  onPick,
  persist,
  rowWork,
  canOrganize = false,
}: {
  rows: readonly SessionRow[];
  selected?: SessionRef;
  onPick: (session: SessionRef) => void;
  rowWork?: (row: SessionRow) => Partial<ListRowParts>;
  canOrganize?: boolean;
  persist?: Parameters<typeof useList<SessionRow, "recent" | "title">>[0]["persist"];
}) {
  const [target, setTarget] = useState<SessionActionTarget>();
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
        row={(row) => ({
          label: row.title,
          aside: row.archived
            ? "archived"
            : row.kind === "thread"
              ? row.phase
              : `${row.kind} · ${row.phase}`,
          ...rowWork?.(row),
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
        })}
        empty={{ message: "No sessions here", exit: "Clear your search or start a new thread" }}
      />
      <SessionActions
        target={targetRow && target ? { ...target, row: targetRow } : undefined}
        close={() => setTarget(undefined)}
      />
    </Scroll>
  );
}
