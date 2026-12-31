import revitAnswers from "./project-home-answers.json" with { type: "json" };
import {
  documentKeySchema,
  feedDep,
  type DocumentActTarget,
  type DocumentKey,
  type FeedDep,
} from "@pe/host-contracts/agent";
import type { CatalogReadKey } from "@pe/host-contracts/agent/handle";
import {
  ERROR_CODES,
  SSE_EVENT_TYPES,
  type JsonValue,
  type OpEnvelope,
  type OpRequestEnvelope,
  type OpsCancelResult,
  type SseEventEnvelope,
  type TrackedDocumentSummary,
} from "@positive-energy/sdk-client/protocol";
import {
  Clock,
  Context,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Logger,
  Option,
  Queue,
  Ref,
  Stream,
} from "effect";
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
import { buildOpRequestEnvelope } from "../src/fleet/wire.ts";
import { dispatchRead } from "../src/fleet/revit-read.ts";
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
import {
  createInMemoryTestLayer,
  decodeWireJson,
  makeOpEnvelope,
  makeSseEvent,
  makeTrackedDoc,
} from "./in-memory-layer.ts";
import {
  classifyOpEnvelope,
  decodeLineagePayload,
  PE_TOOLS_PRODUCT_ID,
  trackedDocumentToFleet,
} from "../src/fleet/wire.ts";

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
  keyEpoch = 0,
): DocumentActTarget => ({
  key,
  fence: { incarnationId, openId, keyEpoch },
});

const docEvent = (
  incarnationId: string,
  seq: number,
  doc: {
    readonly openSequence: number;
    readonly key: DocumentKey;
    readonly title: string;
    readonly isActive: boolean;
    readonly changeRevision: number;
  },
  eventType: string = SSE_EVENT_TYPES.docOpened,
): SseEventEnvelope =>
  makeSseEvent(
    seq + 1,
    eventType,
    makeTrackedDoc({
      key: doc.key,
      openIncarnationId: incarnationId,
      openSequence: doc.openSequence,
      revisionSequence: doc.changeRevision,
      title: doc.title,
      isActive: doc.isActive,
    }) as never,
  );

const unknownRequestEnvelope = (requestId: string): OpEnvelope =>
  makeOpEnvelope({
    requestId,
    opName: "op.unknown",
    verdict: "rejected",
    error: {
      code: ERROR_CODES.OP_NOT_FOUND,
      message: `Unknown request '${requestId}'.`,
      retryable: false,
    },
  });

const cancelResult = (
  requestId: string,
  opts: {
    readonly cancelRequested?: boolean;
    readonly alreadySettled?: boolean;
    readonly currentEnvelope?: OpEnvelope | null;
  } = {},
): OpsCancelResult => ({
  requestId,
  productId: PE_TOOLS_PRODUCT_ID,
  cancelRequested: opts.cancelRequested ?? false,
  alreadySettled: opts.alreadySettled ?? false,
  ...(opts.currentEnvelope !== undefined ? { currentEnvelope: opts.currentEnvelope } : {}),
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
  for (const scenario of [
    "events delayed",
    "versioned and unversioned reads",
    "queued behind write",
    "reviewed",
    "reopened",
    "key epoch changed",
  ]) {
    effectTest(`dispatch fence: ${scenario}`, () =>
      Effect.gen(function* () {
        const {
          controls: { revit },
          fleet,
        } = yield* bootFleet("dispatch-fence");
        const events = yield* Queue.unbounded<FleetEvent>();
        yield* fleet.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const initial = {
          key: DOC_KEY_1,
          openIncarnationId: "inc-1",
          openSequence: 1,
          revisionSequence: 16,
        };
        yield* revit.setDocs("s1", [makeTrackedDoc(initial)]);
        yield* revit.addSession(makeSession("s1", 101));
        yield* nextEventMatching(
          events,
          (e) => e.type === "roster" && e.roster.documents.length === 1,
        );
        const doc = (yield* fleet.roster).documents[0]!;
        const action = (requestId: string) =>
          fleet.dispatch({
            requestId,
            intentSha: sha256Hex(requestId),
            sessionId: "s1",
            key: "scripting.execute",
            body: {},
            target: doc.act,
            via: null,
            ...(scenario === "reviewed" && { reviewed: documentMarkOf(doc) }),
          });
        const queued = scenario === "queued behind write";
        const hold = yield* revit.holdOp("first");
        const first = queued ? yield* Effect.forkChild(action("first")) : undefined;
        if (first) yield* Deferred.await(hold.started);
        const waiting = queued ? yield* Effect.forkChild(action("readback")) : undefined;
        if (waiting) yield* Effect.yieldNow;
        const current = makeTrackedDoc({
          ...initial,
          revisionSequence: 26,
          ...(scenario === "reopened" && { openIncarnationId: "inc-2" }),
          ...(scenario === "key epoch changed" && { keyEpoch: 1 }),
        });
        if (queued) {
          yield* revit.pushEvent(
            "s1",
            makeSseEvent(2, SSE_EVENT_TYPES.docChanged, current as never),
          );
          yield* nextEventMatching(events, (e) => e.type === "document-changed");
        } else yield* revit.setDocs("s1", [current]);
        const sent: OpRequestEnvelope[] = [];
        yield* revit.setHandler("s1", (_, request) => {
          sent.push(request);
          return Effect.succeed(
            makeOpEnvelope({
              requestId: request.requestId,
              opName: request.opName,
              ...(request.expectedFence?.revisionSequence === current.fence.revisionSequence
                ? { verdict: "committed" as const, result: {} }
                : {
                    verdict: "rejected" as const,
                    error: {
                      code: ERROR_CODES.DOC_FENCE_MISMATCH,
                      message: "Revision changed",
                      retryable: false,
                    },
                  }),
            }),
          );
        });
        if (first) {
          yield* hold.release();
          yield* Fiber.join(first);
        }
        if (scenario === "versioned and unversioned reads") {
          const scope = {
            documentKey: doc.act.key,
            bridgeSessionId: doc.sessionId,
            documentFence: doc.act.fence,
          };
          const read = (origin: { caller: string } | { requestId: string }) =>
            dispatchRead(fleet, scope, "revit.detail.elements", {}, null, origin);
          expect((yield* Effect.result(read({ caller: "host" })))._tag).toBe("Failure");
          expect((yield* Effect.result(read({ requestId: "unversioned" })))._tag).toBe("Success");
          expect(sent.map((r) => r.expectedFence?.revisionSequence)).toEqual([16, 26]);
          return;
        }
        const result = waiting ? yield* Fiber.join(waiting) : yield* action("readback");
        if (scenario === "reopened" || scenario === "key epoch changed") {
          expect(result.outcome.kind).toBe("refused");
          expect(sent).toHaveLength(0);
        } else {
          expect(result.outcome.kind).toBe(scenario === "reviewed" ? "refused" : "succeeded");
          expect(sent.map((r) => r.expectedFence)).toEqual([
            scenario === "reviewed" ? makeTrackedDoc(initial).fence : current.fence,
          ]);
        }
      }),
    );
  }

  for (const scenario of ["busy", "stop", "expired"])
    effectTest("dispatch fence: pending listDocs " + scenario, () =>
      Effect.gen(function* () {
        const mem = createInMemoryTestLayer({ serviceName: "dispatch-stop" });
        const started = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        let pause = false;
        let sent = 0;
        const transport = Layer.effect(
          RevitTransport,
          Effect.gen(function* () {
            const base = yield* RevitTransport;
            return RevitTransport.of({
              ...base,
              listDocs: (sid) =>
                Effect.gen(function* () {
                  if (pause) {
                    yield* Deferred.succeed(started, undefined);
                    yield* Deferred.await(resume);
                  }
                  return yield* base.listDocs(sid);
                }).pipe(
                  Effect.timeout("15 seconds"),
                  Effect.catchTag("TimeoutError", (cause) =>
                    Effect.fail(new TransportLost({ sessionId: sid, sent: "uncertain", cause })),
                  ),
                ),
              invokeOp: (sid, request) =>
                Effect.gen(function* () {
                  sent++;
                  if (!pause) return yield* base.invokeOp(sid, request);
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(resume);
                  return yield* base.invokeOp(sid, request);
                }).pipe(
                  Effect.timeout("15 seconds"),
                  Effect.catchTag("TimeoutError", (cause) =>
                    Effect.fail(new TransportLost({ sessionId: sid, sent: "uncertain", cause })),
                  ),
                ),
              getOp: (sid, requestId) =>
                scenario === "busy" && sent
                  ? Effect.gen(function* () {
                      const done = yield* Deferred.isDone(resume);
                      return makeOpEnvelope({
                        requestId,
                        opName: "scripting.execute",
                        verdict: done ? "committed" : "running",
                        result: done ? {} : undefined,
                      });
                    })
                  : base.getOp(sid, requestId),
            });
          }),
        ).pipe(Layer.provide(mem.layer));
        const ctx = yield* Layer.build(
          fleetLayer.pipe(Layer.provide(Layer.merge(mem.layer, transport))),
        );
        const fleet = Context.get(ctx, RevitFleet);
        const revit = mem.controls.revit;
        yield* revit.setDocs("s1", [
          makeTrackedDoc({
            key: DOC_KEY_1,
            openIncarnationId: "inc-1",
            openSequence: 1,
            revisionSequence: 1,
          }),
        ]);
        yield* revit.addSession(makeSession("s1", 101));
        yield* fleet.events.pipe(
          Stream.filter((e) => e.type === "roster" && e.roster.documents.length === 1),
          Stream.runHead,
        );
        const run = (requestId: string) =>
          fleet.dispatch({
            requestId,
            intentSha: sha256Hex(requestId),
            sessionId: "s1",
            key: "scripting.execute",
            body: { timeoutSeconds: 20 },
            target: makeAct(DOC_KEY_1, "inc-1", "1"),
            via: null,
          });
        pause = true;
        const pending = yield* Effect.forkChild(run("paused"));
        yield* Deferred.await(started);
        expect(fleet.isQueued?.("paused")).toBe(true);
        if (scenario === "expired") {
          yield* TestClock.adjust("21 seconds");
          expect((yield* Fiber.join(pending)).outcome.kind).toBe("refused");
          expect(sent).toBe(0);
          return;
        }
        if (scenario === "busy") {
          yield* TestClock.adjust("16 seconds");
          expect(pending.pollUnsafe()).toBeUndefined();
          expect(fleet.isQueued?.("paused")).toBe(true);
          expect(sent).toBe(0);
          yield* Deferred.succeed(resume, undefined);
          yield* TestClock.adjust("1 second");
          expect((yield* Fiber.join(pending)).outcome.kind).toBe("succeeded");
          expect(sent).toBe(1);
          expect(fleet.isQueued?.("paused")).toBe(false);
          return;
        }
        yield* fleet.cancel("paused");
        expect((yield* Fiber.join(pending)).outcome).toEqual({
          kind: "cancelled",
          notDispatched: true,
        });
        pause = false;
        const next = yield* Effect.forkChild(run("next"));
        yield* TestClock.adjust("1 second");
        expect(next.pollUnsafe()).toBeDefined();
        yield* Deferred.succeed(resume, undefined);
        expect((yield* Fiber.join(next)).outcome.kind).toBe("succeeded");
        expect(revit.executionCount("s1", "paused")).toBe(0);
      }),
    );

  effectTest(
    "1. Stop Bug 1B: cancel(requestId) bypasses serial slot and cancels mid-flight without waiting on POST /op/run",
    () =>
      Effect.gen(function* () {
        const { controls, fleet, blobs } = yield* bootFleet("fleet-cancel");
        const s1 = makeSession("s1", 101);
        yield* controls.revit.addSession(s1);

        const hold = yield* controls.revit.holdOp("op-1");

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

        yield* Deferred.await(hold.started);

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

        yield* fleet.cancel("op-1");

        const stateAfterCancel = yield* fleet.opState("s1", "op-1");
        expect(stateAfterCancel.outcome).toEqual({ kind: "cancelled" });
        expect(stateAfterCancel.evidence).not.toBeNull();

        yield* fleet.cancel("op-2");
        const op2Result = yield* Fiber.join(op2Fiber);
        expect(op2Result.outcome).toEqual({ kind: "cancelled", notDispatched: true });
        expect(controls.revit.executionCount("s1", "op-2")).toBe(0);

        yield* fleet.cancel("unknown-op-id");
        yield* fleet.cancel("op-1");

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

        expect(controls.revit.executionCount("s1", "s1-b")).toBe(0);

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

        const r3 = yield* fleet.dispatch(attempt);
        expect(r3).toEqual(r1);
        expect(controls.revit.executionCount("s1", "idem-1")).toBe(1);

        const conflict = yield* fleet.dispatch({
          ...attempt,
          intentSha: sha256Hex("different-intent"),
        });
        expect(conflict.outcome.kind).toBe("refused");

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

        const directRecovered = yield* fleet.opState("s1", "recover-1");
        expect(directRecovered.outcome).toEqual({
          kind: "succeeded",
          result: { echoedKey: "ducts.apply", recovered: true },
        });
        expect(directRecovered.evidence).not.toBeNull();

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

        yield* controls.revit.pushEvent(
          "s1",
          docEvent("inc-1", 0, {
            openSequence: 1,
            key: DOC_KEY_1,
            title: "Hospital.rvt",
            isActive: true,
            changeRevision: 1,
          }),
        );
        const afterSnap = yield* nextEventMatching(
          eventQueue,
          (e) => e.type === "roster" && e.roster.documents.length === 1,
        );
        expect(afterSnap.type).toBe("roster");
        const roster1 = yield* fleet.roster;
        expect(roster1.complete).toBe(true);
        expect(roster1.documents).toMatchObject([
          {
            connection: expect.any(String),
            sessionId: "s1",
            act: makeAct(DOC_KEY_1, "inc-1", "1", 0),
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

        yield* controls.revit.pushEvent(
          "s1",
          docEvent(
            "inc-1",
            1,
            {
              openSequence: 1,
              key: DOC_KEY_1,
              title: "Hospital.rvt",
              isActive: true,
              changeRevision: 2,
            },
            SSE_EVENT_TYPES.docChanged,
          ),
        );
        const changed = yield* nextEventMatching(eventQueue, (e) => e.type === "document-changed");
        expect(changed.type).toBe("document-changed");
        if (changed.type === "document-changed") {
          expect(changed.document.changeRevision).toBe(2);
          expect(changed.document.act).toEqual(makeAct(DOC_KEY_1, "inc-1", "1", 0));
        }

        const stale = yield* reviewedWrite("stale-edit", roster1.documents[0]!);
        expect(stale.outcome.kind).toBe("refused");
        expect(controls.revit.executionCount("s1", "stale-edit")).toBe(0);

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

        yield* TestClock.adjust("500 millis");
        yield* controls.revit.pushEvent(
          "s1",
          docEvent("inc-1", 2, {
            openSequence: 1,
            key: DOC_KEY_1,
            title: "Hospital.rvt",
            isActive: true,
            changeRevision: 3,
          }),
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
        yield* controls.revit.setRoster({ sessions: [], complete: false });
        yield* nextEventMatching(
          eventQueue,
          (e) => e.type === "roster" && e.roster.complete === false,
        );
        const preserved = yield* fleet.roster;
        expect(preserved.sessions.map((s) => s.sessionId)).toEqual(["s1"]);
        expect(preserved.documents).toHaveLength(1);

        yield* controls.revit.setRoster({ sessions: [s1], complete: true });
        yield* nextEventMatching(eventQueue, (e) => e.type === "roster" && e.roster.complete);
        const lost = yield* reviewedWrite("stale-connection", recovered);
        expect(lost.outcome.kind).toBe("refused");
        expect(controls.revit.executionCount("s1", "stale-connection")).toBe(0);
        const fresh = yield* reviewedWrite("fresh-review", (yield* fleet.roster).documents[0]!);
        expect(fresh.outcome.kind).toBe("succeeded");
        expect(controls.revit.executionCount("s1", "fresh-review")).toBe(1);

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
        const row = { openSequence: 1, key: DOC_KEY_1, title: "Hospital.rvt", isActive: true };
        yield* controls.revit.pushEvent("s1", docEvent("inc-1", 0, { ...row, changeRevision: 1 }));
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

        const otherSource = yield* write("other-source", {
          ...documentMarkOf(doc),
          source: DOC_KEY_2,
        });
        expect(otherSource.outcome.kind).toBe("refused");
        expect(controls.revit.executionCount("s1", "other-source")).toBe(0);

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

        yield* controls.revit.pushEvent(
          "s1",
          makeSseEvent(2, SSE_EVENT_TYPES.docChanged, { bad: "malformed-doc-summary" }),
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
        docEvent("inc-5", 0, {
          openSequence: 5,
          key: DOC_KEY_1,
          title: "Clinic.rvt",
          isActive: true,
          changeRevision: 1,
        }),
      );
      yield* nextEventMatching(
        eventQueue,
        (e) => e.type === "roster" && e.roster.documents.length === 1,
      );

      const docs = yield* read.documents.pipe(Effect.provide(readEnv));
      expect(docs).toHaveLength(1);
      expect(yield* Ref.get(recordedDeps)).toEqual([feedDep.inventory]);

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

      const stale = yield* Effect.result(
        read
          .native("revit.read.commands.list", {
            via: "route:capabilities.find",
            request: {},
            target: {
              kind: "document",
              key: DOC_KEY_1,
              fence: { incarnationId: "inc-5", openId: "4", keyEpoch: 0 },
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

      const planned = yield* read
        .native("family.look", {
          via: null,
          request: { outDir: "out" },
          target: { kind: "document", key: DOC_KEY_1 },
        })
        .pipe(Effect.provide(readEnv));
      expect(planned.body).toEqual({ echoedKey: "family.look" });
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
        docEvent("inc-a", 0, {
          openSequence: 1,
          key: DOC_KEY_1,
          title: "ModelA.rvt",
          isActive: true,
          changeRevision: 1,
        }),
      );
      yield* b.controls.revit.pushEvent(
        "shared-id",
        docEvent("inc-b", 0, {
          openSequence: 2,
          key: DOC_KEY_2,
          title: "ModelB.rvt",
          isActive: true,
          changeRevision: 1,
        }),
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
          docEvent("inc-7", 0, {
            openSequence: 7,
            key: DOC_KEY_1,
            title: "Tower.rvt",
            isActive: true,
            changeRevision: 1,
          }),
        );
        yield* nextEventMatching(
          eventQueue,
          (e) => e.type === "roster" && e.roster.documents.length === 1,
        );

        yield* controls.revit.endEvents("s1");
        yield* nextEventMatching(
          eventQueue,
          (e) => e.type === "roster" && e.roster.complete === false,
        );
        expect((yield* fleet.roster).documents).toHaveLength(1);

        yield* TestClock.adjust("500 millis");
        yield* controls.revit.pushEvent(
          "s1",
          docEvent("inc-7", 1, {
            openSequence: 7,
            key: DOC_KEY_1,
            title: "Tower.rvt",
            isActive: true,
            changeRevision: 2,
          }),
        );
        yield* nextEventMatching(
          eventQueue,
          (e) =>
            e.type === "roster" &&
            e.roster.complete === true &&
            e.roster.documents[0]?.changeRevision === 2,
        );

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

        yield* fleet.cancel("slot-q1");
        const q1Res = yield* Fiber.join(q1Fiber);
        expect(q1Res.outcome).toEqual({ kind: "cancelled", notDispatched: true });
        expect(controls.revit.executionCount("s1", "slot-q1")).toBe(0);

        const q1Replay = yield* fleet.dispatch(q1Attempt);
        expect(q1Replay.outcome).toEqual({ kind: "cancelled", notDispatched: true });
        expect(controls.revit.executionCount("s1", "slot-q1")).toBe(0);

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
              listDocs: base.listDocs,
              invokeOp: (sessionId, request) =>
                Effect.gen(function* () {
                  if (request.requestId === "race-core-1") {
                    yield* Deferred.succeed(runArrived, undefined);
                    yield* Deferred.await(firstCancel404);
                    return makeOpEnvelope({
                      requestId: "race-core-1",
                      opName: "op.race",
                      verdict: "running",
                    });
                  }
                  return yield* base.invokeOp(sessionId, request);
                }),
              cancelOp: (sessionId, requestId) =>
                Effect.gen(function* () {
                  if (requestId === "race-core-1") {
                    cancelPostCount++;
                    if (cancelPostCount === 1) {
                      yield* Deferred.succeed(firstCancel404, undefined);
                      return cancelResult("race-core-1", {
                        cancelRequested: false,
                        alreadySettled: false,
                        currentEnvelope: unknownRequestEnvelope("race-core-1"),
                      });
                    }
                    raceCancelledOnRevit = true;
                    return cancelResult("race-core-1", {
                      cancelRequested: true,
                      alreadySettled: true,
                      currentEnvelope: makeOpEnvelope({
                        requestId: "race-core-1",
                        opName: "op.race",
                        verdict: "cancelled",
                      }),
                    });
                  }
                  return yield* base.cancelOp(sessionId, requestId);
                }),
              getOp: (sessionId, requestId) =>
                Effect.gen(function* () {
                  if (requestId === "race-core-1") {
                    return makeOpEnvelope({
                      requestId: "race-core-1",
                      opName: "op.race",
                      verdict: raceCancelledOnRevit ? "cancelled" : "running",
                    });
                  }
                  return yield* base.getOp(sessionId, requestId);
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
          const transport = RevitTransport.of({
            ...base,
            invokeOp: (_sid, req) =>
              Effect.gen(function* () {
                requestId = req.requestId;
                yield* Deferred.succeed(runArrived, undefined);
                if (held) {
                  const stopped = yield* Deferred.await(accepted).pipe(
                    Effect.timeoutOption("2500 millis"),
                  );
                  return makeOpEnvelope({
                    requestId,
                    opName: req.opName,
                    verdict: Option.isSome(stopped) ? "cancelled" : "committed",
                    ...(Option.isNone(stopped) ? { result: {} } : {}),
                  });
                }
                yield* Deferred.await(releaseRun);
                return makeOpEnvelope({ requestId, opName: req.opName, verdict: "running" });
              }),
            cancelOp: (_sid, rid) =>
              Effect.gen(function* () {
                const elapsed = (yield* Clock.currentTimeMillis) - start;
                sends.push(elapsed);
                if (firstUnknown && sends.length === 1) {
                  return cancelResult(rid, {
                    cancelRequested: false,
                    alreadySettled: false,
                    currentEnvelope: unknownRequestEnvelope(rid),
                  });
                }
                if (held ? elapsed < 1500 : sends.length < 4) {
                  return cancelResult(rid, {
                    cancelRequested: false,
                    alreadySettled: false,
                    currentEnvelope: makeOpEnvelope({
                      requestId: rid,
                      opName: "duct.size",
                      verdict: "running",
                    }),
                  });
                }
                const accept = Deferred.succeed(accepted, undefined);
                yield* held && firstUnknown
                  ? accept.pipe(
                      Effect.andThen(Effect.never),
                      Effect.onInterrupt(() => Deferred.succeed(cancelInterrupted, undefined)),
                    )
                  : accept;
                return cancelResult(rid, {
                  cancelRequested: true,
                  alreadySettled: true,
                  currentEnvelope: makeOpEnvelope({
                    requestId: rid,
                    opName: "duct.size",
                    verdict: "cancelled",
                  }),
                });
              }),
            getOp: (_sid, rid) =>
              Effect.sync(() => {
                polls++;
                return makeOpEnvelope({
                  requestId: rid,
                  opName: "duct.size",
                  verdict: sends.length >= 4 ? "cancelled" : polls < 5 ? "running" : "committed",
                  ...(sends.length < 4 && polls >= 5 ? { result: {} } : {}),
                });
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
            const second = yield* Effect.forkChild(Context.get(ctx, RevitFleet).cancel(requestId));
            yield* TestClock.adjust("1 second");
            expect(stop.pollUnsafe()?._tag).toBe("Success");
            expect(second.pollUnsafe()?._tag).toBe("Success");
            expect(yield* Deferred.isDone(accepted)).toBe(false);
          } else {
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
              listDocs: base.listDocs,
              cancelOp: base.cancelOp,
              invokeOp: (sessionId, request) =>
                Effect.gen(function* () {
                  postOrder.push(request.requestId);
                  if (request.requestId === "r1-attempt-1") {
                    yield* Deferred.succeed(attempt1Posted, undefined);
                    return makeOpEnvelope({
                      requestId: "r1-attempt-1",
                      opName: request.opName,
                      verdict: "running",
                    });
                  }
                  if (request.requestId === "r1-attempt-2") {
                    attempt2PostCount++;
                    return makeOpEnvelope({
                      requestId: "r1-attempt-2",
                      opName: request.opName,
                      verdict: "committed",
                      result: { second: true },
                    });
                  }
                  if (request.requestId === "r1-bounded") {
                    return makeOpEnvelope({
                      requestId: "r1-bounded",
                      opName: request.opName,
                      verdict: "running",
                    });
                  }
                  return yield* base.invokeOp(sessionId, request);
                }),
              getOp: (sessionId, requestId) =>
                Effect.gen(function* () {
                  if (requestId === "r1-attempt-1") {
                    attempt1GetCount++;
                    yield* Deferred.succeed(attempt1PolledOnce, undefined);
                    return attempt1Terminal
                      ? makeOpEnvelope({
                          requestId: "r1-attempt-1",
                          opName: "work.apply",
                          verdict: "committed",
                          result: { settled: true, polls: attempt1GetCount },
                        })
                      : makeOpEnvelope({
                          requestId: "r1-attempt-1",
                          opName: "work.apply",
                          verdict: "running",
                        });
                  }
                  if (requestId === "r1-bounded") {
                    return makeOpEnvelope({
                      requestId: "r1-bounded",
                      opName: "work.slow",
                      verdict: "running",
                    });
                  }
                  return yield* base.getOp(sessionId, requestId);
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

        yield* TestClock.adjust("250 millis");
        yield* Deferred.await(attempt1PolledOnce);
        expect(attempt1GetCount).toBe(1);
        expect(attempt2PostCount).toBe(0);
        expect(postOrder).toEqual(["r1-attempt-1"]);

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
        const makeRule2Harness = (
          name: string,
          initialSession: RevitSessionRef,
          handlers: {
            readonly invokeOp: (
              req: OpRequestEnvelope,
              setRosterHead: (next: RevitRoster) => void,
            ) => Effect.Effect<OpEnvelope, TransportLost>;
            readonly getOp: (
              requestId: string,
              setRosterHead: (next: RevitRoster) => void,
            ) => Effect.Effect<OpEnvelope, TransportLost>;
            readonly cancelOp?: (
              requestId: string,
            ) => Effect.Effect<OpsCancelResult, TransportLost>;
          },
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
                listDocs: () => Effect.succeed([]),
                invokeOp: (_sessionId, req) => handlers.invokeOp(req, setRosterHead),
                getOp: (_sessionId, requestId) => handlers.getOp(requestId, setRosterHead),
                cancelOp: (_sessionId, requestId) =>
                  handlers.cancelOp
                    ? handlers.cancelOp(requestId)
                    : Effect.succeed(
                        cancelResult(requestId, {
                          cancelRequested: false,
                          alreadySettled: false,
                          currentEnvelope: unknownRequestEnvelope(requestId),
                        }),
                      ),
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

        let caseAPosts = 0;
        let caseAGets = 0;
        const caseA = yield* makeRule2Harness("fleet-r2-same", baseSession, {
          invokeOp: (req) =>
            Effect.gen(function* () {
              caseAPosts++;
              if (caseAPosts === 1) {
                return yield* new TransportLost({ sessionId: "s-r2", sent: "uncertain" });
              }
              return makeOpEnvelope({
                requestId: req.requestId,
                opName: req.opName,
                verdict: "committed",
                result: { repostedOnce: true },
              });
            }),
          getOp: (requestId) =>
            Effect.sync(() => {
              caseAGets++;
              return unknownRequestEnvelope(requestId);
            }),
        });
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

        let caseA2Posts = 0;
        let caseA2Gets = 0;
        const caseA2 = yield* makeRule2Harness("fleet-r2-once-only", baseSession, {
          invokeOp: () =>
            Effect.gen(function* () {
              caseA2Posts++;
              return yield* new TransportLost({ sessionId: "s-r2", sent: "uncertain" });
            }),
          getOp: (requestId) =>
            Effect.sync(() => {
              caseA2Gets++;
              return unknownRequestEnvelope(requestId);
            }),
        });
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

        let caseB1Posts = 0;
        let caseB1Gets = 0;
        const caseB1 = yield* makeRule2Harness("fleet-r2-new-inst", baseSession, {
          invokeOp: (_req, setRosterHead) =>
            Effect.gen(function* () {
              caseB1Posts++;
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
            }),
          getOp: (requestId) =>
            Effect.sync(() => {
              caseB1Gets++;
              return unknownRequestEnvelope(requestId);
            }),
        });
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

        let caseB2Posts = 0;
        let caseB2Gets = 0;
        const caseB2 = yield* makeRule2Harness("fleet-r2-new-sdk", baseSession, {
          invokeOp: (_req, setRosterHead) =>
            Effect.gen(function* () {
              caseB2Posts++;
              setRosterHead({
                sessions: [{ ...baseSession, sdkSessionId: "sdk-s-r2-restarted" }],
                complete: true,
              });
              return yield* new TransportLost({ sessionId: "s-r2", sent: "uncertain" });
            }),
          getOp: (requestId) =>
            Effect.sync(() => {
              caseB2Gets++;
              return unknownRequestEnvelope(requestId);
            }),
        });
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

        let caseB3Posts = 0;
        let caseB3Gets = 0;
        const caseB3 = yield* makeRule2Harness("fleet-r2-incomplete", baseSession, {
          invokeOp: (_req, setRosterHead) =>
            Effect.gen(function* () {
              caseB3Posts++;
              setRosterHead({ sessions: [baseSession], complete: false });
              return yield* new TransportLost({ sessionId: "s-r2", sent: "uncertain" });
            }),
          getOp: (requestId) =>
            Effect.sync(() => {
              caseB3Gets++;
              return unknownRequestEnvelope(requestId);
            }),
        });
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

        let caseB4Posts = 0;
        let caseB4Gets = 0;
        const caseB4 = yield* makeRule2Harness("fleet-r2-admitted", baseSession, {
          invokeOp: (req) =>
            Effect.sync(() => {
              caseB4Posts++;
              return makeOpEnvelope({
                requestId: req.requestId,
                opName: req.opName,
                verdict: "running",
              });
            }),
          getOp: (requestId) =>
            Effect.sync(() => {
              caseB4Gets++;
              return unknownRequestEnvelope(requestId);
            }),
        });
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

        let caseB5Posts = 0;
        let caseB5Gets = 0;
        const caseB5GetStarted = yield* Deferred.make<void>();
        const caseB5ReleaseGet = yield* Deferred.make<void>();
        const caseB5 = yield* makeRule2Harness("fleet-r2-cancel-recovery", baseSession, {
          invokeOp: () =>
            Effect.gen(function* () {
              caseB5Posts++;
              return yield* new TransportLost({ sessionId: "s-r2", sent: "uncertain" });
            }),
          getOp: (requestId) =>
            Effect.gen(function* () {
              caseB5Gets++;
              yield* Deferred.succeed(caseB5GetStarted, undefined);
              yield* Deferred.await(caseB5ReleaseGet);
              return unknownRequestEnvelope(requestId);
            }),
        });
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
        const mem = createInMemoryTestLayer({ serviceName: "fleet-p030-rule3" });
        const cancelPosts: Array<{ readonly sessionId: string; readonly requestId: string }> = [];

        const spyTransport = Layer.effect(
          RevitTransport,
          Effect.gen(function* () {
            const base = yield* RevitTransport;
            return RevitTransport.of({
              ...base,
              cancelOp: (sessionId, requestId) =>
                Effect.gen(function* () {
                  cancelPosts.push({ sessionId, requestId });
                  if (requestId === "post-restart-op" && sessionId === "s1") {
                    return cancelResult("post-restart-op", {
                      cancelRequested: true,
                      alreadySettled: true,
                      currentEnvelope: makeOpEnvelope({
                        requestId: "post-restart-op",
                        opName: "work.apply",
                        verdict: "cancelled",
                      }),
                    });
                  }
                  return yield* base.cancelOp(sessionId, requestId);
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

        yield* fleet.cancel("post-restart-op");
        const untrackedPosts = cancelPosts.filter((p) => p.requestId === "post-restart-op");
        expect(untrackedPosts.map((p) => p.sessionId).sort()).toEqual(["s1", "s2"]);

        yield* fleet.cancel("queued-behind-blocker");
        const queuedRes = yield* Fiber.join(queuedFiber);
        expect(queuedRes.outcome).toEqual({ kind: "cancelled", notDispatched: true });
        expect(mem.controls.revit.executionCount("s1", "queued-behind-blocker")).toBe(0);

        yield* holdBlocker.release({ verdict: "ok", result: { unblocked: true } });
        const blockerRes = yield* Fiber.join(blockerFiber);
        expect(blockerRes.outcome).toEqual({ kind: "succeeded", result: { unblocked: true } });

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
        expect(cancelPosts).toEqual([{ sessionId: "s2", requestId: "late-settled-op" }]);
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

        yield* controls.revit.addSession(makeSession("s-pending", 1301));

        const f1 = yield* Effect.forkChild(fleet.dispatch(attempt), { startImmediately: true });
        const f2 = yield* Effect.forkChild(fleet.dispatch(attempt), { startImmediately: true });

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

        yield* controls.revit.addSession(makeSession("s-pending-c8", 1302));
        const dispatchFiber = yield* Effect.forkChild(fleet.dispatch(attempt), {
          startImmediately: true,
        });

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
        let walkCall = 0;
        const sseQueue = yield* Queue.unbounded<SseEventEnvelope>();
        const s1 = makeSession("s-d010", 1401);
        yield* Queue.offer(
          sseQueue,
          docEvent("inc-d010", 0, {
            openSequence: 10,
            key: DOC_KEY_1,
            title: "SnowdonHVAC.rvt",
            isActive: true,
            changeRevision: 7,
          }),
        );

        const customTransport = Layer.succeed(
          RevitTransport,
          RevitTransport.of({
            roster: Stream.make({ sessions: [s1], complete: true }).pipe(
              Stream.concat(Stream.never),
            ),
            events: () => Stream.fromQueue(sseQueue),
            listDocs: () => Effect.succeed([]),
            getOp: (_sid, requestId) => Effect.succeed(unknownRequestEnvelope(requestId)),
            cancelOp: (_sid, requestId) => Effect.succeed(cancelResult(requestId)),
            invokeOp: (_sessionId, request) => {
              walkCall += 1;
              const body =
                request.opName === "ducts.snapshot.walk"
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
                  : { echoedKey: request.opName, call: walkCall };
              return Effect.succeed(
                makeOpEnvelope({
                  requestId: request.requestId,
                  opName: request.opName,
                  verdict: "committed",
                  result: body as unknown as JsonValue,
                }),
              );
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

        expect(r1.body).not.toEqual(r2.body);
        expect(r1.version).toBe("doc:inc-d010:10:0:7");
        expect(r2.version).toBe(r1.version);

        yield* Queue.offer(
          sseQueue,
          docEvent(
            "inc-d010",
            1,
            {
              openSequence: 10,
              key: DOC_KEY_1,
              title: "SnowdonHVAC.rvt",
              isActive: true,
              changeRevision: 8,
            },
            SSE_EVENT_TYPES.docChanged,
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
        expect(r3.version).toBe("doc:inc-d010:10:0:8");
        expect(r3.version).not.toBe(r1.version);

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

  const opening = makeAct(DOC_KEY_1, "inc-d010", "10");
  for (const [confirmation, replyMeta, expected] of [
    ["matching ranOn", { ranOn: opening }, "Success"],
    ["omitted ranOn", {}, "Success"],
    ["null ranOn", { ranOn: null }, "Failure"],
    ["malformed ranOn", { ranOn: { key: opening.key } }, "Failure"],
    ["different document key", { ranOn: { ...opening, key: DOC_KEY_2 } }, "Failure"],
    ["different opening", { ranOn: makeAct(DOC_KEY_1, "inc-d010", "99") }, "Failure"],
  ] as const) {
    effectTest(`D-010: project.home.get with ${confirmation} → ${expected}`, () =>
      Effect.gen(function* () {
        const session = makeSession("s-d010", 1401);
        const row = {
          openSequence: 10,
          key: opening.key,
          title: "Clinic.rvt",
          isActive: true,
          changeRevision: 7,
        };
        const body = {
          ...revitAnswers.bound,
          path: "/projects/returned",
        };
        const frames = yield* Queue.unbounded<SseEventEnvelope>();
        yield* Queue.offer(frames, docEvent(opening.fence.incarnationId, 0, row));
        const transport = Layer.succeed(
          RevitTransport,
          RevitTransport.of({
            roster: Stream.make({ sessions: [session], complete: true }).pipe(
              Stream.concat(Stream.never),
            ),
            events: () => Stream.fromQueue(frames),
            listDocs: () => Effect.succeed([]),
            getOp: (_sid, requestId) => Effect.succeed(unknownRequestEnvelope(requestId)),
            cancelOp: (_sid, requestId) => Effect.succeed(cancelResult(requestId)),
            invokeOp: (_sessionId, request) => {
              expect(request.expectedFence).toEqual({
                documentKeyId: opening.key,
                openIncarnationId: opening.fence.incarnationId,
                openSequence: 10,
                revisionSequence: 7,
                keyEpoch: 0,
              });
              return Effect.succeed(
                makeOpEnvelope({
                  requestId: request.requestId,
                  opName: request.opName,
                  verdict: "committed",
                  result: body as JsonValue,
                  metadata: { touched: { kind: "none" }, ...replyMeta } as JsonValue,
                }),
              );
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
            success: { body, version: "doc:inc-d010:10:0:7" },
          });
        } else {
          expect(answer).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "Refused", problem: "stale-fence", status: 409 },
          });
          expect(yield* fleet.roster).toEqual(originalRoster);
        }
        const expectedHome = expected === "Success" ? body.path : undefined;
        expect((yield* fleet.roster).documents[0]!.projectHome).toBe(expectedHome);

        const { incarnationId } = opening.fence;
        for (const [seq, incarnation, key, openSequence, home] of [
          [1, incarnationId, opening.key, row.openSequence, expectedHome],
          [2, incarnationId, DOC_KEY_2, row.openSequence, undefined],
          [3, incarnationId, opening.key, 99, undefined],
          [4, "inc-restarted", opening.key, row.openSequence, undefined],
        ] as const) {
          yield* Queue.offer(
            frames,
            docEvent(incarnation, seq, {
              ...row,
              key,
              openSequence,
              changeRevision: row.changeRevision + seq,
            }),
          );
          yield* fleet.events.pipe(
            Stream.filter(
              (event) =>
                event.type === "roster" &&
                event.roster.documents.some(
                  (d) =>
                    d.act.fence.openId === String(openSequence) &&
                    d.changeRevision === row.changeRevision + seq,
                ),
            ),
            Stream.runHead,
          );
          const matched = (yield* fleet.roster).documents.find(
            (d) => d.act.fence.openId === String(openSequence),
          );
          expect(matched!.projectHome).toBe(home);
        }
      }),
    );
  }

  effectTest(
    "An answer about a project folder that cannot be used is logged once, by operation and field and without what it said",
    () =>
      Effect.gen(function* () {
        const session = makeSession("s-d018", 1801);
        const said: string[] = [];
        const answers: Record<string, object> = {
          "project.home.get": { ...revitAnswers.bound, path: 7, state: "bound" },
          "project.home.answer": { ...revitAnswers.bound, state: "secret state" },
          "revit.read.commands.list": { state: "secret state" },
        };
        const transport = Layer.succeed(
          RevitTransport,
          RevitTransport.of({
            roster: Stream.make({ sessions: [session], complete: true }).pipe(
              Stream.concat(Stream.never),
            ),
            listDocs: () =>
              Effect.succeed([
                makeTrackedDoc({
                  key: opening.key,
                  openIncarnationId: opening.fence.incarnationId,
                  openSequence: 10,
                  revisionSequence: 1,
                  title: "Clinic.rvt",
                }),
              ]),
            getOp: (_sid, requestId) => Effect.succeed(unknownRequestEnvelope(requestId)),
            cancelOp: (_sid, requestId) => Effect.succeed(cancelResult(requestId)),
            events: () => Stream.never,
            invokeOp: (_sessionId, request) =>
              Effect.succeed(
                makeOpEnvelope({
                  requestId: request.requestId,
                  opName: request.opName,
                  verdict: "committed",
                  result: answers[request.opName] as JsonValue,
                }),
              ),
          }),
        );
        const mem = createInMemoryTestLayer({ serviceName: "fleet-d018" });
        const ctx = yield* Layer.build(
          fleetLayer.pipe(
            Layer.provide(Layer.mergeAll(mem.layer, transport)),
            Layer.provide(
              Logger.layer([
                Logger.make(({ logLevel, message }) => {
                  if (logLevel === "Warn") said.push([message].flat().join(" "));
                }),
              ]),
            ),
          ),
        );
        const fleet = Context.get(ctx, RevitFleet);
        yield* fleet.events.pipe(
          Stream.filter((event) => event.type === "roster" && event.roster.documents.length === 1),
          Stream.runHead,
        );
        for (const key of Object.keys(answers))
          expect(
            (yield* fleet.dispatch({
              requestId: `req-${key}`,
              intentSha: sha256Hex(key),
              sessionId: session.sessionId,
              key,
              body: {},
              target: opening,
              via: null,
            })).outcome.kind,
          ).toBe("succeeded");
        expect(said).toHaveLength(2);
        expect(said[0]).toMatch(/project\.home\.get .*Expected string.*\["path"\]/s);
        expect(said[1]).toMatch(/project\.home\.answer .*\["state"\]/s);
        const { path, set, username } = revitAnswers.bound;
        for (const kept of [path, set, username, "secret"]) expect(said.join()).not.toContain(kept);
        expect((yield* fleet.roster).documents[0]!.projectHome).toBeUndefined();
      }),
  );

  effectTest(
    "16. P-109: RevitRead.native stamps pre-dispatch document revision so an in-flight DocumentChanged never mislabels revision 1 data as revision 2",
    () =>
      Effect.gen(function* () {
        const mem = createInMemoryTestLayer({ serviceName: "fleet-p109" });
        const sseQueue = yield* Queue.unbounded<SseEventEnvelope>();
        const s1 = makeSession("s-p109", 1402);
        yield* Queue.offer(
          sseQueue,
          docEvent("inc-p109", 0, {
            openSequence: 109,
            key: DOC_KEY_1,
            title: "SnowdonHVAC.rvt",
            isActive: true,
            changeRevision: 1,
          }),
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
            listDocs: () => Effect.succeed([]),
            getOp: (_sid, requestId) => Effect.succeed(unknownRequestEnvelope(requestId)),
            cancelOp: (_sid, requestId) => Effect.succeed(cancelResult(requestId)),
            invokeOp: (_sessionId, request) =>
              Effect.gen(function* () {
                callIndex += 1;
                const currentCall = callIndex;
                if (currentCall === 1) {
                  yield* Deferred.succeed(firstReadStarted, undefined);
                  yield* Deferred.await(releaseFirstRead);
                }
                return makeOpEnvelope({
                  requestId: request.requestId,
                  opName: request.opName,
                  verdict: "committed",
                  result: { observedCall: currentCall },
                });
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

        yield* Queue.offer(
          sseQueue,
          docEvent(
            "inc-p109",
            1,
            {
              openSequence: 109,
              key: DOC_KEY_1,
              title: "SnowdonHVAC.rvt",
              isActive: true,
              changeRevision: 2,
            },
            SSE_EVENT_TYPES.docChanged,
          ),
        );
        yield* nextEventMatching(
          eventQueue,
          (e) => e.type === "document-changed" && e.document.changeRevision === 2,
        );
        expect((yield* fleet.roster).documents[0]!.changeRevision).toBe(2);

        yield* Deferred.succeed(releaseFirstRead, undefined);
        const inFlightAnswer = yield* Fiber.join(inFlightFiber);
        expect(inFlightAnswer.version).toBe("doc:inc-p109:109:0:1");

        const postChangeAnswer = yield* read
          .native("ducts.snapshot.walk", {
            via: null,
            request: {} as never,
            target: { kind: "document", key: DOC_KEY_1 },
          })
          .pipe(Effect.provide(readEnv));
        expect(postChangeAnswer.version).toBe("doc:inc-p109:109:0:2");
        expect(postChangeAnswer.version).not.toBe(inFlightAnswer.version);
      }),
  );

  effectTest(
    "17. D-012: RevitFleet.dispatch serializes via onto OpRequestEnvelope.metadata when set and omits via when null or whitespace",
    () =>
      Effect.gen(function* () {
        const mem = createInMemoryTestLayer({ serviceName: "fleet-d012" });
        const capturedRequests: Array<OpRequestEnvelope> = [];
        const s1 = makeSession("s-d012", 1501);

        const capturingTransport = Layer.succeed(
          RevitTransport,
          RevitTransport.of({
            roster: Stream.make({ sessions: [s1], complete: true }).pipe(
              Stream.concat(Stream.never),
            ),
            events: () => Stream.never,
            listDocs: () => Effect.succeed([]),
            getOp: (_sid, requestId) => Effect.succeed(unknownRequestEnvelope(requestId)),
            cancelOp: (_sid, requestId) => Effect.succeed(cancelResult(requestId)),
            invokeOp: (_sessionId, request) => {
              capturedRequests.push(request);
              const meta =
                request.metadata &&
                typeof request.metadata === "object" &&
                !Array.isArray(request.metadata)
                  ? (request.metadata as Record<string, unknown>)
                  : {};
              return Effect.succeed(
                makeOpEnvelope({
                  requestId: request.requestId,
                  opName: request.opName,
                  verdict: "committed",
                  result: { seenVia: (meta.via as string | undefined) ?? null },
                }),
              );
            },
          }),
        );

        const ctx = yield* Layer.build(
          fleetLayer.pipe(Layer.provideMerge(Layer.mergeAll(mem.layer, capturingTransport))),
        );
        const fleet = Context.get(ctx, RevitFleet);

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

        expect(capturedRequests).toHaveLength(3);
        expect(capturedRequests[0]!.metadata).toEqual({ via: "sheet.apply" });
        expect(capturedRequests[1]!.metadata).toBeUndefined();
        expect(capturedRequests[2]!.metadata).toBeUndefined();
      }),
  );

  effectTest(
    "18. D-015: RevitRead.native forwards its caller's via onto OpRequestEnvelope.metadata and omits it for via: null",
    () =>
      Effect.gen(function* () {
        const mem = createInMemoryTestLayer({ serviceName: "fleet-d015" });
        const sseQueue = yield* Queue.unbounded<SseEventEnvelope>();
        const s1 = makeSession("s-d015", 1601);
        yield* Queue.offer(
          sseQueue,
          docEvent("inc-d015", 0, {
            openSequence: 15,
            key: DOC_KEY_1,
            title: "Clinic.rvt",
            isActive: true,
            changeRevision: 1,
          }),
        );
        const sent: Array<{ opName: string; hasVia: boolean; via: unknown }> = [];
        const gatedTransport = Layer.succeed(
          RevitTransport,
          RevitTransport.of({
            roster: Stream.make({ sessions: [s1], complete: true }).pipe(
              Stream.concat(Stream.never),
            ),
            events: () => Stream.fromQueue(sseQueue),
            listDocs: () => Effect.succeed([]),
            getOp: (_sid, requestId) => Effect.succeed(unknownRequestEnvelope(requestId)),
            cancelOp: (_sid, requestId) => Effect.succeed(cancelResult(requestId)),
            invokeOp: (_sessionId, request) => {
              const meta =
                request.metadata &&
                typeof request.metadata === "object" &&
                !Array.isArray(request.metadata)
                  ? (request.metadata as Record<string, unknown>)
                  : {};
              const via = meta.via;
              sent.push({
                opName: request.opName,
                hasVia: Object.hasOwn(meta, "via"),
                via,
              });
              const internal = request.opName === "revit.read.commands.list";
              const admitted = !internal || (typeof via === "string" && via.trim() !== "");
              return Effect.succeed(
                admitted
                  ? makeOpEnvelope({
                      requestId: request.requestId,
                      opName: request.opName,
                      verdict: "committed",
                      result: { seenVia: (via as string | undefined) ?? null },
                    })
                  : makeOpEnvelope({
                      requestId: request.requestId,
                      opName: request.opName,
                      verdict: "failed",
                      error: {
                        code: ERROR_CODES.INVALID_REQUEST,
                        message:
                          "'revit.read.commands.list' is internal; invoke its derived command.",
                        retryable: false,
                      },
                    }),
              );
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

        const admitted = yield* read
          .native("revit.read.commands.list", {
            request: {},
            target,
            via: "route:capabilities.find",
          })
          .pipe(Effect.provide(readEnv));
        expect(admitted.body).toEqual({ seenVia: "route:capabilities.find" });

        const publicRead = yield* read
          .native("rooms.roster", { request: {}, target, via: null })
          .pipe(Effect.provide(readEnv));
        expect(publicRead.body).toEqual({ seenVia: null });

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
            opName: "revit.read.commands.list",
            hasVia: true,
            via: "route:capabilities.find",
          },
          { opName: "rooms.roster", hasVia: false, via: undefined },
          {
            opName: "revit.read.commands.list",
            hasVia: false,
            via: undefined,
          },
        ]);
      }),
  );

  effectTest(
    "19. Shared native Reads coalesce across different callers at the same document version, split on revision change, and never coalesce TransactRead",
    () =>
      Effect.gen(function* () {
        const mem = createInMemoryTestLayer({ serviceName: "fleet-share-callers" });
        const sseQueue = yield* Queue.unbounded<SseEventEnvelope>();
        const s1 = makeSession("s-share", 1701);
        yield* Queue.offer(
          sseQueue,
          docEvent("inc-share", 0, {
            openSequence: 17,
            key: DOC_KEY_1,
            title: "Hospital.rvt",
            isActive: true,
            changeRevision: 1,
          }),
        );

        let walkDispatches = 0;
        let transactDispatches = 0;
        let firstWalkStarted = yield* Deferred.make<void>();
        let releaseWalk = yield* Deferred.make<void>();
        let firstTransactStarted = yield* Deferred.make<void>();
        let releaseTransact = yield* Deferred.make<void>();

        const transport = Layer.succeed(
          RevitTransport,
          RevitTransport.of({
            roster: Stream.make({ sessions: [s1], complete: true }).pipe(
              Stream.concat(Stream.never),
            ),
            events: () => Stream.fromQueue(sseQueue),
            listDocs: () => Effect.succeed([]),
            getOp: (_sid, requestId) => Effect.succeed(unknownRequestEnvelope(requestId)),
            cancelOp: (_sid, requestId) => Effect.succeed(cancelResult(requestId)),
            invokeOp: (_sessionId, request) =>
              Effect.gen(function* () {
                const key = request.opName;
                let callNumber = 0;
                if (key === "ducts.snapshot.walk") {
                  walkDispatches += 1;
                  callNumber = walkDispatches;
                  yield* Deferred.succeed(firstWalkStarted, undefined);
                  yield* Deferred.await(releaseWalk);
                } else if (key === "family.look") {
                  transactDispatches += 1;
                  callNumber = transactDispatches;
                  if (callNumber === 1) {
                    yield* Deferred.succeed(firstTransactStarted, undefined);
                    yield* Deferred.await(releaseTransact);
                  }
                }
                return makeOpEnvelope({
                  requestId: request.requestId,
                  opName: key,
                  verdict: "committed",
                  result: { echoedKey: key, call: callNumber },
                });
              }),
          }),
        );

        const ctx = yield* Layer.build(
          fleetLayer.pipe(Layer.provideMerge(Layer.mergeAll(mem.layer, transport))),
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

        const makeEnv = (caller: "human" | "anonymous") => {
          const deps: FeedDep[] = [];
          const env = Layer.mergeAll(
            Layer.succeed(
              FeedDeps,
              FeedDeps.of({
                record: (dep) =>
                  Effect.sync(() => {
                    deps.push(dep);
                  }),
                consume: () => Effect.void,
              }),
            ),
            Layer.succeed(RequestIdentity, {
              requestId: `req-${caller}`,
              caller: { kind: caller, via: "local" },
              readOnly: true,
            }),
          );
          return { deps, env };
        };

        const human = makeEnv("human");
        const anonymous = makeEnv("anonymous");
        const walkArgs = {
          via: null,
          request: { selector: { kind: "from", unitId: 6059308, candidateBoxIn: 36 } } as never,
          target: { kind: "document" as const, key: DOC_KEY_1 },
          share: true as const,
        };

        const fHuman = yield* Effect.forkChild(
          read.native("ducts.snapshot.walk", walkArgs).pipe(Effect.provide(human.env)),
        );
        yield* Deferred.await(firstWalkStarted);
        const fAnon = yield* Effect.forkChild(
          read.native("ducts.snapshot.walk", walkArgs).pipe(Effect.provide(anonymous.env)),
        );
        yield* Effect.repeat(Effect.yieldNow, { times: 20 });

        yield* Queue.offer(
          sseQueue,
          docEvent(
            "inc-share",
            1,
            {
              openSequence: 17,
              key: DOC_KEY_1,
              title: "Hospital.rvt",
              isActive: true,
              changeRevision: 2,
            },
            SSE_EVENT_TYPES.docChanged,
          ),
        );
        yield* nextEventMatching(
          eventQueue,
          (e) => e.type === "document-changed" && e.document.changeRevision === 2,
        );

        const rev2Env = makeEnv("anonymous");
        const fRev2 = yield* Effect.forkChild(
          read.native("ducts.snapshot.walk", walkArgs).pipe(Effect.provide(rev2Env.env)),
        );
        yield* Effect.repeat(Effect.yieldNow, { times: 20 });

        yield* Deferred.succeed(releaseWalk, undefined);
        const [rHuman, rAnon, rRev2] = yield* Effect.all([
          Fiber.join(fHuman),
          Fiber.join(fAnon),
          Fiber.join(fRev2),
        ]);

        expect(walkDispatches).toBe(2);
        expect(rHuman.body).toEqual({ echoedKey: "ducts.snapshot.walk", call: 1 });
        expect(rAnon.body).toEqual(rHuman.body);
        expect(rHuman.version).toBe("doc:inc-share:17:0:1");
        expect(rAnon.version).toBe("doc:inc-share:17:0:1");
        expect(rRev2.body).toEqual({ echoedKey: "ducts.snapshot.walk", call: 2 });
        expect(rRev2.version).toBe("doc:inc-share:17:0:2");
        expect(human.deps).toContain(feedDep.document(DOC_KEY_1));
        expect(anonymous.deps).toContain(feedDep.document(DOC_KEY_1));
        expect(rev2Env.deps).toContain(feedDep.document(DOC_KEY_1));

        const transactArgs = {
          via: null,
          request: { outDir: "out" },
          target: { kind: "document" as const, key: DOC_KEY_1 },
          share: true as const,
        };
        const t1 = yield* Effect.forkChild(
          read.native("family.look", transactArgs).pipe(Effect.provide(human.env)),
        );
        yield* Deferred.await(firstTransactStarted);
        const t2 = yield* Effect.forkChild(
          read.native("family.look", transactArgs).pipe(Effect.provide(anonymous.env)),
        );
        yield* Effect.repeat(Effect.yieldNow, { times: 20 });
        yield* Deferred.succeed(releaseTransact, undefined);
        const [tr1, tr2] = yield* Effect.all([Fiber.join(t1), Fiber.join(t2)]);
        expect(transactDispatches).toBe(2);
        expect(tr1.body).toEqual({ echoedKey: "family.look", call: 1 });
        expect(tr2.body).toEqual({ echoedKey: "family.look", call: 2 });
      }),
  );
});

describe("Live settlement is bounded separately from transport-loss recovery", () => {
  const POLL = "250 millis";
  const env = (
    requestId: string,
    verdict: OpEnvelope["verdict"],
    extra: Partial<Parameters<typeof makeOpEnvelope>[0]> = {},
  ): OpEnvelope =>
    makeOpEnvelope({
      requestId,
      opName: "revit.slow",
      verdict,
      ...extra,
    });

  type Script = {
    readonly post: (requestId: string) => Effect.Effect<OpEnvelope, TransportLost>;
    readonly get: (requestId: string, n: number) => Effect.Effect<OpEnvelope, TransportLost>;
    readonly cancel?: (requestId: string) => OpsCancelResult;
  };

  const scriptedFleet = (
    serviceName: string,
    script: Script,
    limits: Partial<RevitFleetLimitsConfig>,
    operation = { key: "revit.slow", body: {} },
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
            listDocs: base.listDocs,
            invokeOp: (_sessionId, request) => script.post(request.requestId),
            getOp: (_sessionId, requestId) =>
              Effect.suspend(() => {
                const n = (gets.get(requestId) ?? 0) + 1;
                gets.set(requestId, n);
                return script.get(requestId, n);
              }),
            cancelOp: (sessionId, requestId) =>
              script.cancel
                ? Effect.succeed(script.cancel(requestId))
                : base.cancelOp(sessionId, requestId),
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
          ...operation,
          target: null,
          via: null,
        }),
      );
      return { fleet, controls: mem.controls, run, gets };
    });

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
    "a. invoke times out, then Revit answers `running` far past maxSettlementPolls: waits and succeeds",
    () =>
      Effect.gen(function* () {
        const { run, gets } = yield* scriptedFleet(
          "live-long-started",
          {
            post: () => Effect.fail(lost),
            get: (id, n) =>
              Effect.succeed(
                n <= 20 ? env(id, "running") : env(id, "committed", { result: { n } }),
              ),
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
          { post: (id) => Effect.succeed(env(id, "running")), get: () => Effect.fail(lost) },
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
    "c. a live `running` frame resets the loss counter: interleaved losses never exhaust recovery",
    () =>
      Effect.gen(function* () {
        const { run } = yield* scriptedFleet(
          "live-interleaved",
          {
            post: (id) => Effect.succeed(env(id, "running")),
            get: (id, n) =>
              n > 18
                ? Effect.succeed(env(id, "committed", { result: null }))
                : n % 3 === 0
                  ? Effect.succeed(env(id, "running"))
                  : Effect.fail(lost),
          },
          { maxSettlementPolls: 2 },
        );
        const { value } = yield* settle(run, 40);
        expect(value.outcome.kind).toBe("succeeded");
      }),
  );

  effectTest("member actions get a Host budget, reads and SDK operations keep theirs", () =>
    Effect.sync(() => {
      const request = (key: string) =>
        buildOpRequestEnvelope({
          key,
          requestId: "budget",
          intentSha: sha256Hex(key),
          sessionId: "s1",
          body: {},
          target: null,
          via: null,
        });
      expect(request("scripting.execute").timeoutMs).toBe(660_000);
      for (const key of ["family.build", "families.apply"])
        expect(request(key).timeoutMs, key).toBe(600000);
      for (const key of ["revit.detail.elements", "family.look", "docs.open", "docs.save"])
        expect(request(key).timeoutMs, key).toBeUndefined();
    }),
  );

  effectTest("a long script still owns its session after ten minutes of healthy claims", () =>
    Effect.gen(function* () {
      const reply = (requestId: string, done = false) =>
        Effect.succeed(
          makeOpEnvelope({
            requestId,
            opName: "scripting.execute",
            verdict: done ? "committed" : "running",
            ...(done && { result: {} }),
          }),
        );
      const { run } = yield* scriptedFleet(
        "long-script",
        { post: (id) => reply(id), get: (id, n) => reply(id, n === 11) },
        { pollDelay: "1 minute", maxSettlementPolls: 2 },
        { key: "scripting.execute", body: { timeoutSeconds: 720 } },
      );
      yield* TestClock.adjust("601 seconds");
      expect(run.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 minute");
      expect((yield* Fiber.join(run)).outcome.kind).toBe("succeeded");
    }),
  );

  effectTest("d. a never-settling live attempt still ends at maxLiveWait", () =>
    Effect.gen(function* () {
      const { run } = yield* scriptedFleet(
        "live-ceiling",
        {
          post: (id) => Effect.succeed(env(id, "running")),
          get: (id) => Effect.succeed(env(id, "running")),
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
          post: (id) => Effect.succeed(env(id, "running")),
          get: (id) => Effect.succeed(env(id, "running")),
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
          post: (id) => Effect.succeed(env(id, "running")),
          get: (id) => Effect.succeed(cancelled ? env(id, "cancelled") : env(id, "running")),
          cancel: (id) => {
            cancelled = true;
            return cancelResult(id, {
              cancelRequested: true,
              alreadySettled: true,
              currentEnvelope: env(id, "cancelled"),
            });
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
    "g. after cancel, `running` heartbeats no longer extend the wait: bounded by maxSettlementPolls",
    () =>
      Effect.gen(function* () {
        const { run, fleet } = yield* scriptedFleet(
          "live-cancel-ignored",
          {
            post: (id) => Effect.succeed(env(id, "running")),
            get: (id) => Effect.succeed(env(id, "running")),
            cancel: (id) =>
              cancelResult(id, {
                cancelRequested: false,
                alreadySettled: false,
                currentEnvelope: env(id, "running"),
              }),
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

  effectTest(
    "classifyOpEnvelope routes every outcome through interpretOpOutcome and never collapses unknown/confirmed_noncommit",
    () =>
      Effect.sync(() => {
        const partial = classifyOpEnvelope(
          makeOpEnvelope({
            requestId: "r-partial",
            opName: "families.apply",
            verdict: "committed",
            result: {
              receipts: [
                { familyName: "A", success: true },
                { familyName: "B", success: false },
              ],
            },
          }),
          { requestId: "r-partial", opName: "families.apply" },
        );
        expect(partial.outcome).toEqual({
          kind: "succeeded",
          result: {
            receipts: [
              { familyName: "A", success: true },
              { familyName: "B", success: false },
            ],
          },
        });

        const confirmedNoncommit = classifyOpEnvelope(
          makeOpEnvelope({
            requestId: "r-cn",
            opName: "ducts.apply",
            verdict: "failed",
            effectKnowledge: "confirmed",
            error: {
              code: ERROR_CODES.INTERNAL_ERROR,
              message: "post-write failure",
              retryable: false,
            },
          }),
          { requestId: "r-cn", opName: "ducts.apply" },
        );
        expect(confirmedNoncommit.outcome).toMatchObject({ kind: "unknown", dispatched: true });

        const corrupt = classifyOpEnvelope(
          makeOpEnvelope({
            requestId: "r-corrupt",
            opName: "ducts.apply",
            verdict: "abandoned",
            effectKnowledge: "unknown",
            error: {
              code: ERROR_CODES.CORRUPT_CLAIM,
              message: "corrupt claim file",
              retryable: false,
            },
          }),
          { requestId: "r-corrupt", opName: "ducts.apply" },
        );
        expect(corrupt.outcome).toMatchObject({ kind: "unknown", dispatched: true });

        const committedNoPayload = classifyOpEnvelope(
          makeOpEnvelope({
            requestId: "r-missing-res",
            opName: "ducts.apply",
            verdict: "committed",
            responseAvailability: "unavailable",
          }),
          { requestId: "r-missing-res", opName: "ducts.apply" },
        );
        expect(committedNoPayload.outcome).toMatchObject({ kind: "unknown", dispatched: true });

        const refusedPre = classifyOpEnvelope(
          makeOpEnvelope({
            requestId: "r-refused",
            opName: "ducts.apply",
            verdict: "rejected",
            effectKnowledge: "unchanged",
            error: {
              code: ERROR_CODES.DOC_FENCE_MISMATCH,
              message: "stale fence",
              retryable: false,
            },
          }),
          { requestId: "r-refused", opName: "ducts.apply" },
        );
        expect(refusedPre.outcome).toEqual({ kind: "refused", message: "stale fence" });
      }),
  );

  effectTest(
    "decodeLineagePayload decodes Pe.Tools and SDK DocumentLineageEvent payloads and rejects malformed input",
    () =>
      Effect.sync(() => {
        const direct = decodeLineagePayload({
          lineageId: "lin-1",
          seq: 1,
          incarnationId: "inc-1",
          kind: "detach",
          fromKey: DOC_KEY_1,
          toKey: DOC_KEY_1,
          fromFence: null,
          toFence: null,
        });
        expect(direct).toMatchObject({
          lineageId: "lin-1",
          seq: 1,
          incarnationId: "inc-1",
          kind: "detach",
        });

        const sdkDoc: TrackedDocumentSummary = makeTrackedDoc({
          key: DOC_KEY_2,
          openIncarnationId: "inc-2",
          openSequence: 4,
          revisionSequence: 3,
          keyEpoch: 3,
        });
        expect(
          decodeLineagePayload({
            kind: "opened",
            document: sdkDoc,
            reason: "initial open",
          }),
        ).toBeNull();

        const fromSdk = decodeLineagePayload(
          {
            kind: "saved_as",
            document: sdkDoc,
            previousDocumentKeyId: DOC_KEY_1,
            previousFence: {
              documentKeyId: DOC_KEY_1,
              openIncarnationId: "inc-2",
              openSequence: 4,
              revisionSequence: 2,
              keyEpoch: 2,
            },
            removedOpenIds: ["4"],
            reason: "saved as new file",
          },
          { seq: 1, cursor: 10 },
        );
        expect(fromSdk).toMatchObject({
          kind: "save-as",
          seq: 1,
          fromKey: DOC_KEY_1,
          toKey: DOC_KEY_2,
          fromFence: { incarnationId: "inc-2", openId: "4", keyEpoch: 2 },
          toFence: { incarnationId: "inc-2", openId: "4", keyEpoch: 3 },
        });

        const secondTransition = decodeLineagePayload(
          {
            kind: "key_changed",
            document: makeTrackedDoc({
              key: DOC_KEY_1,
              openIncarnationId: "inc-2",
              openSequence: 4,
              revisionSequence: 4,
            }),
            previousDocumentKeyId: DOC_KEY_2,
            previousFence: sdkDoc.fence,
          },
          { seq: 2, cursor: 11 },
        );
        expect(secondTransition).toMatchObject({
          kind: "save-as",
          seq: 2,
          fromKey: DOC_KEY_2,
          toKey: DOC_KEY_1,
        });
        expect(secondTransition?.lineageId).not.toBe(fromSdk?.lineageId);

        expect(decodeLineagePayload({ lineageId: "", seq: 4 })).toBeNull();
      }),
  );

  effectTest(
    "Astra #2: trackedDocumentToFleet derives canonical central source for non-detached workshared local models",
    () =>
      Effect.sync(() => {
        const centralPath = "C:\\Central\\Hospital.rvt";
        const expectedSource = `file:${sha256Hex(centralPath.toLowerCase()).slice(0, 24)}`;
        const localDoc = makeTrackedDoc({
          key: "file:aaaaaaaaaaaaaaaaaaaaaaaa",
          openIncarnationId: "inc-ws",
          openSequence: 1,
          revisionSequence: 2,
          path: "C:\\Local\\Hospital_user.rvt",
          centralPath,
          isWorkshared: true,
          isDetached: false,
        });
        const fleetDoc = trackedDocumentToFleet("s1", localDoc);
        expect(fleetDoc?.source).toBe(expectedSource);
        expect(fleetDoc?.act.key).toBe("file:aaaaaaaaaaaaaaaaaaaaaaaa");

        const detachedDoc = makeTrackedDoc({
          key: "file:bbbbbbbbbbbbbbbbbbbbbbbb",
          openIncarnationId: "inc-ws",
          openSequence: 2,
          revisionSequence: 1,
          path: "C:\\Local\\Hospital_detached.rvt",
          centralPath,
          isWorkshared: true,
          isDetached: true,
        });
        expect(trackedDocumentToFleet("s1", detachedDoc)?.source).toBe(
          "file:bbbbbbbbbbbbbbbbbbbbbbbb",
        );
      }),
  );

  effectTest(
    "Astra #7: classifyOpEnvelope retains evidence and marks storeEvidence:true on cancelled unknown outcomes",
    () =>
      Effect.sync(() => {
        const touched = { kind: "unknown" as const, reason: "cancelled-mid-effect" as const };
        const opReceipt = {
          requestId: "r-cancel-mid",
          key: "scripting.execute",
          pid: 4242,
          processStartUtc: "2026-12-24T09:00:00.000Z",
          verdict: "cancelled",
        };
        const classified = classifyOpEnvelope(
          makeOpEnvelope({
            requestId: "r-cancel-mid",
            opName: "scripting.execute",
            verdict: "cancelled",
            effectKnowledge: "unknown",
            metadata: {
              transport: "sdk",
              opReceipt,
              touched,
            },
          }),
          { requestId: "r-cancel-mid", opName: "scripting.execute" },
        );
        expect(classified.storeEvidence).toBe(true);
        expect(classified.outcome.kind).toBe("unknown");
        expect((classified.outcome as { touched?: unknown }).touched).toEqual(touched);
        expect((classified.outcome as { opReceipt?: unknown }).opReceipt).toEqual(opReceipt);
      }),
  );

  effectTest(
    "Stage 3.2H Item #10: Host restart after Save As A->B keeps keyEpoch:1 across replayed doc.opened(A, 0) and doc.lineage(A->B, 0->1)",
    () =>
      Effect.gen(function* () {
        const { controls, fleet } = yield* bootFleet("fleet-restart-saveas");
        const events = yield* Queue.unbounded<FleetEvent>();
        yield* fleet.events.pipe(
          Stream.runForEach((ev) => Queue.offer(events, ev).pipe(Effect.asVoid)),
          Effect.forkScoped,
        );
        const s1 = makeSession("s-restart-saveas", 9091);
        const docA = makeTrackedDoc({
          key: DOC_KEY_1,
          openIncarnationId: "inc-saveas-1",
          openSequence: 7,
          revisionSequence: 0,
          keyEpoch: 0,
          title: "A.rvt",
        });
        const docBAtSaveAs = makeTrackedDoc({
          key: DOC_KEY_2,
          openIncarnationId: "inc-saveas-1",
          openSequence: 7,
          revisionSequence: 1,
          keyEpoch: 1,
          title: "B.rvt",
        });
        const docB = makeTrackedDoc({
          key: DOC_KEY_2,
          openIncarnationId: "inc-saveas-1",
          openSequence: 7,
          revisionSequence: 2,
          keyEpoch: 1,
          title: "B.rvt",
        });

        yield* controls.revit.setDocs(s1.sessionId, [docB]);
        yield* controls.revit.addSession(s1);
        yield* nextEventMatching(
          events,
          (e) =>
            e.type === "roster" &&
            e.roster.documents.some((d) => d.act.key === DOC_KEY_2 && d.act.fence.keyEpoch === 1),
        );

        yield* controls.revit.pushEvent(
          s1.sessionId,
          makeSseEvent(1, SSE_EVENT_TYPES.docOpened, docA as never),
        );
        yield* controls.revit.pushEvent(
          s1.sessionId,
          makeSseEvent(2, SSE_EVENT_TYPES.docLineage, {
            kind: "saved_as",
            document: docBAtSaveAs,
            previousDocumentKeyId: DOC_KEY_1,
            previousFence: docA.fence,
            reason: "save-as",
          } as never),
        );
        const docBNext = makeTrackedDoc({
          key: DOC_KEY_2,
          openIncarnationId: "inc-saveas-1",
          openSequence: 7,
          revisionSequence: 3,
          keyEpoch: 1,
          title: "B.rvt",
        });
        yield* controls.revit.pushEvent(
          s1.sessionId,
          makeSseEvent(3, SSE_EVENT_TYPES.docChanged, docBNext as never),
        );
        yield* nextEventMatching(
          events,
          (e) => e.type === "document-changed" && e.document.changeRevision === 3,
        );

        const after = yield* fleet.roster;
        const doc = after.documents.find((d) => d.act.fence.openId === "7")!;
        expect(doc.act.key).toBe(DOC_KEY_2);
        expect(doc.act.fence.keyEpoch).toBe(1);
        expect(doc.changeRevision).toBe(3);
        const lin = after.lineage?.find((l) => l.fromKey === DOC_KEY_1 && l.toKey === DOC_KEY_2);
        expect(lin?.fromFence?.keyEpoch).toBe(0);
        expect(lin?.toFence?.keyEpoch).toBe(1);
      }),
  );
});
