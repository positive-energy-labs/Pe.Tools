import { Context, Deferred, Effect, Fiber, Layer, Schema } from "effect";
import { expect } from "vite-plus/test";
import { addressSchema, documentKeySchema, type DocumentActTarget } from "@pe/host-contracts/agent";
import { contract } from "@pe/host-contracts/agent/handle";
import { product } from "@pe/host-contracts/agent/product";
import { z } from "zod";
import { RevitBridge } from "@pe/host-internal/bridge";
import { NativeReadRecorder } from "@pe/host-internal/dispatch";
import { HostNativeRead, type ReadingDemand } from "@pe/host-internal/native-read";
import type { DoorFailure, NativeAnswer } from "@pe/host-internal/request-contracts";
import { admittedRequestIdentity, RequestIdentity } from "@pe/host-internal/request-identity";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { prepareRead } from "../../../packages/host-internal/src/read-admission.ts";
import { declareRetained, RetainedReadings } from "@pe/host-internal/sqlite";
import { retainedNativeRead } from "../src/call-route.ts";
import { NativeReads } from "../src/native-reads.ts";
import { recordRead, writeAct } from "../src/read-fences.ts";
import { pea } from "./callers.ts";
import { detachedBridge, effectTest } from "./effect-test.ts";

// PU-11: a shared NativeReads flight records, per joined caller, the open its reply ran on.
const ref = fixtureDocumentKey("session/open-a");
const ranOn: DocumentActTarget = { key: ref, fence: fixtureFence({ openId: "open-a" }) };
const target = { kind: "document" as const, ...ranOn };
const descriptor = {
  operationKey: "read",
  operation: { key: "read", intent: "Read" as const },
  processIncarnation: { pid: 42, startedAt: 1000 },
  openDocumentLifetime: { key: ref, fence: fixtureFence({ openId: "open-a" }) },
  freshnessGeneration: "generation:0",
  representation: "overview" as const,
  responseSchemaVersion: "1",
};

const until = (ready: () => boolean): Effect.Effect<void> =>
  Effect.suspend(() =>
    ready() ? Effect.void : Effect.yieldNow.pipe(Effect.andThen(until(ready))),
  );

const harness = Effect.gen(function* () {
  const answer = yield* Deferred.make<
    NativeAnswer<unknown, "unavailable"> & { readonly ranOn: DocumentActTarget | null },
    DoorFailure
  >();
  const claims: ReadingDemand[] = [];
  const bridge = detachedBridge({
    invokeHandle: (
      _key: string,
      _input: unknown,
      _session?: string,
      _document?: unknown,
      id?: string,
      demand?: ReadingDemand,
    ) =>
      Effect.sync(() => {
        if (demand) claims.push(demand);
        return { answer: Deferred.await(answer), terminal: Effect.succeed("native-acknowledged") };
      }),
  });
  const services = yield* Layer.build(
    NativeReads.layer.pipe(Layer.provide(Layer.succeed(RevitBridge, bridge))),
  );
  const reply = Deferred.succeed(answer, {
    value: {},
    nativeRequestId: "request",
    actualTarget: {
      processIncarnation: descriptor.processIncarnation,
      openDocumentLifetime: descriptor.openDocumentLifetime,
    },
    freshness: { freshnessGeneration: null, freshnessEvidence: "unavailable" },
    cost: {},
    outcome: "native-acknowledged",
    ranOn,
  });
  const read = yield* prepareRead(descriptor, {}, Schema.Json, Schema.Json);
  return { reads: Context.get(services, NativeReads), claims, reply, read };
});

// ADR 0060: a document lifetime always names its key, so a keyless open is no longer expressible.
effectTest("every caller joined on one shared native flight records the open it ran on", () =>
  Effect.gen(function* () {
    const { reads, reply, read } = yield* harness;
    const callers = [pea("fence-joined-1"), pea("fence-joined-2")];
    const joins = yield* Effect.forEach(callers, (caller) =>
      reads.join(read, "session", ranOn.key, admittedRequestIdentity(caller, {})).pipe(
        Effect.provideService(NativeReadRecorder, (act) => recordRead(caller, act)),
        Effect.forkScoped,
      ),
    );
    yield* Effect.yieldNow;
    expect((yield* reads.retained).joiners).toBe(2);
    yield* reply;
    yield* Effect.forEach(joins, Fiber.join);
    for (const caller of callers) expect(writeAct(caller, target, false)).toEqual(ranOn);
  }),
);

effectTest("a caller whose join arrived while the flight retired records no open", () =>
  Effect.gen(function* () {
    const { reads, claims, reply, read } = yield* harness;
    const caller = pea("fence-retiring");
    const join = yield* reads
      .join(read, "session", ranOn.key, admittedRequestIdentity(caller, {}), false, {
        current: () => false,
      })
      .pipe(
        Effect.provideService(NativeReadRecorder, (act) => recordRead(caller, act)),
        Effect.forkScoped,
      );
    yield* until(() => claims.length === 1);
    // The bridge asks the claim before dispatch: nobody current, so the flight retires.
    expect(claims.map((claim) => claim.current())).toEqual([false]);
    yield* reply;
    yield* Fiber.await(join);
    expect(() => writeAct(caller, target, false)).toThrow("Read this document before writing it");
  }),
);

effectTest("a retained cache hit fences the agent's write unless recording is suppressed", () =>
  Effect.gen(function* () {
    const key = "revit.context.summary";
    declareRetained(
      product({
        id: "read-fence-fixture",
        says: "Retained read fence fixture",
        homes: {},
        cells: {},
        routes: {},
        commands: {},
        preflights: [],
        readings: {
          probe: {
            handle: contract("fixture.probe", {
              input: z.object({ kind: z.literal("fence-probe"), target: documentKeySchema }),
              data: z.object({}),
              uses: [key],
            }),
            sources: [],
            load: { resource: true, scope: "document", calls: { [key]: {} } },
          },
        },
      }),
    );
    const ref = fixtureDocumentKey("retained-hit");
    const ranOn = { key: ref, fence: fixtureFence({ openId: "open-a" }) };
    const target = { kind: "document" as const, ...ranOn };
    const descriptor = {
      operationKey: key,
      operation: { key, intent: "Read" as const },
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
        key,
        input: {},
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
