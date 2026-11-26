import { useRef } from "react";
import { ArrowDown } from "lucide-react";
import { Button } from "@pe/kit/lang/button";
import { annotation } from "#/components/anatomy";
import { Moments } from "../moments";
import { EmptyState, emptyMark } from "@pe/kit/lang/empty";
import { toTurns } from "./moments";
import { TurnPeek } from "./peek";
import { useLensModel } from "./model";
import type { SessionRef, SessionView } from "@pe/agent-contracts/pea-session";
import type { ChatMessage } from "../transcript";

export function Lens({
  session,
  messages,
  open,
}: {
  session?: SessionView;
  messages: ChatMessage[];
  open: (ref: SessionRef) => void;
}) {
  const {
    moments,
    frameRef,
    scrollerRef,
    chatRef,
    dialRef,
    thumbRef,
    bandRefs,
    tickRefs,
    registerMoment,
    goTo,
    awayFromTail,
  } = useLensModel(messages);
  const laneRef = useRef<HTMLDivElement>(null);
  const turns = toTurns(moments);
  return (
    <div {...annotation("frame")} ref={frameRef}>
      <div {...annotation("scroller")} ref={scrollerRef}>
        <div {...annotation("chat")} ref={chatRef}>
          {session?.lineage.parent ? (
            <Button
              kind="quiet"
              label="Parent session"
              onClick={() => open(session.lineage.parent!)}
            >
              Parent session
            </Button>
          ) : null}
          {session?.children.length ? (
            <ul aria-label="Child sessions" className="hairline-rows">
              {session.children.map((child) => (
                <li key={child.ref} className="flex items-center justify-between gap-2">
                  <Button kind="quiet" label={child.title} onClick={() => open(child.ref)}>
                    {child.title}
                  </Button>
                  <span>
                    {child.kind} · {child.phase}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          {session?.background.length ? (
            <ul aria-label="Background tasks" className="hairline-rows">
              {session.background.map((task) => (
                <li key={task.id} className="flex justify-between gap-2">
                  <span>{task.title}</span>
                  <span>{task.phase}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {!messages.length ? (
            <div className="grid min-h-[60vh] place-content-center justify-items-center gap-1.5 px-6 text-center">
              <h1 className={emptyMark()} data-tone="pea">
                Pea
              </h1>
              <EmptyState story="scope" exit="ask anything below, or pick a thread on the left">
                no messages in this thread yet
              </EmptyState>
            </div>
          ) : null}
          <Moments
            messages={messages}
            register={registerMoment}
            harness={session?.model.provider ?? ""}
            thread={session?.ref}
          />
        </div>
      </div>
      {/* The lane: outside the scroller, so only the transcript scrolls. It spans the chat's
          measure + side lane like the composer frame, so the rail rides the composer's right
          lane, centred between the pane head and the composer. A wheel over it still scrolls
          the transcript. */}
      <div
        {...annotation("lane")}
        ref={laneRef}
        onWheel={(event) => scrollerRef.current?.scrollBy({ top: event.deltaY })}
      >
        <div {...annotation("dial")} ref={dialRef} aria-label="Timeline">
          <div {...annotation("thumb")} ref={thumbRef} />
          {turns.map((turn, index) => (
            <div
              key={turn.first}
              data-key={turn.first}
              data-index={index}
              {...annotation("dial-band")}
              ref={(el) => {
                if (el) bandRefs.current.set(turn.first, el);
                else bandRefs.current.delete(turn.first);
              }}
            />
          ))}
          {turns.map((turn, index) => (
            <div
              key={turn.turn}
              data-index={index}
              {...annotation("dial-tick")}
              ref={(el) => {
                if (el) tickRefs.current.set(turn.turn, el);
                else tickRefs.current.delete(turn.turn);
              }}
            />
          ))}
        </div>
        <TurnPeek turns={turns} laneRef={laneRef} dialRef={dialRef} goTo={goTo} />
      </div>
      {awayFromTail ? (
        <div className="chat-tail-floater">
          <Button
            icon={ArrowDown}
            label="Jump to latest turn"
            kind="framed"
            onClick={() => window.dispatchEvent(new Event("pe:focus-tail"))}
          />
        </div>
      ) : null}
    </div>
  );
}
