import { useEffect, useEffectEvent, useRef } from "react";
import { useRouterState } from "@tanstack/react-router";
import { z } from "zod";
import type { ShellRuns } from "@pe/host-contracts/agent";
import { PE_SIGN_IN_PATH } from "@pe/host-contracts/contracts";
import { runtimeFrameUrl } from "@pe/web-kernel/host/runtime";
import { Empty } from "@pe/ui/write";
import { useScheme } from "@pe/ui/ground";
import { readShellCut, subscribeShellCut, useEnvironmentAccess } from "#/host/environment-state";
import { currentRegister } from "#/navigation/notice-feed";
import { useDestination } from "#/navigation/state";
import { browserAddress, openSeparateWindow, useAddressVisit } from "#/route/url";
import { useFace } from "./desk";
import { useShellLine } from "./line-scope";
import { useShellNavigation } from "./navigation";

/**
 * The conversation is T3's, served by the same server under `/_t3/` (ADR 0067, Contract 4). The
 * frame enters through Pe's sign-in door, which lands on `/_t3/?embed=pea`: on this machine's own
 * loopback it first hands the frame T3's owner session, so the local person never pairs.
 */
const T3_FULL = "/_t3/";

/**
 * Everything the embedded conversation may ask of Pe. T3 draws and owns all of its own UI: Pe
 * styles nothing inside the frame and puts nothing into its composer (owner ruling 2026-12-08).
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

/** Pea's pane: T3's conversation in a same-origin frame, and the door to T3's own window. */
export function T3Embed() {
  const { remote } = useEnvironmentAccess();
  const frame = useRef<HTMLIFrameElement>(null);
  /** T3 announces itself once its listener is up; nothing is posted before that. */
  const ready = useRef(false);
  const environmentIdRef = useRef<string | null>(null);
  const environmentIdRequest = useRef<Promise<string | null> | null>(null);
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
  const resolveEnvironmentId = async (): Promise<string | null> => {
    if (environmentIdRef.current) return environmentIdRef.current;
    if (!environmentIdRequest.current) {
      environmentIdRequest.current = fetch(T3_ENVIRONMENT_DESCRIPTOR)
        .then((res) => (res.ok ? (res.json() as Promise<{ environmentId?: unknown }>) : null))
        .then((data) =>
          typeof data?.environmentId === "string" && data.environmentId.length > 0
            ? (environmentIdRef.current = data.environmentId)
            : null,
        )
        .catch(() => null)
        .finally(() => {
          environmentIdRequest.current = null;
        });
    }
    return environmentIdRequest.current;
  };
  const sendThread = useEffectEvent((rawThread: string) => {
    const { environmentId, threadId } = parseThreadAddress(rawThread);
    const knownEnvironmentId = environmentId ?? environmentIdRef.current;
    if (knownEnvironmentId) {
      post({ type: "pe:select-thread", environmentId: knownEnvironmentId, threadId });
      return;
    }
    void resolveEnvironmentId().then((resolved) => {
      if (resolved) post({ type: "pe:select-thread", environmentId: resolved, threadId });
    });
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

  // A fixture window asks the host nothing, so it has no conversation to embed.
  if (!remote)
    return (
      <div className="grid flex-1 place-content-center p-gutter">
        <Empty story="scope" exit="open Tools without ?fixture to talk to Pea">
          No conversation in this example
        </Empty>
      </div>
    );
  return (
    <div data-t3-embed="" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-end px-1 border-b border-line">
        <a
          data-control="quiet"
          href={T3_FULL}
          aria-label="Open T3 in its own window"
          onClick={(e) => {
            e.preventDefault();
            void openSeparateWindow(new URL(T3_FULL, browserAddress().origin).href);
          }}
        >
          Full T3 ↗
        </a>
      </div>
      <iframe
        ref={frame}
        src={runtimeFrameUrl(PE_SIGN_IN_PATH)}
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
