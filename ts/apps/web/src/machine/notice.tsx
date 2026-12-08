import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowUp, Square, X } from "lucide-react";
import type { Machine, MachineNotice, Reading } from "@pe/agent-contracts";
import {
  nativeMessageSchema,
  postRendererMessage,
  type NativeWebView,
  type RendererMessage,
  type NativeMessageEvent,
} from "@pe/host-contracts/native-adapter";

import { Button } from "@pe/kit/lang/button";
import { OutcomeLine, type OutcomeLineProps } from "@pe/kit/lang/outcome";
import { Row } from "@pe/kit/lang/list";
import { Composer } from "#/components/lang/conversation";
import { sessionPorts } from "#/workbench/session-ports";
import { createComposer } from "#/workbench/composer-controller";
import { useComposer } from "#/workbench/use-composer";
import { useAtomValue } from "@effect/atom-react";
import { sessionAtom } from "#/workbench/session-reading";
import { previousOf } from "#/host/resource-state";
import { SessionRef, type RunRef } from "@pe/agent-contracts/pea-session";
import { openFullWindow } from "#/navigation/surface-host";
import { FailureNote } from "#/components/failure-note";
import { useAction } from "#/actions/use-action";

import { followBeat } from "#/host/resource-stream";
import { peClient } from "#/host/pe-client";
import { followNotices, type Due } from "./notice-follow";
import { AutomaticUpdates } from "./update";
import { NoticePreview } from "./notice-preview";

declare global {
  interface PeBrowserChrome {
    webview?: NativeWebView & {
      postMessage(
        message:
          | { kind: "pe.focus-return" }
          | {
              kind: "pe.pane-presented";
              presentation: import("@pe/agent-contracts/browser").PanePresentation;
            },
      ): void;
    };
  }
}

type TrayMessage = Extract<RendererMessage, { type: `notice-${string}` }>;
const tray = (message: TrayMessage) => postRendererMessage(window.chrome?.webview, message);

/** How long each item holds before the card walks on. */
const NOTICE_DRAIN_MS = 8_000;
const TICK_MS = 100;
const FIXTURE = "Replies are unavailable in this example.";
export function NoticeCard({ reading, fixture }: { reading: Reading<Machine>; fixture: boolean }) {
  const [items, setItems] = useState<Due[]>([]);
  const [at, setAt] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [held, setHeld] = useState(false);
  const [typed, setTyped] = useState(false);
  const [error, setError] = useState<OutcomeLineProps | null>(null);
  const [previewHeight, setPreviewHeight] = useState(0);
  const card = useRef<HTMLDivElement>(null);
  const shell = useRef<HTMLDivElement>(null);
  const itemsRef = useRef(items);
  itemsRef.current = items;

  const end = () => {
    itemsRef.current = [];
    setItems([]);
    setAt(0);
    setElapsed(0);
    setTyped(false);
    setError(null);
    setPreviewHeight(0);
  };
  useEffect(() => {
    const webview = window.chrome?.webview;
    const take = (next: Due) => {
      const list = itemsRef.current;
      const same = list.findIndex((item) => item.notice.id === next.notice.id);
      if (same >= 0 && list[same]!.notice.revision >= next.notice.revision) return;
      itemsRef.current =
        same < 0 ? [...list, next] : list.map((item, i) => (i === same ? next : item));
      setItems(itemsRef.current);
      setElapsed(0);
    };
    const receive = ({ data }: NativeMessageEvent) => {
      const parsed = nativeMessageSchema.safeParse(data);
      if (!parsed.success || parsed.data.type !== "notice") return;
      end();
    };
    webview?.addEventListener("message", receive);
    if (fixture) return () => webview?.removeEventListener("message", receive);
    const caller = crypto.randomUUID();
    const send = (visible: boolean) =>
      peClient.call("notices.presence", {
        params: { caller },
        body: { thread: null, visible, focused: false },
      });
    const stopBeat = followBeat(() => send(true), 5_000);
    const stop = followNotices("tray", take);
    return () => {
      stop();
      stopBeat();
      void send(false).catch(console.error);
      webview?.removeEventListener("message", receive);
    };
  }, [fixture]);

  const live = items.length > 0;
  const last = at >= items.length - 1;
  useEffect(() => {
    if (!live || held || typed || previewHeight > 0) return;
    const timer = setInterval(() => setElapsed((e) => e + TICK_MS), TICK_MS);
    return () => clearInterval(timer);
  }, [live, held, typed, previewHeight]);
  useEffect(() => {
    if (elapsed < NOTICE_DRAIN_MS) return;
    setElapsed(0);
    if (last) {
      end();
      tray({ type: "notice-hide" });
    } else setAt((i) => i + 1);
  }, [elapsed, last]);

  useLayoutEffect(() => {
    const element = card.current;
    if (!element) return;
    const report = () =>
      tray({ type: "notice-card", height: Math.ceil(element.getBoundingClientRect().height) });
    report();
    const observer = new ResizeObserver(report);
    observer.observe(element, { box: "border-box" });
    return () => observer.disconnect();
  }, [live, previewHeight]);

  const due = items[Math.min(at, items.length - 1)];
  const item: MachineNotice | undefined = due?.notice;
  useLayoutEffect(() => setPreviewHeight(0), [item?.id, item?.revision]);
  if (!due || !item) return null;
  const close = (message: TrayMessage) => {
    end();
    tray(message);
  };
  const step = (by: number) => {
    setAt((i) => (i + by + items.length) % items.length);
    setElapsed(0);
    setError(null);
  };
  const see = () => void due.see().catch(console.error);
  const open = () => {
    see();
    close(
      item.href && openFullWindow(item.href) ? { type: "notice-hide" } : { type: "notice-panel" },
    );
  };
  const act = item.act;
  /** A failure's door opens in the tray panel at that route; the card steps aside. */
  const door = (href: string) => {
    see();
    close({ type: "notice-panel", url: href });
  };
  return (
    <div
      ref={card}
      role="status"
      aria-label="notice"
      className="fixed right-0 bottom-0 z-notice w-[min(420px,100vw)]"
      style={{ paddingTop: previewHeight }}
      onMouseEnter={() => setHeld(true)}
      onMouseLeave={() => setHeld(false)}
      onFocusCapture={() => setHeld(true)}
      onBlurCapture={() => setHeld(false)}
    >
      <div
        ref={shell}
        data-surface="artifact"
        className="hairline t-small flex max-h-96 flex-col gap-1.5 overflow-auto rounded-lg px-2 pt-1.5"
      >
        <div data-row="" className="flex min-w-0 shrink-0 items-center gap-1">
          {act?.kind === "reply" ? (
            <>
              <span className="t-small text-ink-2">Pea</span>
              <NoticePreview
                key={`${item.id}:${item.revision}`}
                title={item.title}
                body={item.body}
                anchor={shell}
                onOpen={open}
                onSize={setPreviewHeight}
              />
            </>
          ) : (
            <div className="min-w-0 grow">
              <Row
                role="button"
                tabIndex={0}
                label={item.title}
                title={item.href ? "open it in the app window" : "open the tray panel"}
                onClick={open}
                onKeyDown={(event) => event.key === "Enter" && open()}
              />
            </div>
          )}
          <span className="t-small face-mono text-ink-2">{`${at + 1}/${items.length}`}</span>
          <Button kind="nav" direction="back" label="previous" onClick={() => step(-1)} />
          <Button kind="nav" direction="forward" label="next" onClick={() => step(1)} />
          <Button
            icon={X}
            label="dismiss"
            onClick={() => {
              // Dismissing a reply reads that one reply; any other card stays unread in Activity.
              if (act?.kind === "reply") see();
              close({ type: "notice-hide" });
            }}
          />
        </div>
        {act?.kind === "reply" ? (
          <Reply
            key={item.id}
            threadId={act.threadId}
            fixture={fixture}
            onTyped={() => setTyped(true)}
            onError={setError}
          />
        ) : (
          <div className="min-h-0 overflow-auto">
            <FailureNote text={item.body} onDoor={door} />
          </div>
        )}
        {act?.kind === "automatic-updates" ? (
          <AutomaticUpdates reading={reading} fixture={fixture} />
        ) : null}
        {error ? <OutcomeLine {...error} /> : null}
        {/* The drain: what is left of this item's hold; gone once typing stopped it for good. */}
        <div
          aria-hidden
          className="boundary-t -mx-2 shrink-0"
          style={{
            width: typed ? 0 : `${100 - (elapsed / NOTICE_DRAIN_MS) * 100}%`,
          }}
        />
      </div>
    </div>
  );
}

/** The reply composer (draft and one Send/Stop slot); the response lives in the title preview. */
function Reply({
  threadId,
  fixture,
  onTyped,
  onError,
}: {
  threadId: string;
  fixture: boolean;
  onTyped: () => void;
  onError: (error: OutcomeLineProps | null) => void;
}) {
  /** The turn this reply started: Stop holds the slot until it is stopped. */
  const [run, setRun] = useState<RunRef>();
  const session = SessionRef.make(threadId);
  const observed = previousOf(useAtomValue(sessionAtom(fixture ? undefined : session)));
  const observedRef = useRef(observed);
  observedRef.current = observed;
  const [controller] = useState(() =>
    createComposer({
      ...sessionPorts,
      readSession: () => observedRef.current,
      storage: {
        getItem: (key) => sessionStorage.getItem(`notice:${key}`),
        setItem: (key, value) => sessionStorage.setItem(`notice:${key}`, value),
      },
      onSent: setRun,
    }),
  );
  const key = { session };
  const { view, dispatch } = useComposer(controller, key);
  const text = view.editor.text;
  const phase = observed?.runs.find(({ ref }) => ref.turn === run?.turn)?.phase;
  const active =
    run &&
    phase !== "completed" &&
    phase !== "cancelled" &&
    phase !== "interrupted" &&
    phase !== "failed";
  const delivery = observed?.delivery;
  const stopRun =
    delivery?.busy && delivery.attempt
      ? { run: delivery.run, attempt: delivery.attempt }
      : undefined;
  const send = () => {
    if (fixture || delivery?.busy || active || view.disabled || !text.trim()) return;
    void controller
      .dispatch({ key, intent: { kind: "submit", delivery: { kind: "send" } } })
      .then(() => {
        const detail = controller.view(key).error;
        onError(detail ? { kind: "error", label: "Pea couldn’t send this reply.", detail } : null);
      });
  };
  const stop = useAction(
    async () => {
      if (!stopRun || fixture) return;
      const outcome = await sessionPorts.agent.cancel({ session, target: stopRun });
      if (!outcome.ok) throw new Error(outcome.detail);
    },
    () => {
      setRun(undefined);
      onError(null);
    },
  );
  return (
    <div className="pb-1.5">
      <Composer
        variant="reply"
        aria-label="reply to Pea"
        placeholder="Reply to Pea"
        value={text}
        onChange={(event) => {
          dispatch({
            kind: "patch",
            revision: view.editor.revision,
            value: {
              text: event.currentTarget.value,
            },
          });
          onTyped();
        }}
        onSend={send}
        send={
          /* One slot: Stop replaces Send while the reply runs. */
          stopRun ? (
            <Button
              kind="framed"
              icon={Square}
              label="Stop"
              data-tone="alarm"
              busy={stop.isPending}
              onClick={() => {
                void stop.mutateAsync(undefined).catch((caught: unknown) =>
                  onError({
                    kind: "error",
                    label: "Pea couldn’t stop this reply.",
                    detail: String(caught),
                  }),
                );
              }}
            />
          ) : (
            <Button
              kind="commit"
              icon={ArrowUp}
              label="Send"
              busy={view.pending}
              refusal={
                fixture
                  ? FIXTURE
                  : delivery?.busy || active
                    ? "Pea is working on this reply"
                    : text.trim()
                      ? (view.refusal ?? null)
                      : "Write a reply first."
              }
              onClick={send}
            />
          )
        }
      />
    </div>
  );
}
