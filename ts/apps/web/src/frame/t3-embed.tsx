import { useEffect, useEffectEvent, useRef } from "react";
import { ArrowUpRight } from "lucide-react";
import { useRouterState } from "@tanstack/react-router";
import { z } from "zod";
import { Button } from "@pe/kit/lang/button";
import { EmptyState } from "@pe/kit/lang/empty";
import { subscribeTheme } from "@pe/kit/theme";
import { useEnvironmentAccess } from "#/host/environment-state";
import { useDestination } from "#/navigation/state";
import { browserAddress, openSeparateWindow, useAddressVisit } from "#/route/url";
import { useFace } from "./desk";
import { useShellLine } from "./line-scope";

/** The conversation is T3's, served by the same server under `/_t3/` (ADR 0067, Contract 4). */
const T3_EMBED = "/_t3/?embed=pea";
const T3_FULL = "/_t3/";

/**
 * Everything the embedded conversation may ask of Pe. T3 draws and owns all of its own UI: Pe
 * styles nothing inside the frame and puts nothing into its composer (owner ruling 2026-12-08).
 * A message that is none of these, or comes from anything but this frame, is ignored.
 */
const fromEmbed = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("pe:ready") }),
  z.strictObject({ type: z.literal("pe:navigate"), href: z.string() }),
  z.strictObject({
    type: z.literal("pe:chord"),
    chord: z.enum(["find", "teach"]),
    shift: z.boolean().optional(),
  }),
]);

/** Everything Pe tells the embed: its resolved theme, and the thread a Pe link named. */
type ToEmbed =
  | { type: "pe:theme"; mode: "dark" | "light" }
  | { type: "pe:select-thread"; threadId: string };

const themeNow = (): ToEmbed => ({
  type: "pe:theme",
  mode: document.documentElement.classList.contains("dark") ? "dark" : "light",
});

/** Pea's pane: T3's conversation in a same-origin frame, and the door to T3's own window. */
export function T3Embed() {
  const { remote } = useEnvironmentAccess();
  const frame = useRef<HTMLIFrameElement>(null);
  /** T3 announces itself once its listener is up; nothing is posted before that. */
  const ready = useRef(false);
  const go = useDestination();
  const visit = useAddressVisit();
  const line = useShellLine();
  const face = useFace();
  const thread = useRouterState({ select: (state) => state.location.search.thread });

  const post = (message: ToEmbed) => {
    if (ready.current) frame.current?.contentWindow?.postMessage(message, browserAddress().origin);
  };
  const receive = useEffectEvent((event: MessageEvent) => {
    if (event.origin !== browserAddress().origin) return;
    if (event.source !== frame.current?.contentWindow) return;
    const message = fromEmbed.safeParse(event.data).data;
    if (!message) return;
    if (message.type === "pe:ready") {
      ready.current = true;
      post(themeNow());
      if (thread) post({ type: "pe:select-thread", threadId: thread });
    } else if (message.type === "pe:navigate") {
      // The router's own door: an address Pe does not admit goes nowhere, and nothing reloads.
      go(message.href, visit());
    } else if (message.chord === "teach") void face.toggle("tutorial");
    // Ctrl+K is the line's subject chord, Ctrl+Shift+K its find (frame/line.ts).
    else line.chord(message.shift ? "find" : "subject");
  });
  const sendTheme = useEffectEvent(() => post(themeNow()));
  const sendThread = useEffectEvent((threadId: string) =>
    post({ type: "pe:select-thread", threadId }),
  );
  useEffect(() => {
    if (!remote) return;
    window.addEventListener("message", receive);
    const stopTheme = subscribeTheme(sendTheme);
    return () => {
      window.removeEventListener("message", receive);
      stopTheme();
      ready.current = false;
    };
  }, [remote]);
  useEffect(() => {
    if (thread) sendThread(thread);
  }, [thread]);

  // A fixture window asks the host nothing, so it has no conversation to embed.
  if (!remote)
    return (
      <div className="grid flex-1 place-content-center p-(--gutter)">
        <EmptyState story="scope" exit="open Tools without ?fixture to talk to Pea">
          No conversation in this example
        </EmptyState>
      </div>
    );
  return (
    <div data-t3-embed="" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-end px-1 hairline-b">
        <Button
          kind="quiet"
          icon={ArrowUpRight}
          label="Open T3 in its own window"
          href={T3_FULL}
          onPress={() => void openSeparateWindow(new URL(T3_FULL, browserAddress().origin).href)}
        >
          Full T3 ↗
        </Button>
      </div>
      <iframe
        ref={frame}
        src={T3_EMBED}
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
    <div className="grid h-dvh place-content-center p-(--gutter)">
      <EmptyState story="scope" exit="start the single server: node ts/apps/host/scripts/run-t3-pe.ts">
        Pea’s conversation is served by T3, which is not running here
      </EmptyState>
    </div>
  );
}
