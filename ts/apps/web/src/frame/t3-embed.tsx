import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useRouterState } from "@tanstack/react-router";
import { z } from "zod";
import type { ShellRuns } from "@pe/host-contracts/agent";
import { PE_SIGN_IN_PATH } from "@pe/host-contracts/contracts";
import { runtimeStreamUrl } from "@pe/web-kernel/host/runtime";
import { Empty } from "@pe/ui/write";
import { useScheme } from "@pe/ui/ground";
import { readShellCut, subscribeShellCut, useEnvironmentAccess } from "#/host/environment-state";
import { currentRegister } from "#/navigation/notice-feed";
import { useDestination } from "#/navigation/state";
import { browserAddress, useAddressVisit } from "#/route/url";
import { useFace } from "./desk";
import { useShellLine } from "./line-scope";
import { useShellNavigation } from "./navigation";

/**
 * Everything the embedded conversation may ask of Pe. P3 consumes the desk's design tokens,
 * but owns rendering, editing, and sending messages inside the same-origin frame.
 * A message that is none of these, or comes from anything but this frame, is ignored.
 */
const fromEmbed = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("pe:ready") }),
  /** The conversation the embed now shows; null on a page with none (T3's home, settings). */
  z.strictObject({ type: z.literal("pe:thread"), threadId: z.string().min(1).nullable() }),
  z.strictObject({
    type: z.literal("pe:navigate"),
    href: z.string(),
    at: z.number().optional(),
  }),
  z.strictObject({
    type: z.literal("pe:chord"),
    chord: z.enum(["find", "teach"]),
    shift: z.boolean().optional(),
  }),
]);

/** Everything Pe tells the embed: its resolved theme, and the thread a Pe link named. */
type ToEmbed =
  | { type: "pe:theme"; mode: "dark" | "light" }
  | { type: "pe:select-thread"; environmentId: string; threadId: string };

type ShownOpen = ShellRuns["delivery"]["shown"][string];
/** Pea's last open for `threadId` in the host's Runs reading (`delivery.shown`). */
const lastOpen = (threadId: string | null): ShownOpen | undefined =>
  threadId ? currentRegister(readShellCut())?.delivery.shown[threadId] : undefined;

const T3_ENVIRONMENT_DESCRIPTOR = "/.well-known/t3/environment";

function parseThreadAddress(raw: string): { environmentId: string | null; threadId: string } {
  const slash = raw.indexOf("/");
  if (slash > 0 && slash < raw.length - 1) {
    return { environmentId: raw.slice(0, slash), threadId: raw.slice(slash + 1) };
  }
  return { environmentId: null, threadId: raw };
}

/** Pea's pane: T3's conversation in a same-origin frame. */
export function T3Embed() {
  const { remote } = useEnvironmentAccess();
  const frame = useRef<HTMLIFrameElement>(null);
  /** T3 announces itself once its listener is up; nothing is posted before that. */
  const ready = useRef(false);
  const [environment, setEnvironment] = useState<string | null | undefined>(undefined);
  const go = useDestination();
  const visit = useAddressVisit();
  const line = useShellLine();
  const face = useFace();
  const thread = useRouterState({ select: (state) => state.location.search.thread });
  const navigation = useShellNavigation();
  /** The conversation on screen, and the last of its opens this window has followed (or saw
   *  already standing when it arrived): only an open made while it is on screen moves the window. */
  const following = useRef<{ thread: string | null; open: ShownOpen | undefined }>({
    thread: null,
    open: undefined,
  });
  // Ground owns the theme; a toggle here or in another tab re-renders with the new scheme.
  const scheme = useScheme();

  const post = (message: ToEmbed) => {
    if (ready.current) frame.current?.contentWindow?.postMessage(message, browserAddress().origin);
  };
  // The Pe desk can already serve pages while T3 is migrating its database. Its startup
  // 503 refuses framing, so wait for that response to clear before opening the sign-in door.
  // A host without T3 still gets its normal absent/pairing page.
  useEffect(() => {
    if (!remote) return;
    const controller = new AbortController();
    const { signal } = controller;
    let retry: number | undefined;
    const discover = async () => {
      const response = await fetch(T3_ENVIRONMENT_DESCRIPTOR, { signal }).catch(() => null);
      if (signal.aborted) return;
      if (response?.status === 503) {
        retry = window.setTimeout(discover, 1000);
        return;
      }
      const data = response?.ok ? await response.json().catch(() => null) : null;
      if (!signal.aborted)
        setEnvironment(typeof data?.environmentId === "string" ? data.environmentId : null);
    };
    void discover();
    return () => {
      controller.abort();
      window.clearTimeout(retry);
    };
  }, [remote]);
  const sendThread = useEffectEvent((rawThread: string) => {
    const { environmentId, threadId } = parseThreadAddress(rawThread);
    const target = environmentId ?? environment;
    if (target) post({ type: "pe:select-thread", environmentId: target, threadId });
  });
  const follow = useEffectEvent(() => {
    const { thread: on, open: before } = following.current;
    const open = lastOpen(on);
    if (!open || (open.n === before?.n && open.place === before.place)) return;
    following.current.open = open;
    void navigation?.showPlace(visit(), open.place, "pea");
  });
  useEffect(() => (remote ? subscribeShellCut(() => follow()) : undefined), [remote]);
  const receive = useEffectEvent((event: MessageEvent) => {
    if (event.origin !== browserAddress().origin) return;
    if (event.source !== frame.current?.contentWindow) return;
    const message = fromEmbed.safeParse(event.data).data;
    if (!message) return;
    if (message.type === "pe:ready") {
      ready.current = true;
      post({ type: "pe:theme", mode: scheme });
      if (thread) sendThread(thread);
    } else if (message.type === "pe:thread") {
      following.current = { thread: message.threadId, open: lastOpen(message.threadId) };
    } else if (message.type === "pe:navigate") {
      // T3's embed bridge intercepts `/pe/*` links inside chat (t3code-pe AppRoot.tsx); Pe's own
      // routes live at the root, and the router's admission still refuses anything unknown.
      const target = message.href.startsWith("/pe/") ? message.href.slice(3) || "/" : message.href;
      go(target, visit());
    } else if (message.chord === "teach") face.toggle("tutorial");
    // Ctrl+K is the line's subject chord, Ctrl+Shift+K its find (frame/line.ts).
    else line.chord(message.shift ? "find" : "subject");
  });
  useEffect(() => {
    if (!remote) return;
    window.addEventListener("message", receive);
    return () => {
      window.removeEventListener("message", receive);
      ready.current = false;
    };
  }, [remote]);
  useEffect(() => {
    if (thread) sendThread(thread);
  }, [thread]);
  useEffect(() => post({ type: "pe:theme", mode: scheme }), [scheme]);

  // T3 restores focus on first thread entry. A desk popover opened meanwhile owns
  // focus until the person enters Pea. Leave later editor focus changes to T3.
  useEffect(() => {
    const pane = frame.current;
    if (!pane) return;
    const controller = new AbortController();
    const { signal } = controller;
    const release = () => controller.abort();
    const loaded = () => {
      pane.contentDocument?.addEventListener("pointerdown", release, { capture: true, signal });
    };
    const entered = () => {
      if (document.activeElement === pane) release();
    };
    const leaving = ({ target, relatedTarget }: FocusEvent) => {
      if (relatedTarget || !(target instanceof HTMLElement) || !target.closest(":popover-open"))
        return;
      // A scripted focus finishes in the same call stack. Native Tab navigation
      // moves into the frame after this microtask, and a press releases it up front.
      queueMicrotask(() => {
        if (document.activeElement === pane && target.closest(":popover-open"))
          target.focus({ preventScroll: true });
      });
    };
    pane.addEventListener("load", loaded, { signal });
    window.addEventListener("blur", entered, { signal });
    document.addEventListener("focusout", leaving, { signal });
    return release;
  }, [remote, environment]);

  // A fixture window asks the host nothing, so it has no conversation to embed.
  if (!remote)
    return (
      <div className="grid flex-1 place-content-center p-gutter">
        <Empty story="scope" exit="open Tools without ?fixture to talk to Pea">
          No conversation in this example
        </Empty>
      </div>
    );
  if (environment === undefined)
    return (
      <div role="status" className="grid flex-1 place-content-center">
        Starting Pea…
      </div>
    );
  return (
    <div data-t3-embed="" className="flex min-h-0 min-w-0 flex-1 flex-col">
      {/* Pea stays live across History points. Adding a Page's ?at= here reloads the
          conversation on Compare and makes Back navigate the iframe first. */}
      <iframe
        ref={frame}
        src={runtimeStreamUrl(PE_SIGN_IN_PATH)}
        name="pe-conversation"
        title="Pea"
        className="min-h-0 w-full flex-1 border-0"
        allow="clipboard-read; clipboard-write"
      />
    </div>
  );
}

/**
 * `/_t3/*` answered by Pe itself: this host runs without the T3 server in front of it (a dev host,
 * or the web build served alone), so there is no conversation to draw. Said plainly in the pane
 * instead of a second Tools window nested inside the first.
 */
export function T3Absent() {
  return (
    <div className="grid h-dvh place-content-center p-gutter">
      <Empty story="scope" exit="start the single server: node ts/apps/host/scripts/run-t3-pe.ts">
        Pea’s conversation is served by T3, which is not running here
      </Empty>
    </div>
  );
}
