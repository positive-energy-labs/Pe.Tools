import { useMemo, useRef, useState, type ReactNode } from "react";
import { useAtomValue } from "@effect/atom-react";
import { ArrowDown } from "lucide-react";
import { Button } from "@pe/kit/lang/button";
import { annotation } from "#/components/anatomy";
import { Moments } from "../moments";
import { ProseSurfaceOf } from "../prose-links";
import { EmptyState, emptyMark } from "@pe/kit/lang/empty";
import { toTurns } from "./moments";
import { TurnPeek } from "./peek";
import { useLensModel } from "./model";
import {
  sessionLaneEngine,
  type SessionItemsPage,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import { sessionMessages, type ChatMessage } from "../transcript";
import { loadSessionItems } from "../session-ports";
import { sessionConnectionAtom } from "../session-reading";
import { useAcknowledgeShown } from "#/navigation/notice-feed";

export function Lens({
  session,
  messages,
  said,
}: {
  session?: SessionView;
  messages: ChatMessage[];
  /** What Pea says after the last turn (`PeaSays`): drawn at the tail, outside the timeline. */
  said?: ReactNode;
}) {
  const [history, setHistory] = useState<{
    anchor: string | undefined;
    connection: number;
    page: typeof SessionItemsPage.Type;
  }>();
  // Earlier pages belong to the stream they were read under; a reopened stream pages them again.
  const connection = useAtomValue(sessionConnectionAtom(session?.ref));
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState(false);
  const older =
    history &&
    history.connection === connection &&
    (!history.anchor || session?.items.some(({ ref }) => ref === history.anchor))
      ? history.page
      : undefined;
  const displayed = useMemo(() => {
    if (!session || !older) return messages;
    const live = new Set(messages.map(({ id }) => id));
    const earlier = sessionMessages({ ...session, items: older.items }).filter(
      ({ id }) => !live.has(id),
    );
    return [...earlier, ...messages];
  }, [messages, older, session]);
  const remaining = older?.olderItems ?? session?.olderItems ?? 0;
  // The transcript is a chat surface: its thread links resolve in this chat's engine environment.
  const environment = session?.environment ?? null;
  const surface = useMemo(() => ({ kind: "chat" as const, environment }), [environment]);
  const loadOlder = async () => {
    if (!session || loading) return;
    const anchor = older ? history?.anchor : session.items[0]?.ref;
    const before = older?.items[0]?.ref ?? session.items[0]?.ref;
    setLoading(true);
    setFailure(false);
    try {
      const page = await loadSessionItems(session.ref, before);
      setHistory({
        anchor,
        connection,
        page: { ...page, items: [...page.items, ...(older?.items ?? [])] },
      });
    } catch {
      setFailure(true);
    } finally {
      setLoading(false);
    }
  };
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
  } = useLensModel(displayed);
  const laneRef = useRef<HTMLDivElement>(null);
  // The completed run whose final reply the transcript drew last, older pages included. Never a
  // prompt or output still arriving, and never run metadata alone, so a reply is never read before
  // it is drawn whole.
  const finals = useMemo(() => {
    const done = new Map(
      session?.runs.flatMap(({ ref, phase, ordinal }) =>
        phase === "completed" ? [[ref.turn, ordinal] as const] : [],
      ),
    );
    const last = new Map<string, { ref: string; ordinal: number }>();
    for (const item of [...(older?.items ?? []), ...(session?.items ?? [])]) {
      if (item.kind !== "assistant" || item.streaming) continue;
      const ordinal = done.get(item.run.turn);
      if (ordinal !== undefined) last.set(item.run.turn, { ref: item.ref, ordinal });
    }
    return new Map([...last].map(([turn, { ref, ordinal }]) => [ref, { turn, ordinal }]));
  }, [older, session]);
  const tail = finals.get(displayed.findLast(({ id }) => finals.has(id))?.id ?? "");
  const runEnd = useAcknowledgeShown(session?.ref);
  const turns = toTurns(moments);
  return (
    <div {...annotation("frame")} ref={frameRef}>
      <div {...annotation("scroller")} ref={scrollerRef}>
        <div {...annotation("chat")} ref={chatRef}>
          {session?.background.length ? (
            <dl aria-label="Background tasks" className="hairline-rows">
              {session.background.map((task) => (
                <div key={task.id} className="flex justify-between gap-2">
                  <dt>{task.title}</dt>
                  <dd>{task.phase}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {remaining > 0 ? (
            <>
              <Button
                kind="quiet"
                label="Load older messages"
                refusal={loading ? "Loading older messages" : undefined}
                onClick={() => void loadOlder()}
              >
                {loading ? "Loading older messages?" : "Load older messages"}
              </Button>
              {failure ? <p role="status">Older messages could not be loaded. Try again.</p> : null}
            </>
          ) : null}
          {!displayed.length && remaining === 0 && !said ? (
            <div className="grid min-h-[60vh] place-content-center justify-items-center gap-1.5 px-6 text-center">
              <h1 className={emptyMark()} data-tone="pea">
                Pea
              </h1>
              <EmptyState story="scope" exit="ask anything below, or pick a thread on the left">
                no messages in this thread yet
              </EmptyState>
            </div>
          ) : null}
          <ProseSurfaceOf value={surface}>
            <Moments
              messages={displayed}
              register={registerMoment}
              harness={session ? (sessionLaneEngine(session.model.lane) ?? "") : ""}
              thread={session?.ref}
            />
          </ProseSurfaceOf>
          {said}
          {/* After the last thing the transcript rendered: in view, the run drawn last is read. */}
          <div
            ref={runEnd}
            data-run-end={tail?.turn}
            data-run-ordinal={tail?.ordinal}
            aria-hidden
            className="h-px"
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
