import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import type { Machine, MachineNotice, Reading } from "@pe/host-contracts/agent";
import {
  nativeMessageSchema,
  postRendererMessage,
  type NativeWebView,
  type RendererMessage,
  type NativeMessageEvent,
} from "@pe/host-contracts/native-adapter";

import { Button } from "@pe/ui/write";
import { glyph } from "#/frame/desk/desk";
import { openFullWindow } from "#/navigation/surface-host";
import { FailureNote } from "#/components/failure-note";

function followBeat(beat: () => Promise<unknown>, everyMs: number): () => void {
  let failures = 0;
  let stopped = false;
  let period: ReturnType<typeof setInterval> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const healthy = () => {
    clearTimeout(retry);
    period ??= setInterval(run, everyMs);
  };
  const run = () => {
    if (failures) clearTimeout(retry);
    else healthy();
    void beat().then(
      () => {
        failures = 0;
        if (!stopped) healthy();
      },
      () => {
        if (stopped) return;
        failures += 1;
        clearInterval(period);
        period = undefined;
        retry = setTimeout(run, Math.min(30_000, everyMs * 2 ** Math.min(failures - 1, 4)));
      },
    );
  };
  run();
  return () => {
    stopped = true;
    clearInterval(period);
    clearTimeout(retry);
  };
}
import { peClient } from "#/host/pe-client";
import { followNotices, type Due } from "./notice-follow";
import { AutomaticUpdates } from "./update";

// The WebView2 bridge's type is the app's (kit's `theme.ts` declared the same `chrome` until ADR 0069).
declare global {
  interface Window {
    chrome?: PeBrowserChrome;
  }
  interface PeBrowserChrome {
    webview?: NativeWebView & {
      postMessage(
        message:
          | { kind: "pe.focus-return" }
          | {
              kind: "pe.pane-presented";
              presentation: import("@pe/host-contracts/agent/browser").PanePresentation;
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
export function NoticeCard({ reading, fixture }: { reading: Reading<Machine>; fixture: boolean }) {
  const [items, setItems] = useState<Due[]>([]);
  const [at, setAt] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [held, setHeld] = useState(false);
  const card = useRef<HTMLDivElement>(null);
  const itemsRef = useRef(items);
  itemsRef.current = items;

  const end = () => {
    itemsRef.current = [];
    setItems([]);
    setAt(0);
    setElapsed(0);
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
    if (!live || held) return;
    const timer = setInterval(() => setElapsed((e) => e + TICK_MS), TICK_MS);
    return () => clearInterval(timer);
  }, [live, held]);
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
  }, [live]);

  const due = items[Math.min(at, items.length - 1)];
  const item: MachineNotice | undefined = due?.notice;
  if (!due || !item) return null;
  const close = (message: TrayMessage) => {
    end();
    tray(message);
  };
  const step = (by: number) => {
    setAt((i) => (i + by + items.length) % items.length);
    setElapsed(0);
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
      className="fixed right-0 bottom-0 w-full max-w-105"
      onMouseEnter={() => setHeld(true)}
      onMouseLeave={() => setHeld(false)}
      onFocusCapture={() => setHeld(true)}
      onBlurCapture={() => setHeld(false)}
    >
      <div
        data-ground="artifact"
        className="flex max-h-96 flex-col gap-1.5 overflow-auto rounded-(--radius) border border-line px-2 pt-1.5"
      >
        <div className="flex min-w-0 shrink-0 items-center gap-1">
          <span className="min-w-0 grow truncate">
            <Button
              kind="quiet"
              label={item.title}
              hint={item.href ? "open it in the app window" : "open the tray panel"}
              onPress={open}
            />
          </span>
          <span className="font-mono text-ink-2">{`${at + 1}/${items.length}`}</span>
          <Button kind="quiet" nav="back" iconOnly label="previous" onPress={() => step(-1)} />
          <Button kind="quiet" nav="forward" iconOnly label="next" onPress={() => step(1)} />
          {/* A dismissed card stays unread in Activity. */}
          <Button
            {...{ kind: "quiet", icon: glyph(X), iconOnly: true, label: "dismiss" }}
            onPress={() => close({ type: "notice-hide" })}
          />
        </div>
        <div className="min-h-0 overflow-auto">
          <FailureNote text={item.body} onDoor={door} />
        </div>
        {act?.kind === "automatic-updates" ? (
          <AutomaticUpdates reading={reading} fixture={fixture} />
        ) : null}
        {/* The drain: what is left of this item's hold. */}
        <div
          aria-hidden
          className="-mx-2 shrink-0 border-t border-line-2"
          style={{ width: `${100 - (elapsed / NOTICE_DRAIN_MS) * 100}%` }}
        />
      </div>
    </div>
  );
}
