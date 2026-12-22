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
const READ = "timeline.read";
const OTHER = documentKeySchema.parse("project:answer-timeline-other");
const MAX_BYTES = 4 * 1024 * 1024;

const layer = (maxPointsPerDocument: number) =>
  checkpointHistoryLayerWith({ maxBytes: MAX_BYTES, maxPointsPerDocument }).pipe(
    Layer.provide(spaceObservationsLayer),
    Layer.provide(Layer.mergeAll(workRoutesLayer, FactClock.layer())),
    Layer.provideMerge(createInMemoryTestLayer().layer),
  );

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
    yield* Effect.yieldNow;
  });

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
    const p4 = yield* point();
    expect(Option.isNone(yield* history.at(p1.id))).toBe(true);
    expect([
      yield* shown(p2.id, "q1"),
      yield* shown(p3.id, "q1"),
      yield* shown(p4.id, "q1"),
    ]).toEqual([1, 1, 1]);

    yield* keepAnswer("q1", 2);
    const p5 = yield* point();
    expect([
      yield* shown(p3.id, "q1"),
      yield* shown(p4.id, "q1"),
      yield* shown(p5.id, "q1"),
    ]).toEqual([1, 1, 2]);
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
    yield* keepAnswer("q1", 2);
    for (let i = 3; i < 600; i++) yield* keepAnswer(`q${i}`, i);
    const p2 = yield* history.record(DOC, { kind: "captured" });
    expect(yield* shown(p2.id, "q1")).toBeNull();
    expect(yield* shown(p1.id, "q1")).toBe(1);
    expect(yield* shown(p2.id, "q599")).toBe(599);
  }).pipe(Effect.provide(layer(10_000))),
);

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

      yield* answerWrites(true);
      yield* keepAnswer("q1", 2);
      for (let i = 3; i < 600; i++) yield* keepAnswer(`q${i}`, i);
      yield* history.record(OTHER, { kind: "captured" });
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
