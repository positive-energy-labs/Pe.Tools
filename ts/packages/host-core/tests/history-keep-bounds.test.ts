/**
 * r-host-keep-unbounded: kept answers can never drive History to `storage-full`. Real `:memory:`
 * SQLite, the real `CheckpointHistory`. A point stores only the answers kept since the previous one
 * (its view inherits the rest), and one document's unsealed keeps are byte-bounded.
 */
import { and, eq } from "drizzle-orm";
import { Effect, Layer, Option } from "effect";
import { expect } from "vite-plus/test";
import { documentKeySchema } from "@pe/host-contracts/agent";
import { checkpointHistoryLayerWith, historyKv } from "../src/history/index.ts";
import { FactClock } from "../src/reads/index.ts";
import { workRoutesLayer } from "../src/journal/index.ts";
import { AuthorityDb } from "../src/ports.ts";
import { NO_INPUTS } from "../src/selection/schema.ts";
import { CheckpointHistory } from "../src/services.ts";
import { spaceObservationsLayer } from "../src/space/index.ts";
import { effectTest } from "./effect-test.ts";
import { createInMemoryTestLayer } from "./in-memory-layer.ts";

const DOC = documentKeySchema.parse("project:keep-bounds");
/**
 * A read with no Space model state: these pin History's timeline itself. A `space.query` answer is
 * also kept only with the model state its evidence was read at (host `scene-seam-s4` tests).
 */
const READ = "timeline.read";
const MAX_BYTES = 4 * 1024 * 1024;

const layer = checkpointHistoryLayerWith({
  maxBytes: MAX_BYTES,
  maxPointsPerDocument: 10_000,
}).pipe(
  Layer.provide(spaceObservationsLayer),
  Layer.provide(Layer.mergeAll(workRoutesLayer, FactClock.layer())),
  Layer.provideMerge(createInMemoryTestLayer().layer),
);

/** About the size of a real 12-vertex clearance answer (~3.2 KB). */
const answer = (i: number, evaluation = `e-${i}`) => ({
  value: {
    kind: "clearance",
    status: "answered",
    answer: { segments: Array.from({ length: 11 }, (_, k) => ({ k, pad: "s".repeat(260) })), i },
  },
  seq: 0,
  deps: [],
  ranOn: { kind: "live" as const, capturing: false },
  evaluation,
});

const ledger = Effect.gen(function* () {
  return yield* (yield* AuthorityDb).read((db) => ({
    bytes: Number(
      db
        .select({ value: historyKv.value })
        .from(historyKv)
        .where(and(eq(historyKv.ns, "history_meta"), eq(historyKv.key, "total_bytes")))
        .get()?.value ?? 0,
    ),
    pubs: db
      .select({ key: historyKv.key })
      .from(historyKv)
      .where(eq(historyKv.ns, "history_answer"))
      .all().length,
  }));
});

effectTest("300 distinct and 1,000 repeated asks, then 40 points: each answer is stored once", () =>
  Effect.gen(function* () {
    const history = yield* CheckpointHistory;
    // Keeps are off the read path (a full queue drops them); here asks arrive one at a time.
    const keep = (argsKey: string, i: number) =>
      history
        .keep(DOC, { read: READ, argsKey, answer: answer(i), inputs: NO_INPUTS }, [])
        .pipe(Effect.andThen(Effect.yieldNow));
    for (let i = 0; i < 300; i++) yield* keep(`q-${i}`, i);
    for (let i = 0; i < 1_000; i++) yield* keep("q-repeated", 1_000 + i);

    const first = yield* history.record(DOC, { kind: "captured" });
    const afterFirst = yield* ledger;
    expect(afterFirst.pubs).toBe(301);
    let last = first;
    for (let p = 2; p <= 40; p++) last = yield* history.record(DOC, { kind: "captured" });
    const afterForty = yield* ledger;
    // No new asks: no publication is stored again; each later point is its own metadata only.
    expect(afterForty.pubs).toBe(301);
    expect((afterForty.bytes - afterFirst.bytes) / 39).toBeLessThan(1_024);
    expect(Option.isNone(yield* history.stopped(DOC))).toBe(true);

    // The 40th point still answers every question: the newest keep, inherited from point 1.
    const view = Option.getOrThrow(yield* history.at(last.id));
    expect(view.gaps).toEqual([]);
    expect(view.publications).toHaveLength(301);
    const repeated = view.publications.find((pub) => pub.argsKey === "q-repeated");
    expect((repeated?.answer.value as { answer: { i: number } }).answer.i).toBe(1_999);

    // A newer answer to one question at a later point stands there; the earlier point keeps its own.
    yield* keep("q-0", 5_000);
    const later = yield* history.record(DOC, { kind: "captured" });
    const at = (id: string) =>
      Effect.map(history.at(id), (v) =>
        Option.getOrThrow(v).publications.find((pub) => pub.argsKey === "q-0"),
      );
    expect(((yield* at(later.id))?.answer.value as { answer: { i: number } }).answer.i).toBe(5_000);
    expect(((yield* at(first.id))?.answer.value as { answer: { i: number } }).answer.i).toBe(0);
    expect((yield* ledger).pubs).toBe(302);
  }).pipe(Effect.provide(layer)),
);

effectTest("a run of distinct asks larger than the cap never stops History", () =>
  Effect.gen(function* () {
    const history = yield* CheckpointHistory;
    // ~6.4 MB of distinct answers against a 4 MiB cap, sealed in two rounds.
    for (const round of [0, 1]) {
      for (let i = 0; i < 1_000; i++) {
        yield* history.keep(
          DOC,
          {
            read: READ,
            argsKey: `r${round}-${i}`,
            answer: answer(round * 1_000 + i),
            inputs: NO_INPUTS,
          },
          [],
        );
        yield* Effect.yieldNow;
      }
      yield* history.record(DOC, { kind: "captured" });
    }
    const { bytes } = yield* ledger;
    expect(bytes).toBeLessThanOrEqual(MAX_BYTES);
    expect(Option.isNone(yield* history.stopped(DOC))).toBe(true);
    // The newest asks of each round stand; the oldest beyond the per-document budget were let go.
    const points = yield* history.list(DOC);
    const view = Option.getOrThrow(yield* history.at(points[0]!.id));
    const keys = new Set(view.publications.map((pub) => pub.argsKey));
    expect(keys.has("r1-999")).toBe(true);
    expect(keys.has("r0-0")).toBe(false);
  }).pipe(Effect.provide(layer)),
);
