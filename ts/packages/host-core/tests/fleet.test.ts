import {
  documentKeySchema,
  feedDep,
  type DocumentActTarget,
  type DocumentKey,
  type FeedDep,
} from "@pe/host-contracts/agent";
import type { CatalogReadKey } from "@pe/host-contracts/agent/handle";
import {
  BridgeWireCodes,
  BridgeWireFields,
  BridgeWireRoutes,
} from "@pe/host-contracts/pe-revit-contract";
import { Clock, Context, Deferred, Effect, Fiber, Layer, Option, Queue, Ref, Stream } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect } from "vite-plus/test";
import {
  documentFreshnessVersion,
  fleetLayer,
  RevitFleet,
  RevitFleetLimits,
  RevitRead,
  sessionFreshnessVersion,
  type FleetEvent,
  type RevitFleetLimitsConfig,
} from "../src/fleet/index.ts";
import { FeedDepsNoopLayer } from "../src/reads/index.ts";
import {
  ActionJournal,
  BlobStore,
  hostCoreLayer,
  documentMarkOf,
  writer,
  RequestIdentity,
  RevitTransport,
  sha256Hex,
  TransportLost,
  type RevitRoster,
  type RevitSessionRef,
} from "../src/index.ts";
import { FeedDeps } from "../src/services.ts";
import { effectTest } from "./effect-test.ts";
import { createInMemoryTestLayer, decodeWireJson } from "./in-memory-layer.ts";
import { sdkOpCancelPath, sdkOpPath } from "../src/fleet/wire.ts";

const DOC_KEY_1 = documentKeySchema.parse("cloud:model-11111111-1111-1111-1111-111111111111");
const DOC_KEY_2 = documentKeySchema.parse("cloud:model-22222222-2222-2222-2222-222222222222");

const makeSession = (sessionId: string, pid: number): RevitSessionRef => ({
  sessionId,
  process: { id: pid, startUtcUnixMs: 1_700_000_000_000, instanceId: `inst-${sessionId}` },
  year: 2026,
  sdkSessionId: `sdk-${sessionId}`,
  buildStamp: "test-stamp",
  selector: { lane: "test", serviceName: sessionId, sourceRoot: null, installedRoot: null },
});

const makeAct = (
  key: DocumentKey,
  incarnationId: string,
  openId: string,
  keyEpoch = 1,
): DocumentActTarget => ({
  key,
  fence: { incarnationId, openId, keyEpoch },
});

const sseSnapshot = (
  incarnationId: string,
  seq: number,
  docs: ReadonlyArray<{
    readonly openId: string;
    readonly key: DocumentKey;
    readonly title: string;
    readonly isActive: boolean;
    readonly changeRevision: number;
    readonly keyEpoch?: number;
    readonly projectHome?: string;
  }>,
  options?: { readonly event?: string; readonly removedOpenIds?: ReadonlyArray<string> },
) =>
  JSON.stringify({
    ...(options?.event ? { event: options.event } : {}),
    incarnationId,
    seq,
    documents: docs.map((d) => ({
      openId: d.openId,
      key: d.key,
      source: d.key,
      fence: { incarnationId, openId: d.openId, keyEpoch: d.keyEpoch ?? 1 },
      title: d.title,
      isActive: d.isActive,
      changeRevision: d.changeRevision,
      projectHome: d.projectHome,
    })),
    ...(options?.removedOpenIds ? { removedOpenIds: options.removedOpenIds } : {}),
  });

const bootFleet = (serviceName: string, limits?: Partial<RevitFleetLimitsConfig>) =>
  Effect.gen(function* () {
    const mem = createInMemoryTestLayer({ serviceName });
    const baseLayer = limits
      ? Layer.mergeAll(
          mem.layer,
          Layer.succeed(RevitFleetLimits, {
            ...RevitFleetLimits.defaultValue(),
            ...limits,
          }),
        )
      : mem.layer;
    const fullLayer = fleetLayer.pipe(Layer.provideMerge(baseLayer));
    const ctx = yield* Layer.build(fullLayer);
    return {
      ctx,
      controls: mem.controls,
      fleet: Context.get(ctx, RevitFleet),
      read: Context.get(ctx, RevitRead),
      blobs: Context.get(ctx, BlobStore),
    };
  });

const nextEventMatching = (
  events: Queue.Dequeue<FleetEvent>,
  predicate: (event: FleetEvent) => boolean,
): Effect.Effect<FleetEvent> =>
  Effect.gen(function* () {
    for (let i = 0; i < 64; i++) {
      const event = yield* Queue.take(events);
      if (predicate(event)) return event;
    }
    return yield* Effect.die(new Error("Did not observe expected FleetEvent within 64 events"));
  });

describe("Gate 3: RevitFleet & RevitRead on InMemoryTestLayer", () => {
  effectTest(
    "1. Stop Bug 1B: cancel(requestId) bypasses serial slot and cancels mid-flight without waiting on POST /op/run",
    () =>
      Effect.gen(function* () {
        const { controls, fleet, blobs } = yield* bootFleet("fleet-cancel");
        const s1 = makeSession("s1", 101);
        yield* controls.revit.addSession(s1);

        const hold = yield* controls.revit.holdOp("op-1");

        // Start op-1 (will block inside FakeRevitTransport POST /op/run).
        const op1Fiber = yield* Effect.forkChild(
          fleet.dispatch({
            requestId: "op-1",
            intentSha: sha256Hex("op-1"),
            sessionId: "s1",
            key: "work.apply",
            body: { step: 1 },
            target: null,
            via: null,
          }),
        );

        // Wait until op-1 is genuinely in-flight on POST /op/run.
        yield* Deferred.await(hold.started);

        // Enqueue op-2 behind op-1 in the same session's serial slot.
        const op2Fiber = yield* Effect.forkChild(
          fleet.dispatch({
            requestId: "op-2",
            intentSha: sha256Hex("op-2"),
            sessionId: "s1",
            key: "work.apply",
            body: { step: 2 },
            target: null,
            via: null,
          }),
        );
        yield* Effect.yieldNow;
        expect(controls.revit.executionCount("s1", "op-2")).toBe(0);

        // Cancel op-1 WHILE POST /op/run is still blocked — MUST return immediately without waiting.
        yield* fleet.cancel("op-1");

        // Verify op-1 was cancelled on Revit immediately (via GET /op/op-1).
        const stateAfterCancel = yield* fleet.opState("s1", "op-1");
        expect(stateAfterCancel.outcome).toEqual({ kind: "cancelled" });
        expect(stateAfterCancel.evidence).not.toBeNull();

        // Cancel queued op-2 BEFORE dispatch — settles immediately as cancelled without touching Revit.
        yield* fleet.cancel("op-2");
        const op2Result = yield* Fiber.join(op2Fiber);
        expect(op2Result.outcome).toEqual({ kind: "cancelled", notDispatched: true });
        expect(controls.revit.executionCount("s1", "op-2")).toBe(0);

        // Unknown / already-cancelled cancel calls are idempotent no-ops.
        yield* fleet.cancel("unknown-op-id");
        yield* fleet.cancel("op-1");

        // Release the blocked POST /op/run; op-1 completes as cancelled with persisted wire evidence.
        yield* hold.release();
        const op1Result = yield* Fiber.join(op1Fiber);
        expect(op1Result.outcome).toEqual({ kind: "cancelled" });
        expect(op1Result.evidence).not.toBeNull();
        const storedBytes = yield* blobs.get(op1Result.evidence!.sha256);
        expect(Option.isSome(storedBytes)).toBe(true);
        if (Option.isSome(storedBytes)) {
          expect(sha256Hex(storedBytes.value)).toBe(op1Result.evidence!.sha256);
          expect(decodeWireJson<{ verdict: string }>(storedBytes.value).verdict).toBe("cancelled");
        }
      }),
  );

  effectTest(
    "2. Serial slot orders concurrent dispatches on one session while independent sessions run concurrently",
    () =>
      Effect.gen(function* () {
        const { controls, fleet } = yield* bootFleet("fleet-serial");
        yield* controls.revit.addSession(makeSession("s1", 201));
        yield* controls.revit.addSession(makeSession("s2", 202));

        const holdA = yield* controls.revit.holdOp("s1-a");
        const order: string[] = [];

        const fiberA = yield* Effect.forkChild(
          fleet
            .dispatch({
              requestId: "s1-a",
              intentSha: sha256Hex("s1-a"),
              sessionId: "s1",
              key: "op.a",
              body: {},
              target: null,
              via: null,
            })
            .pipe(Effect.tap(() => Effect.sync(() => order.push("s1-a")))),
        );
        yield* Deferred.await(holdA.started);

        const fiberB = yield* Effect.forkChild(
          fleet
            .dispatch({
              requestId: "s1-b",
              intentSha: sha256Hex("s1-b"),
              sessionId: "s1",
              key: "op.b",
              body: {},
              target: null,
              via: null,
            })
            .pipe(Effect.tap(() => Effect.sync(() => order.push("s1-b")))),
        );
        yield* Effect.yieldNow;

        // s1-b MUST NOT have hit Revit while s1-a holds s1's serial slot.
        expect(controls.revit.executionCount("s1", "s1-b")).toBe(0);

        // Independent session s2 completes immediately even while s1 is blocked!
        const resS2 = yield* fleet.dispatch({
          requestId: "s2-1",
          intentSha: sha256Hex("s2-1"),
          sessionId: "s2",
          key: "op.s2",
          body: {},
          target: null,
          via: null,
        });
        expect(resS2.outcome).toEqual({ kind: "succeeded", result: { echoedKey: "op.s2" } });
        expect(controls.revit.executionCount("s1", "s1-b")).toBe(0);

        // Release s1-a -> s1-a finishes, then s1-b executes in strict FIFO order.
        yield* holdA.release({ verdict: "ok", result: { step: "a" } });
        const [resA, resB] = yield* Effect.all([Fiber.join(fiberA), Fiber.join(fiberB)]);
        expect(resA.outcome).toEqual({ kind: "succeeded", result: { step: "a" } });
        expect(resB.outcome).toEqual({ kind: "succeeded", result: { echoedKey: "op.b" } });
        expect(order).toEqual(["s1-a", "s1-b"]);
        expect(controls.revit.executionCount("s1", "s1-a")).toBe(1);
        expect(controls.revit.executionCount("s1", "s1-b")).toBe(1);
      }),
  );

  effectTest(
    "3. requestId dedupe, honest unknown on transport drop, opState recovery, and VerifiedNativeEvidence in BlobStore",
    () =>
      Effect.gen(function* () {
        const { controls, fleet, blobs } = yield* bootFleet("fleet-recovery");
        yield* controls.revit.addSession(makeSession("s1", 301));

        // 3a. Concurrent + replay idempotency on same requestId + intentSha.
        const hold = yield* controls.revit.holdOp("idem-1");
        const attempt = {
          requestId: "idem-1",
          intentSha: sha256Hex("idem-intent"),
          sessionId: "s1",
          key: "fans.apply",
          body: { x: 1 },
          target: null,
          via: null,
        } as const;
        const f1 = yield* Effect.forkChild(fleet.dispatch(attempt));
        yield* Deferred.await(hold.started);
        const f2 = yield* Effect.forkChild(fleet.dispatch(attempt));
        yield* hold.release({ verdict: "ok", result: { applied: 4 } });

        const [r1, r2] = yield* Effect.all([Fiber.join(f1), Fiber.join(f2)]);
        expect(r1).toEqual(r2);
        expect(r1.outcome).toEqual({ kind: "succeeded", result: { applied: 4 } });
        expect(r1.evidence).not.toBeNull();
        expect(controls.revit.executionCount("s1", "idem-1")).toBe(1);

        // Post-settlement replay returns the same settled Dispatched without re-hitting Revit.
        const r3 = yield* fleet.dispatch(attempt);
        expect(r3).toEqual(r1);
        expect(controls.revit.executionCount("s1", "idem-1")).toBe(1);

        // Conflicting intentSha on same requestId is refused.
        const conflict = yield* fleet.dispatch({
          ...attempt,
          intentSha: sha256Hex("different-intent"),
        });
        expect(conflict.outcome.kind).toBe("refused");

        // 3b. Provably not-sent transport fault -> refused (never dispatched).
        controls.revit.failNextExchange("s1", "not-sent");
        const notSent = yield* fleet.dispatch({
          requestId: "fail-notsent",
          intentSha: sha256Hex("fail-notsent"),
          sessionId: "s1",
          key: "fans.apply",
          body: {},
          target: null,
          via: null,
        });
        expect(notSent.outcome.kind).toBe("refused");
        expect(notSent.evidence).toBeNull();
        expect(controls.revit.executionCount("s1", "fail-notsent")).toBe(0);

        // 3c. Transport drop AFTER admission -> automatic GET /op/:id recovery (never re-posts POST /op/run) + persists evidence.
        controls.revit.failNextExchange("s1", "uncertain", { admitBeforeFail: true });
        const autoRecovered = yield* fleet.dispatch({
          requestId: "recover-1",
          intentSha: sha256Hex("recover-1"),
          sessionId: "s1",
          key: "ducts.apply",
          body: {},
          target: null,
          via: null,
        });
        expect(autoRecovered.outcome).toEqual({
          kind: "succeeded",
          result: { echoedKey: "ducts.apply", recovered: true },
        });
        expect(controls.revit.executionCount("s1", "recover-1")).toBe(1);
        expect(autoRecovered.evidence).not.toBeNull();
        const blobBytes = yield* blobs.get(autoRecovered.evidence!.sha256);
        expect(Option.isSome(blobBytes)).toBe(true);
        if (Option.isSome(blobBytes)) {
          expect(sha256Hex(blobBytes.value)).toBe(autoRecovered.evidence!.sha256);
        }

        // Direct opState on an already-recovered request also returns verified wire evidence.
        const directRecovered = yield* fleet.opState("s1", "recover-1");
        expect(directRecovered.outcome).toEqual({
          kind: "succeeded",
          result: { echoedKey: "ducts.apply", recovered: true },
        });
        expect(directRecovered.evidence).not.toBeNull();

        // 3d. opState on an unknown requestId returns refused (404 op.unknown-request).
        const unknownId = yield* fleet.opState("s1", "never-existed");
        expect(unknownId.outcome.kind).toBe("refused");
      }),
  );

  effectTest(
    "4. SSE tracking, document-changed events, 25s silence timeout on TestClock, and complete:false preserving session truth",
    () =>
      Effect.gen(function* () {
        const { controls, fleet } = yield* bootFleet("fleet-sse");
        const eventQueue = yield* Queue.unbounded<FleetEvent>();
        yield* fleet.events.pipe(
          Stream.runForEach((ev) => Queue.offer(eventQueue, ev).pipe(Effect.asVoid)),
          Effect.forkScoped,
        );

        // Initial event on subscribe is always current roster.
        const initial = yield* Queue.take(eventQueue);
        expect(initial).toEqual({
          type: "roster",
          roster: { sessions: [], documents: [], complete: true },
        });

        const s1 = makeSession("s1", 401);
        yield* controls.revit.addSession(s1);
        yield* nextEventMatching(
          eventQueue,
          (e) => e.type === "roster" && e.roster.sessions.length === 1,
        );

        // Push SSE snapshot (inc-1, seq 0) with doc-1.
        yield* controls.revit.pushEvent(
          "s1",
          sseSnapshot("inc-1", 0, [
            {
              openId: "open-1",
              key: DOC_KEY_1,
              title: "Hospital.rvt",
              isActive: true,
              changeRevision: 1,
            },
          ]),
        );
        const afterSnap = yield* nextEventMatching(
          eventQueue,
          (e) => e.type === "roster" && e.roster.documents.length === 1,
        );
        expect(afterSnap.type).toBe("roster");
        const roster1 = yield* fleet.roster;
        expect(roster1.complete).toBe(true);
        expect(roster1.documents).toEqual([
          {
            connection: expect.any(String),
            sessionId: "s1",
            act: makeAct(DOC_KEY_1, "inc-1", "open-1", 1),
            source: DOC_KEY_1,
            title: "Hospital.rvt",
            isActive: true,
            changeRevision: 1,
          },
        ]);

        const reviewedWrite = (requestId: string, doc: (typeof roster1.documents)[number]) =>
          fleet.dispatch({
            requestId,
            intentSha: sha256Hex(requestId),
            sessionId: doc.sessionId,
            key: "fans.apply",
            body: {},
            target: doc.act,
            reviewed: documentMarkOf(doc),
            via: null,
          });

        // Push DocumentChanged (seq 1, changeRevision 2) -> emits document-changed.
        yield* controls.revit.pushEvent(
          "s1",
          sseSnapshot(
            "inc-1",
            1,
            [
              {
                openId: "open-1",
                key: DOC_KEY_1,
                title: "Hospital.rvt",
                isActive: true,
                changeRevision: 2,
              },
            ],
            { event: "DocumentChanged" },
          ),
        );
        const changed = yield* nextEventMatching(eventQueue, (e) => e.type === "document-changed");
        expect(changed.type).toBe("document-changed");
        if (changed.type === "document-changed") {
          expect(changed.document.changeRevision).toBe(2);
          expect(changed.document.act).toEqual(makeAct(DOC_KEY_1, "inc-1", "open-1", 1));
        }

        const stale = yield* reviewedWrite("stale-edit", roster1.documents[0]!);
        expect(stale.outcome.kind).toBe("refused");
        expect(controls.revit.executionCount("s1", "stale-edit")).toBe(0);

        // 25s of SSE silence on TestClock -> TransportLost -> complete:false while preserving s1 & doc-1!
        yield* TestClock.adjust("25 seconds");
        const degraded = yield* nextEventMatching(
          eventQueue,
          (e) => e.type === "roster" && e.roster.complete === false,
        );
        expect(degraded.type).toBe("roster");
        const rosterDegraded = yield* fleet.roster;
        expect(rosterDegraded.complete).toBe(false);
        expect(rosterDegraded.sessions.map((s) => s.sessionId)).toEqual(["s1"]);
        expect(rosterDegraded.documents).toHaveLength(1);
        expect(rosterDegraded.documents[0]?.connection).toBeUndefined();

        // After 500ms reconnect delay, push seq 2 -> stream recovers and complete returns to true.
        yield* TestClock.adjust("500 millis");
        yield* controls.revit.pushEvent(
          "s1",
          sseSnapshot("inc-1", 2, [
            {
              openId: "open-1",
              key: DOC_KEY_1,
              title: "Hospital.rvt",
              isActive: true,
              changeRevision: 3,
            },
          ]),
        );
        yield* nextEventMatching(
          eventQueue,
          (e) =>
            e.type === "roster" &&
            e.roster.complete === true &&
            e.roster.documents[0]?.changeRevision === 3,
        );

        const recovered = (yield* fleet.roster).documents[0]!;
        expect(recovered.connection).not.toBe(roster1.documents[0]?.connection);
        // Roster update with `complete: false` and empty sessions MUST preserve s1 & doc-1 (absence != death).
        yield* controls.revit.setRoster({ sessions: [], complete: false });
        yield* nextEventMatching(
          eventQueue,
          (e) => e.type === "roster" && e.roster.complete === false,
        );
        const preserved = yield* fleet.roster;
        expect(preserved.sessions.map((s) => s.sessionId)).toEqual(["s1"]);
        expect(preserved.documents).toHaveLength(1);

        // Even the same opening and revision cannot authorize a review across a blind interval.
        yield* controls.revit.setRoster({ sessions: [s1], complete: true });
        yield* nextEventMatching(eventQueue, (e) => e.type === "roster" && e.roster.complete);
        const lost = yield* reviewedWrite("stale-connection", recovered);
        expect(lost.outcome.kind).toBe("refused");
        expect(controls.revit.executionCount("s1", "stale-connection")).toBe(0);
        const fresh = yield* reviewedWrite("fresh-review", (yield* fleet.roster).documents[0]!);
        expect(fresh.outcome.kind).toBe("succeeded");
        expect(controls.revit.executionCount("s1", "fresh-review")).toBe(1);

        // Roster update with `complete: true` and empty sessions DOES end s1 and emits session-ended.
        yield* controls.revit.setRoster({ sessions: [], complete: true });
        const ended = yield* nextEventMatching(eventQueue, (e) => e.type === "session-ended");
        expect(ended).toEqual({ type: "session-ended", sessionId: "s1" });
        const afterEnd = yield* fleet.roster;
        expect(afterEnd.sessions).toEqual([]);
        expect(afterEnd.documents).toEqual([]);
        expect(afterEnd.complete).toBe(true);
      }),
  );

  effectTest(
    "4b. A review is the whole mark: a source-only change refuses, and a malformed delta is a gap",
    () =>
      Effect.gen(function* () {
        const { controls, fleet } = yield* bootFleet("fleet-mark");
        const eventQueue = yield* Queue.unbounded<FleetEvent>();
        yield* fleet.events.pipe(
          Stream.runForEach((ev) => Queue.offer(eventQueue, ev).pipe(Effect.asVoid)),
          Effect.forkScoped,
        );
        yield* controls.revit.addSession(makeSession("s1", 411));
        yield* nextEventMatching(
          eventQueue,
          (e) => e.type === "roster" && e.roster.sessions.length === 1,
        );
        const row = { openId: "open-1", key: DOC_KEY_1, title: "Hospital.rvt", isActive: true };
        yield* controls.revit.pushEvent(
          "s1",
          sseSnapshot("inc-1", 0, [{ ...row, changeRevision: 1 }]),
        );
        yield* nextEventMatching(
          eventQueue,
          (e) => e.type === "roster" && e.roster.documents.length === 1,
        );
        const doc = (yield* fleet.roster).documents[0]!;
        const write = (requestId: string, reviewed: ReturnType<typeof documentMarkOf>) =>
          fleet.dispatch({
            requestId,
            intentSha: sha256Hex(requestId),
            sessionId: "s1",
            key: "fans.apply",
            body: {},
            target: doc.act,
            reviewed,
            via: null,
          });

        // Same key, fence, revision and connection; another basis source.
        const otherSource = yield* write("other-source", {
          ...documentMarkOf(doc),
          source: DOC_KEY_2,
        });
        expect(otherSource.outcome.kind).toBe("refused");
        expect(controls.revit.executionCount("s1", "other-source")).toBe(0);

        // A chained step may run while the roster still lags its own predecessor's edits, but
        // never past them.
        const chained = { ...documentMarkOf(doc), changeRevision: 2 };
        const lagging = yield* fleet.dispatch({
          requestId: "chained-lagging",
          intentSha: sha256Hex("chained-lagging"),
          sessionId: "s1",
          key: "fans.apply",
          body: {},
          target: doc.act,
          reviewed: chained,
          reviewedSince: 1,
          via: null,
        });
        expect(lagging.outcome.kind).toBe("succeeded");
        const unchained = yield* write("unchained-ahead", chained);
        expect(unchained.outcome.kind).toBe("refused");
        expect(controls.revit.executionCount("s1", "unchained-ahead")).toBe(0);

        // An incremental row with an unreadable source cannot be skipped: the prior row would stay
        // current while the cursor moved past the edit it hid.
        yield* controls.revit.pushEvent(
          "s1",
          JSON.stringify({
            event: "DocumentChanged",
            incarnationId: "inc-1",
            seq: 1,
            documents: [
              {
                ...row,
                source: "",
                fence: { incarnationId: "inc-1", openId: "open-1", keyEpoch: 1 },
                changeRevision: 2,
              },
            ],
          }),
        );
        yield* nextEventMatching(
          eventQueue,
          (e) => e.type === "roster" && e.roster.complete === false,
        );
        const stale = yield* write("hidden-edit", documentMarkOf(doc));
        expect(stale.outcome.kind).toBe("refused");
        expect(controls.revit.executionCount("s1", "hidden-edit")).toBe(0);
      }),
  );

  effectTest("5. RevitRead records canonical FeedDeps and enforces fences", () =>
    Effect.gen(function* () {
      const { controls, fleet, read } = yield* bootFleet("fleet-read");
      const recordedDeps = yield* Ref.make<ReadonlyArray<FeedDep>>([]);
      const depsLayer = Layer.succeed(
        FeedDeps,
        FeedDeps.of({
          record: (dep) => Ref.update(recordedDeps, (list) => [...list, dep]),
          consume: () => Effect.void,
        }),
      );
      const identityLayer = Layer.succeed(RequestIdentity, {
        requestId: "req-read-1",
        caller: { kind: "human", via: "local" },
        readOnly: false,
      });
      const readEnv = Layer.mergeAll(depsLayer, identityLayer);

      const s1 = makeSession("s1", 501);
      yield* controls.revit.addSession(s1);
      const eventQueue = yield* Queue.unbounded<FleetEvent>();
      yield* fleet.events.pipe(
        Stream.runForEach((ev) => Queue.offer(eventQueue, ev).pipe(Effect.asVoid)),
        Effect.forkScoped,
      );
      yield* nextEventMatching(
        eventQueue,
        (e) => e.type === "roster" && e.roster.sessions.length === 1,
      );
      yield* controls.revit.pushEvent(
        "s1",
        sseSnapshot("inc-5", 0, [
          {
            openId: "open-5",
            key: DOC_KEY_1,
            title: "Clinic.rvt",
            isActive: true,
            changeRevision: 1,
            keyEpoch: 2,
          },
        ]),
      );
      yield* nextEventMatching(
        eventQueue,
        (e) => e.type === "roster" && e.roster.documents.length === 1,
      );

      // RevitRead.documents records feedDep.inventory.
      const docs = yield* read.documents.pipe(Effect.provide(readEnv));
      expect(docs).toHaveLength(1);
      expect(yield* Ref.get(recordedDeps)).toEqual([feedDep.inventory]);

      // RevitRead.native records feedDep.document(key) and dispatches on exact fence.
      yield* Ref.set(recordedDeps, []);
      const nativeAnswer = yield* read
        .native("revit.read.commands.list", {
          via: "route:capabilities.find",
          request: {},
          target: { kind: "document", key: DOC_KEY_1 },
        })
        .pipe(Effect.provide(readEnv));
      expect(nativeAnswer.body).toEqual({ echoedKey: "revit.read.commands.list" });
      expect(yield* Ref.get(recordedDeps)).toEqual([feedDep.document(DOC_KEY_1)]);

      // Stale fence refuses with 409 stale-fence before dispatch.
      const stale = yield* Effect.result(
        read
          .native("revit.read.commands.list", {
            via: "route:capabilities.find",
            request: {},
            target: {
              kind: "document",
              key: DOC_KEY_1,
              fence: { incarnationId: "inc-5", openId: "open-5", keyEpoch: 1 },
            },
          })
          .pipe(Effect.provide(readEnv)),
      );
      expect(stale._tag).toBe("Failure");
      if (stale._tag === "Failure") {
        expect(stale.failure._tag).toBe("Refused");
        expect(stale.failure.problem).toBe("stale-fence");
        expect(stale.failure.status).toBe(409);
      }

      // A host-owned native is refused at the public native door, before dispatch, even past a
      // cast; only its owning op's dispatch reaches it, through `owned`.
      const hostOwned = yield* Effect.result(
        read
          .native(
            "rehearsal.native-run" as never,
            {
              via: null,
              request: {},
              target: { kind: "document", key: DOC_KEY_1 },
            } as never,
          )
          .pipe(Effect.provide(readEnv)),
      );
      expect(hostOwned._tag === "Failure" && hostOwned.failure.problem).toBe("native.host-owned");
      const owned = yield* read
        .owned("rehearsal.native-run", {
          via: "rehearsal.run",
          request: {} as never,
          target: { kind: "document", key: DOC_KEY_1 },
        })
        .pipe(Effect.provide(readEnv));
      expect(owned.body).toEqual({ echoedKey: "rehearsal.native-run" });
    }),
  );

  effectTest("6. Two isolated RevitFleet instances in one process share zero global state", () =>
    Effect.gen(function* () {
      const a = yield* bootFleet("fleet-iso-a");
      const b = yield* bootFleet("fleet-iso-b");

      const queueA = yield* Queue.unbounded<FleetEvent>();
      const queueB = yield* Queue.unbounded<FleetEvent>();
      yield* a.fleet.events.pipe(
        Stream.runForEach((ev) => Queue.offer(queueA, ev).pipe(Effect.asVoid)),
        Effect.forkScoped,
      );
      yield* b.fleet.events.pipe(
        Stream.runForEach((ev) => Queue.offer(queueB, ev).pipe(Effect.asVoid)),
        Effect.forkScoped,
      );

      yield* a.controls.revit.addSession(makeSession("shared-id", 601));
      yield* b.controls.revit.addSession(makeSession("shared-id", 602));
      yield* nextEventMatching(
        queueA,
        (e) => e.type === "roster" && e.roster.sessions.length === 1,
      );
      yield* nextEventMatching(
        queueB,
        (e) => e.type === "roster" && e.roster.sessions.length === 1,
      );

      yield* a.controls.revit.pushEvent(
        "shared-id",
        sseSnapshot("inc-a", 0, [
          {
            openId: "open-a",
            key: DOC_KEY_1,
            title: "ModelA.rvt",
            isActive: true,
            changeRevision: 1,
          },
        ]),
      );
      yield* b.controls.revit.pushEvent(
        "shared-id",
        sseSnapshot("inc-b", 0, [
          {
            openId: "open-b",
            key: DOC_KEY_2,
            title: "ModelB.rvt",
            isActive: true,
            changeRevision: 1,
          },
        ]),
      );

      yield* nextEventMatching(
        queueA,
        (e) => e.type === "roster" && e.roster.documents.length === 1,
      );
      yield* nextEventMatching(
        queueB,
        (e) => e.type === "roster" && e.roster.documents.length === 1,
      );

      const rosterA = yield* a.fleet.roster;
      const rosterB = yield* b.fleet.roster;
      expect(rosterA.sessions[0]!.process.id).toBe(601);
      expect(rosterB.sessions[0]!.process.id).toBe(602);
      expect(rosterA.documents[0]!.title).toBe("ModelA.rvt");
      expect(rosterB.documents[0]!.title).toBe("ModelB.rvt");

      // Dispatch same requestId in both fleets concurrently: no collision, isolated evidence blobs.
      const resA = yield* a.fleet.dispatch({
        requestId: "same-req-id",
        intentSha: sha256Hex("intent-a"),
        sessionId: "shared-id",
        key: "op.a",
        body: {},
        target: null,
        via: null,
      });
      const resB = yield* b.fleet.dispatch({
        requestId: "same-req-id",
        intentSha: sha256Hex("intent-b"),
        sessionId: "shared-id",
        key: "op.b",
        body: {},
        target: null,
        via: null,
      });

      expect(resA.outcome).toEqual({ kind: "succeeded", result: { echoedKey: "op.a" } });
      expect(resB.outcome).toEqual({ kind: "succeeded", result: { echoedKey: "op.b" } });
      expect(resA.evidence!.sha256).not.toBe(resB.evidence!.sha256);
      expect(Option.isNone(yield* b.blobs.get(resA.evidence!.sha256))).toBe(true);
      expect(Option.isNone(yield* a.blobs.get(resB.evidence!.sha256))).toBe(true);
    }),
  );

  effectTest(
    "7. Clean SSE EOF reconnects on TestClock, session-ended drains queued waiters, and >16 MiB body is refused locally",
    () =>
      Effect.gen(function* () {
        const { controls, fleet } = yield* bootFleet("fleet-edge");
        const eventQueue = yield* Queue.unbounded<FleetEvent>();
        yield* fleet.events.pipe(
          Stream.runForEach((ev) => Queue.offer(eventQueue, ev).pipe(Effect.asVoid)),
          Effect.forkScoped,
        );

        yield* controls.revit.addSession(makeSession("s1", 701));
        yield* nextEventMatching(
          eventQueue,
          (e) => e.type === "roster" && e.roster.sessions.length === 1,
        );

        yield* controls.revit.pushEvent(
          "s1",
          sseSnapshot("inc-7", 0, [
            {
              openId: "open-7",
              key: DOC_KEY_1,
              title: "Tower.rvt",
              isActive: true,
              changeRevision: 1,
            },
          ]),
        );
        yield* nextEventMatching(
          eventQueue,
          (e) => e.type === "roster" && e.roster.documents.length === 1,
        );

        // Clean SSE EOF surfaces as TransportLost -> complete:false while preserving s1 & Tower.rvt.
        yield* controls.revit.endEvents("s1");
        yield* nextEventMatching(
          eventQueue,
          (e) => e.type === "roster" && e.roster.complete === false,
        );
        expect((yield* fleet.roster).documents).toHaveLength(1);

        // After 500ms reconnect delay, stream reconnects and resumes.
        yield* TestClock.adjust("500 millis");
        yield* controls.revit.pushEvent(
          "s1",
          sseSnapshot("inc-7", 1, [
            {
              openId: "open-7",
              key: DOC_KEY_1,
              title: "Tower.rvt",
              isActive: true,
              changeRevision: 2,
            },
          ]),
        );
        yield* nextEventMatching(
          eventQueue,
          (e) =>
            e.type === "roster" &&
            e.roster.complete === true &&
            e.roster.documents[0]?.changeRevision === 2,
        );

        // >16 MiB body is refused locally without hitting RevitTransport.
        const oversized = yield* fleet.dispatch({
          requestId: "too-big",
          intentSha: sha256Hex("too-big"),
          sessionId: "s1",
          key: "op.big",
          body: { blob: "x".repeat(16 * 1024 * 1024 + 64) },
          target: null,
          via: null,
        });
        expect(oversized.outcome.kind).toBe("refused");
        expect(controls.revit.executionCount("s1", "too-big")).toBe(0);

        // Session ending while op-queued is waiting in serial slot settles queued waiter as refused (never hangs).
        const hold = yield* controls.revit.holdOp("op-running");
        const runningFiber = yield* Effect.forkChild(
          fleet.dispatch({
            requestId: "op-running",
            intentSha: sha256Hex("op-running"),
            sessionId: "s1",
            key: "op.run",
            body: {},
            target: null,
            via: null,
          }),
        );
        yield* Deferred.await(hold.started);

        const queuedFiber = yield* Effect.forkChild(
          fleet.dispatch({
            requestId: "op-queued",
            intentSha: sha256Hex("op-queued"),
            sessionId: "s1",
            key: "op.queued",
            body: {},
            target: null,
            via: null,
          }),
        );
        yield* Effect.yieldNow;

        yield* controls.revit.setRoster({ sessions: [], complete: true });
        const queuedResult = yield* Fiber.join(queuedFiber);
        expect(queuedResult.outcome.kind).toBe("refused");
        expect(controls.revit.executionCount("s1", "op-queued")).toBe(0);

        // In-flight op settles honestly as unknown when its worker is interrupted by session end.
        const runningResult = yield* Fiber.join(runningFiber);
        expect(runningResult.outcome.kind).toBe("unknown");
      }),
  );

  effectTest(
    "8. P-031: cancel-before-dispatch blocks later dispatch, unknown never re-dispatches, cancelled queued jobs free slots, and in-flight unknown-request cancel retries",
    () =>
      Effect.gen(function* () {
        const { controls, fleet, blobs } = yield* bootFleet("fleet-p031", {
          maxQueuePerSession: 2,
        });
        const s1 = makeSession("s1", 801);
        yield* controls.revit.addSession(s1);

        // 8a. Cancel arriving BEFORE dispatch records a settled cancelled outcome so later dispatch never executes.
        yield* fleet.cancel("pre-cancelled-id");
        const preCancelled = yield* fleet.dispatch({
          requestId: "pre-cancelled-id",
          intentSha: sha256Hex("pre-cancelled-id"),
          sessionId: "s1",
          key: "work.apply",
          body: { step: "never" },
          target: null,
          via: null,
        });
        expect(preCancelled.outcome).toEqual({ kind: "cancelled", notDispatched: true });
        expect(preCancelled.ranOn).toBeNull();
        expect(preCancelled.evidence).toBeNull();
        expect(controls.revit.executionCount("s1", "pre-cancelled-id")).toBe(0);

        // 8b. Re-dispatch after `unknown` (when bounded settlement cannot reach GET /op/:id)
        // MUST NOT re-send the body (`opState` is the sole recovery read).
        const {
          controls: unkControls,
          fleet: unkFleet,
          blobs: unkBlobs,
        } = yield* bootFleet("fleet-p031-unk", { maxSettlementPolls: 0 });
        yield* unkControls.revit.addSession(makeSession("s-unk", 803));
        unkControls.revit.failNextExchange("s-unk", "uncertain", { admitBeforeFail: true });
        const unknownAttempt = {
          requestId: "unk-no-resend",
          intentSha: sha256Hex("unk-no-resend"),
          sessionId: "s-unk",
          key: "ducts.apply",
          body: { once: true },
          target: null,
          via: null,
        } as const;
        const firstUnknown = yield* unkFleet.dispatch(unknownAttempt);
        expect(firstUnknown.outcome.kind).toBe("unknown");
        expect(unkControls.revit.executionCount("s-unk", "unk-no-resend")).toBe(1);

        const secondUnknown = yield* unkFleet.dispatch(unknownAttempt);
        expect(secondUnknown.outcome.kind).toBe("unknown");
        expect(unkControls.revit.executionCount("s-unk", "unk-no-resend")).toBe(1);

        const recovered = yield* unkFleet.opState("s-unk", "unk-no-resend");
        expect(recovered.outcome).toEqual({
          kind: "succeeded",
          result: { echoedKey: "ducts.apply", recovered: true },
        });
        expect(recovered.evidence).not.toBeNull();
        expect(Option.isSome(yield* unkBlobs.get(recovered.evidence!.sha256))).toBe(true);

        // 8c. Cancelled queued jobs immediately free queue depth slots AND block later re-dispatch.
        const hold = yield* controls.revit.holdOp("slot-run");
        const runFiber = yield* Effect.forkChild(
          fleet.dispatch({
            requestId: "slot-run",
            intentSha: sha256Hex("slot-run"),
            sessionId: "s1",
            key: "op.run",
            body: {},
            target: null,
            via: null,
          }),
        );
        yield* Deferred.await(hold.started);

        // Fill maxQueuePerSession = 2 waiting slots: slot-q1 and slot-q2.
        const q1Attempt = {
          requestId: "slot-q1",
          intentSha: sha256Hex("slot-q1"),
          sessionId: "s1",
          key: "op.q1",
          body: {},
          target: null,
          via: null,
        } as const;
        const q1Fiber = yield* Effect.forkChild(fleet.dispatch(q1Attempt));
        const q2Fiber = yield* Effect.forkChild(
          fleet.dispatch({
            requestId: "slot-q2",
            intentSha: sha256Hex("slot-q2"),
            sessionId: "s1",
            key: "op.q2",
            body: {},
            target: null,
            via: null,
          }),
        );
        yield* Effect.yieldNow;

        // 3rd waiting job MUST be refused while queue is full (2/2).
        const q3Full = yield* fleet.dispatch({
          requestId: "slot-q3",
          intentSha: sha256Hex("slot-q3"),
          sessionId: "s1",
          key: "op.q3",
          body: {},
          target: null,
          via: null,
        });
        expect(q3Full.outcome.kind).toBe("refused");

        // Cancel slot-q1: settles as cancelled AND frees its queue slot immediately.
        yield* fleet.cancel("slot-q1");
        const q1Res = yield* Fiber.join(q1Fiber);
        expect(q1Res.outcome).toEqual({ kind: "cancelled", notDispatched: true });
        expect(controls.revit.executionCount("s1", "slot-q1")).toBe(0);

        // Re-dispatching slot-q1 returns cancelled without executing.
        const q1Replay = yield* fleet.dispatch(q1Attempt);
        expect(q1Replay.outcome).toEqual({ kind: "cancelled", notDispatched: true });
        expect(controls.revit.executionCount("s1", "slot-q1")).toBe(0);

        // Now slot-q4 MUST be accepted into the freed queue slot (not refused)!
        const q4Fiber = yield* Effect.forkChild(
          fleet.dispatch({
            requestId: "slot-q4",
            intentSha: sha256Hex("slot-q4"),
            sessionId: "s1",
            key: "op.q4",
            body: {},
            target: null,
            via: null,
          }),
        );
        yield* Effect.yieldNow;

        yield* hold.release({ verdict: "ok", result: { ok: true } });
        const [runRes, q2Res, q4Res] = yield* Effect.all([
          Fiber.join(runFiber),
          Fiber.join(q2Fiber),
          Fiber.join(q4Fiber),
        ]);
        expect(runRes.outcome).toEqual({ kind: "succeeded", result: { ok: true } });
        expect(q2Res.outcome).toEqual({ kind: "succeeded", result: { echoedKey: "op.q2" } });
        expect(q4Res.outcome).toEqual({ kind: "succeeded", result: { echoedKey: "op.q4" } });
        expect(controls.revit.executionCount("s1", "slot-q1")).toBe(0);

        // 8d. In-flight cancel getting `op.unknown-request` retries once POST /op/run lands (`started`),
        // and Rule 1 holds the slot until GET /op/:id confirms terminal `cancelled`.
        const encoder = new TextEncoder();
        const mem2 = createInMemoryTestLayer({ serviceName: "fleet-cancel-race" });
        const runArrived = yield* Deferred.make<void>();
        const firstCancel404 = yield* Deferred.make<void>();
        let cancelPostCount = 0;
        let raceCancelledOnRevit = false;
        const racingTransportLayer = Layer.effect(
          RevitTransport,
          Effect.gen(function* () {
            const base = yield* RevitTransport;
            return RevitTransport.of({
              roster: base.roster,
              events: base.events,
              exchange: (sessionId, request) =>
                Effect.gen(function* () {
                  if (request.method === "POST" && request.path === "/op/run") {
                    const parsed = JSON.parse(request.body ?? "{}") as { requestId?: string };
                    if (parsed.requestId === "race-core-1") {
                      yield* Deferred.succeed(runArrived, undefined);
                      // Hold before answering until first cancel sees 404 op.unknown-request.
                      yield* Deferred.await(firstCancel404);
                      return {
                        status: 200,
                        body: encoder.encode(
                          JSON.stringify({
                            requestId: "race-core-1",
                            key: "op.race",
                            verdict: "started",
                          }),
                        ),
                      };
                    }
                  }
                  if (request.method === "POST" && request.path === "/op/race-core-1/cancel") {
                    cancelPostCount++;
                    if (cancelPostCount === 1) {
                      yield* Deferred.succeed(firstCancel404, undefined);
                      return {
                        status: 404,
                        body: encoder.encode(
                          JSON.stringify({
                            requestId: "race-core-1",
                            verdict: "refused",
                            code: "op.unknown-request",
                          }),
                        ),
                      };
                    }
                    raceCancelledOnRevit = true;
                    return {
                      status: 200,
                      body: encoder.encode(
                        JSON.stringify({
                          requestId: "race-core-1",
                          key: "op.race",
                          verdict: "cancelled",
                        }),
                      ),
                    };
                  }
                  if (request.method === "GET" && request.path === "/op/race-core-1") {
                    return {
                      status: 200,
                      body: encoder.encode(
                        JSON.stringify({
                          requestId: "race-core-1",
                          key: "op.race",
                          verdict: raceCancelledOnRevit ? "cancelled" : "running",
                        }),
                      ),
                    };
                  }
                  return yield* base.exchange(sessionId, request);
                }),
            });
          }),
        ).pipe(Layer.provide(mem2.layer));

        const raceCtx = yield* Layer.build(
          fleetLayer.pipe(Layer.provideMerge(Layer.mergeAll(mem2.layer, racingTransportLayer))),
        );
        const raceFleet = Context.get(raceCtx, RevitFleet);
        yield* mem2.controls.revit.addSession(makeSession("s-race", 802));

        const raceOpFiber = yield* Effect.forkChild(
          raceFleet.dispatch({
            requestId: "race-core-1",
            intentSha: sha256Hex("race-core-1"),
            sessionId: "s-race",
            key: "op.race",
            body: {},
            target: null,
            via: null,
          }),
        );
        yield* Deferred.await(runArrived);

        // The first cancel races admission. Advance the retry and settlement clocks.
        const raceStop = yield* Effect.forkChild(raceFleet.cancel("race-core-1"));
        yield* TestClock.adjust("500 millis");
        yield* Fiber.join(raceStop);
        expect(cancelPostCount).toBe(2);
        const raceOpResult = yield* Fiber.join(raceOpFiber);
        expect(raceOpResult.outcome).toEqual({ kind: "cancelled" });
        expect(raceOpResult.evidence).not.toBeNull();
        expect(
          Option.isSome(yield* Context.get(raceCtx, BlobStore).get(raceOpResult.evidence!.sha256)),
        ).toBe(true);
        expect(Option.isSome(yield* blobs.stat(sha256Hex("unused-sanity-check")))).toBe(false);
      }),
  );

  for (const [settlement, firstUnknown] of [
    ["held POST", true],
    ["held POST", false],
    ["polled", true],
    ["polled", false],
  ] as const) {
    effectTest(
      `Stop between queue turns after ${firstUnknown ? "unknown-request" : "still-running"} (${settlement})`,
      () =>
        Effect.gen(function* () {
          const memory = createInMemoryTestLayer({ serviceName: "fleet-stop" });
          const ports = yield* Layer.build(memory.layer);
          const base = Context.get(ports, RevitTransport);
          const runArrived = yield* Deferred.make<void>();
          const releaseRun = yield* Deferred.make<void>();
          let requestId = "";
          const accepted = yield* Deferred.make<void>();
          const cancelInterrupted = yield* Deferred.make<void>();
          const start = yield* Clock.currentTimeMillis;
          const sends: number[] = [];
          const held = settlement === "held POST";
          let polls = 0;
          const reply = (verdict: string, code?: string, status = 200) => ({
            status,
            body: new TextEncoder().encode(JSON.stringify({ requestId, verdict, code })),
          });
          const transport = RevitTransport.of({
            ...base,
            exchange: (sid, req) =>
              Effect.gen(function* () {
                if (req.method === "POST" && req.path === "/op/run") {
                  requestId = (JSON.parse(req.body!) as { requestId: string }).requestId;
                  yield* Deferred.succeed(runArrived, undefined);
                  if (held) {
                    const stopped = yield* Deferred.await(accepted).pipe(
                      Effect.timeoutOption("2500 millis"),
                    );
                    return reply(Option.isSome(stopped) ? "cancelled" : "ok");
                  }
                  yield* Deferred.await(releaseRun);
                  return reply("started");
                }
                if (req.method === "POST" && req.path === `/op/${requestId}/cancel`) {
                  const elapsed = (yield* Clock.currentTimeMillis) - start;
                  sends.push(elapsed);
                  if (firstUnknown && sends.length === 1)
                    return reply("refused", "op.unknown-request", 404);
                  if (held ? elapsed < 1500 : sends.length < 4)
                    return reply("started", "op.still-running");
                  // The run can return its terminal receipt before the accepted cancel's HTTP
                  // response arrives. Closing the wire attempt must interrupt that pending send.
                  const accept = Deferred.succeed(accepted, undefined);
                  yield* held && firstUnknown
                    ? accept.pipe(
                        Effect.andThen(Effect.never),
                        Effect.onInterrupt(() => Deferred.succeed(cancelInterrupted, undefined)),
                      )
                    : accept;
                  return reply("cancelled");
                }
                if (req.method === "GET" && req.path === `/op/${requestId}`) {
                  polls++;
                  return reply(sends.length >= 4 ? "cancelled" : polls < 5 ? "running" : "ok");
                }
                return yield* base.exchange(sid, req);
              }),
          });
          const ctx = yield* Layer.build(
            hostCoreLayer().pipe(
              Layer.provideMerge(
                Layer.succeedContext(Context.add(ports, RevitTransport, transport)),
              ),
              Layer.provide(
                Layer.succeed(RevitFleetLimits, {
                  ...RevitFleetLimits.defaultValue(),
                  cancelRetryTimeout: !held && firstUnknown ? "400 millis" : "1 second",
                }),
              ),
            ),
          );
          yield* memory.controls.revit.addSession(makeSession("s1", 101));
          const journal = Context.get(ctx, ActionJournal);
          const by = yield* writer({
            requestId: "stop-test",
            caller: { kind: "human", via: "local" },
            readOnly: false,
          }).pipe(Effect.provide(ctx));
          const action = yield* journal
            .execute(
              {
                key: "duct.size",
                bind: () =>
                  Effect.succeed({
                    prepared: null,
                    claims: [],
                    consumes: [],
                    footprint: [],
                    target: { kind: "session", session: "s1" },
                  }),
                run: (_p, step) =>
                  step
                    .native({ key: "duct.size", sessionId: "s1", body: {}, target: null })
                    .pipe(Effect.as({})),
              },
              {},
              by,
              {
                id: "stop-between-turns",
                target: { kind: "session", session: "s1" },
                wait: false,
              },
            )
            .pipe(Effect.provide(FeedDepsNoopLayer), Effect.provide(ctx));
          yield* Deferred.await(runArrived);
          const stop = yield* Effect.forkChild(journal.cancel(action.id, by));
          if (held) {
            // A second Stop on the same dispatched attempt shares the delivery schedule.
            const second = yield* Effect.forkChild(Context.get(ctx, RevitFleet).cancel(requestId));
            yield* TestClock.adjust("1 second");
            expect(stop.pollUnsafe()?._tag).toBe("Success");
            expect(second.pollUnsafe()?._tag).toBe("Success");
            expect(yield* Deferred.isDone(accepted)).toBe(false);
          } else {
            // Release the POST after the short Stop deadline. The fourth cancel must still
            // reach the bridge while the fleet is polling for the terminal receipt.
            yield* TestClock.adjust("400 millis");
            if (firstUnknown) expect(stop.pollUnsafe()?._tag).toBe("Success");
            expect(sends).toEqual([0, 250]);
            yield* Deferred.succeed(releaseRun, undefined);
          }
          yield* TestClock.adjust("3 seconds");
          yield* Fiber.join(stop);
          const settled = yield* journal.wait(action.id);
          expect(settled.steps[0]!.state).toBe("cancelled");
          expect(settled.state).toBe("cancelled");
          if (held) expect(polls).toBe(0);
          else expect(polls).toBeGreaterThan(0);
          if (held && firstUnknown) expect(yield* Deferred.isDone(cancelInterrupted)).toBe(true);
          yield* TestClock.adjust("5 seconds");
          expect(sends).toEqual(held ? [0, 250, 500, 750, 1000, 1250, 1500] : [0, 250, 500, 750]);
        }),
    );
  }

  effectTest(
    "9. P-030 Rule 1: holds per-session serial slot across running/unsettled replies until GET /op/:id settles (or bounded settlement ends)",
    () =>
      Effect.gen(function* () {
        const encoder = new TextEncoder();
        const mem = createInMemoryTestLayer({ serviceName: "fleet-p030-rule1" });
        const attempt1Posted = yield* Deferred.make<void>();
        const attempt1PolledOnce = yield* Deferred.make<void>();
        const postOrder: string[] = [];
        let attempt1Terminal = false;
        let attempt1GetCount = 0;
        let attempt2PostCount = 0;

        const unsettledTransport = Layer.effect(
          RevitTransport,
          Effect.gen(function* () {
            const base = yield* RevitTransport;
            return RevitTransport.of({
              roster: base.roster,
              events: base.events,
              exchange: (sessionId, request) =>
                Effect.gen(function* () {
                  if (request.method === "POST" && request.path === "/op/run") {
                    const parsed = JSON.parse(request.body ?? "{}") as {
                      requestId: string;
                      key: string;
                    };
                    postOrder.push(parsed.requestId);
                    if (parsed.requestId === "r1-attempt-1") {
                      yield* Deferred.succeed(attempt1Posted, undefined);
                      return {
                        status: 200,
                        body: encoder.encode(
                          JSON.stringify({
                            requestId: "r1-attempt-1",
                            key: parsed.key,
                            verdict: "running",
                          }),
                        ),
                      };
                    }
                    if (parsed.requestId === "r1-attempt-2") {
                      attempt2PostCount++;
                      return {
                        status: 200,
                        body: encoder.encode(
                          JSON.stringify({
                            requestId: "r1-attempt-2",
                            key: parsed.key,
                            verdict: "ok",
                            result: { second: true },
                          }),
                        ),
                      };
                    }
                    if (parsed.requestId === "r1-bounded") {
                      return {
                        status: 200,
                        body: encoder.encode(
                          JSON.stringify({
                            requestId: "r1-bounded",
                            key: parsed.key,
                            verdict: "running",
                          }),
                        ),
                      };
                    }
                  }
                  if (request.method === "GET" && request.path === "/op/r1-attempt-1") {
                    attempt1GetCount++;
                    yield* Deferred.succeed(attempt1PolledOnce, undefined);
                    return {
                      status: 200,
                      body: encoder.encode(
                        JSON.stringify(
                          attempt1Terminal
                            ? {
                                requestId: "r1-attempt-1",
                                key: "work.apply",
                                verdict: "ok",
                                result: { settled: true, polls: attempt1GetCount },
                              }
                            : {
                                requestId: "r1-attempt-1",
                                key: "work.apply",
                                verdict: "running",
                              },
                        ),
                      ),
                    };
                  }
                  if (request.method === "GET" && request.path === "/op/r1-bounded") {
                    return {
                      status: 200,
                      body: encoder.encode(
                        JSON.stringify({
                          requestId: "r1-bounded",
                          key: "work.slow",
                          verdict: "running",
                        }),
                      ),
                    };
                  }
                  return yield* base.exchange(sessionId, request);
                }),
            });
          }),
        ).pipe(Layer.provide(mem.layer));

        const ctx = yield* Layer.build(
          fleetLayer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                mem.layer,
                unsettledTransport,
                Layer.succeed(RevitFleetLimits, {
                  ...RevitFleetLimits.defaultValue(),
                  pollDelay: "250 millis",
                  maxSettlementPolls: 2,
                  maxLiveWait: "500 millis",
                }),
              ),
            ),
          ),
        );
        const fleet = Context.get(ctx, RevitFleet);
        const blobs = Context.get(ctx, BlobStore);
        yield* mem.controls.revit.addSession(makeSession("s1", 901));

        // 9a. Attempt 1 receives `verdict: "running"` on POST /op/run; Attempt 2 queues behind it.
        const finishOrder: string[] = [];
        const f1 = yield* Effect.forkChild(
          fleet
            .dispatch({
              requestId: "r1-attempt-1",
              intentSha: sha256Hex("r1-attempt-1"),
              sessionId: "s1",
              key: "work.apply",
              body: {},
              target: null,
              via: null,
            })
            .pipe(Effect.tap(() => Effect.sync(() => finishOrder.push("r1-attempt-1")))),
        );
        yield* Deferred.await(attempt1Posted);

        const f2 = yield* Effect.forkChild(
          fleet
            .dispatch({
              requestId: "r1-attempt-2",
              intentSha: sha256Hex("r1-attempt-2"),
              sessionId: "s1",
              key: "work.apply",
              body: {},
              target: null,
              via: null,
            })
            .pipe(Effect.tap(() => Effect.sync(() => finishOrder.push("r1-attempt-2")))),
        );
        yield* Effect.yieldNow;

        // First poll still returns `running` -> Attempt 2 MUST NOT enter POST /op/run!
        yield* TestClock.adjust("250 millis");
        yield* Deferred.await(attempt1PolledOnce);
        expect(attempt1GetCount).toBe(1);
        expect(attempt2PostCount).toBe(0);
        expect(postOrder).toEqual(["r1-attempt-1"]);

        // Now Attempt 1 finishes on Revit -> next poll settles Attempt 1, THEN Attempt 2 runs!
        attempt1Terminal = true;
        yield* TestClock.adjust("250 millis");
        const [res1, res2] = yield* Effect.all([Fiber.join(f1), Fiber.join(f2)]);
        expect(res1.outcome).toEqual({
          kind: "succeeded",
          result: { settled: true, polls: 2 },
        });
        expect(res1.evidence).not.toBeNull();
        expect(Option.isSome(yield* blobs.get(res1.evidence!.sha256))).toBe(true);
        expect(res2.outcome).toEqual({ kind: "succeeded", result: { second: true } });
        expect(attempt2PostCount).toBe(1);
        expect(postOrder).toEqual(["r1-attempt-1", "r1-attempt-2"]);
        expect(finishOrder).toEqual(["r1-attempt-1", "r1-attempt-2"]);

        // 9b. Bounded settlement: if Revit stays `running` past `maxLiveWait`,
        // slot stays held across the polls then settles honestly as `unknown(dispatched: true)`.
        const boundedFiber = yield* Effect.forkChild(
          fleet.dispatch({
            requestId: "r1-bounded",
            intentSha: sha256Hex("r1-bounded"),
            sessionId: "s1",
            key: "work.slow",
            body: {},
            target: null,
            via: null,
          }),
        );
        yield* TestClock.adjust("250 millis");
        yield* TestClock.adjust("250 millis");
        const boundedRes = yield* Fiber.join(boundedFiber);
        expect(boundedRes.outcome.kind).toBe("unknown");
        if (boundedRes.outcome.kind === "unknown") {
          expect(boundedRes.outcome.dispatched).toBe(true);
        }
      }),
  );

  effectTest(
    "10. P-030 Rule 2: re-posts ONCE on op.unknown-request iff bridge session incarnation is unchanged, else honest unknown",
    () =>
      Effect.gen(function* () {
        const encoder = new TextEncoder();

        // Helper harness that exposes controllable roster head & per-request exchange behavior.
        const makeRule2Harness = (
          name: string,
          initialSession: RevitSessionRef,
          onExchange: (
            req: { readonly method: "GET" | "POST"; readonly path: string; readonly body?: string },
            setRosterHead: (next: RevitRoster) => void,
          ) => Effect.Effect<{ readonly status: number; readonly body: Uint8Array }, TransportLost>,
        ) =>
          Effect.gen(function* () {
            const mem = createInMemoryTestLayer({ serviceName: name });
            let rosterHead: RevitRoster = { sessions: [initialSession], complete: true };
            const setRosterHead = (next: RevitRoster) => {
              rosterHead = next;
            };
            const customTransport = Layer.succeed(
              RevitTransport,
              RevitTransport.of({
                roster: Stream.suspend(() => Stream.make(rosterHead)),
                events: () => Stream.never,
                exchange: (_sessionId, request) => onExchange(request, setRosterHead),
              }),
            );
            const ctx = yield* Layer.build(
              fleetLayer.pipe(Layer.provideMerge(Layer.mergeAll(mem.layer, customTransport))),
            );
            return {
              fleet: Context.get(ctx, RevitFleet),
              blobs: Context.get(ctx, BlobStore),
            };
          });

        const baseSession = makeSession("s-r2", 1001);

        // Case A: POST /op/run -> TransportLost(uncertain), GET /op/:id -> op.unknown-request on
        // SAME incarnation (complete: true) -> fleet re-posts POST /op/run ONCE and succeeds!
        let caseAPosts = 0;
        let caseAGets = 0;
        const caseA = yield* makeRule2Harness("fleet-r2-same", baseSession, (req) =>
          Effect.gen(function* () {
            if (req.method === "POST" && req.path === "/op/run") {
              caseAPosts++;
              if (caseAPosts === 1) {
                return yield* new TransportLost({ sessionId: "s-r2", sent: "uncertain" });
              }
              return {
                status: 200,
                body: encoder.encode(
                  JSON.stringify({
                    requestId: "r2-same",
                    key: "work.apply",
                    verdict: "ok",
                    result: { repostedOnce: true },
                  }),
                ),
              };
            }
            if (req.method === "GET" && req.path === "/op/r2-same") {
              caseAGets++;
              return {
                status: 404,
                body: encoder.encode(
                  JSON.stringify({
                    requestId: "r2-same",
                    verdict: "refused",
                    code: "op.unknown-request",
                  }),
                ),
              };
            }
            return { status: 404, body: encoder.encode("{}") };
          }),
        );
        const resA = yield* caseA.fleet.dispatch({
          requestId: "r2-same",
          intentSha: sha256Hex("r2-same"),
          sessionId: "s-r2",
          key: "work.apply",
          body: { v: 1 },
          target: null,
          via: null,
        });
        expect(resA.outcome).toEqual({ kind: "succeeded", result: { repostedOnce: true } });
        expect(caseAPosts).toBe(2);
        expect(caseAGets).toBe(1);
        expect(resA.evidence).not.toBeNull();
        expect(Option.isSome(yield* caseA.blobs.get(resA.evidence!.sha256))).toBe(true);

        // Case A2: Bounded to ONE re-post (if the re-post ALSO drops uncertain + unknown-request, never re-post a 2nd time!).
        let caseA2Posts = 0;
        let caseA2Gets = 0;
        const caseA2 = yield* makeRule2Harness("fleet-r2-once-only", baseSession, (req) =>
          Effect.gen(function* () {
            if (req.method === "POST" && req.path === "/op/run") {
              caseA2Posts++;
              return yield* new TransportLost({ sessionId: "s-r2", sent: "uncertain" });
            }
            if (req.method === "GET" && req.path === "/op/r2-once") {
              caseA2Gets++;
              return {
                status: 404,
                body: encoder.encode(
                  JSON.stringify({
                    requestId: "r2-once",
                    verdict: "refused",
                    code: "op.unknown-request",
                  }),
                ),
              };
            }
            return { status: 404, body: encoder.encode("{}") };
          }),
        );
        const resA2 = yield* caseA2.fleet.dispatch({
          requestId: "r2-once",
          intentSha: sha256Hex("r2-once"),
          sessionId: "s-r2",
          key: "work.apply",
          body: {},
          target: null,
          via: null,
        });
        expect(resA2.outcome.kind).toBe("unknown");
        if (resA2.outcome.kind === "unknown") expect(resA2.outcome.dispatched).toBe(true);
        expect(caseA2Posts).toBe(2);
        expect(caseA2Gets).toBe(2);

        // Case B1: Session restarts with NEW `instanceId` before GET /op/:id returns op.unknown-request
        // -> NEVER re-posts (`postCount === 1`) and returns honest `unknown(dispatched: true)`!
        let caseB1Posts = 0;
        let caseB1Gets = 0;
        const caseB1 = yield* makeRule2Harness(
          "fleet-r2-new-inst",
          baseSession,
          (req, setRosterHead) =>
            Effect.gen(function* () {
              if (req.method === "POST" && req.path === "/op/run") {
                caseB1Posts++;
                // Session restarts with a new instanceId before GET /op/:id runs.
                setRosterHead({
                  sessions: [
                    {
                      ...baseSession,
                      process: { ...baseSession.process, instanceId: "inst-s-r2-restarted" },
                    },
                  ],
                  complete: true,
                });
                return yield* new TransportLost({ sessionId: "s-r2", sent: "uncertain" });
              }
              if (req.method === "GET" && req.path === "/op/r2-restarted-inst") {
                caseB1Gets++;
                return {
                  status: 404,
                  body: encoder.encode(
                    JSON.stringify({
                      requestId: "r2-restarted-inst",
                      verdict: "refused",
                      code: "op.unknown-request",
                    }),
                  ),
                };
              }
              return { status: 404, body: encoder.encode("{}") };
            }),
        );
        const resB1 = yield* caseB1.fleet.dispatch({
          requestId: "r2-restarted-inst",
          intentSha: sha256Hex("r2-restarted-inst"),
          sessionId: "s-r2",
          key: "work.apply",
          body: {},
          target: null,
          via: null,
        });
        expect(resB1.outcome.kind).toBe("unknown");
        if (resB1.outcome.kind === "unknown") expect(resB1.outcome.dispatched).toBe(true);
        expect(caseB1Posts).toBe(1);
        expect(caseB1Gets).toBe(1);

        // Case B2: Session changes `sdkSessionId` (same instanceId/pid) -> NEVER re-posts, honest `unknown(dispatched: true)`!
        let caseB2Posts = 0;
        let caseB2Gets = 0;
        const caseB2 = yield* makeRule2Harness(
          "fleet-r2-new-sdk",
          baseSession,
          (req, setRosterHead) =>
            Effect.gen(function* () {
              if (req.method === "POST" && req.path === "/op/run") {
                caseB2Posts++;
                setRosterHead({
                  sessions: [{ ...baseSession, sdkSessionId: "sdk-s-r2-restarted" }],
                  complete: true,
                });
                return yield* new TransportLost({ sessionId: "s-r2", sent: "uncertain" });
              }
              if (req.method === "GET" && req.path === "/op/r2-restarted-sdk") {
                caseB2Gets++;
                return {
                  status: 404,
                  body: encoder.encode(
                    JSON.stringify({
                      requestId: "r2-restarted-sdk",
                      verdict: "refused",
                      code: "op.unknown-request",
                    }),
                  ),
                };
              }
              return { status: 404, body: encoder.encode("{}") };
            }),
        );
        const resB2 = yield* caseB2.fleet.dispatch({
          requestId: "r2-restarted-sdk",
          intentSha: sha256Hex("r2-restarted-sdk"),
          sessionId: "s-r2",
          key: "work.apply",
          body: {},
          target: null,
          via: null,
        });
        expect(resB2.outcome.kind).toBe("unknown");
        if (resB2.outcome.kind === "unknown") expect(resB2.outcome.dispatched).toBe(true);
        expect(caseB2Posts).toBe(1);
        expect(caseB2Gets).toBe(1);

        // Case B3: Incomplete roster (`complete: false`) -> NEVER re-posts, honest `unknown(dispatched: true)`!
        let caseB3Posts = 0;
        let caseB3Gets = 0;
        const caseB3 = yield* makeRule2Harness(
          "fleet-r2-incomplete",
          baseSession,
          (req, setRosterHead) =>
            Effect.gen(function* () {
              if (req.method === "POST" && req.path === "/op/run") {
                caseB3Posts++;
                setRosterHead({ sessions: [baseSession], complete: false });
                return yield* new TransportLost({ sessionId: "s-r2", sent: "uncertain" });
              }
              if (req.method === "GET" && req.path === "/op/r2-incomplete") {
                caseB3Gets++;
                return {
                  status: 404,
                  body: encoder.encode(
                    JSON.stringify({
                      requestId: "r2-incomplete",
                      verdict: "refused",
                      code: "op.unknown-request",
                    }),
                  ),
                };
              }
              return { status: 404, body: encoder.encode("{}") };
            }),
        );
        const resB3 = yield* caseB3.fleet.dispatch({
          requestId: "r2-incomplete",
          intentSha: sha256Hex("r2-incomplete"),
          sessionId: "s-r2",
          key: "work.apply",
          body: {},
          target: null,
          via: null,
        });
        expect(resB3.outcome.kind).toBe("unknown");
        if (resB3.outcome.kind === "unknown") expect(resB3.outcome.dispatched).toBe(true);
        expect(caseB3Posts).toBe(1);
        expect(caseB3Gets).toBe(1);

        // Case B4: Already admitted (`started`) -> later `op.unknown-request` NEVER re-posts!
        let caseB4Posts = 0;
        let caseB4Gets = 0;
        const caseB4 = yield* makeRule2Harness("fleet-r2-admitted", baseSession, (req) =>
          Effect.sync(() => {
            if (req.method === "POST" && req.path === "/op/run") {
              caseB4Posts++;
              return {
                status: 200,
                body: encoder.encode(
                  JSON.stringify({
                    requestId: "r2-admitted",
                    key: "work.apply",
                    verdict: "started",
                  }),
                ),
              };
            }
            if (req.method === "GET" && req.path === "/op/r2-admitted") {
              caseB4Gets++;
              return {
                status: 404,
                body: encoder.encode(
                  JSON.stringify({
                    requestId: "r2-admitted",
                    verdict: "refused",
                    code: "op.unknown-request",
                  }),
                ),
              };
            }
            return { status: 404, body: encoder.encode("{}") };
          }),
        );
        const b4Fiber = yield* Effect.forkChild(
          caseB4.fleet.dispatch({
            requestId: "r2-admitted",
            intentSha: sha256Hex("r2-admitted"),
            sessionId: "s-r2",
            key: "work.apply",
            body: {},
            target: null,
            via: null,
          }),
        );
        yield* TestClock.adjust("250 millis");
        const resB4 = yield* Fiber.join(b4Fiber);
        expect(resB4.outcome.kind).toBe("unknown");
        if (resB4.outcome.kind === "unknown") expect(resB4.outcome.dispatched).toBe(true);
        expect(caseB4Posts).toBe(1);
        expect(caseB4Gets).toBe(1);

        // Case B5: Cancel requested during uncertain recovery -> same-incarnation op.unknown-request
        // proves Revit never ran it, so it settles as `cancelled` with ZERO re-post!
        let caseB5Posts = 0;
        let caseB5Gets = 0;
        const caseB5GetStarted = yield* Deferred.make<void>();
        const caseB5ReleaseGet = yield* Deferred.make<void>();
        const caseB5 = yield* makeRule2Harness("fleet-r2-cancel-recovery", baseSession, (req) =>
          Effect.gen(function* () {
            if (req.method === "POST" && req.path === "/op/run") {
              caseB5Posts++;
              return yield* new TransportLost({ sessionId: "s-r2", sent: "uncertain" });
            }
            if (req.method === "GET" && req.path === "/op/r2-cancel-recovery") {
              caseB5Gets++;
              yield* Deferred.succeed(caseB5GetStarted, undefined);
              yield* Deferred.await(caseB5ReleaseGet);
              return {
                status: 404,
                body: encoder.encode(
                  JSON.stringify({
                    requestId: "r2-cancel-recovery",
                    verdict: "refused",
                    code: "op.unknown-request",
                  }),
                ),
              };
            }
            if (req.method === "POST" && req.path === "/op/r2-cancel-recovery/cancel") {
              return {
                status: 404,
                body: encoder.encode(
                  JSON.stringify({
                    requestId: "r2-cancel-recovery",
                    verdict: "refused",
                    code: "op.unknown-request",
                  }),
                ),
              };
            }
            return { status: 404, body: encoder.encode("{}") };
          }),
        );
        const b5Fiber = yield* Effect.forkChild(
          caseB5.fleet.dispatch({
            requestId: "r2-cancel-recovery",
            intentSha: sha256Hex("r2-cancel-recovery"),
            sessionId: "s-r2",
            key: "work.apply",
            body: {},
            target: null,
            via: null,
          }),
        );
        yield* Deferred.await(caseB5GetStarted);
        const b5CancelFiber = yield* Effect.forkChild(caseB5.fleet.cancel("r2-cancel-recovery"));
        yield* Effect.yieldNow;
        yield* Deferred.succeed(caseB5ReleaseGet, undefined);
        yield* Fiber.join(b5CancelFiber);
        const resB5 = yield* Fiber.join(b5Fiber);
        expect(resB5.outcome).toEqual({ kind: "cancelled", notDispatched: true });
        expect(caseB5Posts).toBe(1);
        expect(caseB5Gets).toBe(1);
      }),
  );

  effectTest(
    "11. P-030 Rule 3: cancel(requestId) ALWAYS posts POST /op/:id/cancel even for untracked or post-settled IDs while bypassing serial slots",
    () =>
      Effect.gen(function* () {
        const encoder = new TextEncoder();
        const mem = createInMemoryTestLayer({ serviceName: "fleet-p030-rule3" });
        const cancelPosts: Array<{ readonly sessionId: string; readonly path: string }> = [];

        const spyTransport = Layer.effect(
          RevitTransport,
          Effect.gen(function* () {
            const base = yield* RevitTransport;
            return RevitTransport.of({
              roster: base.roster,
              events: base.events,
              exchange: (sessionId, request) =>
                Effect.gen(function* () {
                  if (request.method === "POST" && request.path.endsWith("/cancel")) {
                    cancelPosts.push({ sessionId, path: request.path });
                    if (request.path === "/op/post-restart-op/cancel" && sessionId === "s1") {
                      return {
                        status: 200,
                        body: encoder.encode(
                          JSON.stringify({
                            requestId: "post-restart-op",
                            key: "work.apply",
                            verdict: "cancelled",
                          }),
                        ),
                      };
                    }
                  }
                  return yield* base.exchange(sessionId, request);
                }),
            });
          }),
        ).pipe(Layer.provide(mem.layer));

        const ctx = yield* Layer.build(
          fleetLayer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                mem.layer,
                spyTransport,
                Layer.succeed(RevitFleetLimits, {
                  ...RevitFleetLimits.defaultValue(),
                  maxSettlementPolls: 0,
                }),
              ),
            ),
          ),
        );
        const fleet = Context.get(ctx, RevitFleet);
        yield* mem.controls.revit.addSession(makeSession("s1", 1101));
        yield* mem.controls.revit.addSession(makeSession("s2", 1102));

        // Hold an unrelated op on s1's serial slot to prove untracked cancel bypasses serial slots!
        const holdBlocker = yield* mem.controls.revit.holdOp("blocker-op");
        const blockerFiber = yield* Effect.forkChild(
          fleet.dispatch({
            requestId: "blocker-op",
            intentSha: sha256Hex("blocker-op"),
            sessionId: "s1",
            key: "op.block",
            body: {},
            target: null,
            via: null,
          }),
        );
        yield* Deferred.await(holdBlocker.started);

        // Queue a pre-dispatch op behind blocker-op to prove queued cancel still settles locally with 0 POST /op/run.
        const queuedFiber = yield* Effect.forkChild(
          fleet.dispatch({
            requestId: "queued-behind-blocker",
            intentSha: sha256Hex("queued-behind-blocker"),
            sessionId: "s1",
            key: "op.queued",
            body: {},
            target: null,
            via: null,
          }),
        );
        yield* Effect.yieldNow;

        // 11a. Untracked request ID (never dispatched by this fleet instance, e.g. post-restart recovery cancel):
        // MUST post POST /op/post-restart-op/cancel to live sessions immediately without blocking on blocker-op!
        yield* fleet.cancel("post-restart-op");
        const untrackedPosts = cancelPosts.filter((p) => p.path === "/op/post-restart-op/cancel");
        expect(untrackedPosts.map((p) => p.sessionId).sort()).toEqual(["s1", "s2"]);

        // 11b. Queued pre-dispatch op settles immediately as cancelled without ever hitting POST /op/run.
        yield* fleet.cancel("queued-behind-blocker");
        const queuedRes = yield* Fiber.join(queuedFiber);
        expect(queuedRes.outcome).toEqual({ kind: "cancelled", notDispatched: true });
        expect(mem.controls.revit.executionCount("s1", "queued-behind-blocker")).toBe(0);

        // Release blocker-op -> succeeds cleanly.
        yield* holdBlocker.release({ verdict: "ok", result: { unblocked: true } });
        const blockerRes = yield* Fiber.join(blockerFiber);
        expect(blockerRes.outcome).toEqual({ kind: "succeeded", result: { unblocked: true } });

        // 11c. Late cancel after inFlight cleared (attempt settled as `unknown` on s2):
        // MUST still post POST /op/late-settled-op/cancel specifically to s2!
        mem.controls.revit.failNextExchange("s2", "uncertain", { admitBeforeFail: true });
        const lateUnknown = yield* fleet.dispatch({
          requestId: "late-settled-op",
          intentSha: sha256Hex("late-settled-op"),
          sessionId: "s2",
          key: "work.apply",
          body: {},
          target: null,
          via: null,
        });
        expect(lateUnknown.outcome.kind).toBe("unknown");

        cancelPosts.length = 0;
        yield* fleet.cancel("late-settled-op");
        expect(cancelPosts).toEqual([{ sessionId: "s2", path: "/op/late-settled-op/cancel" }]);
      }),
  );

  effectTest(
    "13. P-047: roster-pending duplicate dispatch + cancel before session arrives -> 1 wire POST, cancelled outcome",
    () =>
      Effect.gen(function* () {
        const { controls, fleet } = yield* bootFleet("fleet-p047");
        const attempt = {
          requestId: "p047-raced-req",
          intentSha: sha256Hex("p047-intent"),
          sessionId: "s-pending",
          key: "duct.size",
          body: { n: 1 },
          target: null,
          via: null,
        };
        const hold = yield* controls.revit.holdOp(attempt.requestId);

        // Add session to transport roster without yielding so `applyRoster` has not yet populated
        // `sessions`: both dispatches enter the roster-pending `sessionWaiters` path concurrently.
        yield* controls.revit.addSession(makeSession("s-pending", 1301));

        const f1 = yield* Effect.forkChild(fleet.dispatch(attempt), { startImmediately: true });
        const f2 = yield* Effect.forkChild(fleet.dispatch(attempt), { startImmediately: true });

        // Once the first dispatch reaches the wire, cancel the attempt and release the held op.
        yield* Deferred.await(hold.started);
        yield* fleet.cancel(attempt.requestId);
        yield* hold.release();

        const [r1, r2] = yield* Effect.all([Fiber.join(f1), Fiber.join(f2)]);
        expect(controls.revit.executionCount("s-pending", attempt.requestId)).toBe(1);
        expect(r1.outcome.kind).toBe("cancelled");
        expect(r2.outcome.kind).toBe("cancelled");
      }),
  );

  effectTest(
    "14. C8: cancel before pending session arrives returns racedSettled.dispatched with zero POST /op/run",
    () =>
      Effect.gen(function* () {
        const { controls, fleet } = yield* bootFleet("fleet-c8");
        const attempt = {
          requestId: "c8-pre-cancel",
          intentSha: sha256Hex("c8-intent"),
          sessionId: "s-pending-c8",
          key: "duct.size",
          body: { n: 1 },
          target: null,
          via: null,
        };

        // Add session to transport roster without yielding so `dispatch` parks on `sessionWaiters`
        // BEFORE `applyRoster` populates `sessions`.
        yield* controls.revit.addSession(makeSession("s-pending-c8", 1302));
        const dispatchFiber = yield* Effect.forkChild(fleet.dispatch(attempt), {
          startImmediately: true,
        });

        // Cancel BEFORE the session finishes opening -> populates `settledAttempts` with
        // `{ kind: "cancelled", notDispatched: true }`.
        yield* fleet.cancel(attempt.requestId);

        const result = yield* Fiber.join(dispatchFiber);
        expect(result.outcome).toEqual({ kind: "cancelled", notDispatched: true });
        expect(controls.revit.executionCount("s-pending-c8", attempt.requestId)).toBe(0);
      }),
  );

  effectTest(
    "15. D-010: RevitRead.native derives version from Revit document freshness (fence + changeRevision), ignoring volatile body fields and invalidating on DocumentChanged",
    () =>
      Effect.gen(function* () {
        const mem = createInMemoryTestLayer({ serviceName: "fleet-d010" });
        const encoder = new TextEncoder();
        let walkCall = 0;
        const sseQueue = yield* Queue.unbounded<string>();
        const s1 = makeSession("s-d010", 1401);
        yield* Queue.offer(
          sseQueue,
          sseSnapshot("inc-d010", 0, [
            {
              openId: "open-d010",
              key: DOC_KEY_1,
              title: "SnowdonHVAC.rvt",
              isActive: true,
              changeRevision: 7,
              keyEpoch: 1,
            },
          ]),
        );

        const customTransport = Layer.succeed(
          RevitTransport,
          RevitTransport.of({
            roster: Stream.make({ sessions: [s1], complete: true }).pipe(
              Stream.concat(Stream.never),
            ),
            events: () => Stream.fromQueue(sseQueue),
            exchange: (_sessionId, request) => {
              const payload = request.body ? JSON.parse(request.body) : {};
              walkCall += 1;
              const body =
                payload.key === "ducts.snapshot.walk"
                  ? {
                      document: {
                        title: "SnowdonHVAC.rvt",
                        readAt: `2026-12-12T10:00:0${walkCall}.000Z`,
                        elapsedMs: walkCall * 17,
                      },
                      walk: { elapsedMs: walkCall * 9 },
                      segments:
                        walkCall % 2 === 0 ? [{ id: 2 }, { id: 1 }] : [{ id: 1 }, { id: 2 }],
                      nodes:
                        walkCall % 2 === 0 ? [{ id: 20 }, { id: 10 }] : [{ id: 10 }, { id: 20 }],
                      issues:
                        walkCall % 2 === 0
                          ? [{ id: "b" }, { id: "a" }]
                          : [{ id: "a" }, { id: "b" }],
                    }
                  : { echoedKey: payload.key, call: walkCall };
              return Effect.succeed({
                status: 200,
                body: encoder.encode(
                  JSON.stringify({
                    requestId: payload.requestId,
                    key: payload.key,
                    verdict: "ok",
                    result: body,
                  }),
                ),
              });
            },
          }),
        );

        const fullLayer = fleetLayer.pipe(
          Layer.provideMerge(Layer.mergeAll(mem.layer, customTransport)),
        );
        const ctx = yield* Layer.build(fullLayer);
        const fleet = Context.get(ctx, RevitFleet);
        const read = Context.get(ctx, RevitRead);

        const eventQueue = yield* Queue.unbounded<FleetEvent>();
        yield* fleet.events.pipe(
          Stream.runForEach((ev) => Queue.offer(eventQueue, ev).pipe(Effect.asVoid)),
          Effect.forkScoped,
        );
        yield* nextEventMatching(
          eventQueue,
          (e) => e.type === "roster" && e.roster.documents.some((d) => d.act.key === DOC_KEY_1),
        );

        const depsLayer = Layer.succeed(
          FeedDeps,
          FeedDeps.of({ record: () => Effect.void, consume: () => Effect.void }),
        );
        const identityLayer = Layer.succeed(RequestIdentity, {
          requestId: "req-d010",
          caller: { kind: "human", via: "local" },
          readOnly: true,
        });
        const readEnv = Layer.mergeAll(depsLayer, identityLayer);

        const r1 = yield* read
          .native("ducts.snapshot.walk", {
            via: null,
            request: {} as never,
            target: { kind: "document", key: DOC_KEY_1 },
          })
          .pipe(Effect.provide(readEnv));
        const r2 = yield* read
          .native("ducts.snapshot.walk", {
            via: null,
            request: {} as never,
            target: { kind: "document", key: DOC_KEY_1 },
          })
          .pipe(Effect.provide(readEnv));

        // Consecutive calls return different volatile timing/order bodies yet IDENTICAL version!
        expect(r1.body).not.toEqual(r2.body);
        expect(r1.version).toBe("doc:inc-d010:open-d010:1:7");
        expect(r2.version).toBe(r1.version);

        // Emit a real DocumentChanged event bumping changeRevision 7 -> 8.
        yield* Queue.offer(
          sseQueue,
          sseSnapshot(
            "inc-d010",
            1,
            [
              {
                openId: "open-d010",
                key: DOC_KEY_1,
                title: "SnowdonHVAC.rvt",
                isActive: true,
                changeRevision: 8,
                keyEpoch: 1,
              },
            ],
            { event: "DocumentChanged" },
          ),
        );
        yield* nextEventMatching(
          eventQueue,
          (e) => e.type === "document-changed" && e.document.changeRevision === 8,
        );

        const r3 = yield* read
          .native("ducts.snapshot.walk", {
            via: null,
            request: {} as never,
            target: { kind: "document", key: DOC_KEY_1 },
          })
          .pipe(Effect.provide(readEnv));
        expect(r3.version).toBe("doc:inc-d010:open-d010:1:8");
        expect(r3.version).not.toBe(r1.version);

        // Re-check helper parity with FleetDocument & RevitSessionRef.
        const roster = yield* fleet.roster;
        expect(r3.version).toBe(documentFreshnessVersion(roster.documents[0]!));

        const sessionRead = yield* read
          .native("revit.read.commands.list", {
            via: "route:capabilities.find",
            request: {},
            target: { kind: "session", session: s1.sessionId },
          })
          .pipe(Effect.provide(readEnv));
        expect(sessionRead.version).toBe(sessionFreshnessVersion(s1));
      }),
  );

  const opening = makeAct(DOC_KEY_1, "inc-d010", "open-d010");
  for (const [confirmation, replyFields, expected] of [
    ["matching ranOn", { ranOn: opening }, "Success"],
    ["omitted ranOn", {}, "Success"],
    ["null ranOn", { ranOn: null }, "Failure"],
    ["malformed ranOn", { ranOn: { key: opening.key } }, "Failure"],
    ["different document key", { ranOn: { ...opening, key: DOC_KEY_2 } }, "Failure"],
    ["different opening", { ranOn: makeAct(DOC_KEY_1, "inc-d010", "reopened") }, "Failure"],
  ] as const) {
    effectTest(`D-010: project.home.get with ${confirmation} → ${expected}`, () =>
      Effect.gen(function* () {
        const session = makeSession("s-d010", 1401);
        const row = {
          openId: opening.fence.openId,
          key: opening.key,
          source: opening.key,
          title: "Clinic.rvt",
          isActive: true,
          changeRevision: 7,
        };
        const before = "/projects/original";
        const body = { path: "/projects/returned" };
        const frames = yield* Queue.unbounded<string>();
        yield* Queue.offer(
          frames,
          sseSnapshot(opening.fence.incarnationId, 0, [{ ...row, projectHome: before }]),
        );
        const transport = Layer.succeed(
          RevitTransport,
          RevitTransport.of({
            roster: Stream.make({ sessions: [session], complete: true }).pipe(
              Stream.concat(Stream.never),
            ),
            events: () => Stream.fromQueue(frames),
            exchange: (_sessionId, request) => {
              const { requestId, key, target } = JSON.parse(request.body!);
              expect(target).toEqual(opening);
              // SDK beta.242 OpRoutes.Frame emits the base fields and omits ranOn.
              const frame = {
                requestId,
                key,
                verdict: "ok",
                result: body,
                touched: { kind: "none" },
                ...replyFields,
              };
              return Effect.succeed({
                status: 200,
                body: new TextEncoder().encode(JSON.stringify(frame)),
              });
            },
          }),
        );
        const mem = createInMemoryTestLayer({ serviceName: "fleet-d010-fence" });
        const ctx = yield* Layer.build(
          fleetLayer.pipe(Layer.provide(Layer.mergeAll(mem.layer, transport))),
        );
        const fleet = Context.get(ctx, RevitFleet);
        yield* fleet.events.pipe(
          Stream.filter((event) => event.type === "roster" && event.roster.documents.length === 1),
          Stream.runHead,
        );
        const originalRoster = yield* fleet.roster;
        const answer = yield* Context.get(ctx, RevitRead)
          .native("project.home.get", {
            via: null,
            request: {},
            target: { kind: "document", ...opening },
          })
          .pipe(
            Effect.provideService(FeedDeps, {
              record: () => Effect.void,
              consume: () => Effect.void,
            }),
            Effect.provideService(RequestIdentity, {
              requestId: "req-d010",
              caller: { kind: "human", via: "local" },
              readOnly: true,
            }),
            Effect.result,
          );
        if (expected === "Success") {
          expect(answer).toMatchObject({
            _tag: "Success",
            success: { body, version: "doc:inc-d010:open-d010:1:7" },
          });
        } else {
          expect(answer).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "Refused", problem: "stale-fence", status: 409 },
          });
          expect(yield* fleet.roster).toEqual(originalRoster);
        }
        const expectedHome = expected === "Success" ? body.path : before;
        expect((yield* fleet.roster).documents[0]!.projectHome).toBe(expectedHome);

        // Refresh without a home so each snapshot exposes the cached path for its own opening.
        for (const [seq, key, openId, keyEpoch, home] of [
          [1, opening.key, row.openId, 1, expectedHome],
          [2, DOC_KEY_2, row.openId, 1, undefined],
          [3, opening.key, "reopened", 1, undefined],
          [4, opening.key, row.openId, 2, undefined],
        ] as const) {
          yield* Queue.offer(
            frames,
            sseSnapshot(
              opening.fence.incarnationId,
              seq,
              [{ ...row, key, openId, keyEpoch, changeRevision: row.changeRevision + seq }],
              { event: "snapshot" },
            ),
          );
          yield* fleet.events.pipe(
            Stream.filter(
              (event) =>
                event.type === "roster" &&
                event.roster.documents[0]?.changeRevision === row.changeRevision + seq,
            ),
            Stream.runHead,
          );
          expect((yield* fleet.roster).documents[0]!.projectHome).toBe(home);
        }
      }),
    );
  }

  effectTest(
    "16. P-109: RevitRead.native stamps pre-dispatch document revision so an in-flight DocumentChanged never mislabels revision 1 data as revision 2",
    () =>
      Effect.gen(function* () {
        const mem = createInMemoryTestLayer({ serviceName: "fleet-p109" });
        const encoder = new TextEncoder();
        const sseQueue = yield* Queue.unbounded<string>();
        const s1 = makeSession("s-p109", 1402);
        yield* Queue.offer(
          sseQueue,
          sseSnapshot("inc-p109", 0, [
            {
              openId: "open-p109",
              key: DOC_KEY_1,
              title: "SnowdonHVAC.rvt",
              isActive: true,
              changeRevision: 1,
              keyEpoch: 1,
            },
          ]),
        );

        const firstReadStarted = yield* Deferred.make<void>();
        const releaseFirstRead = yield* Deferred.make<void>();
        let callIndex = 0;

        const customTransport = Layer.succeed(
          RevitTransport,
          RevitTransport.of({
            roster: Stream.make({ sessions: [s1], complete: true }).pipe(
              Stream.concat(Stream.never),
            ),
            events: () => Stream.fromQueue(sseQueue),
            exchange: (_sessionId, request) =>
              Effect.gen(function* () {
                const payload = request.body ? JSON.parse(request.body) : {};
                callIndex += 1;
                const currentCall = callIndex;
                if (currentCall === 1) {
                  yield* Deferred.succeed(firstReadStarted, undefined);
                  yield* Deferred.await(releaseFirstRead);
                }
                return {
                  status: 200,
                  body: encoder.encode(
                    JSON.stringify({
                      requestId: payload.requestId,
                      key: payload.key,
                      verdict: "ok",
                      result: { observedCall: currentCall },
                    }),
                  ),
                };
              }),
          }),
        );

        const fullLayer = fleetLayer.pipe(
          Layer.provideMerge(Layer.mergeAll(mem.layer, customTransport)),
        );
        const ctx = yield* Layer.build(fullLayer);
        const fleet = Context.get(ctx, RevitFleet);
        const read = Context.get(ctx, RevitRead);

        const eventQueue = yield* Queue.unbounded<FleetEvent>();
        yield* fleet.events.pipe(
          Stream.runForEach((ev) => Queue.offer(eventQueue, ev).pipe(Effect.asVoid)),
          Effect.forkScoped,
        );
        yield* nextEventMatching(
          eventQueue,
          (e) => e.type === "roster" && e.roster.documents.some((d) => d.act.key === DOC_KEY_1),
        );

        const readEnv = Layer.mergeAll(
          Layer.succeed(
            FeedDeps,
            FeedDeps.of({ record: () => Effect.void, consume: () => Effect.void }),
          ),
          Layer.succeed(RequestIdentity, {
            requestId: "req-p109",
            caller: { kind: "human", via: "local" },
            readOnly: true,
          }),
        );

        // Start native read at changeRevision 1 and wait until it is in-flight on transport.
        const inFlightFiber = yield* Effect.forkChild(
          read
            .native("ducts.snapshot.walk", {
              via: null,
              request: {} as never,
              target: { kind: "document", key: DOC_KEY_1 },
            })
            .pipe(Effect.provide(readEnv)),
          { startImmediately: true },
        );
        yield* Deferred.await(firstReadStarted);

        // Emit DocumentChanged bumping changeRevision 1 -> 2 WHILE the first read is still in-flight!
        yield* Queue.offer(
          sseQueue,
          sseSnapshot(
            "inc-p109",
            1,
            [
              {
                openId: "open-p109",
                key: DOC_KEY_1,
                title: "SnowdonHVAC.rvt",
                isActive: true,
                changeRevision: 2,
                keyEpoch: 1,
              },
            ],
            { event: "DocumentChanged" },
          ),
        );
        yield* nextEventMatching(
          eventQueue,
          (e) => e.type === "document-changed" && e.document.changeRevision === 2,
        );
        expect((yield* fleet.roster).documents[0]!.changeRevision).toBe(2);

        // Release the in-flight read -> MUST still carry pre-dispatch revision `:1`, NEVER `:2`!
        yield* Deferred.succeed(releaseFirstRead, undefined);
        const inFlightAnswer = yield* Fiber.join(inFlightFiber);
        expect(inFlightAnswer.version).toBe("doc:inc-p109:open-p109:1:1");

        // A subsequent read admitted after DocumentChanged carries `:2`, distinct from the in-flight read.
        const postChangeAnswer = yield* read
          .native("ducts.snapshot.walk", {
            via: null,
            request: {} as never,
            target: { kind: "document", key: DOC_KEY_1 },
          })
          .pipe(Effect.provide(readEnv));
        expect(postChangeAnswer.version).toBe("doc:inc-p109:open-p109:1:2");
        expect(postChangeAnswer.version).not.toBe(inFlightAnswer.version);
      }),
  );

  effectTest(
    "17. D-012: RevitFleet.dispatch serializes via onto /op/run wire body when set and omits via when null or whitespace",
    () =>
      Effect.gen(function* () {
        const mem = createInMemoryTestLayer({ serviceName: "fleet-d012" });
        const encoder = new TextEncoder();
        const capturedWireBodies: Array<Record<string, unknown>> = [];
        const s1 = makeSession("s-d012", 1501);

        const capturingTransport = Layer.succeed(
          RevitTransport,
          RevitTransport.of({
            roster: Stream.make({ sessions: [s1], complete: true }).pipe(
              Stream.concat(Stream.never),
            ),
            events: () => Stream.never,
            exchange: (_sessionId, request) => {
              const parsed = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
              capturedWireBodies.push(parsed);
              return Effect.succeed({
                status: 200,
                body: encoder.encode(
                  JSON.stringify({
                    requestId: parsed.requestId,
                    key: parsed.key,
                    verdict: "ok",
                    result: { seenVia: parsed.via ?? null },
                  }),
                ),
              });
            },
          }),
        );

        const ctx = yield* Layer.build(
          fleetLayer.pipe(Layer.provideMerge(Layer.mergeAll(mem.layer, capturingTransport))),
        );
        const fleet = Context.get(ctx, RevitFleet);

        // 1. Non-empty derived command `via` is serialized onto the `/op/run` wire body.
        const derivedRes = yield* fleet.dispatch({
          requestId: "d012-derived",
          intentSha: sha256Hex("d012-derived"),
          sessionId: s1.sessionId,
          key: "ducts.apply",
          body: { store: { version: 1 } },
          target: null,
          via: "sheet.apply",
        });
        expect(derivedRes.outcome).toEqual({
          kind: "succeeded",
          result: { seenVia: "sheet.apply" },
        });

        // 2. Direct dispatch (`via: null`) MUST omit `"via"` completely from wire JSON.
        const directRes = yield* fleet.dispatch({
          requestId: "d012-direct",
          intentSha: sha256Hex("d012-direct"),
          sessionId: s1.sessionId,
          key: "ducts.apply",
          body: { store: { version: 1 } },
          target: null,
          via: null,
        });
        expect(directRes.outcome).toEqual({
          kind: "succeeded",
          result: { seenVia: null },
        });

        // 3. Whitespace-only `via` MUST also omit `"via"` so empty strings never cross the bridge.
        const blankRes = yield* fleet.dispatch({
          requestId: "d012-blank",
          intentSha: sha256Hex("d012-blank"),
          sessionId: s1.sessionId,
          key: "ducts.apply",
          body: {},
          target: null,
          via: "   ",
        });
        expect(blankRes.outcome).toEqual({
          kind: "succeeded",
          result: { seenVia: null },
        });

        expect(capturedWireBodies).toHaveLength(3);
        expect(Object.hasOwn(capturedWireBodies[0]!, "via")).toBe(true);
        expect(capturedWireBodies[0]!.via).toBe("sheet.apply");
        expect(Object.hasOwn(capturedWireBodies[1]!, "via")).toBe(false);
        expect(Object.hasOwn(capturedWireBodies[2]!, "via")).toBe(false);
      }),
  );

  effectTest(
    "18. D-015: RevitRead.native forwards its caller's via onto the /op/run wire (Revit's OpCallGate admits the internal command list) and omits it for via: null",
    () =>
      Effect.gen(function* () {
        const mem = createInMemoryTestLayer({ serviceName: "fleet-d015" });
        const encoder = new TextEncoder();
        const sseQueue = yield* Queue.unbounded<string>();
        const s1 = makeSession("s-d015", 1601);
        yield* Queue.offer(
          sseQueue,
          sseSnapshot("inc-d015", 0, [
            {
              openId: "open-d015",
              key: DOC_KEY_1,
              title: "Clinic.rvt",
              isActive: true,
              changeRevision: 1,
              keyEpoch: 1,
            },
          ]),
        );
        const sent: Array<{ path: string; key: unknown; hasVia: boolean; via: unknown }> = [];
        const gatedTransport = Layer.succeed(
          RevitTransport,
          RevitTransport.of({
            roster: Stream.make({ sessions: [s1], complete: true }).pipe(
              Stream.concat(Stream.never),
            ),
            events: () => Stream.fromQueue(sseQueue),
            exchange: (_sessionId, request) => {
              const wire = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
              const via = wire[BridgeWireFields.Via];
              sent.push({
                path: request.path,
                key: wire[BridgeWireFields.Key],
                hasVia: Object.hasOwn(wire, BridgeWireFields.Via),
                via,
              });
              // Revit's `OpCallGate.Require` for `Internal = true` (RevitDataRequestService.cs).
              const internal = wire[BridgeWireFields.Key] === "revit.read.commands.list";
              const admitted = !internal || (typeof via === "string" && via.trim() !== "");
              return Effect.succeed({
                status: admitted ? 200 : 400,
                body: encoder.encode(
                  JSON.stringify(
                    admitted
                      ? {
                          requestId: wire[BridgeWireFields.RequestId],
                          key: wire[BridgeWireFields.Key],
                          verdict: "ok",
                          result: { seenVia: via ?? null },
                        }
                      : {
                          requestId: wire[BridgeWireFields.RequestId],
                          key: wire[BridgeWireFields.Key],
                          verdict: "failed",
                          code: "BadRequest",
                          detail:
                            "'revit.read.commands.list' is internal; invoke its derived command.",
                        },
                  ),
                ),
              });
            },
          }),
        );
        const ctx = yield* Layer.build(
          fleetLayer.pipe(Layer.provideMerge(Layer.mergeAll(mem.layer, gatedTransport))),
        );
        const fleet = Context.get(ctx, RevitFleet);
        const read = Context.get(ctx, RevitRead);
        const eventQueue = yield* Queue.unbounded<FleetEvent>();
        yield* fleet.events.pipe(
          Stream.runForEach((ev) => Queue.offer(eventQueue, ev).pipe(Effect.asVoid)),
          Effect.forkScoped,
        );
        yield* nextEventMatching(
          eventQueue,
          (e) => e.type === "roster" && e.roster.documents.some((d) => d.act.key === DOC_KEY_1),
        );
        const readEnv = Layer.mergeAll(
          Layer.succeed(
            FeedDeps,
            FeedDeps.of({ record: () => Effect.void, consume: () => Effect.void }),
          ),
          Layer.succeed(RequestIdentity, {
            requestId: "req-d015",
            caller: { kind: "human", via: "local" },
            readOnly: true,
          }),
        );
        const target = { kind: "document", key: DOC_KEY_1 } as const;

        // 1. The catalogue's provenance crosses the wire and the gate admits the internal read.
        const admitted = yield* read
          .native("revit.read.commands.list", {
            request: {},
            target,
            via: "route:capabilities.find",
          })
          .pipe(Effect.provide(readEnv));
        expect(admitted.body).toEqual({ seenVia: "route:capabilities.find" });

        // 2. `via: null` (a public read, or a dynamic `/call`) omits the field entirely...
        const publicRead = yield* read
          .native("rooms.roster", { request: {}, target, via: null })
          .pipe(Effect.provide(readEnv));
        expect(publicRead.body).toEqual({ seenVia: null });

        // 3. ...so the same internal read without provenance is refused by the gate, not bypassed.
        const refused = yield* Effect.result(
          read
            .native("revit.read.commands.list" as CatalogReadKey, {
              request: {} as never,
              target,
              via: null,
            })
            .pipe(Effect.provide(readEnv)),
        );
        expect(refused._tag).toBe("Failure");
        if (refused._tag === "Failure") {
          expect(refused.failure.problem).toBe("native.failed");
          expect(refused.failure.message).toContain("is internal; invoke its derived command.");
        }

        expect(sent).toEqual([
          {
            path: BridgeWireRoutes.OpRun,
            key: "revit.read.commands.list",
            hasVia: true,
            via: "route:capabilities.find",
          },
          { path: BridgeWireRoutes.OpRun, key: "rooms.roster", hasVia: false, via: undefined },
          {
            path: BridgeWireRoutes.OpRun,
            key: "revit.read.commands.list",
            hasVia: false,
            via: undefined,
          },
        ]);
      }),
  );
});

// Chadds R25 dense IFC: `revit.detail.space-scene` ran 65-70 s while Revit answered every
// `GET /op/:id` with `started`, yet the fleet settled `unknown` at 63.5 s because live
// heartbeats spent the same budget as transport-loss recovery.
describe("Live settlement is bounded separately from transport-loss recovery", () => {
  const POLL = "250 millis";
  const encoder = new TextEncoder();
  const frame = (requestId: string, verdict: string, extra: Record<string, unknown> = {}) => ({
    status: 200,
    body: encoder.encode(JSON.stringify({ requestId, key: "revit.slow", verdict, ...extra })),
  });

  type Script = {
    readonly post: (requestId: string) => Effect.Effect<ReturnType<typeof frame>, TransportLost>;
    readonly get: (
      requestId: string,
      n: number,
    ) => Effect.Effect<ReturnType<typeof frame>, TransportLost>;
    readonly cancel?: (requestId: string) => ReturnType<typeof frame>;
  };

  const scriptedFleet = (
    serviceName: string,
    script: Script,
    limits: Partial<RevitFleetLimitsConfig>,
  ) =>
    Effect.gen(function* () {
      const mem = createInMemoryTestLayer({ serviceName });
      const gets = new Map<string, number>();
      const transport = Layer.effect(
        RevitTransport,
        Effect.gen(function* () {
          const base = yield* RevitTransport;
          return RevitTransport.of({
            roster: base.roster,
            events: base.events,
            exchange: (sessionId, request) =>
              Effect.gen(function* () {
                if (request.method === "POST" && request.path === BridgeWireRoutes.OpRun) {
                  const { requestId } = JSON.parse(request.body ?? "{}") as { requestId: string };
                  return yield* script.post(requestId);
                }
                if (request.method === "GET" && request.path === sdkOpPath("slow")) {
                  const n = (gets.get("slow") ?? 0) + 1;
                  gets.set("slow", n);
                  return yield* script.get("slow", n);
                }
                if (
                  request.method === "POST" &&
                  request.path === sdkOpCancelPath("slow") &&
                  script.cancel
                )
                  return script.cancel("slow");
                return yield* base.exchange(sessionId, request);
              }),
          });
        }),
      ).pipe(Layer.provide(mem.layer));
      const ctx = yield* Layer.build(
        fleetLayer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              mem.layer,
              transport,
              Layer.succeed(RevitFleetLimits, {
                ...RevitFleetLimits.defaultValue(),
                pollDelay: POLL,
                ...limits,
              }),
            ),
          ),
        ),
      );
      yield* mem.controls.revit.addSession(makeSession("s1", 4242));
      const fleet = Context.get(ctx, RevitFleet);
      const run = yield* Effect.forkChild(
        fleet.dispatch({
          requestId: "slow",
          intentSha: sha256Hex("slow"),
          sessionId: "s1",
          key: "revit.slow",
          body: {},
          target: null,
          via: null,
        }),
      );
      return { fleet, controls: mem.controls, run, gets };
    });

  /** Advance one poll at a time until the dispatch settles; returns the polls it took. */
  const settle = <A, E>(run: Fiber.Fiber<A, E>, maxPolls: number) =>
    Effect.gen(function* () {
      for (let i = 0; i <= maxPolls; i++) {
        yield* Effect.yieldNow;
        if (run.pollUnsafe()) return { value: yield* Fiber.join(run), polls: i };
        yield* TestClock.adjust(POLL);
      }
      return yield* Effect.die(new Error(`dispatch still unsettled after ${maxPolls} polls`));
    });

  const lost = new TransportLost({ sessionId: "s1", sent: "uncertain" });

  effectTest(
    "a. POST times out, then Revit answers `started` far past maxSettlementPolls: waits and succeeds",
    () =>
      Effect.gen(function* () {
        const { run, gets } = yield* scriptedFleet(
          "live-long-started",
          {
            post: () => Effect.fail(lost),
            get: (id, n) =>
              Effect.succeed(n <= 20 ? frame(id, "started") : frame(id, "ok", { result: { n } })),
          },
          { maxSettlementPolls: 2 },
        );
        const { value } = yield* settle(run, 40);
        expect(value.outcome).toEqual({ kind: "succeeded", result: { n: 21 } });
        expect(gets.get("slow")).toBe(21);
      }),
  );

  effectTest(
    "b. transport lost after admission still settles unknown after maxSettlementPolls consecutive losses",
    () =>
      Effect.gen(function* () {
        const { run, gets } = yield* scriptedFleet(
          "live-transport-lost",
          { post: (id) => Effect.succeed(frame(id, "started")), get: () => Effect.fail(lost) },
          { maxSettlementPolls: 2 },
        );
        const { value } = yield* settle(run, 10);
        expect(value.outcome).toMatchObject({ kind: "unknown", dispatched: true });
        if (value.outcome.kind === "unknown")
          expect(value.outcome.message).toContain("Transport lost while settling");
        expect(gets.get("slow")).toBe(3);
      }),
  );

  effectTest(
    "c. a live `started` frame resets the loss counter: interleaved losses never exhaust recovery",
    () =>
      Effect.gen(function* () {
        const { run } = yield* scriptedFleet(
          "live-interleaved",
          {
            post: (id) => Effect.succeed(frame(id, "started")),
            // lost, lost, started, lost, lost, started, ... then ok: 12 losses total, never 3 in a row.
            get: (id, n) =>
              n > 18
                ? Effect.succeed(frame(id, "ok", { result: null }))
                : n % 3 === 0
                  ? Effect.succeed(frame(id, "started"))
                  : Effect.fail(lost),
          },
          { maxSettlementPolls: 2 },
        );
        const { value } = yield* settle(run, 40);
        expect(value.outcome.kind).toBe("succeeded");
      }),
  );

  effectTest("d. a never-settling live attempt still ends at maxLiveWait", () =>
    Effect.gen(function* () {
      const { run } = yield* scriptedFleet(
        "live-ceiling",
        {
          post: (id) => Effect.succeed(frame(id, "started")),
          get: (id) => Effect.succeed(frame(id, "started")),
        },
        { maxSettlementPolls: 2, maxLiveWait: "2 seconds" },
      );
      const { value, polls } = yield* settle(run, 20);
      expect(value.outcome).toMatchObject({ kind: "unknown", dispatched: true });
      if (value.outcome.kind === "unknown")
        expect(value.outcome.message).toContain("still running");
      expect(polls).toBe(8);
    }),
  );

  effectTest("e. session death settles a live attempt without another poll", () =>
    Effect.gen(function* () {
      const { run, controls } = yield* scriptedFleet(
        "live-session-death",
        {
          post: (id) => Effect.succeed(frame(id, "started")),
          get: (id) => Effect.succeed(frame(id, "started")),
        },
        { maxSettlementPolls: 2 },
      );
      yield* TestClock.adjust(POLL);
      yield* TestClock.adjust(POLL);
      expect(run.pollUnsafe()).toBeUndefined();
      yield* controls.revit.setRoster({ sessions: [], complete: true });
      const { value, polls } = yield* settle(run, 4);
      expect(value.outcome).toMatchObject({ kind: "unknown", dispatched: true });
      if (value.outcome.kind === "unknown")
        expect(value.outcome.message).toContain("worker stopped");
      expect(polls).toBe(0);
    }),
  );

  effectTest("f. cancel settles a live attempt once Revit confirms it", () =>
    Effect.gen(function* () {
      let cancelled = false;
      const { run, fleet } = yield* scriptedFleet(
        "live-cancel",
        {
          post: (id) => Effect.succeed(frame(id, "started")),
          get: (id) =>
            Effect.succeed(
              cancelled
                ? frame(id, "cancelled", { code: "CancelledCooperatively" })
                : frame(id, "started"),
            ),
          cancel: (id) => {
            cancelled = true;
            return frame(id, "cancelled", { code: "CancelledCooperatively" });
          },
        },
        { maxSettlementPolls: 2 },
      );
      for (let i = 0; i < 10; i++) yield* TestClock.adjust(POLL);
      expect(run.pollUnsafe()).toBeUndefined();
      yield* Effect.forkChild(fleet.cancel("slow"));
      const { value, polls } = yield* settle(run, 4);
      expect(value.outcome.kind).toBe("cancelled");
      expect(polls).toBeLessThanOrEqual(1);
    }),
  );

  effectTest(
    "g. after cancel, `started` heartbeats no longer extend the wait: bounded by maxSettlementPolls",
    () =>
      Effect.gen(function* () {
        const { run, fleet } = yield* scriptedFleet(
          "live-cancel-ignored",
          {
            post: (id) => Effect.succeed(frame(id, "started")),
            get: (id) => Effect.succeed(frame(id, "started")),
            cancel: (id) => frame(id, "started", { code: BridgeWireCodes.StillRunning }),
          },
          { maxSettlementPolls: 2 },
        );
        for (let i = 0; i < 10; i++) yield* TestClock.adjust(POLL);
        expect(run.pollUnsafe()).toBeUndefined();
        yield* Effect.forkChild(fleet.cancel("slow"));
        const { value, polls } = yield* settle(run, 6);
        expect(value.outcome).toMatchObject({ kind: "unknown", dispatched: true });
        expect(polls).toBeLessThanOrEqual(3);
      }),
  );
});
