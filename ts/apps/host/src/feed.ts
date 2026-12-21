import {
  FEED_PATH,
  feedDep,
  parseWorkKey,
  type FeedDep,
  type FeedFact,
} from "@pe/host-contracts/agent";
import { feedEventSchema } from "@pe/host-contracts/agent/feed";
import { z } from "zod";
import type { HostEvent, HostFactEntry } from "./host-facts.ts";

import {
  documentFreshnessVersion,
  FactClock,
  HostFactStart,
  type FleetDocument,
  type RevitFleet,
} from "@pe/host-core";
import { sharedPeDb } from "@pe/host-internal/sqlite";
import type { RouteWorkspace } from "@pe/runtime";
import { Clock, Effect, Stream } from "effect";
import { HttpEffect, HttpRouter } from "effect/http";
import { requireHostMount } from "./command-registry.ts";
import { DesktopHostConfig, desktopPeDbPath } from "./desktop-config.ts";
import { HostFacts } from "./host-facts.ts";

type FeedEvent = z.infer<typeof feedEventSchema>;

const REPLAY_MAX = 2_000;
const HEARTBEAT_MS = 15_000;
const BACKLOG_MAX_BYTES = 4 * 1024 * 1024;
const READING_QUIET_MS = 50;
const TAIL_MS = 200;

export const openHostFacts = Effect.fn("HostFacts.open")(function* (receiptCursor: () => number) {
  const factClock = yield* FactClock;
  const path = desktopPeDbPath(yield* DesktopHostConfig);
  const clock = yield* Clock.clockWith(Effect.succeed);
  const facts = new HostFacts(
    () => sharedPeDb(path),
    () => clock.currentTimeMillisUnsafe(),
    (entries) => {
      for (const { dep, seq } of entries) factClock.commitSync(dep, seq);
    },
    { receiptCursor },
    yield* HostFactStart,
  );
  const tail = setInterval(() => facts.publish(), TAIL_MS);
  tail.unref();
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => {
      clearInterval(tail);
      return facts.close();
    }),
  );
  return facts;
});

function feedEventOf(event: HostEvent): FeedEvent | null {
  switch (event.kind) {
    case "work":
      return { ...event, dep: feedDep.work(event.key) };
    case "reading":
      return event;
    case "document-lifecycle":
      return {
        kind: "document",
        action: event.action,
        document: event.document,
        next: event.next,
        dep: feedDep.document(event.document),
      };
    case "document-saved":
      return null;
    case "document-sync":
      return {
        kind: "reading",
        key: `document-sync:${event.id}`,
        dep: feedDep.document(event.document),
      };
    case "receipt": {
      if (event.receipt.body.kind !== "action") return null;
      const { id, key, state, refusal, target } = event.receipt.body.value;
      const held = refusal?.kind === "held" ? refusal.message : null;
      const command = { kind: "command", id, key, state, held } as const;
      return {
        ...command,
        dep: target.kind === "document" ? feedDep.receipts(target.key) : feedDep.shell,
      };
    }
  }
}

type CaptureChanged =
  | { readonly kind: "kept" }
  | { readonly kind: "families-reading"; readonly id: string }
  | { readonly kind: "family"; readonly id: string }
  | { readonly kind: "families-matrix"; readonly id: string };

const captureListeners = new Set<(event: CaptureChanged) => void>();

export function notifyCaptureChanged(event: CaptureChanged): void {
  for (const listener of captureListeners) listener(event);
}

export const publishFeedSources = Effect.fn("Feed.publishSources")(function* (
  facts: HostFacts,
  sources: {
    readonly workspace: Pick<RouteWorkspace, "subscribe" | "changed">;
    readonly fleet: RevitFleet["Service"];
  },
) {
  const quiet = quietReadings(facts);
  const onCapture = (event: CaptureChanged) => {
    switch (event.kind) {
      case "kept":
        quiet.dep(feedDep.capture("kept"));
        return;
      case "families-reading":
        quiet.dep(feedDep.capture("families-reading", event.id));
        return;
      case "family":
        quiet.dep(feedDep.capture("family", event.id));
        return;
      case "families-matrix":
        quiet.dep(feedDep.capture("families-matrix", event.id));
        return;
    }
  };
  let previous: readonly FleetDocument[] = [];
  yield* Effect.forkScoped(
    Stream.runForEach(sources.fleet.events, (event) =>
      Effect.sync(() => {
        if (event.type === "document-changed")
          return quiet.dep(feedDep.document(event.document.act.key));
        const next =
          event.type === "session-ended"
            ? previous.filter((doc) => doc.sessionId !== event.sessionId)
            : event.roster.documents;
        const current = new Map(next.map((doc) => [documentFreshnessVersion(doc), doc]));
        for (const old of previous) {
          const row = current.get(documentFreshnessVersion(old));
          if (!row || row.act.key !== old.act.key || row.connection !== old.connection)
            quiet.dep(feedDep.document(old.act.key));
        }
        previous = next;
      }),
    ),
  );
  captureListeners.add(onCapture);
  const releases = [
    sources.workspace.subscribe(() => facts.publish()),
    facts.subscribe(({ event }) => {
      const key = event.kind === "work" ? parseWorkKey(event.key) : null;
      if (key && event.kind === "work")
        void sources.workspace
          .changed(key, event.revision)
          .catch((error) => console.error("Work announcement failed", error));
    }),
    () => {
      captureListeners.delete(onCapture);
    },
  ];
  return () => {
    for (const release of releases) release?.();
    quiet.close();
  };
});

function quietReadings(facts: Pick<HostFacts, "append">) {
  const stale = new Map<string, FeedDep>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    timer = undefined;
    for (const [key, dep] of stale) facts.append({ kind: "reading", key, dep });
    stale.clear();
  };
  const invalidate = (key: string, dep: FeedDep) => {
    stale.set(key, dep);
    timer ??= setTimeout(flush, READING_QUIET_MS);
  };
  return {
    invalidate,
    dep: (dep: FeedDep) => invalidate(dep, dep),
    close() {
      clearTimeout(timer);
      flush();
    },
  };
}

export function feedResponse(facts: HostFacts, request: Request): Response {
  const asked =
    new URL(request.url).searchParams.get("after") ?? request.headers.get("last-event-id");
  const last = facts.last;
  const after = asked === null ? last : Number(asked);
  if (!Number.isSafeInteger(after) || after < 0)
    return Response.json({ error: "after must be a host fact seq" }, { status: 400 });
  const signal = AbortSignal.any([request.signal, facts.closed]);
  const encoder = new TextEncoder();
  let release = () => {};
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        let delivered = after;
        let open = true;
        const frame = (event: "fact" | "gap" | "ping", data: unknown, id?: number) => {
          controller.enqueue(
            encoder.encode(
              `${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
            ),
          );
          if ((controller.desiredSize ?? 0) <= 0) stop();
        };
        const send = (entry: HostFactEntry) => {
          if (!open || entry.seq <= delivered) return;
          delivered = entry.seq;
          const event = feedEventOf(entry.event);
          if (event) frame("fact", { seq: entry.seq, event } satisfies FeedFact, entry.seq);
        };
        const unsubscribe = facts.subscribe(send);
        const beat = setInterval(() => frame("ping", { seq: delivered }), HEARTBEAT_MS);
        release = () => {
          open = false;
          unsubscribe();
          clearInterval(beat);
          signal.removeEventListener("abort", stop);
        };
        const stop = () => {
          if (!open) return;
          release();
          controller.close();
        };
        signal.addEventListener("abort", stop);
        if (signal.aborted) return stop();
        const replay = last - after > REPLAY_MAX ? null : facts.read(after);
        if (!replay || replay.gap) {
          delivered = last;
          frame("gap", { seq: last });
        } else {
          frame("ping", { seq: after });
          replay.entries.forEach(send);
        }
      },
      cancel() {
        release();
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: BACKLOG_MAX_BYTES }),
  );
  return new Response(body, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
}

export const feedRoute = (facts: HostFacts) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      yield* router.add(
        ...requireHostMount("GET", FEED_PATH, "Reading").address,
        HttpEffect.fromWebHandler(async (request) => feedResponse(facts, request)),
      );
    }),
  );
