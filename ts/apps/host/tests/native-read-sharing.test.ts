import { findCredential, reveal } from "@pe/host-contracts/credential-read";
import { recordRead, writeAct } from "../src/read-fences.ts";
import { pea } from "./callers.ts";
import { nativeDispatchDeclaration } from "../src/command-registry.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import type { Caller } from "@pe/agent-contracts";
import type { HostBridgeEvent } from "@pe/host-internal/bridge";
import { opsCatalogRoute } from "../src/ops-catalog.ts";
import { SdkDriver } from "../src/sdk-session.ts";
import { nativeReadRoot, settingsSchemaRoute } from "../src/app.ts";
import { testHostInputs, journalAt, callRouteOver, captureStore } from "./effect-test.ts";
import { Context, Deferred, Effect, Fiber, Layer, Queue, Ref, Schema } from "effect";
import { NodeHttpClient, NodeServices } from "@effect/platform-node";
import { expect, test, vi } from "vite-plus/test";
import { detachedBridge, sessionView, effectTest, settle, captureLogs } from "./effect-test.ts";
import { NativeReads, NativeReadLimits } from "../src/native-reads.ts";
import { commandReadOwnership } from "../src/command-reads.ts";
import { RevitBridge } from "@pe/host-internal/bridge";
import { CANCEL_OPERATION_KEY } from "../src/bridge.ts";
import { prepareRead } from "../../../packages/host-internal/src/read-admission.ts";
import type { DoorFailure, NativeAnswer, NativeOutcome } from "@pe/host-internal/request-contracts";
import { HttpRouter } from "effect/http";
import { retainedNativeRead } from "../src/call-route.ts";
import { RequestIdentity, admittedRequestIdentity } from "@pe/host-internal/request-identity";
import { createReadSchemas } from "../src/request-services.ts";
import { httpProblems } from "../src/http-problems.ts";
import { hostOwnership } from "../src/host-ownership.ts";
import { replay } from "./sdk-replay.ts";
import type { ActionJournal } from "../src/action-journal.ts";
import {
  completeBridgeRequest,
  makeDispatcher,
  NativeReadRecorder,
} from "@pe/host-internal/dispatch";
import type { BridgeFrame } from "@pe/host-contracts/contracts";
import { Publications } from "../src/reads/publications.ts";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { createShellState } from "../src/shell-state.ts";

// PU-4: a noted Save As the shell has not ingested is not shell state. The saved document's own
// act is refused by the live fence; an act on a sibling whose key and fence held is dispatched.
const s3Cases = [
  "basis",
  "open-fence",
  "closed",
  "reopened",
  "disconnected",
  "uningested-save-as",
  "uningested-sibling-save-as",
] as const;
for (const stale of s3Cases)
  effectTest(`S3 settles a stale ${stale} at the native write after queue admission`, () =>
    Effect.gen(function* () {
      const atWrite = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const sent = yield* Queue.unbounded<BridgeFrame>();
      const declarations: string[] = [];
      const dispatcher = yield* makeDispatcher({
        nativeDispatchDeclaration: (key) => {
          declarations.push(key);
          return key === "revit.detail.elements" ? undefined : nativeDispatchDeclaration(key);
        },
        command: () => undefined,
        commandLeafRefusal: () => null,
        bridgeValidateDispatch: async () => null,
        bridgeDispatchRefusal: async () => null,
        markBridgeDispatched: async () => {},
        recordBridgeQueue: async () => {},
      });
      const key = fixtureDocumentKey("project:file:s3-native");
      const fence = fixtureFence({ openId: "s3-open" });
      const state = (...open: (typeof fence)[]) =>
        sessionView({
          connected: true,
          sessionId: "s3",
          state: { openDocuments: open.map((fence) => ({ key, fence, openId: fence.openId })) },
        }).state!;
      const shell = createShellState({
        incarnation: 1,
        initial: {
          places: { places: [] },
          lineage: {},
          selected: null,
          replies: {},
          since: 0,
          seen: {},
        },
        persist: () => {},
      });
      const roster = { documents: [{ key, fence }], sessions: [], lineage: [] };
      yield* Effect.promise(() => shell.ingest(roster));
      dispatcher.bindShellDispatch({
        capture: shell.captureDispatch,
        refusal: (captured) => shell.dispatch(captured, () => undefined),
      });
      const session = yield* dispatcher.register({
        sessionId: "s3",
        processId: 43,
        processStartUtcUnixMs: 1000,
        state: state(fence),
        connection: {
          epoch: 1,
          send: (frame, beforeWrite) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(atWrite, undefined);
              yield* Deferred.await(resume);
              const refusal = beforeWrite?.();
              if (refusal) return yield* Effect.fail(refusal);
              yield* Queue.offer(sent, frame);
            }),
          lane: null,
          sourceRoot: null,
          installedRoot: null,
          serviceName: "test",
          sdkSessionId: null,
          buildStamp: null,
        },
      });
      for (const operation of ["revit.detail.elements", "test.undeclared"]) {
        const admission = yield* Effect.result(
          dispatcher.invokeHandle(
            operation,
            {},
            "s3",
            { kind: "key", key },
            undefined,
            undefined,
            undefined,
          ),
        );
        expect(admission).toMatchObject({
          _tag: "Failure",
          failure: { message: `'${operation}' has no catalog declaration for document dispatch` },
        });
        expect(declarations.at(-1)).toBe(operation);
      }
      const pending = yield* Effect.forkScoped(
        dispatcher.invoke(
          "revit.apply.parameter-links",
          {},
          { key, fence },
          "s3",
          { kind: "key", key },
          "s3-write",
        ),
      );
      yield* Deferred.await(atWrite);
      // The shell alone has seen the lifetime move; every other case moves live bridge state only.
      const reopened = { ...fence, openId: "s3-reopened" };
      if (stale === "basis")
        yield* Effect.promise(() =>
          shell.ingest({ ...roster, documents: [{ key, fence: reopened }] }),
        );
      else if (stale === "disconnected") yield* Ref.set(session.connection, null);
      else if (stale === "closed") yield* Ref.set(session.state, state());
      else if (stale === "reopened") yield* Ref.set(session.state, state(reopened));
      else if (stale === "uningested-save-as" || stale === "uningested-sibling-save-as") {
        // Live bridge state carries the Save As and its lineage event; shell.ingest never runs.
        const sibling = stale === "uningested-sibling-save-as";
        const fromKey = sibling ? fixtureDocumentKey("project:file:s3-sibling") : key;
        const fromFence = sibling ? fixtureFence({ openId: "s3-sibling" }) : fence;
        const toKey = fixtureDocumentKey("project:file:s3-saved");
        const toFence = { ...fromFence, keyEpoch: fromFence.keyEpoch + 1 };
        yield* Ref.set(session.state, {
          ...state(fence),
          openDocuments: [
            ...(sibling ? state(fence).openDocuments : []),
            {
              key: toKey,
              fence: toFence,
              openId: toFence.openId,
              title: "Saved",
              isFamilyDocument: false,
              isActive: false,
              projectHome: null,
            },
          ],
          documentLineage: [
            {
              lineageId: "s3-save",
              seq: 1,
              incarnationId: fromFence.incarnationId,
              kind: "save-as",
              fromKey,
              toKey,
              fromFence,
              toFence,
            },
          ],
        });
      } else yield* Ref.set(session.state, state({ ...fence, keyEpoch: fence.keyEpoch + 1 }));
      yield* Deferred.succeed(resume, undefined);
      if (stale === "basis" || stale === "uningested-sibling-save-as") {
        const { requestId } = (yield* Queue.take(sent)).request!;
        yield* completeBridgeRequest(
          session.requests,
          {
            requestId,
            ok: true,
            payloadJson: "{}",
            errorMessage: null,
            evidenceJson: null,
            resolvedDocumentKey: null,
            resolvedFence: null,
            metrics: {
              requestBytes: 0,
              responseBytes: 0,
              revitExecutionMs: 0,
              roundTripMs: 0,
              serializationMs: 0,
            },
          },
          1,
        );
        expect((yield* Fiber.await(pending))._tag).toBe("Success");
        return;
      }
      const result = yield* Effect.raceFirst(
        Fiber.await(pending).pipe(Effect.map((exit) => ({ kind: "answer" as const, exit }))),
        Queue.take(sent).pipe(Effect.as({ kind: "sent" as const })),
      );
      expect(result.kind).toBe("answer");
      if (result.kind === "answer")
        expect(result.exit).toMatchObject({
          _tag: "Failure",
          cause: {
            reasons: [
              {
                error: {
                  message:
                    stale === "disconnected"
                      ? "The Revit connection moved before dispatch"
                      : stale === "closed" || stale === "uningested-save-as"
                        ? "document-closed: the admitted document row is absent"
                        : "stale-fence: the admitted document row is absent",
                  evidence: { notDispatched: true },
                },
              },
            ],
          },
        });
    }),
  );

for (const supersedes of ["queued", "at-claim"] as const)
  effectTest(`S6 only the current reading claims the native send (${supersedes})`, () =>
    Effect.gen(function* () {
      const sends = yield* Queue.unbounded<NonNullable<BridgeFrame["request"]>>();
      const atClaim = Promise.withResolvers<void>(),
        resume = Promise.withResolvers<void>();
      const dispatcher = yield* makeDispatcher({
        nativeDispatchDeclaration,
        command: () => undefined,
        commandLeafRefusal: () => null,
        bridgeValidateDispatch: async () => null,
        bridgeDispatchRefusal: async (requestId) => {
          if (requestId === "B" && supersedes === "at-claim") {
            atClaim.resolve();
            await resume.promise;
          }
          return null;
        },
        markBridgeDispatched: async () => {},
        recordBridgeQueue: async () => {},
      });
      const key = fixtureDocumentKey("S6-document");
      const session = yield* dispatcher.register({
        sessionId: "plans",
        processId: 42,
        processStartUtcUnixMs: 1000,
        state: sessionView({ connected: true, state: { openDocuments: [{ key, openId: "open" }] } })
          .state!,
        connection: {
          epoch: 1,
          send: (frame) => Queue.offer(sends, frame.request!).pipe(Effect.asVoid),
          lane: null,
          sourceRoot: null,
          installedRoot: null,
          serviceName: "test",
          sdkSessionId: null,
          buildStamp: null,
        },
      });
      const terminal = (requestId: string) =>
        completeBridgeRequest(
          session.requests,
          {
            requestId,
            ok: true,
            payloadJson: "{}",
            errorMessage: null,
            evidenceJson: null,
            resolvedDocumentKey: null,
            resolvedFence: null,
            metrics: {
              requestBytes: 0,
              responseBytes: 0,
              revitExecutionMs: 0,
              roundTripMs: 0,
              serializationMs: 0,
            },
          },
          1,
        );
      const publications = new Publications();
      const holders: string[] = [];
      const observe = dispatcher.observeHolder?.("plans", (holder) =>
        holders.push(holder?.requestId ?? "idle"),
      );
      const enqueue = (id: string, generation: number) => {
        const demand = publications.admission("reading", generation);
        return dispatcher.invokeHandle(
          "rooms.roster",
          {},
          "plans",
          { kind: "key", key },
          id,
          demand,
          undefined,
        );
      };
      const a = yield* enqueue("A", 1);
      expect((yield* Queue.take(sends)).requestId).toBe("A");
      const b = yield* enqueue("B", 2);
      if (supersedes === "at-claim") {
        yield* terminal("A");
        yield* Effect.promise(() => atClaim.promise);
      }
      // B stays admitted. No release, interruption or op.cancel can cover a missing claim check.
      const c = yield* enqueue("C", 3);
      if (supersedes === "queued") yield* terminal("A");
      resume.resolve();
      const next = (yield* Queue.take(sends)).requestId;
      if (next === "B") {
        yield* terminal("B");
        yield* Queue.take(sends);
      }
      yield* terminal("C");
      yield* a.answer;
      yield* c.answer;
      expect(next).toBe("C");
      expect(yield* b.terminal).toBe("never-dispatched");
      yield* until(() => holders.at(-1) === "idle");
      expect(holders).toEqual(["idle", "A", "idle", "B", "idle", "C", "idle"]);
      observe?.();
      expect(Queue.sizeUnsafe(sends)).toBe(0);
    }),
  );

const sharedDocumentKey = fixtureDocumentKey("shared-document");
const descriptor = {
  operationKey: "read",
  operation: { key: "read", intent: "Read" as const },
  processIncarnation: { pid: 42, startedAt: 1000 },
  openDocumentLifetime: { key: sharedDocumentKey, fence: fixtureFence({ openId: "open-a" }) },
  freshnessGeneration: "generation:0",
  representation: "overview" as const,
  responseSchemaVersion: "1",
};
const prepare = (input: Schema.Json = {}, overrides = {}) =>
  prepareRead({ ...descriptor, ...overrides }, input, Schema.Json, Schema.Json);
const until = (ready: () => boolean): Effect.Effect<void> =>
  Effect.suspend(() =>
    ready() ? Effect.void : Effect.yieldNow.pipe(Effect.andThen(until(ready))),
  );

const makeHarness = (holdCancel = false) =>
  Effect.gen(function* () {
    const jobs: {
      id: string;
      answer: Deferred.Deferred<
        NativeAnswer<unknown, "unavailable"> & { ranOn: null },
        DoorFailure
      >;
      terminal: Deferred.Deferred<NativeOutcome>;
    }[] = [];
    const cancels: string[] = [];
    let cancelWaiters = 0;
    const bridge = detachedBridge({
      invokeHandle: (
        _key: string,
        _input: unknown,
        _session?: string,
        _document?: unknown,
        id?: string,
      ) =>
        Effect.gen(function* () {
          const job = {
            id: id!,
            answer: yield* Deferred.make<
              NativeAnswer<unknown, "unavailable"> & { ranOn: null },
              DoorFailure
            >(),
            terminal: yield* Deferred.make<NativeOutcome>(),
          };
          jobs.push(job);
          return { answer: Deferred.await(job.answer), terminal: Deferred.await(job.terminal) };
        }),
      invoke: (_key: string, input: any) =>
        Effect.gen(function* () {
          cancels.push(input.requestId);
          if (holdCancel) {
            cancelWaiters++;
            yield* Effect.never.pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  cancelWaiters--;
                }),
              ),
            );
          }
          return {
            value: {},
            target: { ranOn: null, session: "session", document: null, documentKey: null },
          };
        }),
    });
    const services = yield* Layer.build(
      NativeReads.layer.pipe(Layer.provide(Layer.succeed(RevitBridge, bridge))),
    );
    const reads = Context.get(services, NativeReads);
    const answer = (index: number, value: Schema.Json = {}) =>
      Deferred.succeed(jobs[index]!.answer, {
        value,
        nativeRequestId: jobs[index]!.id,
        actualTarget: {
          processIncarnation: descriptor.processIncarnation,
          openDocumentLifetime: descriptor.openDocumentLifetime,
        },
        freshness: { freshnessGeneration: null, freshnessEvidence: "unavailable" },
        cost: {},
        outcome: "native-acknowledged",
        ranOn: null,
      });
    return { reads, jobs, cancels, answer, cancelWaiters: () => cancelWaiters };
  });
const harness = makeHarness();

effectTest(
  "native response decode names the first Ajv path and keyword in the 502 and host log",
  () => {
    const logs = captureLogs();
    return Effect.gen(function* () {
      const { reads, jobs, answer } = yield* harness;
      const schemas = yield* readSchemas("mep.system.members");
      const read = yield* prepareRead(
        { ...descriptor, operationKey: "mep.system.members" },
        {},
        schemas.request,
        schemas.response,
      );
      const pending = yield* reads
        .join(read, "session", sharedDocumentKey)
        .pipe(Effect.result, Effect.forkScoped);
      yield* until(() => jobs.length === 1);
      yield* answer(0, { systems: "invalid", elements: [] });
      yield* Deferred.succeed(jobs[0]!.terminal, "native-acknowledged");
      const result = yield* Fiber.join(pending);
      expect(result._tag).toBe("Failure");
      if (result._tag !== "Failure") return;
      const web = HttpRouter.toWebHandler(
        HttpRouter.add("GET", "/decode", () => Effect.fail(result.failure)).pipe(
          Layer.provide(httpProblems),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(web.dispose));
      const response = yield* Effect.promise(() => web.handler(new Request("http://host/decode")));
      expect(response.status).toBe(502);
      const problem = yield* Effect.promise(() => response.json());
      expect(problem).toMatchObject({
        problem: "read.response",
        message: expect.stringContaining("/systems (type)"),
      });
      const logged = logs.lines.find((line) =>
        JSON.stringify(line.message).includes("Native read decode failed"),
      );
      expect(JSON.stringify(logged?.message)).toContain("op=mep.system.members");
      expect(JSON.stringify(logged?.message)).toContain("/systems (type)");
    }).pipe(Effect.provide(logs.layer));
  },
);

effectTest(
  "command reads wait for native cleanup after the answer; Stop detaches only their lease",
  () =>
    Effect.gen(function* () {
      const { reads, jobs, answer, cancels } = yield* harness;
      const prepared = yield* prepare();
      const identity = admittedRequestIdentity({ kind: "human", via: "local" }, {});
      const owned = commandReadOwnership(
        {
          resolve: () => Effect.die("unused"),
          read: () =>
            Effect.flatMap(RequestIdentity, (owner) =>
              reads.join(prepared, "session", sharedDocumentKey, owner),
            ),
        },
        reads,
      );
      const owner = owned.readOwnership.open(identity);
      const flight = yield* owned
        .nativeRead!.read({ key: "revit.detail.space-scene", input: {}, scope: {} })
        .pipe(Effect.provideService(RequestIdentity, identity), Effect.forkScoped);
      yield* until(() => jobs.length === 1);
      yield* answer(0);
      yield* Fiber.join(flight);
      expect(owner.state().kind).toBe("unsettled");
      const settled = yield* Effect.forkScoped(Effect.promise(() => owner.settle()));
      yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
      expect(settled.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(jobs[0]!.terminal, "native-acknowledged");
      expect((yield* Fiber.join(settled)).kind).toBe("settled");
      expect(cancels).toEqual([]);
    }),
);

effectTest(
  "command Stop cannot settle unknown native work or cancel another owner's read lease",
  () =>
    Effect.gen(function* () {
      const { reads, jobs, answer, cancels } = yield* harness;
      const prepared = yield* prepare();
      const identity = admittedRequestIdentity({ kind: "human", via: "local" }, {});
      const peer = admittedRequestIdentity({ kind: "human", via: "local" }, {});
      const owned = commandReadOwnership(
        {
          resolve: () => Effect.die("unused"),
          read: () =>
            Effect.flatMap(RequestIdentity, (owner) =>
              reads.join(prepared, "session", sharedDocumentKey, owner),
            ),
        },
        reads,
      );
      const owner = owned.readOwnership.open(identity);
      const read = yield* owned
        .nativeRead!.read({ key: "revit.detail.space-scene", input: {}, scope: {} })
        .pipe(Effect.provideService(RequestIdentity, identity), Effect.forkScoped);
      yield* until(() => jobs.length === 1);
      const other = yield* reads
        .join(prepared, "session", sharedDocumentKey, peer)
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      expect((yield* reads.retained).joiners).toBe(2);
      yield* Effect.promise(() => owner.requestStop());
      yield* Fiber.await(read);
      expect(cancels).toEqual([]);
      const settled = yield* Effect.forkScoped(Effect.promise(() => owner.settle()));
      yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
      expect(settled.pollUnsafe()).toBeUndefined();
      yield* answer(0);
      yield* Fiber.join(other);
      yield* Deferred.succeed(jobs[0]!.terminal, "unknown-until-reconciled");
      expect((yield* Fiber.join(settled)).kind).toBe("unsettled");
    }),
);

effectTest(
  "joiners detach independently; last departure cancels once and retirement lasts until terminal, not answer",
  () =>
    Effect.gen(function* () {
      const { reads, jobs, cancels, cancelWaiters } = yield* makeHarness(true);
      const read = yield* prepare();
      const one = yield* reads.join(read, "session", sharedDocumentKey).pipe(Effect.forkScoped);
      yield* until(() => jobs.length === 1);
      const two = yield* reads.join(read, "session", sharedDocumentKey).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      expect((yield* reads.retained).joiners).toBe(2);
      yield* Fiber.interrupt(one);
      expect(cancels).toEqual([]);
      yield* Fiber.interrupt(two);
      yield* until(() => cancels.length === 1);
      expect(cancels).toEqual([jobs[0]!.id]);
      expect(cancelWaiters()).toBe(1);
      yield* Deferred.fail(jobs[0]!.answer, {
        _tag: "BridgeError",
        message: "unknown",
        status: 503,
        problem: "native.unknown",
      } as DoorFailure);
      yield* Effect.yieldNow;
      const refused = yield* reads.join(read, "session", sharedDocumentKey).pipe(Effect.result);
      expect(refused._tag).toBe("Failure");
      if (refused._tag === "Failure") expect(refused.failure._tag).toBe("ReadRetiring");
      expect(jobs).toHaveLength(1);
      expect((yield* reads.retained).entries).toBe(1);
      yield* Deferred.succeed(jobs[0]!.terminal, "native-acknowledged");
      yield* Effect.yieldNow;
      expect((yield* reads.retained).entries).toBe(0);
      yield* until(() => cancelWaiters() === 0);
    }),
);

effectTest(
  "canonical objects share; array order, incarnation, open lifetime and freshness do not",
  () =>
    Effect.gen(function* () {
      const { reads, jobs } = yield* harness;
      const input = { nested: { b: 2, a: 1 }, ids: [1, 2] };
      yield* reads
        .join(yield* prepare(input), "session", sharedDocumentKey)
        .pipe(Effect.forkScoped);
      yield* until(() => jobs.length === 1);
      yield* reads
        .join(yield* prepare({ ids: [1, 2], nested: { a: 1, b: 2 } }), "session", sharedDocumentKey)
        .pipe(Effect.forkScoped);
      for (const read of [
        yield* prepare({ ...input, ids: [2, 1] }),
        yield* prepare(input, { freshnessGeneration: "generation:1" }),
        yield* prepare(input, { processIncarnation: { pid: 42, startedAt: 2000 } }),
        yield* prepare(input, {
          openDocumentLifetime: {
            key: sharedDocumentKey,
            fence: fixtureFence({ openId: "open-b" }),
          },
        }),
      ])
        yield* reads.join(read, "session", sharedDocumentKey).pipe(Effect.forkScoped);
      yield* until(() => jobs.length === 5);
      expect((yield* reads.retained).joiners).toBe(6);
    }),
);

effectTest(
  "a replacement publication waits for the retiring native read and then reads again",
  () =>
    Effect.gen(function* () {
      const { reads, jobs, answer, cancels } = yield* harness;
      const prepared = yield* prepare();
      const old = yield* reads.join(prepared, "session", sharedDocumentKey).pipe(Effect.forkScoped);
      yield* until(() => jobs.length === 1);
      yield* Fiber.interrupt(old);
      yield* until(() => cancels.length === 1);

      const abandoned = yield* reads
        .join(prepared, "session", sharedDocumentKey, undefined, true)
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      expect((yield* reads.retained).joiners).toBe(1);
      yield* Fiber.interrupt(abandoned);
      expect((yield* reads.retained).joiners).toBe(0);

      const next = yield* reads
        .join(prepared, "session", sharedDocumentKey, undefined, true)
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      expect(next.pollUnsafe()).toBeUndefined();
      expect(jobs).toHaveLength(1);
      yield* Deferred.succeed(jobs[0]!.terminal, "native-acknowledged");
      yield* until(() => jobs.length === 2);
      yield* answer(1);
      expect((yield* Fiber.join(next)).nativeRequestId).toBe(jobs[1]!.id);
      expect(cancels).toHaveLength(1);
    }),
);

effectTest("successful values reach surviving joiners and are never cached after terminal", () =>
  Effect.gen(function* () {
    const { reads, jobs, answer, cancels } = yield* harness;
    const read = yield* prepare();
    const leaving = yield* reads.join(read, "session", sharedDocumentKey).pipe(Effect.forkScoped);
    const staying = yield* reads.join(read, "session", sharedDocumentKey).pipe(Effect.forkScoped);
    yield* until(() => jobs.length === 1);
    yield* Fiber.interrupt(leaving);
    yield* answer(0, { result: true });
    expect((yield* Fiber.join(staying)).value).toEqual({ result: true });
    expect(cancels).toEqual([]);
    yield* Deferred.succeed(jobs[0]!.terminal, "native-acknowledged");
    yield* Effect.yieldNow;
    yield* reads.join(read, "session", sharedDocumentKey).pipe(Effect.forkScoped);
    yield* until(() => jobs.length === 2);
  }),
);

effectTest("entry, joiner, encoded key and result bounds refuse without duplicate dispatch", () =>
  Effect.gen(function* () {
    const { reads, jobs, answer } = yield* harness;
    const read = yield* prepare();
    const waiting = yield* reads
      .join(read, "session", sharedDocumentKey)
      .pipe(Effect.result, Effect.forkScoped);
    yield* until(() => jobs.length === 1);
    expect((yield* reads.join(read, "session", sharedDocumentKey).pipe(Effect.result))._tag).toBe(
      "Failure",
    );
    expect(
      (yield* reads
        .join(yield* prepare({ other: true }), "session", sharedDocumentKey)
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    expect(
      (yield* reads
        .join(yield* prepare({ data: "x".repeat(2000) }), "session", sharedDocumentKey)
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    expect(jobs).toHaveLength(1);
    yield* answer(0, { data: "x".repeat(2000) });
    const oversized = yield* Fiber.join(waiting);
    expect(oversized._tag).toBe("Failure");
    if (oversized._tag === "Failure") expect(oversized.failure._tag).toBe("ReadBusy");
    expect((yield* reads.retained).entries).toBe(1);
  }).pipe(
    Effect.provideService(NativeReadLimits, {
      entries: 1,
      joiners: 1,
      keyBytes: 1024,
      resultBytes: 1024,
    }),
  ),
);

effectTest(
  "the host resolve door canonicalizes admitted input, resolves the supplied document and advances on journal acceptance",
  () =>
    Effect.gen(function* () {
      let accepted: (() => void) | undefined;
      const journal = {
        bindCommands: () => {},
        reconcile: async () => {},
        subscribe: (query: unknown, listener: () => void) => {
          expect(query).toEqual({ kinds: ["action"] });
          accepted = listener;
          return () => {
            accepted = undefined;
          };
        },
      } as unknown as ActionJournal;
      let activeOpen = "open-a";
      let processStart = 1000;
      let connected = true;
      let sdkCalls = 0;
      let sharedReads: NativeReads["Service"] | undefined;
      const jobs: {
        id: string;
        openId: string;
        start: number;
        answer: Deferred.Deferred<
          NativeAnswer<unknown, "unavailable"> & { ranOn: null },
          DoorFailure
        >;
        terminal: Deferred.Deferred<NativeOutcome>;
      }[] = [];
      const bridge = detachedBridge({
        invokeHandle: (_key, _input, _session, _document, id) =>
          Effect.gen(function* () {
            const job = {
              id: id!,
              // The open lifetime the roster showed when this job was dispatched.
              openId: activeOpen,
              start: processStart,
              answer: yield* Deferred.make<
                NativeAnswer<unknown, "unavailable"> & { ranOn: null },
                DoorFailure
              >(),
              terminal: yield* Deferred.make<NativeOutcome>(),
            };
            jobs.push(job);
            return { answer: Deferred.await(job.answer), terminal: Deferred.await(job.terminal) };
          }),
        list: Effect.sync(() =>
          connected
            ? [
                sessionView({
                  ...hostOwnership,
                  connected: true,
                  sessionId: "session",
                  processId: process.pid,
                  processStartUtcUnixMs: processStart,
                  state: {
                    openDocuments: [
                      {
                        openId: activeOpen,
                        isActive: true,
                        isFamilyDocument: false,
                        projectHome: null,
                        title: "Model",
                        address: "C:/model.rvt",
                      },
                    ],
                  },
                }),
              ]
            : [],
        ),
      });
      const sdkDriver = () => {
        sdkCalls++;
        return Effect.succeed(
          replay("doc-list", {
            result: { documents: [] },
            resolved: {
              payload: hostOwnership.lane === "dev" ? "checkout" : "installed",
              sourceRoot: hostOwnership.sourceRoot,
              installedRoot: hostOwnership.installedRoot,
              pid: process.pid,
              processStartUtc: new Date(processStart).toISOString(),
              id: null,
              how: null,
              buildStamp: null,
              observedAtUtc: new Date(1000).toISOString(),
              origin: null,
            },
          }),
        );
      };
      const captures = captureStore(mkdtempSync(join(tmpdir(), "pe-native-resolve-")));
      const web = HttpRouter.toWebHandler(
        Layer.mergeAll(
          callRouteOver(journal, captures).pipe(Layer.provide(testHostInputs)),
          settingsSchemaRoute,
          opsCatalogRoute(() => Effect.die("not navigation")),
          Layer.effectDiscard(
            Effect.gen(function* () {
              sharedReads = yield* NativeReads;
            }),
          ),
        )
          .pipe(nativeReadRoot(Layer.succeed(SdkDriver, sdkDriver)))
          .pipe(
            HttpRouter.provideRequest(
              Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerUndici),
            ),
            Layer.provideMerge(Layer.succeed(RevitBridge, bridge)),
          ),
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));
      const resolve = (
        input: object,
        operationKey = "revit.detail.space-scene",
        documentKey?: string,
      ) =>
        Effect.promise(async () => {
          const response = await web.handler(
            new Request("http://host/pe/reads/resolve", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ operationKey, input }),
            }),
            Context.make(
              RequestIdentity,
              admittedRequestIdentity(
                { kind: "human", via: "local" },
                { bridgeSessionId: "session", documentKey },
              ),
            ),
          );
          return { status: response.status, body: await response.json() };
        });
      const input = { elementIds: [3, 2], contextRepresentation: "overview" };
      expect((yield* resolve(input)).status).toBe(409);
      const resolveDocument = (input: Record<string, unknown>) =>
        resolve(input, undefined, "C:/model.rvt");
      const first = yield* resolveDocument(input);
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      expect(first.body.openDocumentLifetime).toMatchObject({ fence: { openId: "open-a" } });
      expect(first.body.processIncarnation).toEqual({ pid: process.pid, startedAt: 1000 });
      expect(first.body.normalizedInput).toBe(
        '{"contextRepresentation":"overview","elementIds":[3,2]}',
      );
      const reordered = yield* resolveDocument({
        contextRepresentation: "overview",
        elementIds: [3, 2],
      });
      expect(reordered.body).toEqual(first.body);
      accepted!();
      const afterWrite = yield* resolveDocument(input);
      expect(afterWrite.body.freshnessGeneration).not.toBe(first.body.freshnessGeneration);
      expect((yield* resolve({}, "missing.operation")).status).toBe(409);
      // The GET route reads by library path, the stored `$schema` form, so it shares a /call that passes it.
      const schemaUrl = "http://host/schemas/settings/ff/Family.json";
      const request = (call = false, anonymous = false) =>
        Effect.promise(() =>
          web.handler(
            call
              ? new Request("http://host/call", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    key: "settings.schema",
                    request: { schemaUrl: new URL(schemaUrl).pathname },
                  }),
                })
              : new Request(schemaUrl, { headers: { host: "host" } }),
            Context.make(
              RequestIdentity,
              admittedRequestIdentity(
                anonymous ? { kind: "anonymous" } : { kind: "human", via: "local" },
                { bridgeSessionId: "session", documentKey: fixtureDocumentKey("C:/model.rvt") },
              ),
            ),
          ),
        );
      const call = yield* request(true).pipe(Effect.forkScoped);
      yield* until(() => jobs.length === 1);
      const sibling = yield* request().pipe(Effect.forkScoped);
      while ((yield* sharedReads!.retained).joiners !== 2) yield* Effect.yieldNow;
      expect((yield* sharedReads!.retained).entries).toBe(1);
      expect(jobs).toHaveLength(1);
      expect((yield* request(false, true)).status).toBe(403);
      expect(jobs).toHaveLength(1);
      activeOpen = "open-b";
      const replacementDoc = yield* request().pipe(Effect.forkScoped);
      yield* until(() => jobs.length === 2);
      accepted!();
      const nextGeneration = yield* request().pipe(Effect.forkScoped);
      yield* until(() => jobs.length === 3);
      processStart = 2000;
      const replacementProcess = yield* request().pipe(Effect.forkScoped);
      yield* until(() => jobs.length === 4);
      expect(jobs.map((job) => [job.openId, job.start])).toEqual([
        ["open-a", 1000],
        ["open-b", 1000],
        ["open-b", 1000],
        ["open-b", 2000],
      ]);
      for (const job of jobs) {
        yield* Deferred.succeed(job.answer, {
          value: { schemaJson: "{}" },
          nativeRequestId: job.id,
          actualTarget: {
            processIncarnation: { pid: process.pid, startedAt: job.start },
            openDocumentLifetime: {
              key: fixtureDocumentKey("C:/model.rvt"),
              fence: fixtureFence({ openId: job.openId }),
            },
          },
          freshness: { freshnessGeneration: null, freshnessEvidence: "unavailable" },
          cost: {},
          outcome: "native-acknowledged",
          ranOn: null,
        });
        yield* Deferred.succeed(job.terminal, "native-acknowledged");
      }
      const callResponse = yield* Fiber.join(call);
      expect(callResponse.status).toBe(200);
      expect(yield* Effect.promise(() => callResponse.json())).toEqual({ schemaJson: "{}" });
      for (const fiber of [sibling, replacementDoc, nextGeneration, replacementProcess]) {
        const response = yield* Fiber.join(fiber);
        expect(response.status).toBe(200);
        expect(yield* Effect.promise(() => response.text())).toBe("{}");
      }

      const conflict = yield* Effect.promise(() =>
        web.handler(
          new Request("http://host/ops?session=other", {
            headers: { "x-pe-bridge-session-id": "session" },
          }),
          Context.make(
            RequestIdentity,
            admittedRequestIdentity({ kind: "human", via: "local" }, {}),
          ),
        ),
      );
      expect(conflict.status).toBe(400);
      connected = false;
      const beforeFallback = sdkCalls;
      const fallback = yield* Effect.promise(() =>
        web.handler(
          new Request("http://host/ops"),
          Context.make(
            RequestIdentity,
            admittedRequestIdentity({ kind: "human", via: "local" }, {}),
          ),
        ),
      );
      expect(fallback.status).toBe(200);
      const catalog = yield* Effect.promise(() => fallback.json());
      expect(
        catalog.operations.some((op: { key: string }) => op.key === "revit.detail.elements"),
      ).toBe(true);
      expect(catalog.bridgeCatalogError).toBe("No Revit session is connected to the bridge.");
      expect(sdkCalls).toBe(beforeFallback);
    }),
);

const readSchemas = createReadSchemas();

test("retained /fans acquisition admits every caller and keeps miss, refresh and native identity truthful", async () => {
  const { mkdtemp } = await import("../../../tests/isolated-home/storage.ts");
  const { rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ActionJournal } = await import("../src/action-journal.ts");
  const { NATIVE_BODY_VERSION_HEADER } = await import("@pe/agent-contracts");
  const { DUCTS_REFRESH_HEADER } = await import("@pe/ducts-contract/reading");
  const { HOST_RPC_BRIDGE_SESSION_HEADER, HOST_RPC_DOCUMENT_KEY_HEADER } =
    await import("@pe/host-contracts/operation-types");
  const { human, pea } = await import("./callers.ts");
  const { sdkSessions } = await import("./native-receipt-fixture.ts");
  const { readSessionScope } = await import("../src/sdk-session.ts");
  const { snapshot } = await import("@pe/ducts-domain/test-fixture");

  const dir = await mkdtemp(join(tmpdir(), "pe-ducts-reading-"));
  const confirmedAct = {
    key: fixtureDocumentKey("C:/HVAC.rvt"),
    fence: fixtureFence({ openId: "open-a" }),
  };
  const reader = pea("recorder-witness");
  const listeners = new Set<(event: HostBridgeEvent) => void>();
  const nativeIds: string[] = [];
  let observedStart = 1000;
  let wrongAnswer = false;
  let wait = Promise.resolve();
  let release = () => {};
  const bridge = detachedBridge({
    list: Effect.sync(() => [
      sessionView({
        connected: true,
        sessionId: "bridge-a",
        sdkSessionId: "dev",
        ...hostOwnership,
        processId: 42,
        processStartUtcUnixMs: observedStart,
        state: {
          openDocuments: [
            {
              openId: "open-a",
              address: "C:/HVAC.rvt",
              ...confirmedAct,
              title: "HVAC",
              isFamilyDocument: false,
              projectHome: null,
            },
          ],
        },
      }),
    ]),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    invokeHandle: (key, _input, _session, document, id) =>
      Effect.gen(function* () {
        const keyed = document.kind === "key";
        expect(yield* NativeReadRecorder).toBeNull();
        nativeIds.push(id!);
        const pending = wait;
        const start = wrongAnswer ? 2000 : observedStart;
        const answer = yield* Effect.cached(
          Effect.promise(async () => {
            await pending;
            return {
              value:
                key === "ducts.tables"
                  ? { folder: "fixture", tables: {}, missing: [], unsupported: {} }
                  : snapshot,
              nativeRequestId: id!,
              actualTarget: {
                processIncarnation: { pid: 42, startedAt: start },
                openDocumentLifetime: keyed ? confirmedAct : { kind: "session-only" as const },
              },
              freshness: { freshnessGeneration: null, freshnessEvidence: "unavailable" as const },
              cost: {},
              outcome: "native-acknowledged" as const,
              ranOn: keyed ? confirmedAct : null,
            };
          }),
        );
        return { answer, terminal: Effect.as(answer, "native-acknowledged" as const) };
      }),
  });
  const journal = journalAt(join(dir, "journal.jsonl"), Date.now);
  const web = HttpRouter.toWebHandler(
    callRouteOver(journal, undefined, { sdk: sdkSessions }, { captureHostOp: () => {} }).pipe(
      nativeReadRoot(Layer.succeed(SdkDriver, (args) => Effect.promise(() => sdkSessions(args)))),
      HttpRouter.provideRequest(Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerUndici)),
      Layer.provide(testHostInputs),
      Layer.provideMerge(Layer.succeed(RevitBridge, bridge)),
    ),
    { disableLogger: true },
  );
  const post = (
    key: string,
    caller: Caller = human,
    extra: Record<string, string> = {},
    session = "bridge-a",
    input?: unknown,
  ) => {
    const headers = {
      "content-type": "application/json",
      [HOST_RPC_BRIDGE_SESSION_HEADER]: session,
      ...(key !== "ducts.tables"
        ? { [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(confirmedAct.key) }
        : {}),
      ...extra,
    };
    const identity = admittedRequestIdentity(caller, readSessionScope(headers));
    return web.handler(
      new Request("http://host/call", {
        method: "POST",
        headers,
        body: JSON.stringify({
          key,
          request:
            input ??
            (key === "ducts.tables" ? { ids: ["SD5-9"] } : { selector: { kind: "ids", ids: [1] } }),
        }),
      }),
      Context.make(RequestIdentity, identity),
    );
  };
  try {
    for (const key of ["ducts.snapshot.walk", "ducts.tables"]) {
      const before = nativeIds.length;
      const cold = Promise.withResolvers<void>();
      wait = cold.promise;
      release = cold.resolve;
      const firstRead = post(key, reader);
      const joinedRead = post(key);
      await expect.poll(() => nativeIds.length).toBe(before + 1);
      cold.resolve();
      const [first, joined] = await Promise.all([firstRead, joinedRead]);
      expect(joined.status, await joined.clone().text()).toBe(200);
      expect(joined.headers.get("x-pe-native-request-id")).toBe(
        first.headers.get("x-pe-native-request-id"),
      );
      expect(joined.headers.get(NATIVE_BODY_VERSION_HEADER)).toBe(
        first.headers.get(NATIVE_BODY_VERSION_HEADER),
      );
      expect(
        [first, joined].map((response) => response.headers.get("x-pe-reading-reused")),
      ).toEqual(["false", "false"]);
      wait = Promise.resolve();
      expect(first.status, await first.clone().text()).toBe(200);
      if (key === "ducts.snapshot.walk") {
        expect(writeAct(reader, { kind: "document", ...confirmedAct }, false)).toEqual(
          confirmedAct,
        );
      }
      expect(first.headers.get("x-pe-reading-reused")).toBe("false");
      expect(first.headers.get("x-pe-native-request-id")).toBe(nativeIds[before]);
      const version = first.headers.get(NATIVE_BODY_VERSION_HEADER)!;
      const next = await post(
        key,
        human,
        { [NATIVE_BODY_VERSION_HEADER]: version },
        key === "ducts.tables" ? "dev" : "bridge-a",
      );
      expect(next.status, await next.clone().text()).toBe(200);
      expect(next.headers.get("x-pe-native-request-id")).toBe(nativeIds[before]);
      expect(next.headers.get("x-pe-resolved-session")).toBe("bridge-a");
      expect(next.headers.get("x-pe-reading-reused")).toBe("true");
      expect(await next.json()).toEqual(await first.json());
      expect(nativeIds).toHaveLength(before + 1);
      expect(
        (await post(key, { kind: "anonymous" }, { [NATIVE_BODY_VERSION_HEADER]: version })).status,
      ).toBe(403);
      expect((await post(key, pea(), { [NATIVE_BODY_VERSION_HEADER]: version })).status).toBe(200);
      expect((await post(key, human, { [NATIVE_BODY_VERSION_HEADER]: "missing" })).status).toBe(
        409,
      );
      expect((await post(key, human, {}, "foreign-session")).status).toBe(409);
      expect((await post(key, human, {}, "bridge-a", { unexpected: true })).status).toBe(400);
      if (key !== "ducts.tables")
        expect(
          (await post(key, human, { [HOST_RPC_DOCUMENT_KEY_HEADER]: "foreign-open" })).status,
        ).toBe(409);
      observedStart = 2000;
      expect((await post(key, human, { [NATIVE_BODY_VERSION_HEADER]: version })).status).toBe(409);
      observedStart = 1000;
      expect(nativeIds).toHaveLength(before + 1);
      const held = Promise.withResolvers<void>();
      wait = held.promise;
      release = held.resolve;
      const one = post(key, human, { [DUCTS_REFRESH_HEADER]: version });
      const two = post(key, human, { [DUCTS_REFRESH_HEADER]: version });
      await expect.poll(() => nativeIds.length).toBe(before + 2);
      held.resolve();
      const [a, b] = await Promise.all([one, two]);
      expect(a.status, await a.clone().text()).toBe(200);
      expect(b.status, await b.clone().text()).toBe(200);
      expect(a.headers.get(NATIVE_BODY_VERSION_HEADER)).toBe(
        b.headers.get(NATIVE_BODY_VERSION_HEADER),
      );
      expect(a.headers.get(NATIVE_BODY_VERSION_HEADER)).not.toBe(version);
      expect(a.headers.get("x-pe-native-request-id")).toBe(b.headers.get("x-pe-native-request-id"));
      expect(nativeIds).toHaveLength(before + 2);
      wait = Promise.resolve();
    }
    const retained = await post("ducts.snapshot.walk");
    const version = retained.headers.get(NATIVE_BODY_VERSION_HEADER)!;
    wrongAnswer = true;
    const mismatched = await post("ducts.snapshot.walk", human, {
      [DUCTS_REFRESH_HEADER]: version,
    });
    expect(mismatched.status).toBe(409);
    expect(await mismatched.text()).toContain("Native read target changed");
  } finally {
    release();
    await journal.close();
    await web.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

import { addressSchema } from "@pe/agent-contracts";
import { RetainedReadings } from "@pe/host-internal/retained-readings";
import { HostNativeReadLive } from "../src/native-read.ts";
import { mintContext as registeredMintContext, retireContext } from "../src/control.ts";
function retireContextFromHeader(header: string) {
  const token = findCredential(header);
  if (token) retireContext(token);
}
const mintContext = (...args: Parameters<typeof registeredMintContext>) =>
  reveal(registeredMintContext(...args));
import { serveRoutes } from "./real-server.ts";
import { snapshot } from "@pe/ducts-domain/test-fixture";
import { HostNativeRead } from "@pe/host-internal/native-read";

test.each([false, true])(
  "retained Ducts abort both=%s preserves shared native custody and request admission",
  async (both) => {
    let dispatches = 0,
      cancels = 0;
    const identities: string[] = [];
    let reads: NativeReads["Service"];
    let finish = () => {};
    const bridge = detachedBridge({
      list: Effect.succeed([
        sessionView({
          ...hostOwnership,
          connected: true,
          sessionId: "session",
          processId: 42,
          processStartUtcUnixMs: 1000,
          state: {
            openDocuments: [
              { openId: "open-a", isActive: true, title: "Model", address: "C:/model.rvt" },
            ],
          },
        }),
      ]),
      invokeHandle: (_key, _input, _session, _open, id) =>
        Effect.gen(function* () {
          dispatches++;
          const gate = yield* Deferred.make<void>();
          finish = () => {
            void settle(Deferred.succeed(gate, undefined));
          };
          return {
            answer: Deferred.await(gate).pipe(
              Effect.as({
                value: snapshot,
                nativeRequestId: id!,
                actualTarget: {
                  processIncarnation: { pid: 42, startedAt: 1000 },
                  openDocumentLifetime: {
                    key: fixtureDocumentKey("C:/model.rvt"),
                    fence: fixtureFence({ openId: "open-a" }),
                  },
                },
                freshness: { freshnessGeneration: null, freshnessEvidence: "unavailable" as const },
                cost: {},
                outcome: "native-acknowledged" as const,
                ranOn: null,
              }),
            ),
            terminal: Deferred.await(gate).pipe(Effect.as("native-acknowledged" as const)),
          };
        }),
      invoke: (key) =>
        Effect.sync(() => {
          expect(key).toBe(CANCEL_OPERATION_KEY);
          cancels++;
          return {
            value: {},
            target: { ranOn: null, session: "session", document: null, documentKey: null },
          };
        }),
    });
    const decorated = Layer.effect(
      HostNativeRead,
      Effect.gen(function* () {
        const native = yield* HostNativeRead;
        reads = yield* NativeReads;
        return {
          ...native,
          read: (input: Parameters<typeof native.read>[0]) =>
            Effect.gen(function* () {
              identities.push((yield* RequestIdentity).requestId);
              return yield* native.read(input);
            }),
        };
      }),
    ).pipe(Layer.provide(HostNativeReadLive));
    const owner = new RetainedReadings();
    const server = await serveRoutes(
      HttpRouter.add("POST", "/call", () =>
        retainedNativeRead(
          owner,
          {
            key: "ducts.snapshot.roster",
            input: { selector: { kind: "roster" } },
            scope: {
              bridgeSessionId: "session",
              documentKey: fixtureDocumentKey("C:/model.rvt"),
            },
          },
          {},
          {
            basis: undefined,
            document: () =>
              Effect.succeed({
                session: "session",
                key: fixtureDocumentKey("C:/model.rvt"),
                fence: fixtureFence({ openId: "open-a" }),
                address: addressSchema.parse("C:/model.rvt"),
              }),
          },
        ),
      ).pipe(HttpRouter.provideRequest(decorated)),
      bridge,
      Layer.succeed(SdkDriver, () =>
        Effect.succeed(
          replay("doc-list", {
            result: { documents: [] },
            resolved: {
              payload: hostOwnership.lane === "dev" ? "checkout" : "installed",
              sourceRoot: hostOwnership.sourceRoot,
              installedRoot: hostOwnership.installedRoot,
              pid: 42,
              processStartUtc: new Date(1000).toISOString(),
              id: null,
              how: null,
              buildStamp: null,
              observedAtUtc: new Date(1000).toISOString(),
              origin: null,
            },
          }),
        ),
      ),
    );
    const controllers = [new AbortController(), new AbortController()];
    const token = mintContext({ kind: "human", via: "cli" });
    const responses = controllers.map((controller) =>
      fetch(`${server.base}/call`, {
        method: "POST",
        signal: controller.signal,
        headers: { "x-pe-context": token },
      }).catch(() => undefined),
    );
    try {
      await expect.poll(async () => reads && (await settle(reads.retained)).joiners).toBe(2);
      expect(new Set(identities).size).toBe(2);
      controllers[0]!.abort();
      await responses[0];
      await expect.poll(async () => (await settle(reads.retained)).joiners).toBe(1);
      expect(cancels).toBe(0);
      if (both) {
        controllers[1]!.abort();
        await responses[1];
        await expect.poll(() => cancels).toBe(1);
      } else {
        finish();
        const response = (await responses[1])!;
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(snapshot);
        expect(cancels).toBe(0);
      }
      expect(dispatches).toBe(1);
    } finally {
      controllers.forEach((controller) => controller.abort());
      finish();
      retireContextFromHeader(token);
      await server.close();
    }
  },
);

effectTest("a retained cache hit fences the agent's write unless recording is suppressed", () =>
  Effect.gen(function* () {
    const ref = fixtureDocumentKey("retained-hit");
    const ranOn = { key: ref, fence: fixtureFence({ openId: "open-a" }) };
    const target = { kind: "document" as const, ...ranOn };
    const descriptor = {
      operationKey: "ducts.snapshot.roster",
      operation: { key: "ducts.snapshot.roster", intent: "Read" as const },
      processIncarnation: { pid: 42, startedAt: 1000 },
      openDocumentLifetime: ranOn,
      freshnessGeneration: "generation:0",
      representation: "overview" as const,
      responseSchemaVersion: "1",
    };
    const owner = new RetainedReadings();
    const actualTarget = {
      processIncarnation: descriptor.processIncarnation,
      openDocumentLifetime: descriptor.openDocumentLifetime,
    };
    let reads = 0;
    const read = retainedNativeRead(
      owner,
      {
        key: "ducts.snapshot.roster",
        input: { selector: { kind: "roster" } },
        scope: { bridgeSessionId: "session", documentKey: ref },
      },
      {},
      {
        document: () =>
          Effect.succeed({
            ...ranOn,
            session: "session",
            address: addressSchema.parse("C:/model.rvt"),
          }),
        basis: undefined,
      },
    ).pipe(
      Effect.provideService(HostNativeRead, {
        resolve: () => Effect.succeed({ ...descriptor, normalizedInput: "{}" }),
        read: () =>
          Effect.gen(function* () {
            const identity = yield* RequestIdentity;
            const recorder = yield* NativeReadRecorder;
            (recorder ?? ((act) => recordRead(identity.caller, act)))(ranOn);
            return {
              value: {},
              nativeRequestId: `native-${++reads}`,
              actualTarget,
              freshness: { freshnessGeneration: "generation:0" },
              cost: {},
              outcome: "committed" as const,
            };
          }),
      }),
    );
    const agent = pea("retained-fence");
    yield* read.pipe(
      Effect.provideService(
        RequestIdentity,
        admittedRequestIdentity({ kind: "human", via: "local" }, {}),
      ),
    );
    const cached = yield* read.pipe(
      Effect.provideService(RequestIdentity, admittedRequestIdentity(agent, {})),
    );
    expect(cached.headers["x-pe-reading-reused"]).toBe("true");
    expect(reads).toBe(1);
    expect(writeAct(agent, target, false)).toEqual(ranOn);

    const noRecord = pea("retained-no-record");
    yield* read.pipe(
      Effect.provideService(RequestIdentity, admittedRequestIdentity(noRecord, {})),
      Effect.provideService(NativeReadRecorder, null),
    );
    expect(() => writeAct(noRecord, target, false)).toThrow("Read this document before writing it");
  }),
);
