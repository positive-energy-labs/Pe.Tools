import { bindWork, documentKeySchema, workKey } from "@pe/host-contracts/agent";
import { CacheDb, HeavyReadCache, hostCoreLayer, RevitFleet } from "@pe/host-core";
import { cacheReading, HEAVY_READ_KINDS } from "@pe/host-core/cache";
import { Context, Effect, Layer, Stream } from "effect";
import { expect } from "vite-plus/test";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { fence, session, SESSION } from "../../../packages/host-core/tests/journal-harness.ts";
import { assertFresh, HostDocumentMarks } from "../src/document-marks.ts";
import { makeFamiliesHeavyStore } from "../src/heavy-read-stores.ts";
import { effectTest } from "./effect-test.ts";

const document = documentKeySchema.parse("doc:journal-boundary");

effectTest("a change and a host restart reject the previous epoch without advancing time", () =>
  Effect.gen(function* () {
    const start = Effect.gen(function* () {
      const memory = createInMemoryTestLayer();
      const core = hostCoreLayer().pipe(Layer.provide(memory.layer));
      const ctx = yield* Layer.build(HostDocumentMarks.layer.pipe(Layer.provideMerge(core)));
      const marks = Context.get(ctx, HostDocumentMarks);
      const fleet = Context.get(ctx, RevitFleet);
      yield* memory.controls.revit.addSession(session(SESSION));
      yield* fleet.events.pipe(
        Stream.filter((e) => e.type === "roster" && e.roster.sessions.length === 1),
        Stream.runHead,
      );
      const observe = (seq: number) =>
        Effect.gen(function* () {
          yield* memory.controls.revit.pushEvent(
            SESSION,
            JSON.stringify({
              incarnationId: fence.incarnationId,
              seq,
              event: seq === 0 ? "snapshot" : "DocumentChanged",
              documents: [
                {
                  openId: fence.openId,
                  key: document,
                  fence,
                  title: "Model",
                  isActive: true,
                  changeRevision: seq,
                },
              ],
            }),
          );
          yield* fleet.events.pipe(
            Stream.filter(
              (e) => e.type === "roster" && e.roster.documents[0]?.changeRevision === seq,
            ),
            Stream.runHead,
          );
          return fleet.documentEpoch(document);
        });
      return { marks, observe };
    });
    const first = yield* start;
    const initial = yield* first.observe(0);
    assertFresh(first.marks, document, initial);
    const current = yield* first.observe(1);
    expect(() => assertFresh(first.marks, document, initial)).toThrow(/no longer verified/);
    assertFresh(first.marks, document, current);
    const restarted = yield* start;
    const reopened = yield* restarted.observe(0);
    expect(() => assertFresh(restarted.marks, document, initial)).toThrow(/no longer verified/);
    assertFresh(restarted.marks, document, reopened);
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
