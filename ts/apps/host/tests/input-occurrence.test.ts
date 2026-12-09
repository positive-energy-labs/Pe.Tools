import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { openCacheDbSync } from "@pe/host-internal/sqlite";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
/**
 * Input occurrences (OCCURRENCE-CONTEXT-FREEZE): each start reserves its occurrence before any
 * await, capture binds it to the actual durable taking, and replay selects by read set + input +
 * scope + start. Completion order, equal values and first/latest never supply identity.
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Context, Deferred, Effect, Fiber, Layer, Result, Schema } from "effect";
import { expect } from "vite-plus/test";
import { effectTest } from "./effect-test.ts";
import { CurrentInputConsumption, type ReadSetId } from "@pe/host-internal/input-occurrence";
import { HostInputReadSets, type InputReadSetLimits } from "../src/input-occurrence.ts";
import { type ConsumerRecipe } from "@pe/host-internal/input-recording";
import {
  captureInput,
  replayInput,
  type HostInputLane,
  type InputReadSetRecord,
  type Taking,
} from "@pe/host-internal/input-recording";
import {
  nativeCatalogIdentity,
  openRecordingReader,
  openRecordingWriter,
} from "../src/native-recording.ts";

const identity = { build: "build-1", catalog: nativeCatalogIdentity() };
const bounds = { maxBytes: 1_000_000, maxTakings: 100 };
const FIRM = { kind: "files", file: "firm" } as const;
const recipe: ConsumerRecipe = {
  key: "fans.calc-detail",
  input: { fan: "F-1", mode: "sheet" },
  scope: '["bridge-1","A"]',
};
const codec = Schema.Unknown;
effectTest("recording export metadata comes from the registered product contract", () =>
  Effect.gen(function* () {
    const dir = yield* bundle;
    const writer = yield* openRecordingWriter(stateFixture(dir), identity, bounds);
    const owner = yield* readSets({ kind: "live", captureStore: writer });
    const context = yield* owner.open(recipe, null);
    const contract = { key: "registered.calc" };
    yield* context.exportBasis(contract, "basis");
    yield* context.seal;
    yield* context.close;
    const reader = yield* openRecordingReader(dir, identity, bounds);
    expect((yield* reader.readSets.get(context.id)).exports).toEqual([
      { kind: contract.key, basis: "basis" },
    ]);
    const replay = yield* readSets({ kind: "recording", recordingStore: reader, at: null });
    const historical = yield* replay.open(recipe, context.id);
    yield* historical.exportBasis(contract, "basis");
    expect(yield* problem(historical.exportBasis({ key: "another.calc" }, "basis"))).toBe(
      "recording.mismatch",
    );
  }),
);

effectTest("explicit recording replay refuses retired read sets and preserves their bytes", () =>
  Effect.gen(function* () {
    const dir = yield* bundle;
    const writer = yield* openRecordingWriter(stateFixture(dir), identity, bounds);
    const id = randomUUID();
    yield* writer.readSets.keep(record({ id, recipe }));
    const bytes = JSON.stringify({
      ...record({ id, recipe }),
      version: 1,
      exports: [{ kind: "ducts.sheet", basis: "sheet/4" }],
    });
    const db = openCacheDbSync(join(dir, "cache.db"));
    try {
      db.raw
        .prepare(`UPDATE reading SET metadata_json = ? WHERE id = ?`)
        .run(bytes, `recording:read-set:${id}`);
    } finally {
      db.close();
    }
    const reader = yield* openRecordingReader(dir, identity, bounds);
    const refusal = yield* Effect.flip(reader.readSets.get(id));
    expect(refusal.message).toContain("retired");
    const verifyDb = openCacheDbSync(join(dir, "cache.db"));
    try {
      const row = verifyDb.raw
        .prepare(`SELECT metadata_json FROM reading WHERE id = ?`)
        .get(`recording:read-set:${id}`) as { readonly metadata_json: string };
      expect(row.metadata_json).toBe(bytes);
    } finally {
      verifyDb.close();
    }
  }),
);
const bundle = Effect.promise(() => mkdtemp(join(tmpdir(), "pe-occurrence-")));
const readSets = (lane: HostInputLane, limits?: InputReadSetLimits) =>
  Effect.map(Layer.build(HostInputReadSets.layer(lane, limits)), (context) =>
    Context.get(context, HostInputReadSets),
  );
const problem = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.flip(effect).pipe(Effect.map((error) => (error as { problem?: string }).problem));

effectTest(
  "reverse completion keeps start-assigned occurrences; replay serves each its own taking",
  () =>
    Effect.gen(function* () {
      const dir = yield* bundle;
      const writer = yield* openRecordingWriter(stateFixture(dir), identity, bounds);
      const live = yield* readSets({ kind: "live", captureStore: writer });
      const consumption = yield* live.open(recipe, null);
      const first = yield* Deferred.make<string>();
      const second = yield* Deferred.make<string>();
      const read = (gate: Deferred.Deferred<string>) =>
        captureInput(writer, FIRM, "{}", codec, Deferred.await(gate)).pipe(
          Effect.provideService(CurrentInputConsumption, consumption),
        );
      const a = yield* Effect.forkChild(read(first));
      const b = yield* Effect.forkChild(read(second));
      yield* Effect.yieldNow;
      // The second start completes and appends first.
      yield* Deferred.succeed(second, "firm-second");
      expect(yield* Fiber.join(b)).toBe("firm-second");
      yield* Deferred.succeed(first, "firm-first");
      expect(yield* Fiber.join(a)).toBe("firm-first");
      yield* consumption.seal;
      yield* consumption.close;

      const reader = yield* openRecordingReader(dir, identity, bounds);
      const historical = yield* readSets({ kind: "recording", recordingStore: reader, at: null });
      const replayed = yield* historical.open(
        { ...recipe, input: { mode: "sheet", fan: "F-1" } },
        null,
      );
      expect(replayed.id).toBe(consumption.id);
      const again = (effect: Effect.Effect<unknown, unknown>) =>
        effect.pipe(Effect.provideService(CurrentInputConsumption, replayed));
      expect(yield* again(replayInput(reader, FIRM, "{}", codec))).toBe("firm-first");
      expect(yield* again(replayInput(reader, FIRM, "{}", codec))).toBe("firm-second");
      // A third occurrence was never read by this consumer.
      expect(yield* problem(again(replayInput(reader, FIRM, "{}", codec)))).toBe("recording.miss");
    }),
);

effectTest(
  "identical inputs in two consumers never cross-bind; missing or incomplete context refuses",
  () =>
    Effect.gen(function* () {
      const dir = yield* bundle;
      const writer = yield* openRecordingWriter(stateFixture(dir), identity, bounds);
      const live = yield* readSets({ kind: "live", captureStore: writer });
      const human = yield* live.open(recipe, null);
      const pea = yield* live.open(recipe, null);
      yield* captureInput(writer, FIRM, "{}", codec, Effect.succeed("pea")).pipe(
        Effect.provideService(CurrentInputConsumption, pea),
      );
      yield* captureInput(writer, FIRM, "{}", codec, Effect.succeed("human")).pipe(
        Effect.provideService(CurrentInputConsumption, human),
      );
      yield* human.seal;
      yield* pea.seal;
      const unsealed = yield* live.open(recipe, null);
      const reader = yield* openRecordingReader(dir, identity, bounds);
      const historical = yield* readSets({ kind: "recording", recordingStore: reader, at: null });
      for (const [consumer, value] of [
        [human, "human"],
        [pea, "pea"],
      ] as const) {
        const replayed = yield* historical.open(recipe, consumer.id);
        expect(
          yield* replayInput(reader, FIRM, "{}", codec).pipe(
            Effect.provideService(CurrentInputConsumption, replayed),
          ),
        ).toBe(value);
      }
      expect(yield* problem(historical.open(recipe, null))).toBe("recording.ambiguous");
      expect(yield* problem(historical.open(recipe, unsealed.id))).toBe("recording.context");
      expect(yield* problem(historical.open({ ...recipe, key: "ducts.roster" }, human.id))).toBe(
        "recording.mismatch",
      );
    }),
);

effectTest("live context loss truncates capture and keeps the live answer unchanged", () =>
  Effect.gen(function* () {
    const dir = yield* bundle;
    const writer = yield* openRecordingWriter(stateFixture(dir), identity, bounds);
    const live = yield* readSets(
      { kind: "live", captureStore: writer },
      {
        openRoots: 4,
        childrenPerRoot: 4,
        startsPerRoot: 1,
        metadataBytesPerRoot: 65_536,
        dependencyDepth: 4,
      },
    );
    const consumption = yield* live.open(recipe, null);
    const read = (value: string) =>
      captureInput(writer, FIRM, "{}", codec, Effect.succeed(value)).pipe(
        Effect.provideService(CurrentInputConsumption, consumption),
      );
    expect(yield* read("one")).toBe("one");
    expect(yield* read("two")).toBe("two");
    expect(writer.capture.truncated()).toEqual({
      at: 2,
      stoppedAt: expect.any(Number),
      site: "occurrence",
      op: "files.firm",
      reason: "unsupported",
    });
    yield* consumption.seal;
    // A truncated capture never publishes a complete read set.
    const reader = yield* openRecordingReader(dir, identity, bounds);
    expect(yield* problem(reader.readSets.get(consumption.id))).toBe("recording.context");
  }),
);

effectTest("an explicit stop replaces a rejected truncation marker and survives reopen", () =>
  Effect.gen(function* () {
    const dir = yield* bundle;
    const store = stateFixture(dir);
    yield* openRecordingWriter(store, identity, bounds);
    const db = openCacheDbSync(join(dir, "cache.db"));
    try {
      db.raw
        .prepare(
          `INSERT INTO reading (id, kind, scope_key, state, captured_at, completed_at, metadata_json)
           VALUES ('recording:truncation', 'recording-truncation', 'bundle', 'ready', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '{}')`,
        )
        .run();
    } finally {
      db.close();
    }
    const writer = yield* openRecordingWriter(store, identity, bounds);
    const second = yield* openRecordingWriter(store, identity, bounds);
    expect(writer.capture.truncated()).toBeNull();
    yield* writer.capture.stop(1, "unsupported", { site: "occurrence", op: "files.firm" });
    const marker = writer.capture.truncated();
    expect(marker).toMatchObject({ at: 1, reason: "unsupported", op: "files.firm" });
    yield* second.capture.stop(2, "unsupported", { site: "occurrence", op: "files.firm" });
    expect(second.capture.truncated()).toEqual(marker);
    const reopened = yield* openRecordingWriter(store, identity, bounds);
    expect(reopened.capture.begin()).toBeNull();
    expect((yield* openRecordingReader(dir, identity, bounds)).truncation).toEqual(marker);
  }),
);

const child = (key: string): ConsumerRecipe => ({ key, input: {}, scope: "{}" });
const ok = <A>(result: Result.Result<A, unknown>) => {
  if (Result.isFailure(result)) throw result.failure;
  return result.success;
};
const failed = (result: Result.Result<unknown, unknown>) =>
  Result.isFailure(result) ? (result.failure as { problem?: string }).problem : "ok";

effectTest("closing a sealed root releases its slot exactly once", () =>
  Effect.gen(function* () {
    const live = yield* readSets({ kind: "live" }, { ...limits, openRoots: 1 });
    const root = yield* live.open(recipe, null);
    yield* root.seal;
    yield* root.close;
    yield* root.close;
    const next = yield* live.open(recipe, null);
    expect(failed(next.start(FIRM, "{}"))).toBe("ok");
    // Past the cap a live open still answers (K4), detached: its starts refuse `full`.
    expect(failed((yield* live.open(recipe, null)).start(FIRM, "{}"))).toBe("recording.full");
    yield* next.close;
    // The one slot came back exactly once: a counted context again, then the cap again.
    const reopened = yield* live.open(recipe, null);
    expect(failed(reopened.start(FIRM, "{}"))).toBe("ok");
    expect(failed((yield* live.open(recipe, null)).start(FIRM, "{}"))).toBe("recording.full");
    yield* reopened.close;
  }),
);

effectTest("closing a child closes only that child; closing the root closes the tree", () =>
  Effect.gen(function* () {
    const writer = yield* openRecordingWriter(stateFixture(yield* bundle), identity, bounds);
    const live = yield* readSets({ kind: "live", captureStore: writer });
    const root = yield* live.open(recipe, null);
    const a = ok(root.child(child("ducts.retained")));
    const b = ok(root.child(child("ducts.retained")));
    yield* a.close;
    expect(failed(a.start(FIRM, "{}"))).toBe("recording.context");
    expect(failed(b.start(FIRM, "{}"))).toBe("ok");
    expect(failed(root.start(FIRM, "{}"))).toBe("ok");
    yield* root.close;
    expect(failed(b.start(FIRM, "{}"))).toBe("recording.context");
    expect(failed(root.child(child("ducts.retained")))).toBe("recording.context");
  }),
);

effectTest("no mutation after seal or close, and a dependency never rebinds", () =>
  Effect.gen(function* () {
    const writer = yield* openRecordingWriter(stateFixture(yield* bundle), identity, bounds);
    const live = yield* readSets({ kind: "live", captureStore: writer });
    const root = yield* live.open(recipe, null);
    const attempt = ok(root.start(FIRM, "{}"));
    const first = randomUUID() as ReadSetId;
    yield* root.linkReadSet("overview", first);
    expect(yield* problem(root.linkReadSet("overview", randomUUID() as ReadSetId))).toBe(
      "recording.ambiguous",
    );
    yield* root.linkReadSet("overview", first);
    yield* root.seal;
    const late = { id: "late", input: FIRM, scope: "{}" } as unknown as Taking;
    expect(yield* problem(attempt.observed(late))).toBe("recording.context");
    expect(yield* problem(root.linkTaking("native", "t1"))).toBe("recording.context");
    expect(yield* problem(root.linkReadSet("other", first))).toBe("recording.context");
    expect(yield* problem(root.exportBasis({ key: "test.calc" }, "basis"))).toBe(
      "recording.context",
    );
    expect(failed(root.start(FIRM, "{}"))).toBe("recording.context");
    const closed = yield* live.open(recipe, null);
    yield* closed.close;
    expect(yield* problem(closed.linkTaking("native", "t1"))).toBe("recording.context");
  }),
);

const record = (
  fields: Partial<InputReadSetRecord> & { id: string; recipe: ConsumerRecipe },
): InputReadSetRecord => ({
  version: 2,
  identity,
  state: "complete",
  inputs: [],
  children: [],
  takingLinks: {},
  dependencies: {},
  exports: [],
  ...fields,
});

effectTest("committed read sets survive reopen across reader and writer handles", () =>
  Effect.gen(function* () {
    const dir = yield* bundle;
    const writer = yield* openRecordingWriter(stateFixture(dir), identity, bounds);
    const committed = record({ id: randomUUID(), recipe });
    yield* writer.readSets.keep(committed);
    const reader = yield* openRecordingReader(dir, identity, bounds);
    expect(reader.readSets.ids()).toEqual([committed.id]);
    const reopened = yield* openRecordingWriter(stateFixture(dir), identity, bounds);
    expect(reopened.readSets.ids()).toEqual([committed.id]);
  }),
);

effectTest(
  "unbound admission counts incomplete matches, validates every record and writes nothing",
  () =>
    Effect.gen(function* () {
      const dir = yield* bundle;
      const writer = yield* openRecordingWriter(stateFixture(dir), identity, bounds);
      const complete = record({ id: randomUUID(), recipe });
      const partial = record({ id: randomUUID(), recipe, state: "incomplete" });
      expect(writer.readSets.ids()).toEqual([]);
      yield* writer.readSets.keep(partial);
      expect(writer.readSets.ids()).toEqual([partial.id]);
      const historical = yield* readSets({ kind: "recording", recordingStore: writer, at: null });
      expect(yield* problem(historical.open(recipe, null))).toBe("recording.context");
      for (const different of [
        { ...recipe, key: "ducts.roster" },
        { ...recipe, input: { fan: "F-2" } },
        { ...recipe, scope: "another-document" },
      ])
        expect(yield* problem(historical.open(different, null))).toBe("recording.miss");
      yield* writer.readSets.keep(complete);
      yield* writer.readSets.keep(complete);
      expect(
        yield* problem(
          writer.readSets.keep({ ...complete, identity: { ...identity, build: "foreign" } }),
        ),
      ).toBe("recording.mismatch");
      expect(writer.readSets.ids().slice().sort()).toEqual([partial.id, complete.id].sort());
      const admission = historical.open(recipe, null);
      yield* writer.readSets.keep({ ...partial, recipe: child("unrelated") });
      expect((yield* admission).id).toBe(complete.id);
      yield* writer.readSets.keep(partial);
      expect(yield* problem(admission)).toBe("recording.ambiguous");
      const reader = yield* openRecordingReader(dir, identity, bounds);
      expect(reader.readSets.ids().slice().sort()).toEqual([partial.id, complete.id].sort());
      const reopened = yield* readSets({ kind: "recording", recordingStore: reader, at: null });
      expect(yield* problem(reopened.open(recipe, null))).toBe("recording.ambiguous");
      expect((yield* reopened.open(recipe, complete.id as ReadSetId)).id).toBe(complete.id);
      // Even an unrelated consumer must pass get's existing validator before it can be excluded.
      const db = openCacheDbSync(join(dir, "cache.db"));
      try {
        db.raw
          .prepare(`UPDATE reading SET metadata_json = '{}' WHERE id = ?`)
          .run(`recording:read-set:${partial.id}`);
      } finally {
        db.close();
      }
      expect(yield* problem(reopened.open({ ...recipe, key: "missing" }, null))).toBe(
        "recording.tamper",
      );
      const db2 = openCacheDbSync(join(dir, "cache.db"));
      try {
        db2.raw
          .prepare(
            `INSERT INTO reading (id, kind, scope_key, state, captured_at, completed_at, metadata_json)
             VALUES ('recording:read-set:foreign', 'recording-read-set', 'foreign', 'ready', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '{}')`,
          )
          .run();
      } finally {
        db2.close();
      }
      expect(yield* problem(openRecordingReader(dir, identity, bounds))).toBe("recording.tamper");
    }),
);

effectTest(
  "replay refuses duplicate exact child occurrences and bounds the whole loaded graph",
  () =>
    Effect.gen(function* () {
      const dir = yield* bundle;
      const writer = yield* openRecordingWriter(stateFixture(dir), identity, bounds);
      const leaf = record({ id: randomUUID(), recipe: child("ducts.retained") });
      const other = record({ id: randomUUID(), recipe: child("ducts.retained") });
      yield* writer.readSets.keep(leaf);
      yield* writer.readSets.keep(other);
      const duplicate = record({
        id: randomUUID(),
        recipe,
        children: [
          { recipe: child("ducts.retained"), start: 0, readSetId: leaf.id },
          { recipe: child("ducts.retained"), start: 0, readSetId: other.id },
        ],
      });
      const wide = record({
        id: randomUUID(),
        recipe,
        children: [{ recipe: child("ducts.retained"), start: 0, readSetId: leaf.id }],
        dependencies: { overview: other.id },
      });
      yield* writer.readSets.keep(duplicate);
      yield* writer.readSets.keep(wide);
      const reader = yield* openRecordingReader(dir, identity, bounds);
      const lane = { kind: "recording", recordingStore: reader, at: null } as const;
      const historical = yield* readSets(lane);
      expect(yield* problem(historical.open(recipe, duplicate.id as ReadSetId))).toBe(
        "recording.ambiguous",
      );
      yield* historical.open(recipe, wide.id as ReadSetId);
      // A child and a dependency are two loaded nodes beyond the root: one allowed node refuses.
      const narrow = yield* readSets(lane, { ...limits, childrenPerRoot: 1 });
      expect(yield* problem(narrow.open(recipe, wide.id as ReadSetId))).toBe("recording.full");
      const small = yield* readSets(lane, { ...limits, metadataBytesPerRoot: 400 });
      expect(yield* problem(small.open(recipe, wide.id as ReadSetId))).toBe("recording.full");
    }),
);
const limits: InputReadSetLimits = {
  openRoots: 4,
  childrenPerRoot: 8,
  startsPerRoot: 8,
  metadataBytesPerRoot: 65_536,
  dependencyDepth: 4,
};

effectTest(
  "a live root or child over its capture budget truncates capture and the live read still answers",
  () =>
    Effect.gen(function* () {
      const dir = yield* bundle;
      const writer = yield* openRecordingWriter(stateFixture(dir), identity, bounds);
      const capped = { ...limits, openRoots: 1, childrenPerRoot: 1 };
      const live = yield* readSets({ kind: "live", captureStore: writer }, capped);
      const first = yield* live.open(recipe, null); // stays open
      const second = yield* live.open(recipe, null);
      expect(writer.capture.truncated()).toMatchObject({ reason: "full" });
      const read = (consumption: typeof first, value: string) =>
        captureInput(writer, FIRM, "{}", codec, Effect.succeed(value)).pipe(
          Effect.provideService(CurrentInputConsumption, consumption),
        );
      expect(yield* read(second, "second")).toBe("second");
      ok(first.child(child("ducts.retained")));
      const over = ok(first.child(child("ducts.retained")));
      expect(yield* read(over, "child")).toBe("child");
      yield* second.seal;
      yield* first.seal;
      // A truncated capture publishes no read set at all, complete or otherwise.
      const reader = yield* openRecordingReader(dir, identity, bounds);
      expect(yield* problem(reader.readSets.get(second.id))).toBe("recording.context");
      expect(yield* problem(reader.readSets.get(first.id))).toBe("recording.context");
      // A closed context stays fenced; capture-off live never fails on the budget.
      yield* first.close;
      expect(failed(first.child(child("ducts.retained")))).toBe("recording.context");
      const off = yield* readSets({ kind: "live" }, capped);
      yield* off.open(recipe, null);
      const again = yield* off.open(recipe, null);
      ok(again.child(child("ducts.retained")));
      expect(failed(again.child(child("ducts.retained")))).toBe("ok");
    }),
);

effectTest("two writers share the one-row quota atomically via cache.db", () =>
  Effect.gen(function* () {
    const dir = yield* bundle;
    const storage = stateFixture(dir);
    const quota = { maxBytes: 4096, maxTakings: 1 };
    const first = yield* openRecordingWriter(storage, identity, quota);
    const second = yield* openRecordingWriter(storage, identity, quota);
    const input = { input: FIRM, scope: recipe.scope, outputVersion: "fixture/1" };
    const save = (writer: typeof first) =>
      Effect.result(writer.append(input, { kind: "observed", value: { fixture: true } }));
    const results = yield* Effect.all([save(first), save(second)], { concurrency: 2 });
    expect(results.filter((result) => result._tag === "Success")).toHaveLength(1);
    expect(results.find((result) => result._tag === "Failure")).toMatchObject({
      failure: { problem: "recording.full" },
    });
    const reopened = yield* openRecordingWriter(storage, identity, quota);
    expect(reopened.takingCursor()).toBe(1);
  }),
);
