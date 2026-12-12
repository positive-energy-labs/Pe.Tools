import {
  documentKeySchema,
  feedDep,
  type DocumentActTarget,
  type DocumentKey,
  type FeedDep,
} from "@pe/host-contracts/agent";
import { Context, Deferred, Effect, Fiber, Layer, Option, Queue, Ref, Stream } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, describe, expect } from "vite-plus/test";
import {
  fleetLayer,
  makeRevitOps,
  RevitFleet,
  RevitRead,
  type FleetEvent,
} from "../src/fleet/index.ts";
import { BlobStore, RequestIdentity, sha256Hex, type RevitSessionRef } from "../src/index.ts";
import { FeedDeps } from "../src/services.ts";
import { effectTest } from "./effect-test.ts";
import { createInMemoryTestLayer, decodeWireJson } from "./in-memory-layer.ts";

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
      fence: { incarnationId, openId: d.openId, keyEpoch: d.keyEpoch ?? 1 },
      title: d.title,
      isActive: d.isActive,
      changeRevision: d.changeRevision,
    })),
    ...(options?.removedOpenIds ? { removedOpenIds: options.removedOpenIds } : {}),
  });

const bootFleet = (serviceName: string) =>
  Effect.gen(function* () {
    const mem = createInMemoryTestLayer({ serviceName });
    const fullLayer = fleetLayer.pipe(Layer.provideMerge(mem.layer));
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
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(url)) {
        throw new Error(`Gate 3 forbids loopback self-HTTP: ${url}`);
      }
      return originalFetch(input, init);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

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

        // Cancel queued op-2 BEFORE dispatch — settles immediately as refused without touching Revit.
        yield* fleet.cancel("op-2");
        const op2Result = yield* Fiber.join(op2Fiber);
        expect(op2Result.outcome.kind).toBe("refused");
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
        });
        expect(notSent.outcome.kind).toBe("refused");
        expect(notSent.evidence).toBeNull();
        expect(controls.revit.executionCount("s1", "fail-notsent")).toBe(0);

        // 3c. Transport drop AFTER admission -> honest unknown (never retried), then opState recovers + persists evidence.
        controls.revit.failNextExchange("s1", "uncertain", { admitBeforeFail: true });
        const lost = yield* fleet.dispatch({
          requestId: "recover-1",
          intentSha: sha256Hex("recover-1"),
          sessionId: "s1",
          key: "ducts.apply",
          body: {},
          target: null,
        });
        expect(lost.outcome.kind).toBe("unknown");
        if (lost.outcome.kind === "unknown") expect(lost.outcome.dispatched).toBe(true);
        expect(lost.evidence).toBeNull();
        expect(controls.revit.executionCount("s1", "recover-1")).toBe(1);

        const recovered = yield* fleet.opState("s1", "recover-1");
        expect(recovered.outcome).toEqual({
          kind: "succeeded",
          result: { echoedKey: "ducts.apply", recovered: true },
        });
        expect(recovered.evidence).not.toBeNull();
        const blobBytes = yield* blobs.get(recovered.evidence!.sha256);
        expect(Option.isSome(blobBytes)).toBe(true);
        if (Option.isSome(blobBytes)) {
          expect(sha256Hex(blobBytes.value)).toBe(recovered.evidence!.sha256);
        }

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
            sessionId: "s1",
            act: makeAct(DOC_KEY_1, "inc-1", "open-1", 1),
            title: "Hospital.rvt",
            isActive: true,
            changeRevision: 1,
          },
        ]);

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

        // Roster update with `complete: false` and empty sessions MUST preserve s1 & doc-1 (absence != death).
        yield* controls.revit.setRoster({ sessions: [], complete: false });
        yield* nextEventMatching(
          eventQueue,
          (e) => e.type === "roster" && e.roster.complete === false,
        );
        const preserved = yield* fleet.roster;
        expect(preserved.sessions.map((s) => s.sessionId)).toEqual(["s1"]);
        expect(preserved.documents).toHaveLength(1);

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
    "5. RevitRead records canonical FeedDeps, enforces fences, and supports RevitOps",
    () =>
      Effect.gen(function* () {
        const { controls, fleet, read } = yield* bootFleet("fleet-read");
        const recordedDeps = yield* Ref.make<ReadonlyArray<FeedDep>>([]);
        const depsLayer = Layer.succeed(
          FeedDeps,
          FeedDeps.of({
            record: (dep) => Ref.update(recordedDeps, (list) => [...list, dep]),
          }),
        );
        const identityLayer = Layer.succeed(RequestIdentity, {
          requestId: "req-read-1",
          caller: { kind: "human", via: "local" },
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

        // Typed RevitOps client works over RevitFleet + RevitRead.
        const ops = yield* makeRevitOps.pipe(
          Effect.provide(
            Layer.mergeAll(Layer.succeed(RevitFleet, fleet), Layer.succeed(RevitRead, read)),
          ),
        );
        const typedReply = yield* ops.dispatch("revit.read.commands.list", {
          requestId: "typed-1",
          sessionId: "s1",
          body: {},
          target: makeAct(DOC_KEY_1, "inc-5", "open-5", 2),
        });
        expect(typedReply.outcome.kind).toBe("succeeded");
        expect(typedReply.ranOn).toEqual(makeAct(DOC_KEY_1, "inc-5", "open-5", 2));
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
      });
      const resB = yield* b.fleet.dispatch({
        requestId: "same-req-id",
        intentSha: sha256Hex("intent-b"),
        sessionId: "shared-id",
        key: "op.b",
        body: {},
        target: null,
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
});
