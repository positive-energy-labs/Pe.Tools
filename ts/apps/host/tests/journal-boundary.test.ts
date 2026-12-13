import { bindWork, documentKeySchema, workKey } from "@pe/host-contracts/agent";
import { CacheDb, HeavyReadCache, hostCoreLayer } from "@pe/host-core";
import { cacheReading, HEAVY_READ_KINDS } from "@pe/host-core/cache";
import { Context, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { HostDocumentMarks } from "../src/document-marks.ts";
import { makeFamiliesHeavyStore } from "../src/heavy-read-stores.ts";
import { probeDocumentMark } from "../src/work-write-boundary.ts";
import { effectTest } from "./effect-test.ts";

const document = documentKeySchema.parse("doc:journal-boundary");

effectTest("desktop mark probes reject both a seal and a read predating this host", () =>
  Effect.gen(function* () {
    const memory = createInMemoryTestLayer();
    const core = hostCoreLayer().pipe(Layer.provide(memory.layer));
    yield* TestClock.adjust("1 second");
    const marks = Context.get(
      yield* Layer.build(HostDocumentMarks.layer.pipe(Layer.provide(core))),
      HostDocumentMarks,
    );
    const since = marks.observedSince!;
    const check = (at: number) =>
      Effect.promise(async () => {
        const sealed = await probeDocumentMark(marks, {
          key: document,
          sealed: { observedSince: at, changedAt: null },
        });
        const timed = await probeDocumentMark(marks, {
          key: document,
          takenAt: new Date(at).toISOString(),
        });
        return [sealed(), timed()];
      });
    expect(yield* check(since - 1)).toEqual([false, false]);
    expect(yield* check(since)).toEqual([true, true]);
  }),
);

effectTest(
  "repeated families observations share a latest basis and keep distinct immutable captures",
  () =>
    Effect.gen(function* () {
      const memory = createInMemoryTestLayer();
      const ctx = yield* Layer.build(hostCoreLayer().pipe(Layer.provideMerge(memory.layer)));
      const work = bindWork("families", document);
      let observedAt = "2026-12-13T00:00:00Z";
      const store = makeFamiliesHeavyStore(Context.get(ctx, HeavyReadCache), () => observedAt);
      const save = () =>
        Effect.promise(() =>
          store.saveFamilies({
            work,
            document,
            filter: { categoryNames: [], familyNames: [], placementScope: "AllLoaded" },
            capturedAt: observedAt,
            result: { families: [], issues: [] },
          }),
        );
      const original = yield* save();
      observedAt = "2026-12-13T01:00:00Z";
      const recent = yield* save();
      expect(recent.id).not.toBe(original.id);
      expect(yield* Effect.promise(() => store.families(original.id))).toEqual(original);
      expect(yield* Effect.promise(() => store.latestFamilies(work))).toEqual(recent);
      const rows = yield* Context.get(ctx, CacheDb).read((db) =>
        db.select().from(cacheReading).all(),
      );
      const latest = rows.filter((row) => row.kind === `hrc:${HEAVY_READ_KINDS.loadedFamilies}`);
      expect(latest).toMatchObject([{ scopeKey: workKey(work) }]);
      expect(JSON.parse(latest[0]!.metadataJson)).toMatchObject({
        observedAt,
        documentRevision: null,
        completeness: "complete",
      });
    }),
);
