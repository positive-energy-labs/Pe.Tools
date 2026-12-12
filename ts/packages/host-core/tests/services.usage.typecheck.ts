// Compile-only consumer probe: one line per cross-slice use the five writers will make.
import { Effect, Layer, Option } from "effect";
import type { DocumentKey } from "@pe/host-contracts/agent";
import { RequestIdentity, type Sha256 } from "../src/ports.ts";
import {
  ActionJournal,
  CheckpointHistory,
  HeavyReadCache,
  HomeRead,
  HomesService,
  ReadDoor,
  RevitFleet,
  RevitRead,
  RunRegistry,
  WorkRead,
  WorkWrite,
  type CacheCodec,
  type ReadDefinition,
  type ReadR,
  Refused,
} from "../src/services.ts";

declare const doc: DocumentKey;
declare const digest: Sha256;
const json: CacheCodec<{ n: number }> = {
  encode: (value) => new TextEncoder().encode(JSON.stringify(value)),
  decode: (bytes) => JSON.parse(new TextDecoder().decode(bytes)) as { n: number },
};
// A product read: native + home + cache, all inside ReadR.
export const loadedFamilies: ReadDefinition<{ document: DocumentKey }, { n: number }> = {
  key: "families.loaded",
  run: ({ document }) =>
    Effect.gen(function* () {
      const revit = yield* RevitRead;
      const homes = yield* HomeRead;
      const cache = yield* HeavyReadCache;
      const docs = yield* revit.documents;
      const tiers = yield* homes.tiers("families", document);
      const hit = yield* cache.getOrCompute(
        { kind: "families.loaded", scope: document, digest },
        json,
        Effect.succeed({ n: docs.length + tiers.length }),
      );
      return hit.value;
    }),
};
export const writingRead: ReadDefinition<void, number> = {
  key: "bad",
  run: () =>
    // @ts-expect-error a read that reaches a write service does not compile
    Effect.gen(function* () {
      const j = yield* ActionJournal;
      yield* j.reconcile();
      return 1;
    }),
};
export const homeWritingRead: ReadDefinition<void, number> = {
  key: "bad2",
  run: () =>
    // @ts-expect-error nor one that reaches Homes writes
    Effect.gen(function* () {
      const h = yield* HomesService;
      yield* h.history({ tier: "user", homeId: "u", relPath: "" });
      return 1;
    }),
};
export const workWritingRead: ReadDefinition<void, number> = {
  key: "bad3",
  run: () =>
    // @ts-expect-error nor one that reaches Work writes
    Effect.gen(function* () {
      const w = yield* WorkWrite;
      yield* w.remove({} as never);
      return 1;
    }),
};
// The door: verify → run admission → admit → wait.
export const command = Effect.gen(function* () {
  const runs = yield* RunRegistry;
  const journal = yield* ActionJournal;
  const fleet = yield* RevitFleet;
  const door = yield* ReadDoor;
  const history = yield* CheckpointHistory;
  yield* runs.assertRunAdmission({ kind: "human", via: "local" });
  const roster = yield* fleet.roster;
  const answer = yield* door.value({ read: "families.loaded", args: { document: doc } });
  yield* history.keep(doc, { read: "families.loaded", argsKey: "{}", answer });
  const point = yield* history.record(doc, { kind: "captured" });
  const stored = yield* history.at(point.id);
  yield* journal.cancelRun({ thread: "t", turn: "u" });
  yield* fleet.cancel("req-1");
  return { sessions: roster.sessions.length, kept: Option.isSome(stored) };
});
const _r: Effect.Effect<
  unknown,
  Refused,
  RunRegistry | ActionJournal | RevitFleet | ReadDoor | CheckpointHistory | RequestIdentity
> = command;
export const work = Effect.gen(function* () {
  const w = yield* WorkRead;
  return yield* w.get({} as never);
});
export const workWrite = Effect.gen(function* () {
  const w = yield* WorkWrite;
  const seeded = yield* w.put({} as never, { doc: {}, expectedRevision: 0 });
  const patched = yield* w.put({} as never, {
    patches: [{ path: ["cells", "a"], value: 1 }],
    expectedRevision: seeded.revision,
    press: "press-1",
  });
  const undone = yield* w.undo({} as never, { expectedRevision: patched.revision });
  const retired = yield* w.retire({} as never, {
    consumedAt: undone.revision,
    paths: [["cells", "a"]],
    receiptId: "rcpt-1",
  });
  yield* w.remove({} as never, retired.revision);
  return retired;
});
const _w: Effect.Effect<unknown, Refused, WorkWrite | RequestIdentity> = workWrite;
export const requestIdentity = Layer.succeed(RequestIdentity, {
  requestId: "req-1",
  caller: { kind: "human", via: "local" },
});
export type _ReadRHasNoWrites =
  Extract<ReadR, ActionJournal | HomesService | RevitFleet | RunRegistry | WorkWrite> extends never
    ? true
    : false;
export const noWrites: _ReadRHasNoWrites = true;
void _r;
void _w;
