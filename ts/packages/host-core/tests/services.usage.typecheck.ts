// Compile-only consumer probe: one line per cross-slice use the five writers will make.
import { Effect, Layer, Option } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { defineRead } from "../src/reads/registry.ts";
import { z } from "zod";
import {
  documentKeySchema,
  type ActionAdmission,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import type { CatalogReadKey } from "@pe/host-contracts/agent/handle";
import {
  RequestIdentity,
  type RequestIdentityValue,
  type Sha256,
  type Writer,
} from "../src/ports.ts";
import { hostCoreLayer, type CorePorts, type CoreServices } from "../src/compose.ts";
import { makeInProcDoor } from "../src/door.ts";
import { identify, writer, writerFromContext } from "../src/identity.ts";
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
  type Command,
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
export const loadedFamilies = defineRead({
  input: z.object({ document: documentKeySchema }),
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
});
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
      yield* w.put({} as never, { doc: {}, expectedRevision: 0 }, {} as Writer);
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
  // @ts-expect-error `via` is required on `Attempt` (`null` for direct dispatch, command key for derived commands — D-012).
  yield* fleet.dispatch({
    requestId: "req-no-via",
    intentSha: digest,
    sessionId: "s1",
    key: "ducts.apply",
    body: {},
    target: null,
  });
  return { sessions: roster.sessions.length, kept: Option.isSome(stored) };
});
const _r: Effect.Effect<
  unknown,
  Refused,
  RunRegistry | ActionJournal | RevitFleet | ReadDoor | CheckpointHistory | RequestIdentity
> = command;
// D-015: `RevitRead.native` forwards a required `via`; Revit's `OpCallGate.Require` refuses an
// `Internal == true` Read without one, so the catalog's literal `internal: true` makes it a string.
export const nativeVia = Effect.gen(function* () {
  const revit = yield* RevitRead;
  const target = { kind: "document", key: doc } as const;
  // An internal Read names its owner: the catalog door's route provenance compiles.
  yield* revit.native("revit.read.commands.list", {
    request: {},
    target,
    via: "route:capabilities.find",
  });
  // A public Read may say `null` (a direct `/call`, a route or Pod read).
  yield* revit.native("rooms.roster", { request: {}, target, via: null });
  // A dynamic `/call` key may say `null` too: Revit refuses an internal key there by design.
  yield* revit.native("rooms.roster" as CatalogReadKey, {
    request: {} as never,
    target,
    via: null,
  });
  // @ts-expect-error `via: null` on an `Internal == true` Read does not compile (D-015).
  yield* revit.native("revit.read.commands.list", { request: {}, target, via: null });
  // @ts-expect-error nor does leaving `via` out on one.
  yield* revit.native("revit.read.commands.list", { request: {}, target });
  // @ts-expect-error `via` is required on every native read, public ones included.
  yield* revit.native("rooms.roster", { request: {}, target });
});
export const work = Effect.gen(function* () {
  const w = yield* WorkRead;
  return yield* w.get({} as never);
});
export const workWrite = Effect.gen(function* () {
  const by = yield* writerFromContext;
  const w = yield* WorkWrite;
  const seeded = yield* w.put({} as never, { doc: {}, expectedRevision: 0 }, by);
  const patched = yield* w.put(
    {} as never,
    {
      patches: [{ path: ["cells", "a"], value: 1 }],
      expectedRevision: seeded.revision,
      press: "press-1",
    },
    by,
  );
  const undone = yield* w.undo({} as never, by, { expectedRevision: patched.revision });
  return undone;
});
const _w: Effect.Effect<unknown, Refused, WorkWrite | RunRegistry | RequestIdentity> = workWrite;
export const requestIdentity = Layer.succeed(RequestIdentity, {
  requestId: "req-1",
  caller: { kind: "human", via: "local" },
  readOnly: false,
});

// P-021 compile proofs: raw RequestIdentityValue cannot satisfy Writer; minted Writer compiles.
declare const rawIdentity: RequestIdentityValue;
declare const sampleAdmission: ActionAdmission;
export const rawIdentityCannotMutate = Effect.gen(function* () {
  const journal = yield* ActionJournal;
  const work = yield* WorkWrite;
  const homes = yield* HomesService;
  // @ts-expect-error raw RequestIdentityValue cannot be passed as Writer to ActionJournal.admit
  yield* journal.admit(sampleAdmission, rawIdentity);
  // @ts-expect-error raw RequestIdentityValue cannot be passed as Writer to WorkWrite.put
  yield* work.put({} as never, { doc: {}, expectedRevision: 0 }, rawIdentity);
  // @ts-expect-error raw RequestIdentityValue cannot be passed as Writer to HomesService.apply
  yield* homes.apply([], rawIdentity);
});

export const mintedWriterCompiles = Effect.gen(function* () {
  const id = yield* identify({ kind: "person", role: "owner" }, "req-2", "local");
  // @ts-expect-error `via` is required: a shell that forgets it must not compile (P-048).
  yield* identify({ kind: "person", role: "owner" }, "req-x");
  const by = yield* writer(id);
  const journal = yield* ActionJournal;
  const work = yield* WorkWrite;
  const homes = yield* HomesService;
  yield* journal.admit(sampleAdmission, by);
  yield* work.put({} as never, { doc: {}, expectedRevision: 0 }, by);
  yield* homes.apply([], by);
});

// Wave 4 Command<I, P>, InProcDoor, and hostCoreLayer seam compile probes.
export const sampleCommand: Command<{ readonly n: number }, { readonly doubled: number }> = {
  key: "sample.double",
  bind: (input) =>
    Effect.succeed({
      prepared: { doubled: input.n * 2 },
      claims: [],
      consumes: [],
      footprint: [],
      held: null,
    }),
  run: (prepared) => Effect.succeed({ result: prepared.doubled }),
};
export const executeCommandProbe = Effect.gen(function* () {
  const by = yield* writerFromContext;
  const journal = yield* ActionJournal;
  return yield* journal.execute(sampleCommand, { n: 21 }, by, { wait: true });
});
export const inProcDoorProbe = makeInProcDoor(
  HttpRouter.add("GET", "/ping", HttpServerResponse.text("pong")),
);
export const composedCoreProbe: Layer.Layer<CoreServices, never, CorePorts> = hostCoreLayer({
  reads: [loadedFamilies],
});

export type _ReadRHasNoWrites =
  Extract<ReadR, ActionJournal | HomesService | RevitFleet | RunRegistry | WorkWrite> extends never
    ? true
    : false;
export const noWrites: _ReadRHasNoWrites = true;
void _r;
void _w;
