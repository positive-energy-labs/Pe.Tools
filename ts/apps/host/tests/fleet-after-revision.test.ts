import { documentKeySchema, type DocumentMark } from "@pe/host-contracts/agent";
import {
  documentFreshnessVersion,
  documentMarkOf,
  RequestIdentity,
  RevitFleet,
  RevitTransport,
  sha256Hex,
  type FleetEvent,
  type RevitSessionRef,
} from "@pe/host-core";
import { fleetLayer, RevitRead } from "@pe/host-core/fleet";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { Context, Deferred, Effect, Exit, Fiber, Layer, Stream } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect } from "vite-plus/test";
import {
  ERROR_CODES,
  SSE_EVENT_TYPES,
  type JsonValue,
  type SseEventEnvelope,
} from "@pe/host-contracts/pe-revit-contract";
import {
  createInMemoryTestLayer,
  makeOpEnvelope,
  makeSseEvent,
  makeTrackedDoc,
} from "../../../packages/host-core/tests/in-memory-layer.ts";
import { projectReader } from "../src/fleet-helpers.ts";
import { effectTest } from "./effect-test.ts";
import { REVIT_SAVE_FACTS } from "./space-snapshot-fixtures.ts";

const KEY = documentKeySchema.parse("cloud:model-aaaaaaaa-1111-1111-1111-111111111111");
const FENCE = { incarnationId: "inc-1", openId: "1", keyEpoch: 0 };
const ACT = { key: KEY, fence: FENCE };
const SESSION: RevitSessionRef = {
  sessionId: "bridge",
  sdkSessionId: "sdk",
  year: 2026,
  buildStamp: null,
  process: { id: 4242, startUtcUnixMs: 1000, instanceId: "inst" },
  selector: { lane: null, serviceName: null, sourceRoot: null, installedRoot: null },
};
const elements = { elements: [], total: 0, unknown: 0 };

const frame = (
  seq: number,
  changeRevision: number,
  extra: { readonly event?: string; readonly row?: { readonly isActive?: boolean } } = {},
): SseEventEnvelope =>
  makeSseEvent(
    seq,
    extra.event === "DocumentChanged" ? SSE_EVENT_TYPES.docChanged : SSE_EVENT_TYPES.docOpened,
    makeTrackedDoc({
      key: KEY,
      openIncarnationId: FENCE.incarnationId,
      openSequence: Number(FENCE.openId),
      revisionSequence: changeRevision,
      title: "a.rvt",
      isActive: extra.row?.isActive ?? true,
    }) as never,
  );

const boot = Effect.gen(function* () {
  const mem = createInMemoryTestLayer();
  const ports = yield* Layer.build(mem.layer);
  const base = Context.get(ports, RevitTransport);
  const revit = {
    revision: 1,
    changesPerWrite: 1,
    writes: 0,
    reads: 0,
    holds: new Map<string, { started: Deferred.Deferred<void>; gate: Deferred.Deferred<void> }>(),
  };
  const basis = () => ({
    key: KEY,
    source: KEY,
    fence: FENCE,
    revision: revit.revision,
    ...REVIT_SAVE_FACTS,
  });
  const stamp = (b: ReturnType<typeof basis>) => ({
    basis: b,
    versionGuid: "fb08f3f6-b651-4054-8eb8-5d1f6efd5019",
    saveNumber: 1,
  });
  const transport = RevitTransport.of({
    ...base,
    invokeOp: (sid, req) =>
      Effect.gen(function* () {
        const meta = (req.metadata ?? {}) as { changeRevision?: number; source?: string };
        const hold = revit.holds.get(req.opName);
        if (hold) {
          revit.holds.delete(req.opName);
          yield* Deferred.succeed(hold.started, undefined);
          yield* Deferred.await(hold.gate);
        }
        const reviewed = meta.changeRevision;
        if (reviewed !== undefined && (reviewed !== revit.revision || (meta.source ?? KEY) !== KEY))
          return makeOpEnvelope({
            requestId: req.requestId,
            opName: req.opName,
            verdict: "rejected",
            effectKnowledge: "unchanged",
            error: {
              code: ERROR_CODES.DOC_FENCE_MISMATCH,
              message: "stale-fence: The reviewed document changed. Read and plan again.",
              retryable: false,
            },
          });
        if (req.opName === "rooms.snapshot") {
          revit.reads += 1;
          return makeOpEnvelope({
            requestId: req.requestId,
            opName: req.opName,
            verdict: "committed",
            effectKnowledge: "confirmed",
            result: { revision: revit.revision },
            metadata: { ranOn: ACT as unknown as JsonValue },
          });
        }
        const before = basis();
        revit.revision += revit.changesPerWrite;
        revit.writes += 1;
        const after = basis();
        return makeOpEnvelope({
          requestId: req.requestId,
          opName: req.opName,
          verdict: "committed",
          effectKnowledge: "confirmed",
          result: {},
          metadata: {
            ranOn: ACT as unknown as JsonValue,
            touched: {
              kind: "wrote",
              record: {
                added: elements,
                modified: elements,
                deleted: elements,
                transactions: ["Draw room"],
                summary: "Drew a room.",
                gap: false,
                before: stamp(before),
                after: stamp(after),
                failures: [],
                overlapped: false,
              },
            } as unknown as JsonValue,
            nativeEvidence: {
              documentKey: KEY,
              revision: after.revision,
              after,
            } as unknown as JsonValue,
          },
        });
      }),
  });
  const ctx = yield* Layer.build(
    fleetLayer.pipe(
      Layer.provideMerge(Layer.succeedContext(Context.add(ports, RevitTransport, transport))),
    ),
  );
  const fleet = Context.get(ctx, RevitFleet);
  const read = Context.get(ctx, RevitRead);
  const events: FleetEvent[] = [];
  yield* fleet.events.pipe(
    Stream.runForEach((event) => Effect.sync(() => void events.push(event))),
    Effect.forkScoped,
  );
  const until = (check: () => boolean) =>
    Effect.gen(function* () {
      for (let i = 0; i < 500 && !check(); i++) yield* Effect.yieldNow;
      expect(check()).toBe(true);
    });
  const doc = () => Effect.map(fleet.roster, (roster) => roster.documents[0]);
  let lastRoster = events.length;
  const rosterSettles = Effect.gen(function* () {
    yield* until(() => events.length > lastRoster);
    lastRoster = events.length;
  });
  yield* mem.controls.revit.addSession(SESSION);
  yield* until(() => events.some((e) => e.type === "roster" && e.roster.sessions.length === 1));
  const push = (evt: SseEventEnvelope) =>
    Effect.gen(function* () {
      lastRoster = events.length;
      yield* mem.controls.revit.pushEvent(SESSION.sessionId, evt);
      yield* rosterSettles;
    });
  yield* push(frame(0, 1, { event: "snapshot" }));
  const mark = Effect.gen(function* () {
    const current = yield* doc();
    return documentMarkOf(current!);
  });
  const write = (requestId: string, reviewed?: DocumentMark) =>
    fleet.dispatch({
      requestId,
      intentSha: sha256Hex(requestId),
      sessionId: SESSION.sessionId,
      key: "rooms.draw",
      body: {},
      target: ACT,
      ...(reviewed && { reviewed }),
      via: null,
    });
  const hold = (key: string) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      revit.holds.set(key, { started, gate });
      return { started, release: Deferred.succeed(gate, undefined) };
    });
  const readEnv = Layer.mergeAll(
    FeedDepsNoopLayer,
    Layer.succeed(RequestIdentity, {
      requestId: "after-revision",
      caller: { kind: "human", via: "local" },
      readOnly: true,
    }),
  );
  const snapshot = (share?: boolean) =>
    read
      .native("rooms.snapshot", {
        via: null,
        request: {} as never,
        target: { kind: "document", key: KEY },
        ...(share && { share }),
      })
      .pipe(Effect.provide(readEnv));
  const changed = () =>
    events.flatMap((e) => (e.type === "document-changed" ? [e.document.changeRevision] : []));
  return {
    fleet,
    revit,
    mem,
    events,
    doc,
    mark,
    write,
    hold,
    push,
    until,
    snapshot,
    changed,
  };
});

describe("A finished write moves the open document before its stream frame arrives", () => {
  effectTest("a. write, then preview and write at once: the second write goes through", () =>
    Effect.gen(function* () {
      const { fleet, revit, mark, write, doc } = yield* boot;
      const kitchen = yield* write("draw-kitchen", yield* mark);
      expect(kitchen.outcome).toMatchObject({ kind: "succeeded", touched: { kind: "wrote" } });
      const reader = yield* projectReader(fleet, ACT);
      const preview = yield* reader.read("rooms.snapshot", {});
      const sealed = yield* mark;
      const hall = yield* write("draw-hall", sealed);
      expect({
        preview,
        sealed: sealed.changeRevision,
        hall: hall.outcome.kind === "refused" ? hall.outcome.message : hall.outcome.kind,
      }).toEqual({ preview: { revision: 2 }, sealed: 2, hall: "succeeded" });
      expect(revit.writes).toBe(2);
      expect((yield* doc())?.changeRevision).toBe(3);
    }),
  );

  effectTest(
    "b. somebody else's change before our write: a review from before it stays refused",
    () =>
      Effect.gen(function* () {
        const { revit, mark, write, doc, push, changed } = yield* boot;
        const reviewedBefore = yield* mark;
        revit.revision = 2;
        const fenced = yield* write("sealed-before", reviewedBefore);
        expect(fenced.outcome).toMatchObject({ kind: "refused" });
        const unfenced = yield* write("unfenced");
        expect(unfenced.outcome).toMatchObject({ kind: "succeeded", touched: { kind: "wrote" } });
        expect(revit.revision).toBe(3);
        expect((yield* doc())?.changeRevision).toBe(3);
        const stale = yield* write("sealed-with-the-old-review", reviewedBefore);
        expect(stale.outcome).toMatchObject({ kind: "refused" });
        expect(revit.writes).toBe(1);
        yield* push(frame(1, 2, { event: "DocumentChanged" }));
        yield* push(frame(2, 3, { event: "DocumentChanged" }));
        expect((yield* doc())?.changeRevision).toBe(3);
        expect(changed()).toEqual([3, 3, 3]);
      }),
  );

  effectTest(
    "b2. one write of several changes whose first frames arrive while it runs: the next write goes through",
    () =>
      Effect.gen(function* () {
        const { revit, mark, write, doc, push, hold } = yield* boot;
        revit.changesPerWrite = 5;
        const held = yield* hold("rooms.draw");
        const script = yield* Effect.forkChild(write("load-six-links", yield* mark));
        yield* Deferred.await(held.started);
        yield* push(frame(1, 2, { event: "DocumentChanged" }));
        yield* push(frame(2, 3, { event: "DocumentChanged" }));
        expect((yield* doc())?.changeRevision).toBe(3);
        yield* held.release;
        expect((yield* Fiber.join(script)).outcome.kind).toBe("succeeded");
        expect((yield* doc())?.changeRevision).toBe(6);
        revit.changesPerWrite = 1;
        const next = yield* write("next", yield* mark);
        expect(next.outcome.kind === "refused" ? next.outcome.message : next.outcome.kind).toBe(
          "succeeded",
        );
        expect(revit.writes).toBe(2);
      }),
  );

  effectTest(
    "c. somebody else's change after our write: the next write is still refused stale-fence",
    () =>
      Effect.gen(function* () {
        const { revit, mark, write } = yield* boot;
        const first = yield* write("first", yield* mark);
        expect(first.outcome.kind).toBe("succeeded");
        revit.revision += 1;
        const second = yield* write("second", yield* mark);
        expect(second.outcome).toMatchObject({
          kind: "refused",
          message: expect.stringContaining("stale-fence"),
        });
        expect(revit.writes).toBe(1);
      }),
  );

  effectTest(
    "d1. the late DocumentChanged frame still publishes, and an older frame never rolls back",
    () =>
      Effect.gen(function* () {
        const { mark, write, doc, push, changed } = yield* boot;
        yield* write("first", yield* mark);
        expect(changed()).toEqual([2]);
        yield* push(frame(1, 1, { row: { isActive: false } }));
        expect(yield* doc()).toMatchObject({ changeRevision: 2, source: KEY, isActive: false });
        yield* push(frame(2, 2, { event: "DocumentChanged" }));
        expect(changed()).toEqual([2, 2]);
        expect((yield* doc())?.changeRevision).toBe(2);
      }),
  );

  effectTest("d2. a lost stream and a Snapshot at the moved revision: pages heard the change", () =>
    Effect.gen(function* () {
      const { mark, write, doc, mem, until, events, changed, push } = yield* boot;
      yield* write("first", yield* mark);
      expect(changed()).toEqual([2]);
      yield* mem.controls.revit.endEvents(SESSION.sessionId);
      yield* until(() => events.some((e) => e.type === "roster" && !e.roster.complete));
      yield* TestClock.adjust("1 second");
      for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
      yield* push(frame(0, 2, { event: "snapshot" }));
      expect(yield* doc()).toMatchObject({ changeRevision: 2, connection: expect.any(String) });
      expect(changed()).toEqual([2]);
    }),
  );

  effectTest("e. a read right after a write is labelled with the revision it read", () =>
    Effect.gen(function* () {
      const { mark, write, snapshot } = yield* boot;
      const before = yield* snapshot();
      yield* write("first", yield* mark);
      const after = yield* snapshot();
      expect({ before, after }).toEqual({
        before: { body: { revision: 1 }, version: "doc:inc-1:1:0:1" },
        after: { body: { revision: 2 }, version: "doc:inc-1:1:0:2" },
      });
    }),
  );

  effectTest(
    "f. a preview whose read began before the write settled is refused, never sealed",
    () =>
      Effect.gen(function* () {
        const { fleet, mark, write, hold, revit } = yield* boot;
        const sealedFirst = yield* mark;
        const held = yield* hold("rooms.draw");
        const first = yield* Effect.forkChild(write("first", sealedFirst));
        yield* Deferred.await(held.started);
        const reader = yield* projectReader(fleet, ACT);
        const preview = yield* Effect.forkChild(Effect.exit(reader.read("rooms.snapshot", {})));
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
        yield* held.release;
        expect((yield* Fiber.join(first)).outcome.kind).toBe("succeeded");
        const exit = yield* Fiber.join(preview);
        expect(revit.reads).toBe(1);
        expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain(
          "The project changed during the read",
        );
      }),
  );

  effectTest(
    "g. a stored or in-flight reading from before the write is no longer called current",
    () =>
      Effect.gen(function* () {
        const { mark, write, hold, snapshot, doc, revit } = yield* boot;
        const stored = yield* snapshot();
        const heldWrite = yield* hold("rooms.draw");
        const first = yield* Effect.forkChild(write("first", yield* mark));
        yield* Deferred.await(heldWrite.started);
        const heldRead = yield* hold("rooms.snapshot");
        const inFlight = yield* Effect.forkChild(snapshot(true));
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
        yield* heldWrite.release;
        yield* Fiber.join(first);
        yield* Deferred.await(heldRead.started);
        const later = yield* Effect.forkChild(snapshot(true));
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
        yield* heldRead.release;
        const [early, late] = [yield* Fiber.join(inFlight), yield* Fiber.join(later)];
        const current = documentFreshnessVersion((yield* doc())!);
        expect({
          storedIsCurrent: stored.version === current,
          inFlight: early.version,
          late,
          nativeReads: revit.reads,
        }).toEqual({
          storedIsCurrent: false,
          inFlight: "doc:inc-1:1:0:1",
          late: { body: { revision: 2 }, version: "doc:inc-1:1:0:2" },
          nativeReads: 3,
        });
      }),
  );
});
