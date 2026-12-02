import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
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
  type PageRun,
  type SessionItemsPage,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import { sessionMessages, type ChatMessage } from "../transcript";
import { loadSessionItems } from "../session-ports";
import { mergePageRuns, readBefore } from "../page-cards";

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
  // Each load of earlier messages, nearest first, under the cursor it was read with: a snapshot
  // later than a load has it read again by that cursor, its rows staying until the answer swaps in.
  const [history, setHistory] = useState<{
    anchor: string | undefined;
    loads: { before: string | undefined; page: typeof SessionItemsPage.Type }[];
  }>();
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState(false);
  const [retries, setRetries] = useState(0);
  const loads =
    history && (!history.anchor || session?.items.some(({ ref }) => ref === history.anchor))
      ? history.loads
      : [];
  const older = useMemo(
    () =>
      loads.length
        ? {
            items: loads.toReversed().flatMap(({ page }) => page.items),
            pages: loads.reduce<PageRun[]>((held, { page }) => mergePageRuns(held, page.pages), []),
            olderItems: loads.at(-1)?.page.olderItems ?? 0,
          }
        : undefined,
    [loads],
  );
  const behind = session ? loads.filter(({ page }) => readBefore(page, session)) : [];
  const ref = session?.ref;
  useEffect(() => {
    if (!ref || !behind.length) return;
    let live = true;
    void Promise.all(
      behind.map(async ({ before }) => ({ before, page: await loadSessionItems(ref, before) })),
    ).then(
      (fresh) => {
        if (!live) return;
        setFailure(false);
        setHistory(
          (held) =>
            held && {
              ...held,
              loads: held.loads.map(
                (load) => fresh.find(({ before }) => before === load.before) ?? load,
              ),
            },
        );
      },
      () => live && setFailure(true),
    );
    return () => {
      live = false;
    };
    // The loads read before the snapshot are known by the snapshot's stamp and the loads held.
  }, [ref, session?.pageStamp?.epoch, session?.pageStamp?.seq, history, retries]);
  const displayed = useMemo(() => {
    if (!session || !older) return messages;
    const live = new Set(messages.map(({ id }) => id));
    // Each run keeps its later copy: the live reading's, unless the earlier page's is later.
    const pages = mergePageRuns(older.pages, session.pages);
    const earlier = sessionMessages({ ...session, items: older.items, pages }).filter(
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
    // A failed re-read is tried again first; the rows it would refresh are still on screen.
    if (behind.length) return setRetries((count) => count + 1);
    const anchor = older ? history?.anchor : session.items[0]?.ref;
    const before = older?.items[0]?.ref ?? session.items[0]?.ref;
    setLoading(true);
    setFailure(false);
    try {
      const page = await loadSessionItems(session.ref, before);
      setHistory({ anchor, loads: [...loads, { before, page }] });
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
          {remaining > 0 || failure ? (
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
