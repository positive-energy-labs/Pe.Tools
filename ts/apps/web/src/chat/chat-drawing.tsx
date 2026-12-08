import { browserHasDocument } from "@pe/web-kernel/shell/browser-address";
import { historyOf, captureVisit, type Visit } from "#/route/address-transport";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { RegistryContext } from "@effect/atom-react";
import { useRouter } from "@tanstack/react-router";
import {
  type LaneChoice,
  type SessionRef,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import { Button } from "@pe/kit/lang/button";
import { Work } from "@pe/kit/lang/pane";
import { RunMark, runState } from "@pe/kit/lang/outcome";
import { PaneActions } from "#/shell/contributions";
import { previousOf } from "#/host/resource-state";
import { sessionMessages } from "#/workbench/transcript";
import { Lens } from "#/workbench/lens/view";
import { sessionAtom, useSession } from "#/workbench/session-reading";
import { createComposer, type DraftKey } from "#/workbench/composer-controller";
import type { ChatReadingHandle } from "./owner-ports";
import { forkSession, sessionPorts } from "#/workbench/session-ports";
import { ComposerDrawing } from "./composer";
import { useComposer } from "#/workbench/use-composer";

import { useSessionAddress } from "./session-address";
import { CurrentThreadViewOwner } from "#/workbench/thread-view";
import { useEnvironmentAccess } from "#/host/environment-state";
import { useSurfaceHost } from "#/navigation/surface-host";
import { RegisterTray } from "#/frame/register-rows";
import { useThreadPresence } from "#/machine/os-notices";
import { useLaneReading } from "#/host/agent-lanes";
import { explainedTurn, guidanceOf, heldSend, PeaGuidance, withoutExplained } from "./pea-guidance";
import "#/workbench/lens.css";
import "./chat-shell.css";

export { ThreadsDrawing } from "./threads-sidebar";

const newDraft: DraftKey = { local: "new" };

function sessionStorageForTab() {
  try {
    return !browserHasDocument() ? undefined : window.sessionStorage;
  } catch {
    return undefined;
  }
}

export function ChatDrawing({ ctx }: { ctx: ChatReadingHandle }) {
  const { ref, open, openFrom, prompt, turn, composing, missing, replaceMissing } =
    useSessionAddress();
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
    }),
  );
  const reading = useSession(ref);
  useEffect(() => {
    if (remote && ref && reading.state === "absent" && router.state.location.search.thread === ref)
      replaceMissing();
  }, [remote, ref, reading.state, router, replaceMissing]);
  const session = previousOf(reading);
  const { parent, parentTitle = "Parent session" } = session?.lineage ?? {};
  const key = ref ? { session: ref } : newDraft;
  const composer = useComposer(controller, key);
  const shown = useRef<SessionView | undefined>(undefined);
  if (session || !ref || reading.state === "failed") shown.current = session;
  const switching = Boolean(ref && reading.state === "loading" && shown.current);
  const lanes = useLaneReading(remote);
  const catalog = lanes.state === "ready" ? lanes.observation : undefined;
  // A thread whose reading has not arrived is no draft: Pea says nothing about it yet.
  const guidance =
    remote && (!ref || session)
      ? guidanceOf({
          lanes: catalog?.lanes,
          session: ref ? session : undefined,
          choice: composer.view.editor.chooseSetup
            ? undefined
            : (composer.view.editor.model ?? catalog?.default),
        })
      : undefined;
  const failed = explainedTurn(guidance);
  const messages = useMemo(
    () => withoutExplained(sessionMessages(shown.current), failed),
    [shown.current, failed],
  );
  // A new chat takes the unsent draft with it, so nothing typed is left behind. A way Pea offers
  // is that draft's own pick: where new chats start is set only in Settings.
  const newChatHeld = controller.carryHeld(key, newDraft);
  const [pickerRequest, requestPicker] = useState<{ session: SessionRef | undefined }>();
  const newChat = async (visit: Visit, choice?: LaneChoice, chooseSetup?: boolean) => {
    const carried = await controller.dispatch({
      key,
      intent: {
        kind: "carry",
        to: newDraft,
        revision: composer.view.editor.revision,
        ...(chooseSetup ? { chooseSetup } : choice && { model: choice }),
      },
    });
    if (carried && visit.current()) {
      openFrom(visit);
      if (chooseSetup) requestPicker({ session: undefined });
    }
  };
  const [forkError, setForkError] = useState<{ ref: SessionRef; message: string }>();
  const fork = async (visit: Visit) => {
    if (!ref || !remote) return;
    setForkError(undefined);
    try {
      const outcome = await forkSession(ref);
      if (outcome.ok) {
        if (router.state.location.search.thread === ref) openFrom(visit, outcome.value.session);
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
      : session?.runs.findLast(
          ({ phase, startedAt }) => phase !== "queued" && (phase !== "cancelled" || startedAt),
        )
  )?.phase;
  // The tray's idle Chat is its register; Threads' pane act is the one way to start a thread.
  if (compact && !ref && !prompt && !composing) return <RegisterTray />;
  return (
    <div
      data-chat="surface"
      data-route-mount="chat"
      className="flex min-h-0 min-w-0 flex-1 flex-col font-sans text-ink"
    >
      <div data-chat-column="" className="chat-column min-h-0 min-w-0 flex-1">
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
              // An unsent draft is no thread yet, so it has no title.
              (session?.title ?? (ref ? "Reading thread" : null))
            )}
          </span>
          {phase ? (
            <span role="status" className="inline-flex">
              <RunMark state={runState(phase)} />
            </span>
          ) : null}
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
              onClick={() => void fork(captureVisit(historyOf(router)))}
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
          {!ref && missing ? (
            <p role="status">This chat is unavailable, so Pea opened a new draft.</p>
          ) : null}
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
                  said={
                    guidance && !switching ? (
                      <PeaGuidance
                        guidance={guidance}
                        started={session?.model.model}
                        onNewChat={(choice, chooseSetup) =>
                          void newChat(captureVisit(historyOf(router)), choice, chooseSetup)
                        }
                        onChooseModel={() => requestPicker({ session: ref })}
                        {...(newChatHeld ? { newChatHeld } : {})}
                        onUse={(model) =>
                          composer.dispatch({
                            kind: "patch",
                            revision: composer.view.editor.revision,
                            value: { model },
                          })
                        }
                      />
                    ) : undefined
                  }
                />
              </CurrentThreadViewOwner>
            </div>
          ) : null}
        </div>
        <div data-chat-composer="">
          <ComposerDrawing
            key={ref ? `session:${ref}` : "local:new"}
            composer={composer}
            handle={ctx}
            session={session}
            messages={switching ? undefined : messages}
            remote={remote}
            draft={!ref}
            held={heldSend(guidance)}
            pickerAsked={pickerRequest !== undefined && pickerRequest.session === ref ? 1 : 0}
            onPickerOpened={() => requestPicker(undefined)}
            openSession={open}
            openCreated={(visit, session) => {
              if (!router.state.location.search.thread) openFrom(visit, session, true);
            }}
            prompt={typeof prompt === "string" ? prompt : undefined}
          />
        </div>
      </div>
    </div>
  );
}
