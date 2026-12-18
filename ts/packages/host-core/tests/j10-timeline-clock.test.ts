/**
 * J10 F9 · one clock. A History seal moves the same `FactClock` `ReadDoor` fences on, in the seal's
 * own commit. A Timeline-shaped read pauses after reading History; a point is sealed; the same caller
 * reads again. Neither answer may carry the new sequence with the old points.
 */
import { documentKeySchema, feedDep } from "@pe/host-contracts/agent";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { expect } from "vite-plus/test";
import { z } from "zod";
import { SpaceRunner, SpaceStagingInbox } from "../src/contributions.ts";
import { CheckpointHistory, FactClock, ReadDoor, RequestIdentity } from "../src/index.ts";
import { defineRead, recordFeedDeps } from "../src/reads/index.ts";
import { effectTest } from "./effect-test.ts";
import { boot, on } from "./j10-host.ts";
import { KEY } from "./space-pin-fixtures.ts";

const HUMAN = {
  requestId: "j10-f9",
  caller: { kind: "human", via: "local" },
  readOnly: false,
} as const;

effectTest(
  "J10 F9: a seal during an in-flight History read never serves the old points at its sequence",
  () =>
    Effect.gen(function* () {
      const sampled = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const history = yield* Deferred.make<CheckpointHistory["Service"]>();
      let evaluations = 0;
      // Like `shell.timeline`: it depends on its document and lists the document's History points.
      const points = defineRead({
        key: "test.history-points",
        input: z.object({ document: documentKeySchema }),
        run: ({ document }) =>
          Effect.gen(function* () {
            yield* recordFeedDeps([feedDep.document(document)]);
            const listed = yield* (yield* Deferred.await(history)).list(document);
            if (++evaluations === 1) {
              yield* Deferred.succeed(sampled, undefined);
              yield* Deferred.await(release);
            }
            return listed.map((p) => p.id);
          }),
      });
      const host = yield* boot(
        Layer.mergeAll(SpaceRunner.unavailable, SpaceStagingInbox.unavailable),
        [points],
      );
      const run = on(host);
      yield* Effect.addFinalizer(() => host.stop);
      yield* Deferred.succeed(history, yield* run(CheckpointHistory.use(Effect.succeed)));
      const read = run(
        ReadDoor.use((door) => door.value({ read: points.key, args: { document: KEY } })).pipe(
          Effect.provideService(RequestIdentity, HUMAN),
        ),
      );

      const first = yield* Effect.forkChild(read);
      yield* Deferred.await(sampled);
      const clock = yield* run(FactClock.use(Effect.succeed));
      const before = { clock: yield* clock.last, feed: yield* clock.externalSeq };
      const point = yield* run(CheckpointHistory.use((h) => h.record(KEY, { kind: "captured" })));
      const sealed = { clock: yield* clock.last, feed: yield* clock.externalSeq };
      const second = yield* Effect.forkChild(read, { startImmediately: true });
      yield* Effect.yieldNow;
      yield* Deferred.succeed(release, undefined);

      const [early, late] = [yield* Fiber.join(first), yield* Fiber.join(second)];
      // The read asked after the seal answers at its sequence, with its point.
      expect([late.seq >= sealed.feed, late.value]).toEqual([true, [point.id]]);
      // The read paused across the seal saw its dep move and read again.
      expect([early.seq >= sealed.feed, early.value]).toEqual([true, [point.id]]);
      // Why: the seal's own commit moved the feed and the door's clock together.
      expect([sealed.feed > before.feed, sealed.clock > before.clock]).toEqual([true, true]);
    }),
);
