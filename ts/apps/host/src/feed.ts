import {
  FEED_PATH,
  feedDep,
  parseWorkKey,
  type FeedDep,
  type FeedEvent,
  type FeedFact,
  type HostEvent,
  type HostFactEntry,
  type SettingTier,
} from "@pe/host-contracts/agent";
import { sharedPeDb } from "@pe/host-internal/sqlite";
import type { ClockStamp, RouteWorkspace } from "@pe/runtime";
import { Clock, Effect } from "effect";
import { HttpEffect, HttpRouter } from "effect/http";
import { requireHostMount } from "./command-registry.ts";
import { DesktopHostConfig, desktopPeDbPath } from "./desktop-config.ts";
import type { DocumentMarks } from "./document-marks.ts";
import { HostFacts } from "./host-facts.ts";
import { shellTimelineLogFact } from "./reads/shell-timeline.ts";

/** A reader further behind than this re-reads its snapshots; the host does not replay that far. */
const REPLAY_MAX = 2_000;
const HEARTBEAT_MS = 15_000;
/** A reader that stops draining loses its stream, never a fact: it reconnects after its last `seq`. */
const BACKLOG_MAX_BYTES = 4 * 1024 * 1024;
/** Revit reports one edit as a burst of change events; a reading goes out of date once per burst. */
const READING_QUIET_MS = 50;
/**
 * How often an open `HostFacts` reads `host_fact` past what it delivered. `@pe/host-core`'s journal
 * commits receipt rows into the same `pe.db` without announcing them (P-049: no commit stream
 * leaves the core yet), so the tail is how they reach the feed. Delete it when the core publishes.
 */
const TAIL_MS = 200;

/**
 * The desktop host's publication order (`host_fact` in the desktop `pe.db`), for this scope: read
 * with the runtime Clock, tailed for rows the core commits, flushed when the scope closes.
 */
export const openHostFacts = Effect.fn("HostFacts.open")(function* (
  onCommitted?: (entries: ReadonlyArray<{ readonly dep: FeedDep; readonly seq: number }>) => void,
) {
  const path = desktopPeDbPath(yield* DesktopHostConfig);
  const clock = yield* Clock.clockWith(Effect.succeed);
  const facts = new HostFacts(
    () => sharedPeDb(path),
    () => clock.currentTimeMillisUnsafe(),
    onCommitted,
  );
  const tail = setInterval(() => facts.publish(), TAIL_MS);
  tail.unref();
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => {
      clearInterval(tail);
      return facts.flush();
    }),
  );
  return facts;
});

/**
 * What a browser needs of one host fact, with the dep it moves (Seam 2). A receipt is its command's
 * status, never its evidence: a document's command moves that document's receipts, any other the shell.
 */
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

/** Notify the live host feed that a kept capture or heavy reading changed. */
export function notifyCaptureChanged(event: CaptureChanged): void {
  for (const listener of captureListeners) listener(event);
}

/**
 * Publish what the host's other owners change: each Work commit's own `host_fact` row, and a
 * reading invalidation for every Revit document change and every stored reading that moved.
 */
export function publishFeedSources(
  facts: HostFacts,
  sources: {
    readonly workspace: Pick<RouteWorkspace, "subscribeUncaptured" | "changed">;
    readonly marks: Pick<DocumentMarks, "subscribe">;
  },
): () => void {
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
  captureListeners.add(onCapture);
  const releases = [
    sources.workspace.subscribeUncaptured(() => facts.publish()),
    // Every core Work commit (the journal's retirement included) reaches the door's readers.
    facts.subscribe(({ event }) => {
      const key = event.kind === "work" ? parseWorkKey(event.key) : null;
      if (key && event.kind === "work")
        void sources.workspace
          .changed(key, event.revision)
          .catch((error) => console.error("Work announcement failed", error));
    }),
    sources.marks.subscribe((changed) => changed.map(feedDep.document).forEach(quiet.dep)),
    () => {
      captureListeners.delete(onCapture);
    },
  ];
  return () => {
    for (const release of releases) release?.();
    quiet.close();
  };
}

/** One reading fact per key per burst: a source that fires many times in one edit publishes once. */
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
    /** A fact whose key is its canonical dep. */
    dep: (dep: FeedDep) => invalidate(dep, dep),
    close() {
      clearTimeout(timer);
      flush();
    },
  };
}

/**
 * The causes no other fact names (Seam 2), each published as a fact whose `dep` a stateless read
 * holds. Every cause is readable before its fact: a watched file is
 * re-read after its write, a setting write's file is on disk, a receipt or lifecycle row commits
 * before the `shell` fact it moves, and a Machine retry follows the sample it waits for.
 */
function publishDepFacts(
  facts: Pick<HostFacts, "append" | "subscribe">,
  sources: {
    /** The home files watcher: `firm`, or a declared home's key. */
    readonly files?: (changed: (name: string) => void) => () => void;
    /** External tier edits and this host's own setting writes. */
    readonly settings?: (changed: (tier: SettingTier, owner: string) => void) => () => void;
    readonly peaSessions?: (changed: () => void) => () => void;
    /** The Machine's InputClock: each revision moves `machine`; a raced read's retry waits on a sample. */
    readonly machine?: (stamped: (clock: ClockStamp) => void) => () => void;
  },
) {
  const quiet = quietReadings(facts);
  const shell = () => quiet.dep(feedDep.shell);
  const releases = [
    sources.files?.((name) => quiet.dep(feedDep.ofHome(name))),
    sources.settings?.((tier, owner) => quiet.dep(feedDep.settings(tier, owner))),
    sources.peaSessions?.(shell),
    // A Machine revision is a change of what a Machine read answers; a bare sample is not.
    sources.machine?.(
      (() => {
        let revision: number | undefined;
        return (clock: ClockStamp) => {
          if (revision !== undefined && clock.revision !== revision) quiet.dep(feedDep.machine);
          revision = clock.revision;
        };
      })(),
    ),
    // The shell-log facts a Timeline projects (action receipts, document lifecycle) move `shell`.
    facts.subscribe((entry) => shellTimelineLogFact(entry) && shell()),
  ];
  let retry: (() => void) | undefined;
  return {
    /**
     * A read was refused because the Machine raced it. The next sample gives it another chance even
     * when that sample confirms the same state, so it publishes `machine` once and stops listening.
     */
    raced() {
      if (retry || !sources.machine) return;
      let seen: number | undefined,
        done = false;
      const stop = sources.machine(({ sample }) => {
        if (done) return;
        if (seen === undefined) return void (seen = sample);
        if (sample === seen) return;
        done = true;
        retry?.();
        retry = undefined;
        facts.append({ kind: "reading", key: feedDep.machine, dep: feedDep.machine });
      });
      // A clock that stamped twice while subscribing has already retried; release it now.
      if (done) stop();
      else retry = stop;
    },
    close() {
      for (const release of releases) release?.();
      retry?.();
      retry = undefined;
      quiet.close();
    },
  };
}

/** One `/feed` stream: the facts after the reader's cursor, then every fact as it is published. */
function feedResponse(facts: HostFacts, request: Request): Response {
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
    const facts = yield* openHostFacts();
    yield* router.add(
      ...requireHostMount("GET", FEED_PATH, "Reading").address,
      HttpEffect.fromWebHandler(async (request) => feedResponse(facts, request)),
    );
  }),
);
