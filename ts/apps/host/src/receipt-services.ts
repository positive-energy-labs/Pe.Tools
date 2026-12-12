import { join } from "node:path";
import type { StateDirectory } from "@pe/host-contracts/storage-types";
import { closeSharedPeDb, sharedPeDb } from "@pe/host-internal/sqlite";
import { Clock, Context, Effect, FiberMap, Layer, Option } from "effect";
import { NodeFileSystem, NodeHttpClient, NodePath } from "@effect/platform-node";
import type { HttpClient } from "effect/http";
import { receiptStampSchema, type ReceiptStamp } from "@pe/host-contracts/agent";
import { ActionJournal, type FiberOwner } from "./action-journal.ts";
import { type AttemptHost } from "@pe/host-internal/action-execution";
import { HostFacts } from "./host-facts.ts";
import { hostState, hostOwnership } from "./host-ownership.ts";

/** The `pe.db` a host state directory holds: the host's one, or a test's own. */
const peDbPath = (dir: StateDirectory) => join(dir.path, "pe.db");
const peDbIn = (dir: StateDirectory) => () => sharedPeDb(peDbPath(dir));
/** Close the directory's shared `pe.db` handle when the owning scope closes (Windows `EBUSY`). */
const closePeDbOnRelease = (dir: StateDirectory) =>
  Effect.addFinalizer(() => Effect.sync(() => closeSharedPeDb(peDbPath(dir))));
const hostDirectory = () => hostState().directory("host", hostOwnership.serviceName);

/** The host's publication order (`host_fact`), read with the runtime Clock. */
export class HostFactsService extends Context.Service<HostFactsService, HostFacts>()(
  "pe/HostFacts",
) {
  static layer(dir: StateDirectory = hostDirectory()) {
    return Layer.effect(
      HostFactsService,
      Effect.gen(function* () {
        // Acquired before ActionJournalService (which requires this service), so it is
        // finalized after `journal.close()` commits its last receipts.
        yield* closePeDbOnRelease(dir);
        const clock = yield* Clock.clockWith(Effect.succeed);
        const facts = new HostFacts(peDbIn(dir), () => clock.currentTimeMillisUnsafe());
        yield* Effect.addFinalizer(() => Effect.promise(() => facts.flush()));
        return facts;
      }),
    );
  }
}

/**
 * One FiberMap whose fork never replaces a running fiber: a second fork under a running key
 * returns that fiber to join, and its own effect never runs (rule 11: Stop is never an interrupt).
 * The lookup and the fork are one synchronous step, so no other fork can land between them.
 */
const fiberOwner = Effect.fnUntraced(function* () {
  const map = yield* FiberMap.make<string, unknown, unknown>();
  const run = yield* FiberMap.runtime(map)<AttemptHost>();
  const fork: FiberOwner["fork"] = (key, effect) =>
    Option.getOrElse(FiberMap.getUnsafe(map, key), () => run(key, effect));
  return { map, fork } satisfies FiberOwner;
});

/**
 * A journal whose attempts (by action id) and op.cancel sends (by step id) are fibers in two
 * FiberMaps of the caller's scope. Its finalizer joins both before the maps close, so closing the
 * scope never interrupts an attempt.
 */
const makeActionJournal = Effect.fn("ActionJournal.make")(function* (
  dir: StateDirectory,
  now: () => number,
  stamp?: () => ReceiptStamp | null,
  retain?: number,
) {
  const owners = { attempts: yield* fiberOwner(), cancels: yield* fiberOwner() };
  const journal = new ActionJournal(peDbIn(dir), dir, now, stamp, retain, owners);
  // Registered after the maps, so it runs before their interrupting finalizers.
  yield* Effect.addFinalizer(() => Effect.promise(() => journal.close()));
  return journal;
});
/** The services every owned attempt runs with, received once (never per call). */
const attemptHost = (http: Layer.Layer<HttpClient.HttpClient>) =>
  Layer.mergeAll(NodeFileSystem.layer, NodePath.layer, http);

/** The host's one ActionJournal (the receipt journal, not the Work journal). */
export class ActionJournalService extends Context.Service<ActionJournalService, ActionJournal>()(
  "pe/ActionJournal",
) {
  /**
   * Admit the stamp once, open the journal, and publish every committed receipt revision (the
   * journal's own `host_fact` rows) in commit order. Provide it outermost: its finalizer joins every
   * attempt fiber and flushes after the bridge and threads close, so a successor runtime never
   * borrows this journal.
   */
  static layer(
    stamp: ReceiptStamp | null,
    dir: StateDirectory = hostDirectory(),
    http: Layer.Layer<HttpClient.HttpClient> = NodeHttpClient.layerUndici,
  ) {
    return Layer.effect(
      ActionJournalService,
      Effect.gen(function* () {
        const admitted = stamp && receiptStampSchema.parse(stamp);
        if (admitted && admitted.component !== "host")
          return yield* Effect.die(Error("The host receipt owner requires a host stamp"));
        const facts = yield* HostFactsService;
        const clock = yield* Clock.clockWith(Effect.succeed);
        // Released after the journal's own close, so receipts its join commits are still published.
        let stop = () => {};
        yield* Effect.addFinalizer(() => Effect.sync(() => stop()));
        const journal = yield* makeActionJournal(
          dir,
          () => clock.currentTimeMillisUnsafe(),
          () => admitted,
        );
        stop = journal.subscribe({}, () => facts.publish());
        return journal;
      }),
    ).pipe(Layer.provide(attemptHost(http)));
  }
  /** The same journal over a state directory's `pe.db`, unpublished: what tests and tools own. */
  static at(
    dir: StateDirectory,
    now: () => number,
    stamp: (() => ReceiptStamp | null) | undefined,
    retain: number | undefined,
    http: Layer.Layer<HttpClient.HttpClient>,
  ) {
    return Layer.effect(
      ActionJournalService,
      Effect.gen(function* () {
        // Registered before the journal, so it runs after the journal's own close.
        yield* closePeDbOnRelease(dir);
        return yield* makeActionJournal(dir, now, stamp, retain);
      }),
    ).pipe(Layer.provide(attemptHost(http)));
  }
  /** The journal with its publication order: both services, for a runtime that owns them. */
  static live(
    stamp: ReceiptStamp | null,
    dir: StateDirectory = hostDirectory(),
    http?: Layer.Layer<HttpClient.HttpClient>,
  ) {
    return ActionJournalService.layer(stamp, dir, http).pipe(
      Layer.provideMerge(HostFactsService.layer(dir)),
    );
  }
}
