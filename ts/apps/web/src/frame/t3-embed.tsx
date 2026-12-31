import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useRouterState } from "@tanstack/react-router";
import { z } from "zod";
import {
  documentKeySchema,
  type DocumentActTarget,
  type ShellRuns,
} from "@pe/host-contracts/agent";
import { PE_SIGN_IN_PATH } from "@pe/host-contracts/contracts";
import { runtimeStreamUrl } from "@pe/web-kernel/host/runtime";
import { useShowInRevit } from "@pe/web-kernel/revit/element-menu";
import type { ElementTarget } from "@pe/web-kernel/revit/element-target";
import { Empty } from "@pe/ui/write";
import { useScheme } from "@pe/ui/ground";
import { readShellCut, subscribeShellCut } from "#/host/environment-state";
import { currentRegister } from "#/navigation/notice-feed";
import { useDestination } from "#/navigation/state";
import { browserAddress, useAddressVisit } from "#/route/url";
import { useFace } from "./desk";
import { useDocuments, type Documents } from "./documents";
import { useShellLine } from "./line-scope";
import { useShellNavigation } from "./navigation";

export const fromEmbed = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("pe:ready") }),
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
  z.strictObject({
    type: z.literal("pe:select-element"),
    elementId: z.number().int().positive(),
    target: z.string().min(1).optional(),
    uniqueId: z.string().min(1).optional(),
  }),
]);

type ToEmbed =
  | { type: "pe:theme"; mode: "dark" | "light"; service?: string }
  | { type: "pe:select-thread"; environmentId: string; threadId: string };

const runtimeService: string | undefined = import.meta.env.PE_RUNTIME_SERVICE || undefined;

type ShownOpen = ShellRuns["delivery"]["shown"][string];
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

export function resolveSelectAct(
  documents: Pick<Documents, "all" | "opening">,
  activeAct: DocumentActTarget | null | undefined,
  requestedTarget: string | undefined,
): DocumentActTarget | null {
  if (requestedTarget) {
    const key = documentKeySchema.safeParse(requestedTarget).data;
    if (!key) return null;
    const opening = documents.opening(key);
    return opening.kind === "bound" ? opening.act : null;
  }
  if (activeAct) return activeAct;
  const front = documents.all.filter((doc) => doc.front && doc.fence);
  if (front.length === 1) return { key: front[0]!.key, fence: front[0]!.fence! };
  const bound = documents.all.filter((doc) => doc.fence);
  if (bound.length === 1) return { key: bound[0]!.key, fence: bound[0]!.fence! };
  return null;
}

export function T3Embed() {
  const frame = useRef<HTMLIFrameElement>(null);
  const ready = useRef(false);
  const [environment, setEnvironment] = useState<string | null | undefined>(undefined);
  const go = useDestination();
  const visit = useAddressVisit();
  const line = useShellLine();
  const face = useFace();
  const show = useShowInRevit();
  const thread = useRouterState({ select: (state) => state.location.search.thread });
  const navigation = useShellNavigation();
  const documents = useDocuments();
  const following = useRef<{ thread: string | null; open: ShownOpen | undefined }>({
    thread: null,
    open: undefined,
  });
  const scheme = useScheme();

  const post = (message: ToEmbed) => {
    if (ready.current) frame.current?.contentWindow?.postMessage(message, browserAddress().origin);
  };
  useEffect(() => {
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
  }, []);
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
  useEffect(() => subscribeShellCut(() => follow()), []);
  const receive = useEffectEvent((event: MessageEvent) => {
    if (event.origin !== browserAddress().origin) return;
    if (event.source !== frame.current?.contentWindow) return;
    const message = fromEmbed.safeParse(event.data).data;
    if (!message) return;
    if (message.type === "pe:ready") {
      ready.current = true;
      post({
        type: "pe:theme",
        mode: scheme,
        ...(runtimeService ? { service: runtimeService } : {}),
      });
      if (thread) sendThread(thread);
    } else if (message.type === "pe:thread") {
      following.current = { thread: message.threadId, open: lastOpen(message.threadId) };
    } else if (message.type === "pe:navigate") {
      const target = message.href.startsWith("/pe/") ? message.href.slice(3) || "/" : message.href;
      go(target, visit());
    } else if (message.type === "pe:select-element") {
      const act = resolveSelectAct(documents, navigation?.document.act, message.target);
      if (!act) return;
      const target: ElementTarget = {
        ids: message.uniqueId ? [] : [message.elementId],
        ...(message.uniqueId
          ? {
              refs: [
                {
                  kind: "Element",
                  elementId: message.elementId,
                  uniqueId: message.uniqueId,
                },
              ],
            }
          : {}),
        scope: { document: act.key, source: "native", act },
      };
      void show(target, true);
    } else if (message.chord === "teach") face.toggle("tutorial");
    else line.chord(message.shift ? "find" : "subject");
  });
  useEffect(() => {
    window.addEventListener("message", receive);
    return () => {
      window.removeEventListener("message", receive);
      ready.current = false;
    };
  }, []);
  useEffect(() => {
    if (thread) sendThread(thread);
  }, [thread]);
  useEffect(
    () =>
      post({
        type: "pe:theme",
        mode: scheme,
        ...(runtimeService ? { service: runtimeService } : {}),
      }),
    [scheme],
  );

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
      queueMicrotask(() => {
        if (document.activeElement === pane && target.closest(":popover-open"))
          target.focus({ preventScroll: true });
      });
    };
    pane.addEventListener("load", loaded, { signal });
    window.addEventListener("blur", entered, { signal });
    document.addEventListener("focusout", leaving, { signal });
    return release;
  }, [environment]);

  if (environment === undefined)
    return (
      <div role="status" data-readiness="pending" className="grid flex-1 place-content-center">
        Starting Pea…
      </div>
    );
  return (
    <div data-t3-embed="" className="flex min-h-0 min-w-0 flex-1 flex-col">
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

export function T3Absent() {
  return (
    <div className="grid h-dvh place-content-center p-gutter">
      <Empty story="scope" exit="start the single server: node ts/apps/host/scripts/run-t3-pe.ts">
        Pea’s conversation is served by T3, which is not running here
      </Empty>
    </div>
  );
}
