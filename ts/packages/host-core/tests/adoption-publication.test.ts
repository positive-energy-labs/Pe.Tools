import { bindWork, documentKeySchema } from "@pe/host-contracts/agent";
import { Effect, Layer } from "effect";
import { expect } from "vite-plus/test";
import { CheckpointHistory, hostCoreLayer, WorkRead, WorkWrite, writer } from "../src/index.ts";
import { DesignAlternatives } from "../src/history/index.ts";
import { FeedDepsNoopLayer } from "../src/reads/index.ts";
import { effectTest } from "./effect-test.ts";
import { createInMemoryTestLayer } from "./in-memory-layer.ts";

effectTest("Work checks the revision and document again at adoption publication", () =>
  Effect.gen(function* () {
    const document = documentKeySchema.parse("project:chosen");
    const key = bindWork("fans", document);
    const other = bindWork("fans", documentKeySchema.parse("project:other"));
    const user = yield* writer({
      requestId: crypto.randomUUID(),
      caller: { kind: "human", via: "local" },
      readOnly: false,
    });
    const alternatives = yield* DesignAlternatives;
    const read = yield* WorkRead;
    const write = yield* WorkWrite;
    const point = yield* (yield* CheckpointHistory).record(document, { kind: "captured" });
    const { alternativeId } = yield* alternatives.fork(
      {
        document,
        point: point.id,
        name: "Winner",
        readings: [],
        pins: [],
      },
      user,
    );
    const doc = { fans: { F1: { cfm: 400 } } };
    const chosen = yield* alternatives.revise(
      alternativeId,
      {
        expectedRevision: 0,
        work: [{ key, doc }],
      },
      user,
    );
    // Enter at the journal, past Alternatives.adopt's preflight. Advance the source
    // between choosing the batch and publishing it to the real SQLite Work owner.
    const publish = (revision: number, keys: (typeof key)[]) =>
      write.putAll(
        keys.map((key) => ({ key, update: { doc, expectedRevision: 0 } })),
        user,
        { alternative: { alternativeId, revision }, skipped: [] },
      );
    const pending = publish(chosen.revision, [key]);
    const latest = yield* alternatives.revise(
      alternativeId,
      {
        expectedRevision: chosen.revision,
        work: [{ key, doc: { fans: { F1: { cfm: 500 } } } }],
      },
      user,
    );
    expect((yield* Effect.flip(pending)).problem).toBe("alternative.stale");
    expect((yield* Effect.flip(publish(latest.revision, [key, other]))).problem).toBe(
      "alternative.wrong-document",
    );
    for (const target of [key, other]) expect((yield* read.get(target)).revision).toBe(0);
    expect((yield* alternatives.get(alternativeId)).adoptions).toEqual([]);
    const adopted = yield* alternatives.adopt(
      alternativeId,
      { expectedRevision: latest.revision, resolutions: [] },
      user,
    );
    expect(adopted).toMatchObject({ kind: "adopted", published: [{ key, revision: 1 }] });
    expect((yield* read.get(key)).doc).toEqual({ fans: { F1: { cfm: 500 } } });
  }).pipe(
    Effect.provide(
      Layer.merge(hostCoreLayer(), FeedDepsNoopLayer).pipe(
        Layer.provide(createInMemoryTestLayer().layer),
      ),
    ),
  ),
);
