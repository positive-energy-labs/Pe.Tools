import { useContext, useRef, useState } from "react";
import { RegistryContext } from "@effect/atom-react";
import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import { SessionRef, type SessionRow, type SessionView } from "@pe/agent-contracts/pea-session";
import { Button } from "@pe/kit/lang/button";
import { emptyListState, useList } from "@pe/kit/lang/collection";
import { ListView } from "@pe/kit/lang/list-view";
import { Scroll } from "@pe/kit/lang/scroll";
import { Work } from "@pe/kit/lang/work";
import { useRevealPane } from "@pe/kit/lang/pane-reveal";
import { DateTime } from "effect";
import { PaneActions } from "#/shell/contributions";
import { previousOf } from "#/host/resource-state";
import { SessionLens } from "#/workbench/lens/session-view";
import { sessionAtom, useSession } from "#/workbench/session-reading";
import { createComposer, type DraftKey } from "./composer-controller";
import type { ChatHandle } from "./owner-ports";
import { useChatColumn } from "./chat-column";
import { forkSession, sessionPorts } from "./session-ports";
import { SessionComposer } from "./session-composer";
import { useComposer } from "./use-composer";

const newDraft: DraftKey = { local: "new" };
const rosterKey = (row: SessionRow) => row.ref;
const rosterSearch = (row: SessionRow) => ({ text: [row.title, row.kind, row.phase, row.ref] });
const rosterSorts = {
  title: (row: SessionRow) => row.title.toLocaleLowerCase(),
  recent: (row: SessionRow) => -DateTime.toEpochMillis(row.updatedAt),
};
const working = (phase: SessionRow["phase"]) =>
  phase === "queued" || phase === "starting" || phase === "running";

function useSessionAddress() {
  const navigate = useNavigate();
  const search = useRouterState({ select: (state) => state.location.search });
  const ref =
    typeof search.thread === "string" && search.thread ? SessionRef.make(search.thread) : undefined;
  const open = (session?: SessionRef, replace = false) =>
    void navigate({
      to: ".",
      search: (previous: Record<string, unknown>) => ({
        ...previous,
        thread: session,
        turn: undefined,
        prompt: undefined,
      }),
      replace,
    });
  return { ref, open, target: search.target, prompt: search.prompt };
}

export function SessionThreads({ ctx, rows }: { ctx: ChatHandle; rows: readonly SessionRow[] }) {
  const { ref, open } = useSessionAddress();
  const reveal = useRevealPane();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const { threadSearch: search, threadSort: sort } = ctx.page.read();
  const pick = (session?: SessionRef) => {
    open(session);
    reveal("chat");
  };
  const list = useList<SessionRow, "recent" | "title">({
    items: rows,
    keyOf: rosterKey,
    persist: {
      scope: pathname,
      search,
      sort,
      onChange: (threadSearch, threadSort) => ctx.page.query({ threadSearch, threadSort }),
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
              ? !row.archived &&
                (working(row.phase) || row.phase === "waiting" || row.phase === "failed")
              : scope === "all" && (!row.archived || row.ref === ref),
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
    state: { ...emptyListState<"recent" | "title">(), selected: ref ? [ref] : [] },
    onPick: (row) => pick(row.ref),
  });

  return (
    <>
      <PaneActions pane="threads">
        <Button label="New thread" kind="quiet" onClick={() => pick()}>
          New thread
        </Button>
      </PaneActions>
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
          })}
          empty={{ message: "No sessions here", exit: "Clear your search or start a new thread" }}
        />
      </Scroll>
    </>
  );
}

function sessionStorageForTab() {
  try {
    return typeof window === "undefined" ? undefined : window.sessionStorage;
  } catch {
    return undefined;
  }
}

export function SessionDrawing({ ctx }: { ctx: ChatHandle }) {
  const { ref, open, target, prompt } = useSessionAddress();
  const router = useRouter();
  const registry = useContext(RegistryContext);
  const [controller] = useState(() =>
    createComposer({
      ...sessionPorts,
      storage: sessionStorageForTab(),
      readSession: (key) => {
        if (!("session" in key)) return;
        const reading = registry.get(sessionAtom(key.session));
        if (reading.state === "ready") return reading.observation;
      },
      onCreated: (_key, session) => {
        if (!router.state.location.search.thread) open(session, true);
      },
    }),
  );
  const reading = useSession(ref);
  const session = previousOf(reading);
  const key = ref ? { session: ref } : newDraft;
  const [alternate, setAlternate] = useState(false);
  const composer = useComposer(controller, key, alternate);
  const { columnRef, composerRef } = useChatColumn();
  const shown = useRef<SessionView | undefined>(undefined);
  if (session || !ref || reading.state === "failed") shown.current = session;
  const switching = Boolean(ref && reading.state === "loading" && shown.current);
  const [forkError, setForkError] = useState<{ ref: SessionRef; message: string }>();
  const fork = async () => {
    if (!ref) return;
    setForkError(undefined);
    try {
      const outcome = await forkSession(ref);
      if (outcome.ok) {
        if (router.state.location.search.thread === ref) open(outcome.value.session);
      } else setForkError({ ref, message: outcome.detail });
    } catch (error) {
      setForkError({ ref, message: error instanceof Error ? error.message : String(error) });
    }
  };
  const phase = (
    session?.delivery.busy
      ? session.runs.findLast(
          ({ phase }) => phase === "starting" || phase === "running" || phase === "waiting",
        )
      : session?.runs.at(-1)
  )?.phase;
  return (
    <div
      data-chat="surface"
      data-route-mount="chat"
      className="flex min-h-0 min-w-0 flex-1 flex-col font-sans text-ink"
      onKeyDownCapture={(event) => setAlternate(event.ctrlKey || event.metaKey)}
      onKeyUpCapture={(event) => setAlternate(event.ctrlKey || event.metaKey)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setAlternate(false);
      }}
    >
      <div data-chat-column="" ref={columnRef} className="chat-column min-h-0 min-w-0 flex-1">
        <PaneActions pane="chat">
          <span data-slot="pane-subject" className="min-w-0 truncate">
            {session?.title ?? (ref ? "Reading thread" : "New thread")}
          </span>
          {phase ? <span role="status">{phase}</span> : null}
          {session?.model.model ? <span>{session.model.model}</span> : null}
          {reading.state === "stale" ? (
            <span role="status">Session reading disconnected</span>
          ) : null}
          {ref ? (
            <Button
              label="Fork"
              kind="quiet"
              refusal={
                reading.state !== "ready"
                  ? "Waiting for the session reading"
                  : session?.delivery.busy
                    ? "Fork after the running turn ends"
                    : undefined
              }
              onClick={() => void fork()}
            >
              Fork
            </Button>
          ) : null}
        </PaneActions>
        <div
          data-chat-transcript=""
          data-switching={switching ? "" : undefined}
          aria-busy={reading.state === "loading"}
          className="min-h-0 min-w-0"
        >
          {forkError?.ref === ref && forkError ? <p role="alert">{forkError.message}</p> : null}
          {reading.state === "failed" ? <p role="alert">{reading.message}</p> : null}
          {reading.state === "loading" && !shown.current ? (
            <Work pending label="Opening thread…" />
          ) : null}
          {reading.state !== "loading" || shown.current ? (
            <div inert={switching} className="contents">
              <SessionLens key={shown.current?.ref ?? "new"} session={shown.current} open={open} />
            </div>
          ) : null}
        </div>
        <div data-chat-composer="" ref={composerRef}>
          <SessionComposer
            key={ref ? `session:${ref}` : "local:new"}
            composer={composer}
            handle={ctx}
            session={session}
            target={typeof target === "string" ? target : undefined}
            prompt={typeof prompt === "string" ? prompt : undefined}
          />
        </div>
      </div>
    </div>
  );
}
