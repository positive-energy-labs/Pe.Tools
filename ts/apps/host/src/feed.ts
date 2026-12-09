import {
  FEED_PATH,
  documentReadingKey,
  type FeedEvent,
  type FeedFact,
  type HostEvent,
  type HostFactEntry,
} from "@pe/host-contracts/agent";
import type { CacheReadings } from "@pe/host-internal/sqlite";
import type { RouteWorkspace } from "@pe/runtime";
import { Effect } from "effect";
import { HttpEffect, HttpRouter } from "effect/http";
import { requireHostMount } from "./command-registry.ts";
import type { DocumentMarks } from "./document-marks.ts";
import type { HostFacts } from "./host-facts.ts";
import { HostFactsService } from "./receipt-services.ts";

/** A reader further behind than this re-reads its snapshots; the host does not replay that far. */
const REPLAY_MAX = 2_000;
const HEARTBEAT_MS = 15_000;
/** A reader that stops draining loses its stream, never a fact: it reconnects after its last `seq`. */
const BACKLOG_MAX_BYTES = 4 * 1024 * 1024;
/** Revit reports one edit as a burst of change events; a reading goes out of date once per burst. */
const READING_QUIET_MS = 50;

/** What a browser needs of one host fact. A receipt is its command's status, never its evidence. */
function feedEventOf(event: HostEvent): FeedEvent | null {
  switch (event.kind) {
    case "work":
    case "reading":
      return event;
    case "document-lifecycle":
      return { kind: "document", action: event.action, document: event.document, next: event.next };
    case "receipt": {
      if (event.receipt.body.kind !== "action") return null;
      const { id, key, state, refusal } = event.receipt.body.value;
      const held = refusal?.kind === "held" ? refusal.message : null;
      return { kind: "command", id, key, state, held };
    }
  }
}

/**
 * Publish what the host's other owners change: each Work commit's own `host_fact` row, and a
 * reading invalidation for every Revit document change and every stored reading that moved.
 */
export function publishFeedSources(
  facts: HostFacts,
  sources: {
    readonly workspace: Pick<RouteWorkspace, "subscribeUncaptured">;
    readonly marks: Pick<DocumentMarks, "subscribe">;
    readonly readings?: Pick<CacheReadings, "watch">;
  },
): () => void {
  const stale = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    timer = undefined;
    for (const key of stale) facts.append({ kind: "reading", key });
    stale.clear();
  };
  const invalidate = (key: string) => {
    stale.add(key);
    timer ??= setTimeout(flush, READING_QUIET_MS);
  };
  const releases = [
    sources.workspace.subscribeUncaptured(() => facts.publish()),
    sources.marks.subscribe((changed) => changed.map(documentReadingKey).forEach(invalidate)),
    sources.readings?.watch(invalidate),
  ];
  return () => {
    for (const release of releases) release?.();
    clearTimeout(timer);
    flush();
  };
}

/** One `/feed` stream: the facts after the reader's cursor, then every fact as it is published. */
export function feedResponse(facts: HostFacts, request: Request): Response {
  const asked =
    new URL(request.url).searchParams.get("after") ?? request.headers.get("last-event-id");
  const last = facts.last;
  const after = asked === null ? last : Number(asked);
  if (!Number.isSafeInteger(after) || after < 0)
    return Response.json({ error: "after must be a host fact seq" }, { status: 400 });
  const encoder = new TextEncoder();
  let release = () => {};
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        let delivered = after;
        let open = true;
        const frame = (event: "fact" | "gap" | "ping", data: unknown, id?: number) =>
          controller.enqueue(
            encoder.encode(
              `${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
            ),
          );
        const send = (entry: HostFactEntry) => {
          // The replay and a later publication can both hold a row committed in between.
          if (!open || entry.seq <= delivered) return;
          delivered = entry.seq;
          const event = feedEventOf(entry.event);
          if (event) frame("fact", { seq: entry.seq, event } satisfies FeedFact, entry.seq);
          if ((controller.desiredSize ?? 0) <= 0) stop();
        };
        const unsubscribe = facts.subscribe(send);
        const beat = setInterval(() => frame("ping", { seq: delivered }), HEARTBEAT_MS);
        release = () => {
          open = false;
          unsubscribe();
          clearInterval(beat);
          request.signal.removeEventListener("abort", stop);
        };
        const stop = () => {
          if (!open) return;
          release();
          controller.close();
        };
        request.signal.addEventListener("abort", stop);
        if (request.signal.aborted) return stop();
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

export const feedRoute = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const facts = yield* HostFactsService;
    yield* router.add(
      ...requireHostMount("GET", FEED_PATH, "Reading").address,
      HttpEffect.fromWebHandler(async (request) => feedResponse(facts, request)),
    );
  }),
);
