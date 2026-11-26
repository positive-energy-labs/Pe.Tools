import type { ListSearch } from "@pe/agent-contracts";
import { useRouterState } from "@tanstack/react-router";
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useContext,
  type CSSProperties,
} from "react";
import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { NewThreadButton, ThreadsSidebar } from "#/chat/threads-sidebar";
import { useTranscript, useTranscriptAtom, useWorkbench } from "#/workbench/provider";
import { selectBreakdown, selectTitle } from "@pe/agent-contracts/chat-state";
import { EmptyState } from "@pe/kit/lang/empty";
import { Button } from "@pe/kit/lang/button";
import { TooltipHint } from "@pe/kit/lang/tooltip";
import {
  ChatCluster,
  ComposerPickers,
  ComposerState,
  ComposerWork,
  useChatSituation,
} from "#/chat/composer-head";
import { useSurfaceHost } from "#/navigation/surface-host";
import { RegisterTray } from "#/frame/register-rows";
import { PaneActions } from "#/shell/contributions";
import { useRevealPane } from "@pe/kit/lang/pane-reveal";

import type { ChatHandle } from "./owner-ports";
import { readThreadTarget } from "#/workbench/thread-navigation";
import "#/workbench/lens.css";
import "./chat-shell.css";
import { CurrentThreadViewOwner } from "#/workbench/thread-view";
import { PaneErrorBoundary, PaneLoading } from "@pe/kit/lang/pane";
import { Work } from "@pe/kit/lang/work";
import { ThreadBody } from "#/workbench/lens/thread-body";
import { ComposerBank } from "#/chat/composer-bank";
import { useThreadPresence } from "#/machine/os-notices";

import { useShellNavigation } from "#/shell/kernel-root";
import { useSessionRoster } from "#/workbench/session-reading";
import { SessionDrawing, SessionThreads } from "./session-drawing";
import { useChatColumn } from "./chat-column";

function EngineDrawing({ pane, ctx }: { pane: "chat" | "threads"; ctx: ChatHandle }) {
  const { engine, rows, reading } = useSessionRoster();
  switch (engine) {
    case "t3":
      return pane === "chat" ? (
        <SessionDrawing ctx={ctx} />
      ) : (
        <SessionThreads ctx={ctx} rows={rows} />
      );
    case "acp":
      return pane === "chat" ? <AcpChatDrawing ctx={ctx} /> : <AcpThreadsDrawing ctx={ctx} />;
    case "unavailable":
      return (
        <p role="alert">
          {reading.state === "failed" ? reading.message : "Session engine unavailable"}
        </p>
      );
    case "loading":
      return <Work pending label="Reading sessions…" />;
  }
}

export function ChatDrawing({ ctx }: { ctx: ChatHandle }) {
  return <EngineDrawing pane="chat" ctx={ctx} />;
}

export function ThreadsDrawing({ ctx }: { ctx: ChatHandle }) {
  return <EngineDrawing pane="threads" ctx={ctx} />;
}

/** A new thread is a draft until its first send; in the tray it replaces Activity meanwhile. */
function useNewThread() {
  const { store, newThread } = useWorkbench();
  return useCallback(
    (target?: Parameters<typeof newThread>[0]) => {
      store.actions.compose(true);
      return newThread(target);
    },
    [store, newThread],
  );
}

/** The route's threads pane, the one thread navigator. Its count and New go in the kernel's head. */
function AcpThreadsDrawing({ ctx: handle }: { ctx: ChatHandle }) {
  const navigation = useShellNavigation();
  const {
    store,
    threads,
    rosterRead,
    providers,
    currentThreadId,
    forkThread,
    openThread,
    renameThread,
    deleteThread,
    updateThread,
  } = useWorkbench();
  const chatId = useTranscript((state) => state.id);
  const newThread = useNewThread();
  const reveal = useRevealPane();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const sidebarPage = handle.page.read();
  const threadListAddress = {
    scope: pathname,
    search: sidebarPage.threadSearch,
    sort: sidebarPage.threadSort,
    onChange: (threadSearch: ListSearch, threadSort: "recent" | "title" | "") =>
      handle.page.query({ threadSearch, threadSort }),
  };
  const situation = useChatSituation(handle);
  // The live inventory decides what a saved target is: a request that may be closed.
  const sidebarThreads = useMemo(
    () => threads.map((thread) => readThreadTarget(thread, situation.inventory)),
    [threads, situation.inventory],
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PaneActions pane="threads">
        <small className="t-small text-ink-mute">{rosterRead ? threads.length : "…"}</small>
        <Button kind="quiet" label="New thread" onClick={() => void newThread()}>
          new
        </Button>
      </PaneActions>
      <ThreadsSidebar
        // A thread is a route attention place: its id is the place (ADR 0035 rule 9).
        selected={handle.selection.read().map((item) => item.id)}
        onSelection={(selected) =>
          handle.selection.set(selected.map((id) => ({ kind: "focus", id })))
        }
        reading={!rosterRead}
        address={threadListAddress}
        threads={sidebarThreads}
        providers={providers.list ?? []}
        currentThreadId={currentThreadId || chatId}
        onSelect={(id) => {
          openThread(id);
          reveal("chat");
        }}
        onWork={(id, route, resumed, closed) => void navigation?.work(id, route, resumed, closed)}
        onFork={(id, providerId) => {
          // SHIM: S gap 9; replace this Workbench fork callback with the typed host command.
          void forkThread(providerId, id);
        }}
        onRename={(id, title) => void renameThread(id, title)}
        onDelete={async (id) => {
          if (await deleteThread(id)) store.actions.forgetThread(id);
        }}
        onUpdate={updateThread}
        onNewTarget={(target) => void newThread(target)}
      />
    </div>
  );
}

/** The route's chat pane: the transcript and composer, or the tray's Activity ledger. */
function AcpChatDrawing({ ctx }: { ctx: ChatHandle }) {
  const target = useShellNavigation()?.target;
  const registry = useContext(RegistryContext);
  const { currentThreadId, turn } = useWorkbench();
  return (
    <CurrentThreadViewOwner threadKey={currentThreadId} registry={registry} turn={turn}>
      <ChatSurface target={target} handle={ctx} />
    </CurrentThreadViewOwner>
  );
}

function ChatSurface({ target, handle }: { target?: string; handle: ChatHandle }) {
  const { columnRef, composerRef } = useChatColumn();
  const compact = useSurfaceHost().shell.mount === "compact";
  const {
    store,
    bodyAtom,
    threads,
    currentThreadId,
    prompt,
    turnFailure,
    operationError,
    missingThread,
  } = useWorkbench();
  // The tray's Activity view: with no thread in the address, the body is the open-work ledger.
  const addressedThread = useRouterState({
    select: (state) => (state.location.search as { thread?: string }).thread,
  });
  // "New thread" in the tray: no address would show Activity again, so the draft is its own state
  // until the first send addresses the thread it creates.
  const composing = useAtomValue(store.atoms.composing);
  const deletedThreads = useAtomValue(store.atoms.deletedThreads);
  const deletedThreadIds = useMemo(() => new Set(deletedThreads), [deletedThreads]);
  useEffect(() => {
    if (addressedThread) store.actions.compose(false);
  }, [addressedThread, store]);
  useEffect(() => {
    // The bank keeps hidden composers; the draft's is the one laid out.
    if (composing)
      [...(composerRef.current?.querySelectorAll("textarea") ?? [])]
        .find((area) => area.offsetParent !== null)
        ?.focus();
  }, [composing]);
  const activity = compact && !addressedThread && !composing;
  const newThread = useNewThread();
  const chatAtom = useTranscriptAtom();
  const chat = useTranscript((state) => ({
    title: selectTitle(state),
    breakdown: selectBreakdown(state),
  }));
  useThreadPresence(activity ? null : currentThreadId);
  const situation = useChatSituation(handle);

  // N6: a thread switch keeps the last read transcript, inert and dimmed under a progress mark,
  // until the next body reads. The boundary turns over with the body it shows, so an old failure
  // still cannot mask the new thread.
  const body = useAtomValue(bodyAtom);
  const shownRef = useRef({ thread: currentThreadId, bodyAtom, chatAtom });
  if (body._tag !== "Initial" || shownRef.current.thread === currentThreadId)
    shownRef.current = { thread: currentThreadId, bodyAtom, chatAtom };
  const shown = shownRef.current;
  const switching = shown.thread !== currentThreadId;
  const retryBody = useAtomRefresh(bodyAtom);

  const { breakdown } = chat;
  const title =
    chat.title ||
    threads.find((thread) => thread.id === currentThreadId)?.title ||
    // I1: no thread yet is the draft the first send creates.
    (currentThreadId ? "thread" : "New thread");
  return (
    <div
      data-chat="surface"
      data-route-mount="chat"
      className="flex min-h-0 min-w-0 flex-1 flex-col font-sans text-ink"
    >
      {activity ? (
        <RegisterTray
          head={
            <p className="m-0 flex justify-end px-2 py-1 hairline-b">
              <Button kind="quiet" label="Start a new Pea thread" onClick={() => void newThread()}>
                New thread
              </Button>
            </p>
          }
        />
      ) : (
        <div data-chat-column="" ref={columnRef} className="chat-column min-h-0 min-w-0 flex-1">
          {/* The thread is this pane's subject: its name and verbs ride the kernel's pane head. */}
          <PaneActions pane="chat">
            <span data-slot="pane-subject" className="min-w-0 truncate">
              {switching ? "reading" : title}
            </span>
            <ChatCluster handle={handle} situation={situation} />
          </PaneActions>
          <div
            data-chat-transcript=""
            data-switching={switching ? "" : undefined}
            aria-busy={switching}
            className="min-h-0 min-w-0"
          >
            <Work pending={switching} label="opening thread…" />
            <PaneErrorBoundary key={shown.thread} what="thread" onRetry={retryBody}>
              <Suspense fallback={<PaneLoading what="thread" />}>
                {missingThread ? (
                  <div className="grid min-h-[60vh] place-content-center justify-items-center gap-3 px-6 text-center">
                    <EmptyState story="scope" exit="start a new thread, or pick one on the left">
                      no such thread on this host
                    </EmptyState>
                    <span className="face-mono t-small text-ink-2">{currentThreadId}</span>
                    <NewThreadButton onNew={() => void newThread()} />
                  </div>
                ) : (
                  <div inert={switching} className="contents">
                    <ThreadBody bodyAtom={shown.bodyAtom} stateAtom={shown.chatAtom} />
                  </div>
                )}
              </Suspense>
            </PaneErrorBoundary>
          </div>
          <div data-chat-composer="" ref={composerRef}>
            <ComposerBank
              currentThreadId={addressedThread ?? currentThreadId}
              deletedThreadIds={deletedThreadIds}
              prompt={prompt}
              handle={handle}
              pickers={<ComposerPickers situation={situation} urlTarget={target} />}
              state={<ComposerState situation={situation} />}
              work={<ComposerWork situation={situation} />}
              refusal={situation.head.refusal ?? operationError ?? turnFailure}
            />
          </div>
          {/* The context bar shares the lens's side column at the composer's height. */}
          <ContextBar breakdown={breakdown} />
        </div>
      )}
    </div>
  );
}

/** Context-window use from the harness's latest `usage_update`; an empty track until one arrives. */
function ContextBar({ breakdown }: { breakdown: ReturnType<typeof selectBreakdown> }) {
  const used = breakdown?.totalTokens ?? 0;
  const size = breakdown?.contextWindow ?? 0;
  const share = size > 0 ? Math.min(1, used / size) : 0;
  const hint = breakdown
    ? `context ${used.toLocaleString()} of ${size.toLocaleString()} tokens (${Math.round(share * 100)}%)`
    : "context use not reported yet";
  return (
    <TooltipHint content={hint}>
      <div
        data-chat-context=""
        role="meter"
        aria-label="Context window"
        aria-valuemin={0}
        aria-valuemax={size || undefined}
        aria-valuenow={breakdown ? used : undefined}
        aria-valuetext={hint}
        style={{ "--context-share": share } as CSSProperties}
      />
    </TooltipHint>
  );
}
