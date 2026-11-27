import { useContext, useMemo, useRef, useState } from "react";
import { RegistryContext } from "@effect/atom-react";
import { Link, useRouter } from "@tanstack/react-router";
import { type SessionRef, type SessionView } from "@pe/agent-contracts/pea-session";
import { Button } from "@pe/kit/lang/button";
import { Work } from "@pe/kit/lang/work";
import { PaneActions } from "#/shell/contributions";
import { previousOf } from "#/host/resource-state";
import { sessionMessages } from "#/workbench/transcript";
import { Lens } from "#/workbench/lens/view";
import { sessionAtom, useSession } from "#/workbench/session-reading";
import { createComposer, type DraftKey } from "#/workbench/composer-controller";
import type { ChatReadingHandle } from "./owner-ports";
import { useChatColumn } from "./chat-column";
import { forkSession, sessionPorts } from "#/workbench/session-ports";
import { ComposerDrawing } from "./composer";
import { useComposer } from "#/workbench/use-composer";

import { sessionDestination, useSessionAddress } from "./session-address";
import { SessionLineage } from "./session-lineage";
import { CurrentThreadViewOwner } from "#/workbench/thread-view";
import { useEnvironmentAccess } from "#/host/environment-state";
import { useSurfaceHost } from "#/navigation/surface-host";
import { RegisterTray } from "#/frame/register-rows";
import { useThreadPresence } from "#/machine/os-notices";
import { TooltipHint } from "@pe/kit/lang/tooltip";
import type { CSSProperties } from "react";
import "#/workbench/lens.css";
import "./chat-shell.css";

export { ThreadsDrawing } from "./threads-sidebar";

const newDraft: DraftKey = { local: "new" };

function sessionStorageForTab() {
  try {
    return typeof window === "undefined" ? undefined : window.sessionStorage;
  } catch {
    return undefined;
  }
}

export function ChatDrawing({ ctx }: { ctx: ChatReadingHandle }) {
  const { ref, open, target, prompt, turn, composing } = useSessionAddress();
  const router = useRouter();
  const compact = useSurfaceHost().shell.mount === "compact";
  const { remote } = useEnvironmentAccess();
  useThreadPresence(remote ? (ref ?? null) : null);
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
  const { parent, parentTitle = "Parent session", kind } = session?.lineage ?? {};
  const isSubagent = kind === "delegated" || kind === "subagent";
  const key = ref ? { session: ref } : newDraft;
  const [alternate, setAlternate] = useState(false);
  const composer = useComposer(controller, key, alternate);
  const { columnRef, composerRef } = useChatColumn();
  const shown = useRef<SessionView | undefined>(undefined);
  if (session || !ref || reading.state === "failed") shown.current = session;
  const switching = Boolean(ref && reading.state === "loading" && shown.current);
  const messages = useMemo(() => sessionMessages(shown.current), [shown.current]);
  const [forkError, setForkError] = useState<{ ref: SessionRef; message: string }>();
  const fork = async () => {
    if (!ref || !remote) return;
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
  if (compact && !ref && !prompt && !composing)
    return (
      <RegisterTray
        head={
          <p className="m-0 flex justify-end px-2 py-1 hairline-b">
            <Button kind="quiet" label="Start a new Pea thread" onClick={() => open()}>
              New thread
            </Button>
          </p>
        }
      />
    );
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
            {session && parent ? (
              <span
                role="group"
                aria-label="Session lineage"
                className="flex min-w-0 items-center gap-1"
              >
                <Button kind="quiet" label={parentTitle} onClick={() => open(parent)}>
                  {parentTitle}
                </Button>
                <span aria-hidden>/</span>
                <span className="truncate">{session.title}</span>
              </span>
            ) : (
              (session?.title ?? (ref ? "Reading thread" : "New thread"))
            )}
          </span>
          {phase ? <span role="status">{phase}</span> : null}
          {reading.state === "stale" ? (
            <span role="status">Session reading disconnected</span>
          ) : null}
          {ref ? (
            <Button
              label="Fork"
              kind="quiet"
              refusal={
                !remote
                  ? "Fixture: nothing here reaches a host"
                  : reading.state !== "ready"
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
              <CurrentThreadViewOwner
                threadKey={shown.current?.ref ?? "new"}
                registry={registry}
                turn={typeof turn === "number" ? turn : undefined}
              >
                <Lens
                  key={shown.current?.ref ?? "new"}
                  session={shown.current}
                  messages={messages}
                />
              </CurrentThreadViewOwner>
            </div>
          ) : null}
        </div>
        <div data-chat-composer="" ref={composerRef}>
          <ComposerDrawing
            key={ref ? `session:${ref}` : "local:new"}
            composer={composer}
            handle={ctx}
            session={session}
            messages={switching ? undefined : messages}
            remote={remote}
            draft={!ref}
            lineage={
              <>
                {parent && isSubagent ? (
                  <Link {...sessionDestination(parent)} className="veil self-start">
                    Subagent of {parentTitle}
                  </Link>
                ) : null}
                {session?.children.length ? (
                  <SessionLineage children={session.children} open={open} />
                ) : null}
              </>
            }
            target={typeof target === "string" ? target : undefined}
            prompt={typeof prompt === "string" ? prompt : undefined}
          />
        </div>
        <ContextBar usage={session?.usage} />
      </div>
    </div>
  );
}

export function ContextBar({ usage }: { usage: SessionView["usage"] }) {
  const { used, window: size } = usage ?? {};
  const share = used !== undefined && size ? Math.min(1, used / size) : 0;
  const hint =
    used === undefined
      ? "Context use unavailable"
      : size
        ? `Context ${used.toLocaleString()} of ${size.toLocaleString()} tokens (${Math.round(share * 100)}%)`
        : `Context ${used.toLocaleString()} tokens`;
  return (
    <TooltipHint content={hint}>
      <div
        data-chat-context=""
        role="meter"
        aria-label="Context window"
        aria-valuemin={0}
        aria-valuemax={size}
        aria-valuenow={used}
        aria-valuetext={hint}
        style={{ "--context-share": share } as CSSProperties}
      />
    </TooltipHint>
  );
}
