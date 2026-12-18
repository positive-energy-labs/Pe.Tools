/**
 * Review R2 counterexamples (`ev/review-lp-engine-host-lift-r2.keep.counterexample.ts`), kept as
 * permanent pins over real `:memory:` SQLite and the real `CheckpointHistory`.
 *
 * - R2-c `r2-history-prune-drops-inherited`: pruning the oldest point never takes an answer a
 *   retained point still shows.
 * - R2-d `r2-history-staged-evict-resurrects`: a question asked again after a point is never served
 *   its older answer as saved, even when the newer answer left staging before the next point, and
 *   even when the store refuses writes while it is asked (R2-e, a real SQLite trigger fault) or
 *   the full keep queue drops the re-ask (R2-f).
 *
 * Both hold by one owner rule: a kept answer belongs to its document's timeline, standing from the
 * point that sealed it until the first point after the question was asked again. That point's own
 * transaction ends it, so nothing between the ask and the point can skip the ending.
 */
import { and, eq, sql } from "drizzle-orm";
import { Effect, Layer, Option } from "effect";
import { expect } from "vite-plus/test";
import { documentKeySchema } from "@pe/host-contracts/agent";
import { checkpointHistoryLayerWith, historyKv, MAX_KEEP_QUEUE } from "../src/history/index.ts";
import { FactClock } from "../src/reads/index.ts";
import { workRoutesLayer } from "../src/journal/index.ts";
import { AuthorityDb } from "../src/ports.ts";
import { NO_INPUTS } from "../src/selection/schema.ts";
import { CheckpointHistory } from "../src/services.ts";
import { spaceObservationsLayer } from "../src/space/index.ts";
import { effectTest } from "./effect-test.ts";
import { createInMemoryTestLayer } from "./in-memory-layer.ts";

const DOC = documentKeySchema.parse("project:answer-timeline");
/**
 * A read with no Space model state: these pin History's timeline itself. A `space.query` answer is
 * also kept only with the model state its evidence was read at (host `scene-seam-s4` tests).
 */
const READ = "timeline.read";
const OTHER = documentKeySchema.parse("project:answer-timeline-other");
const MAX_BYTES = 4 * 1024 * 1024;

const layer = (maxPointsPerDocument: number) =>
  checkpointHistoryLayerWith({ maxBytes: MAX_BYTES, maxPointsPerDocument }).pipe(
    Layer.provide(spaceObservationsLayer),
    Layer.provide(Layer.mergeAll(workRoutesLayer, FactClock.layer())),
    Layer.provideMerge(createInMemoryTestLayer().layer),
  );

/** About the size of a real 12-vertex clearance answer (~3.2 KB); `i` tells the answers apart. */
const answer = (i: number) => ({
  value: {
    kind: "clearance",
    status: "answered",
    answer: { segments: Array.from({ length: 11 }, (_, k) => ({ k, pad: "s".repeat(260) })), i },
  },
  seq: 0,
  deps: [],
  ranOn: { kind: "live" as const, capturing: false },
  evaluation: `e-${i}`,
});

const keepAnswer = (argsKey: string, i: number) =>
  Effect.gen(function* () {
    yield* (yield* CheckpointHistory).keep(
      DOC,
      { read: READ, argsKey, answer: answer(i), inputs: NO_INPUTS },
      [],
    );
    // Keeps are off the read path (a full queue drops them); here asks arrive one at a time.
    yield* Effect.yieldNow;
  });

/** The answer a point shows for `argsKey` (its `i`), or null when it holds none: an analysis. */
const shown = (pointId: string, argsKey: string) =>
  Effect.gen(function* () {
    const view = Option.getOrThrow(yield* (yield* CheckpointHistory).at(pointId));
    expect(view.gaps).toEqual([]);
    const pub = view.publications.find((p) => p.argsKey === argsKey);
    return pub ? (pub.answer.value as { answer: { i: number } }).answer.i : null;
  });

const totalBytes = Effect.gen(function* () {
  return yield* (yield* AuthorityDb).read((db) =>
    Number(
      db
        .select({ value: historyKv.value })
        .from(historyKv)
        .where(and(eq(historyKv.ns, "history_meta"), eq(historyKv.key, "total_bytes")))
        .get()?.value ?? 0,
    ),
  );
});

effectTest("R2-c pruning the oldest point keeps every answer a retained point shows", () =>
  Effect.gen(function* () {
    const history = yield* CheckpointHistory;
    const point = () => history.record(DOC, { kind: "captured" });
    yield* keepAnswer("q1", 1);
    const p1 = yield* point();
    const p2 = yield* point();
    const p3 = yield* point();
    expect([
      yield* shown(p1.id, "q1"),
      yield* shown(p2.id, "q1"),
      yield* shown(p3.id, "q1"),
    ]).toEqual([1, 1, 1]);
    // The cap is 3 points: p4 prunes p1, the point that sealed the answer p2 and p3 still show.
    const p4 = yield* point();
    expect(Option.isNone(yield* history.at(p1.id))).toBe(true);
    expect([
      yield* shown(p2.id, "q1"),
      yield* shown(p3.id, "q1"),
      yield* shown(p4.id, "q1"),
    ]).toEqual([1, 1, 1]);

    // Asked again: the new answer stands from the next point; the old one until then.
    yield* keepAnswer("q1", 2);
    const p5 = yield* point();
    expect([
      yield* shown(p3.id, "q1"),
      yield* shown(p4.id, "q1"),
      yield* shown(p5.id, "q1"),
    ]).toEqual([1, 1, 2]);
    // Once no retained point shows the old answer, pruning frees it: History shrinks back.
    const withBoth = yield* totalBytes;
    yield* point();
    yield* point();
    expect(yield* shown(p5.id, "q1")).toBe(2);
    expect(withBoth - (yield* totalBytes)).toBeGreaterThan(3_000);
  }).pipe(Effect.provide(layer(3))),
);

effectTest("R2-d a re-ask let go from staging never brings back the older answer as saved", () =>
  Effect.gen(function* () {
    const history = yield* CheckpointHistory;
    yield* keepAnswer("q1", 1);
    const p1 = yield* history.record(DOC, { kind: "captured" });
    // Asked again, then a run of distinct asks larger than the staged budget lets the re-ask go.
    yield* keepAnswer("q1", 2);
    for (let i = 3; i < 600; i++) yield* keepAnswer(`q${i}`, i);
    const p2 = yield* history.record(DOC, { kind: "captured" });
    // p2 holds no saved answer for q1 (an ask there is an analysis); p1 still shows its own.
    expect(yield* shown(p2.id, "q1")).toBeNull();
    expect(yield* shown(p1.id, "q1")).toBe(1);
    expect(yield* shown(p2.id, "q599")).toBe(599);
  }).pipe(Effect.provide(layer(10_000))),
);

/** Every write of a History answer row aborts while armed: a real storage fault inside SQLite. */
const answerWrites = (armed: boolean) =>
  Effect.gen(function* () {
    yield* (yield* AuthorityDb)
      .tx("test.answer-fault", (tx) =>
        tx.all(
          armed
            ? sql`CREATE TRIGGER fail_answer_write BEFORE INSERT ON kv WHEN NEW.ns = 'history_answer'
                BEGIN SELECT RAISE(ABORT, 'injected answer write failure'); END`
            : sql`DROP TRIGGER fail_answer_write`,
        ),
      )
      .pipe(Effect.orDie);
  });

effectTest(
  "R2-e a storage fault while a question is asked again never resurrects its older answer",
  () =>
    Effect.gen(function* () {
      const history = yield* CheckpointHistory;
      yield* keepAnswer("q1", 1);
      const p1 = yield* history.record(DOC, { kind: "captured" });

      // The store refuses answer writes while q1 is asked again and the re-ask leaves staging.
      yield* answerWrites(true);
      yield* keepAnswer("q1", 2);
      for (let i = 3; i < 600; i++) yield* keepAnswer(`q${i}`, i);
      // A seal of another document is a FIFO barrier: every keep above has been taken by then.
      yield* history.record(OTHER, { kind: "captured" });
      // Still faulted, the seal is refused whole: no point shows anything, stale or not.
      const refused = yield* Effect.flip(history.record(DOC, { kind: "captured" }));
      expect(refused.problem).toBe("history.unavailable");
      expect(yield* history.list(DOC)).toHaveLength(1);

      yield* answerWrites(false);
      const p2 = yield* history.record(DOC, { kind: "captured" });
      expect(yield* shown(p2.id, "q1")).toBeNull();
      expect(yield* shown(p1.id, "q1")).toBe(1);
      expect(yield* shown(p2.id, "q599")).toBe(599);
    }).pipe(Effect.provide(layer(10_000))),
);

effectTest("R2-f a re-ask the full keep queue drops never resurrects its older answer", () =>
  Effect.gen(function* () {
    const history = yield* CheckpointHistory;
    yield* keepAnswer("q1", 1);
    const p1 = yield* history.record(DOC, { kind: "captured" });
    // Small asks with no yield between them fill the keep queue; the re-ask of q1 comes last.
    const small = (argsKey: string, i: number) =>
      history.keep(
        DOC,
        { read: READ, argsKey, answer: { ...answer(i), value: i }, inputs: NO_INPUTS },
        [],
      );
    yield* Effect.forEach(
      Array.from({ length: MAX_KEEP_QUEUE }, (_, i) => i + 3),
      (i) => small(`q${i}`, i),
      { discard: true },
    );
    yield* small("q1", 2);
    const p2 = yield* history.record(DOC, { kind: "captured" });
    expect(yield* shown(p2.id, "q1")).toBeNull();
    expect(yield* shown(p1.id, "q1")).toBe(1);
  }).pipe(Effect.provide(layer(10_000))),
);
