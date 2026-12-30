import revitAnswers from "../../../../../packages/host-core/tests/project-home-answers.json" with { type: "json" };
import { ductEnds } from "@pe/ducts-domain/ruling-review";
import { rulingDecision } from "@pe/ducts-domain/rulings";
import { snapshot } from "@pe/ducts-domain/test-fixture";
import type { DuctSnapshot } from "@pe/ducts-domain/types";
import {
  bindWork,
  canonicalRouteInput,
  decisionBytes,
  decisionSchema,
  documentKeySchema,
  feedDep,
} from "@pe/host-contracts/agent";
import { servedCells } from "@pe/host-contracts/agent/slots";
import { nativeRequestSchema } from "@pe/host-contracts/native-schemas";
import {
  ERROR_CODES,
  SSE_EVENT_TYPES,
  type JsonValue,
  type SseEventEnvelope,
} from "@pe/host-contracts/pe-revit-contract";
import {
  ActionJournal,
  ContentStore,
  FactClock,
  FeedDeps,
  HeavyReadCache,
  ReadDoor,
  RequestIdentity,
  RevitFleet,
  RevitRead,
  RevitTransport,
  WorkWrite,
  writer,
} from "@pe/host-core";
import { HEAVY_READ_KINDS, jsonCacheCodec } from "@pe/host-core/cache";
import type { Sha256 } from "@pe/host-core/ports";
import { collectFeedDeps, FeedDepsNoopLayer } from "@pe/host-core/reads";
import { host as fanHost } from "../fans/product.ts";
import { fansDocumentSchema } from "@pe/ducts-contract/fans/fans";
import price from "@pe/ducts-domain/fixtures/catalogs/price-lbp/catalog.json" with { type: "json" };
import { Context, Deferred, Effect, Exit, Fiber, Layer, Option, Queue, Stream } from "effect";
import { expect } from "vite-plus/test";
import { z } from "zod";
import { effectTest } from "../../../../../packages/host-core/tests/effect-test.ts";
import {
  createInMemoryTestLayer,
  makeOpEnvelope,
  makeSseEvent,
  makeTrackedDoc,
} from "../../../../../packages/host-core/tests/in-memory-layer.ts";
import { fence, session } from "../../../../../packages/host-core/tests/journal-harness.ts";
import { ductsRefresh } from "../action-runtime.ts";
import { openCoreLayer } from "../../../../../packages/host-core/tests/open-work-routes.ts";
import { fanRoster, networkCalcsBody } from "../fans/index.ts";
import { designLayers, ductsCoreReads } from "../index.ts";
import { createHash } from "node:crypto";
import { NEW_HALF, openDuct, splitDuct } from "../../../domain/src/split.fixture.ts";
import { acquireDuctWalk, acquireFreshDuctWalk, walkOwnerKey } from "../walk-owner.ts";
import { ductSystemsCoreReads } from "./index.ts";

const key = documentKeySchema.parse("ducts-project");
const basis = { key, source: key, fence, revision: 1 };
const whole = { ...snapshot, reach: { complete: true, uncoveredPeers: [] } };
const identity = RequestIdentity.of({
  requestId: "ducts-read",
  caller: { kind: "human", via: "local" },
  readOnly: false,
});

const boot = Effect.gen(function* () {
  const systems = [...snapshot.systems, { ...snapshot.systems[0]!, id: 901, name: "RA" }];
  const memory = createInMemoryTestLayer();
  const model = {
    title: "Ducts",
    asksProjectHome: false,
    projectHome: null as string | null,
    atTables: Effect.void,
    atRoster: Effect.void as Effect.Effect<unknown>,
    atCheck: (_since: { readonly revision: number }) => Effect.void as Effect.Effect<unknown>,
    current: basis,
    unknown: false,
    unrelated: false,
    walk: (ids: number[]): DuctSnapshot => ({
      ...whole,
      systems: systems.filter((s) => ids.includes(s.id)),
    }),
    byIds: (ids: number[]): DuctSnapshot => ({
      ...whole,
      nodes: whole.nodes.filter((n) => ids.includes(n.id)),
      segments: whole.segments.filter((s) => ids.includes(s.id)),
    }),
    idLookups: [] as number[][],
    walks: 0,
    rosters: 0,
    checks: 0,
    refused: false,
    failed: "",
    tables: 0,
  };
  const events = yield* Queue.unbounded<SseEventEnvelope>();
  const currentDoc = () =>
    makeTrackedDoc({
      key,
      openIncarnationId: model.current.fence.incarnationId,
      openSequence: Number(model.current.fence.openId) || 1,
      revisionSequence: model.current.revision,
      title: model.title,
      isActive: true,
    });
  const publish = (seq: number) =>
    Queue.offer(events, makeSseEvent(seq, SSE_EVENT_TYPES.docOpened, currentDoc() as never));
  let seq = 1;
  yield* publish(seq);
  const transport = Layer.succeed(RevitTransport, {
    roster: Stream.make({ sessions: [session("ducts")], complete: true }).pipe(
      Stream.concat(Stream.never),
    ),
    events: () => Stream.fromQueue(events),
    listDocs: () => Effect.sync(() => [currentDoc()]),
    getOp: (_sid, requestId) =>
      Effect.succeed(
        makeOpEnvelope({
          requestId,
          opName: "op.unknown",
          verdict: "rejected",
          error: { code: ERROR_CODES.OP_NOT_FOUND, message: "Unknown", retryable: false },
        }),
      ),
    cancelOp: (_sid, requestId) =>
      Effect.succeed({
        requestId,
        productId: "Pe.Tools",
        cancelRequested: false,
        alreadySettled: false,
      }),
    invokeOp: (_, request) =>
      Effect.gen(function* () {
        const op = request.opName;
        const input = (request.input ?? {}) as Record<string, any>;
        let result: unknown;
        switch (op) {
          case "ducts.snapshot.roster":
            model.rosters++;
            yield* model.atRoster;
            result = {
              ...snapshot,
              systems,
              groups: [],
              segments: [],
              slots: { ...snapshot.slots, ...input.slots },
            };
            break;
          case "ducts.snapshot.walk":
            model.walks++;
            if (input.selector.kind === "ids") {
              const ids = z.array(z.number()).parse(input.selector.ids);
              model.idLookups.push(ids);
              result = model.byIds(ids);
            } else {
              result = model.walk(
                input.selector.kind === "from"
                  ? []
                  : z.array(z.number()).parse(input.selector.systemIds),
              );
            }
            break;
          case "project.home.get":
            result = model.projectHome
              ? { ...revitAnswers.bound, path: model.projectHome }
              : revitAnswers.unbound;
            break;
          case "ducts.tables":
            model.tables++;
            yield* model.atTables;
            result = { folder: "/ashrae", tables: {}, missing: [], unsupported: {} };
            break;
          case "revit.context.document-changes": {
            model.checks++;
            const { since, domain } = nativeRequestSchema("revit.context.document-changes").parse(
              input,
            );
            yield* model.atCheck(since);
            const exact =
              !model.unknown && canonicalRouteInput(since) === canonicalRouteInput(model.current);
            const unaffected =
              exact ||
              (!model.unknown &&
                model.unrelated &&
                domain === "Ducts" &&
                since.key === model.current.key &&
                since.source === model.current.source &&
                canonicalRouteInput(since.fence) === canonicalRouteInput(model.current.fence));
            result = {
              unchanged: exact,
              verdict: model.unknown ? "Unknown" : unaffected ? "Unaffected" : "Affected",
              span: { before: since, after: model.current },
            };
            break;
          }
          default:
            throw Error("Unexpected native operation " + op);
        }
        const refused =
          op === model.failed || (op === "revit.context.document-changes" && model.refused);
        return makeOpEnvelope({
          requestId: request.requestId,
          opName: op,
          verdict: refused ? "rejected" : "committed",
          ...(refused
            ? {
                error: {
                  code: ERROR_CODES.INVALID_REQUEST,
                  message: "Refused by test fixture.",
                  retryable: false,
                },
              }
            : { result: result as JsonValue }),
        });
      }),
  });
  const ctx = yield* Layer.build(
    openCoreLayer({
      reads: [
        ...Object.values(ductSystemsCoreReads),
        designLayers,
        fanRoster,
        networkCalcsBody,
        ductsCoreReads.catalogs,
      ],
    }).pipe(Layer.provideMerge(Layer.merge(memory.layer, transport))),
  );
  const fleet = Context.get(ctx, RevitFleet);
  const caughtUp = Stream.runHead(
    fleet.events.pipe(
      Stream.filter(
        (e) =>
          e.type === "roster" &&
          e.roster.documents.some(
            (d) =>
              d.act.key === key &&
              d.connection &&
              d.changeRevision === model.current.revision &&
              d.act.fence.openId === model.current.fence.openId &&
              d.act.fence.incarnationId === model.current.fence.incarnationId,
          ),
      ),
    ),
  );
  yield* caughtUp;
  const cache = Context.get(ctx, HeavyReadCache);
  const read = (read: string, system = "SA") =>
    Context.get(ctx, ReadDoor)
      .value({ read, args: { target: key, system: [system] } })
      .pipe(Effect.provideService(RequestIdentity, identity));
  const refresh = Effect.gen(function* () {
    const command = ductsRefresh({ cache });
    const receipt = yield* (yield* ActionJournal).execute(command, {}, yield* writer(identity), {
      target: { kind: "document", key, fence },
      wait: true,
    });
    expect(receipt.state).toBe("succeeded");
  }).pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer));
  const readProjectHome = Effect.flatMap(RevitRead, (revit) =>
    revit.native("project.home.get", {
      via: null,
      request: {},
      target: { kind: "document", key, fence },
    }),
  ).pipe(
    Effect.asVoid,
    Effect.provide(ctx),
    Effect.provide(FeedDepsNoopLayer),
    Effect.provideService(RequestIdentity, identity),
    Effect.orDie,
  );
  return {
    model,
    memory,
    refresh,
    readProjectHome,
    catchUp: Effect.suspend(() => publish(++seq)).pipe(Effect.andThen(caughtUp)),
    ctx,
    network: (name?: string) => read("ducts.network", name),
    pricing: read("ducts.pricing"),
    retained: cache
      .latest(HEAVY_READ_KINDS.ductsRetained, key, jsonCacheCodec())
      .pipe(Effect.map(Option.isSome)),
  };
});

effectTest("network and pricing reuse the same walk and roster with dated provenance", () =>
  Effect.gen(function* () {
    const { network, pricing, model } = yield* boot;
    const cold = yield* network();
    const warm = yield* network();
    const priced = yield* pricing;
    yield* pricing;
    expect(model.walks).toBe(1);
    expect(model.rosters).toBe(1);
    expect(model.tables).toBe(2);
    expect(model.checks).toBe(12);
    expect(warm.deps).toContain(feedDep.document(key));
    expect(cold.value).not.toHaveProperty("reuse");
    expect(warm.value).toMatchObject({ reuse: { from: basis }, document: snapshot.document });
    expect(priced.value).toMatchObject({ network: warm.value });
  }),
);

effectTest("a different system misses and returning to the first keeps its reading", () =>
  Effect.gen(function* () {
    const { network, model } = yield* boot;
    yield* network();
    expect((yield* network("RA")).value).toMatchObject({ systemReads: { completed: [901] } });
    expect((yield* network()).value).toMatchObject({ systemReads: { completed: [900] } });
    expect(model.walks).toBe(2);
  }),
);

effectTest("changes to the label and airflow parameter settings each require a new walk", () =>
  Effect.gen(function* () {
    const { network, model, ctx } = yield* boot;
    yield* network();
    const content = Context.get(ctx, ContentStore);
    const firm = (yield* content.homes).find((home) => home.tier === "firm")!;
    const save = (parameters: object, priorSha256: Sha256 | null) =>
      content.write(
        { ...firm, relPath: "Settings/ducts.json" },
        new TextEncoder().encode(JSON.stringify({ parameters })),
        { priorSha256 },
      );
    const { sha256 } = yield* save({ label: "Mark" }, null);
    yield* network();
    expect(model.walks).toBe(2);
    yield* save({ label: "Mark", fanFlow: "Supply flow" }, sha256);
    yield* network();
    expect(model.walks).toBe(3);
    yield* network();
    expect(model.walks).toBe(3);
  }),
);

effectTest("a staged criterion keeps the setting it replaces as its model value", () =>
  Effect.gen(function* () {
    const { pricing, ctx } = yield* boot;
    const cellsOf = Effect.map(pricing, ({ value }) => servedCells(value) ?? []);
    const gapOf = Effect.map(cellsOf, (cells) => cells.find((c) => c.binding === "autoJoinGapIn"));
    const saved = { modelDrift: false, stagedDiffersFromModel: false };
    expect(yield* gapOf).toMatchObject({ value: 3, model: 3, source: "default", pending: null });

    const content = Context.get(ctx, ContentStore);
    const firm = (yield* content.homes).find((home) => home.tier === "firm")!;
    yield* content.write(
      { ...firm, relPath: "Settings/ducts.json" },
      new TextEncoder().encode(
        JSON.stringify({ criteria: { autoJoinGapIn: 5, velocityLimitFpm: { return: 650 } } }),
      ),
      { priorSha256: null },
    );
    expect(yield* gapOf).toMatchObject({
      value: 5,
      model: 5,
      source: "firm",
      pending: null,
      drift: saved,
    });

    const by = yield* writer(identity).pipe(Effect.provide(ctx));
    const edit = (value: number) => ({ edit: { value, by: "human" as const } });
    yield* Context.get(ctx, WorkWrite).put(
      bindWork("duct-systems", key),
      {
        expectedRevision: 0,
        doc: { autoJoinGapIn: edit(9), velocityReturnFpm: edit(800), healBoxIn: edit(36) },
      },
      by,
    );
    const staged = yield* cellsOf;
    const at = (binding: string) => staged.find((c) => c.binding === binding);
    const differs = { modelDrift: false, stagedDiffersFromModel: true };
    expect(at("autoJoinGapIn")).toMatchObject({
      value: 9,
      model: 5,
      source: "human",
      pending: { value: 9 },
      drift: differs,
    });
    expect(at("velocityReturnFpm")).toMatchObject({ value: 800, model: 650, drift: differs });
    expect(at("healBoxIn")).toMatchObject({ value: 36, model: 36, drift: saved });
    expect((yield* pricing).value).toMatchObject({
      criteria: { autoJoinGapIn: { value: 9, source: "Work" } },
    });
  }),
);

for (const change of ["revision", "source", "fence", "unknown", "refused"] as const) {
  effectTest(`lagging roster cannot override Revit's basis check (${change})`, () =>
    Effect.gen(function* () {
      const { network, model, catchUp } = yield* boot;
      yield* network();
      yield* network();
      if (change === "unknown") model.unknown = true;
      if (change === "refused") model.refused = true;
      if (change === "revision") model.current = { ...basis, revision: 2 };
      if (change === "source")
        model.current = { ...basis, source: documentKeySchema.parse("ducts-copy") };
      if (change === "fence")
        model.current = { ...basis, fence: { ...fence, incarnationId: "inc-2" } };
      expect((yield* network()).value).not.toHaveProperty("reuse");
      expect(model.walks).toBe(2);
      expect(model.rosters).toBe(2);
      if (model.current !== basis && change !== "source") {
        yield* catchUp;
        model.walk = () => ({ ...whole, document: { ...whole.document, elapsedMs: 42 } });
        const fresh = yield* network();
        expect(fresh.value).toMatchObject({ document: { elapsedMs: 42 } });
        expect(model.walks).toBe(3);
        expect((yield* network()).value).toMatchObject({
          reuse: { from: model.current },
          document: { elapsedMs: 42 },
        });
        expect(model.walks).toBe(3);
      }
    }),
  );
}

effectTest("a gap during the walk prevents publishing its result for reuse", () =>
  Effect.gen(function* () {
    const { network, model } = yield* boot;
    model.walk = () => {
      model.unknown = true;
      return whole;
    };
    yield* network();
    model.walk = () => whole;
    model.unknown = false;
    expect((yield* network()).value).not.toHaveProperty("reuse");
    expect(model.walks).toBe(2);
    yield* network();
    expect(model.walks).toBe(2);
  }),
);

for (const [reason, partial] of Object.entries({
  absent: { systems: [] },
  blind: { reach: null },
  unread: {
    reach: {
      complete: false,
      uncoveredPeers: [{ ref: { elementId: 2, connector: 0 }, reason: "read-failed" as const }],
    },
  },
  error: { storeError: "unreadable" },
  truncated: {
    walk: {
      startId: 100,
      hops: 2,
      elementsReached: 3,
      openEnds: 0,
      candidates: [],
      truncated: true,
      elapsedMs: 1,
      uncoveredPeers: [],
    },
  },
  partial: {
    parameterCohorts: [
      {
        parameter: "Flow",
        owner: { kind: "instance" as const, id: 100 },
        members: [],
        basis: snapshot.document.readAt,
        complete: false,
      },
    ],
  },
})) {
  effectTest(`incomplete readings are shown and retried until complete (${reason})`, () =>
    Effect.gen(function* () {
      const { network, model } = yield* boot;
      model.walk = () => ({ ...whole, ...partial });
      expect((yield* network()).value).toMatchObject(partial);
      expect((yield* network()).value).toMatchObject(partial);
      expect(model.walks).toBe(2);
      model.walk = () => whole;
      yield* network();
      yield* network();
      expect(model.walks).toBe(3);
    }),
  );
}

effectTest("ducts.refresh through the action journal clears every retained document read", () =>
  Effect.gen(function* () {
    const { network, model, refresh, retained } = yield* boot;
    yield* network();
    yield* network();
    const before = yield* retained;
    yield* refresh;
    expect(yield* retained).toBe(false);
    yield* network();
    expect(before).toBe(true);
    expect(model.walks).toBe(2);
    expect(model.rosters).toBe(2);
  }),
);

const overlap = Effect.gen(function* () {
  const { model, ctx, catchUp } = yield* boot;
  const paused = yield* Deferred.make<void>();
  const resume = yield* Deferred.make<void>();
  model.atRoster = Deferred.succeed(paused, undefined).pipe(Effect.andThen(Deferred.await(resume)));
  const request = { selector: { kind: "roster" as const } };
  const start = Effect.fnUntraced(function* (fresh = false) {
    const asked = yield* Deferred.make<void>();
    const deps: string[] = [];
    const fiber = yield* (
      fresh
        ? acquireFreshDuctWalk({ kind: "document", key, fence }, request)
        : acquireDuctWalk(key, request)
    ).pipe(
      Effect.provideService(FeedDeps, {
        record: (dep) => {
          deps.push(dep);
          return dep === feedDep.document(key) ? Deferred.succeed(asked, undefined) : Effect.void;
        },
        consume: () => Effect.void,
      }),
      Effect.provideService(RequestIdentity, identity),
      Effect.provide(ctx),
      Effect.forkChild,
    );
    yield* Deferred.await(asked);
    yield* Effect.repeat(Effect.yieldNow, { times: 20 });
    return { fiber, deps };
  });
  const first = yield* start();
  yield* Deferred.await(paused);
  return { model, catchUp, start, first, resume: Deferred.succeed(resume, undefined) };
});

effectTest(
  "two identical walks that overlap read Revit once, and each keeps its own feed deps",
  () =>
    Effect.gen(function* () {
      const { model, start, first, resume } = yield* overlap;
      const second = yield* start();
      yield* resume;
      const [a, b] = [yield* Fiber.join(first.fiber), yield* Fiber.join(second.fiber)];
      expect(model.rosters).toBe(1);
      expect(b.body).toEqual(a.body);
      for (const { deps } of [first, second]) {
        expect(deps).toContain(feedDep.document(key));
        expect(deps).toContain(feedDep.inventory);
      }
    }),
);

effectTest("a shared walk outlives the caller that started it, and ends with the last one", () =>
  Effect.gen(function* () {
    const { model, start, first, resume } = yield* overlap;
    const second = yield* start();
    yield* Fiber.interrupt(first.fiber);
    const third = yield* start();
    yield* Fiber.interrupt(second.fiber);
    yield* Fiber.interrupt(third.fiber);
    const fourth = yield* start();
    const fifth = yield* start();
    yield* Fiber.interrupt(fourth.fiber);
    yield* resume;
    expect((yield* Fiber.join(fifth.fiber)).body.nodes.length).toBeGreaterThan(0);
    expect(model.rosters).toBe(2);
  }),
);

effectTest("a walk asked for after a document change never joins one started before it", () =>
  Effect.gen(function* () {
    const { model, catchUp, start, first, resume } = yield* overlap;
    model.current = { ...basis, revision: 2 };
    yield* catchUp;
    const second = yield* start();
    yield* resume;
    yield* Fiber.join(first.fiber);
    expect(yield* Fiber.join(second.fiber)).toMatchObject({ basis: { revision: 2 } });
    expect(model.rosters).toBe(2);
  }),
);

effectTest("a fresh walk never joins a shared one", () =>
  Effect.gen(function* () {
    const { model, start, first, resume } = yield* overlap;
    const fresh = yield* start(true);
    yield* resume;
    yield* Fiber.join(first.fiber);
    yield* Fiber.join(fresh.fiber);
    expect(model.rosters).toBe(2);
  }),
);

effectTest("a failed shared walk fails everyone waiting on it, and the next call reads again", () =>
  Effect.gen(function* () {
    const { model, start, first, resume } = yield* overlap;
    const second = yield* start();
    model.failed = "ducts.snapshot.roster";
    yield* resume;
    for (const { fiber } of [first, second])
      expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true);
    expect(model.rosters).toBe(1);
    model.failed = "";
    yield* Fiber.join((yield* start()).fiber);
    expect(model.rosters).toBe(2);
  }),
);

effectTest(
  "a second walk arriving mid-validateSince before cache.put joins the first without re-extracting",
  () =>
    Effect.gen(function* () {
      const { model, ctx, catchUp } = yield* boot;
      const request = { selector: { kind: "systems" as const, systemIds: [900] } };
      const runAs = (caller: "human" | "anonymous") => {
        const deps: string[] = [];
        return {
          deps,
          effect: acquireDuctWalk(key, request).pipe(
            Effect.provideService(FeedDeps, {
              record: (dep) => {
                deps.push(dep);
                return Effect.void;
              },
              consume: () => Effect.void,
            }),
            Effect.provideService(RequestIdentity, {
              requestId: `walk-${caller}`,
              caller: { kind: caller, via: "local" },
              readOnly: false,
            }),
            Effect.provide(ctx),
          ),
        };
      };

      yield* runAs("human").effect;
      expect(model.walks).toBe(1);

      model.current = { ...basis, revision: 2 };
      yield* catchUp;

      const pausedAtPostValidate = yield* Deferred.make<void>();
      const resumePostValidate = yield* Deferred.make<void>();
      model.atCheck = (since) =>
        since.revision === 2
          ? Deferred.succeed(pausedAtPostValidate, undefined).pipe(
              Effect.andThen(Deferred.await(resumePostValidate)),
            )
          : Effect.void;

      const human = runAs("human");
      const first = yield* Effect.forkChild(human.effect);
      yield* Deferred.await(pausedAtPostValidate);
      expect(model.walks).toBe(2);

      const anonymous = runAs("anonymous");
      const second = yield* Effect.forkChild(anonymous.effect);
      yield* Effect.repeat(Effect.yieldNow, { times: 20 });

      yield* Deferred.succeed(resumePostValidate, undefined);
      const [r1, r2] = yield* Effect.all([Fiber.join(first), Fiber.join(second)]);

      expect(model.walks).toBe(2);
      expect(r1.body.systems.map((s) => s.id)).toEqual([900]);
      expect(r2.body).toEqual(r1.body);
      expect(r1.basis).toMatchObject({ revision: 2 });
      expect(r2.basis).toMatchObject({ revision: 2 });
      for (const deps of [human.deps, anonymous.deps]) {
        expect(deps).toContain(feedDep.document(key));
        expect(deps).toContain(feedDep.inventory);
      }

      model.atCheck = () => Effect.void;
      const third = yield* runAs("anonymous").effect;
      expect(model.walks).toBe(2);
      expect(third.reuse).toMatchObject({ from: { revision: 2 }, verdict: "Unaffected" });
    }),
);

effectTest(
  "a caller paused on stale cache validation reuses the newly populated cache instead of re-extracting",
  () =>
    Effect.gen(function* () {
      const { model, ctx, catchUp } = yield* boot;
      const request = { selector: { kind: "systems" as const, systemIds: [900] } };
      const callAs = (caller: "human" | "anonymous", onDocDep: Effect.Effect<void> = Effect.void) =>
        acquireDuctWalk(key, request).pipe(
          Effect.provideService(FeedDeps, {
            record: (dep) => (dep === feedDep.document(key) ? onDocDep : Effect.void),
            consume: () => Effect.void,
          }),
          Effect.provideService(RequestIdentity, {
            requestId: `stale-${caller}`,
            caller: { kind: caller, via: "local" },
            readOnly: false,
          }),
          Effect.provide(ctx),
        );

      yield* callAs("human");
      expect(model.walks).toBe(1);

      model.current = { ...basis, revision: 2 };
      yield* catchUp;

      let docDepCalls = 0;
      const secondPaused = yield* Deferred.make<void>();
      const resumeSecond = yield* Deferred.make<void>();
      const second = yield* Effect.forkChild(
        callAs(
          "anonymous",
          Effect.suspend(() => {
            docDepCalls += 1;
            return docDepCalls === 1
              ? Deferred.succeed(secondPaused, undefined).pipe(
                  Effect.andThen(Deferred.await(resumeSecond)),
                )
              : Effect.void;
          }),
        ),
      );
      yield* Deferred.await(secondPaused);

      const r1 = yield* callAs("human");
      expect(model.walks).toBe(2);
      expect(r1.basis).toMatchObject({ revision: 2 });

      yield* Deferred.succeed(resumeSecond, undefined);
      const r2 = yield* Fiber.join(second);
      expect(model.walks).toBe(2);
      expect(r2.body).toEqual(r1.body);
      expect(r2.reuse).toMatchObject({ from: { revision: 2 }, verdict: "Unaffected" });
    }),
);

effectTest("an unrelated edit validates cleanly and reuses the walk with zero re-extraction", () =>
  Effect.gen(function* () {
    const { network, model, catchUp } = yield* boot;
    yield* network();
    const walksBefore = model.walks;
    const rostersBefore = model.rosters;
    const checksBefore = model.checks;

    model.current = { ...basis, revision: 2 };
    model.unrelated = true;
    yield* catchUp;

    const reused = yield* network();
    expect(model.walks).toBe(walksBefore);
    expect(model.rosters).toBe(rostersBefore);
    expect(model.checks).toBeGreaterThan(checksBefore);
    expect(reused.value).toMatchObject({
      reuse: {
        from: basis,
        through: { before: basis, after: model.current },
        verdict: "Unaffected",
      },
    });
  }),
);

effectTest("walkOwnerKey normalizes default search bounds and excludes engineering criteria", () =>
  Effect.sync(() => {
    const bare = walkOwnerKey({ selector: { kind: "from", unitId: 6034271 } });
    const explicit = walkOwnerKey({
      selector: { kind: "from", unitId: 6034271, candidateBoxIn: 36 },
    });
    const wider = walkOwnerKey({
      selector: { kind: "from", unitId: 6034271, candidateBoxIn: 48 },
    });
    expect(bare).toBe(explicit);
    expect(wider).not.toBe(bare);
    expect(bare).not.toContain("autoJoinGapIn");
    const sysBare = walkOwnerKey({ selector: { kind: "systems", systemIds: [2, 1] } });
    const sysExplicit = walkOwnerKey({
      selector: { kind: "systems", systemIds: [1, 2], candidateBoxIn: 36 },
    });
    const sysWider = walkOwnerKey({
      selector: { kind: "systems", systemIds: [1, 2], candidateBoxIn: 48 },
    });
    expect(sysBare).toBe(sysExplicit);
    expect(sysWider).not.toBe(sysBare);
  }),
);

effectTest(
  "duct catalogs refresh when Revit answers that there is no project folder and when one arrives, and stay put when the same folder is repeated or the title changes",
  () =>
    Effect.gen(function* () {
      const { ctx, model, memory, catchUp, readProjectHome } = yield* boot;
      const project = memory.controls.content.registerPointer("Projects/Fans");
      const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
      const store = Context.get(ctx, ContentStore);
      for (const [name, value] of [
        ["catalog.json", price],
        ["lbp.pdf", "PDF"],
      ] as const)
        yield* store.write({ ...project, relPath: `Catalogs/price/${name}` }, encode(value), {
          priorSha256: null,
        });
      const clock = Context.get(ctx, FactClock);
      const movedSince = (seq: number, deps: Parameters<typeof clock.moved>[1]) =>
        Effect.repeat(Effect.andThen(Effect.yieldNow, clock.moved(seq, deps)), {
          until: (moved) => moved.length > 0,
          times: 80,
        });
      const catalogs = Context.get(ctx, ReadDoor)
        .value({ read: ductsCoreReads.catalogs.key, args: { target: key } })
        .pipe(Effect.provideService(RequestIdentity, identity));
      const tables = (value: unknown) => ductsCoreReads.catalogs.output.parse(value).tables;

      model.asksProjectHome = true;
      const beforeAnswer = yield* clock.last;
      const held = yield* catalogs;
      expect(tables(held.value)).toEqual({});
      expect(held.deps).toContain(feedDep.document(key));
      expect(held.deps).not.toContain(feedDep.inventory);

      yield* readProjectHome;
      expect(yield* movedSince(beforeAnswer, [feedDep.document(key)])).toEqual([
        feedDep.document(key),
      ]);

      const beforeBound = yield* clock.last;
      model.projectHome = "Projects/Fans";
      yield* readProjectHome;
      expect(yield* movedSince(beforeBound, held.deps)).toContain(feedDep.document(key));
      const { value, deps } = yield* catalogs;
      expect(tables(value)["price-lbp-15a"]?.home.tier).toBe("project");

      const beforeRepeat = yield* clock.last;
      yield* readProjectHome;
      model.title = "Ducts renamed";
      yield* catchUp;
      expect(yield* movedSince(beforeRepeat, [feedDep.inventory])).toEqual([feedDep.inventory]);
      expect(yield* clock.moved(beforeRepeat, deps)).toEqual([]);
    }),
);

effectTest("fan plan binds the same project tables and firm layer as the registered read", () =>
  Effect.gen(function* () {
    const { ctx, model, memory, catchUp, readProjectHome } = yield* boot;
    const store = Context.get(ctx, ContentStore);
    const project = memory.controls.content.registerPointer("Projects/Fans");
    model.projectHome = "Projects/Fans";
    model.current = { ...basis, revision: 2 };
    yield* catchUp;
    yield* readProjectHome;
    const office = (yield* store.homes).find((h) => h.tier === "firm")!;
    const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
    yield* store.write({ ...project, relPath: "Catalogs/price/catalog.json" }, encode(price), {
      priorSha256: null,
    });
    const source = { ...project, relPath: "Catalogs/price/lbp.pdf" };
    const publishSource = store.write(source, encode("PDF"), { priorSha256: null });
    yield* publishSource;
    yield* store.write(
      { ...office, relPath: "Settings/ducts.json" },
      encode({
        version: "office",
        parameters: { terminalFlow: "revit:Flow" },
        criteria: { healBoxIn: 54 },
      }),
      { priorSha256: null },
    );
    const by = yield* writer(identity).pipe(Effect.provide(ctx));
    const work = bindWork("fans", key);
    const { revision } = yield* Context.get(ctx, WorkWrite).put(
      work,
      {
        expectedRevision: 0,
        doc: fansDocumentSchema.parse({
          writeIntent: { edit: { by: "human", value: { walk: { unitId: 100, portIndex: 0 } } } },
        }),
      },
      by,
    );
    const [unit, terminal] = [snapshot.nodes[0]!, snapshot.nodes[2]!];
    const port = (elementId: number) => ({
      ...unit.connectors[0]!,
      peer: { kind: "element" as const, target: { elementId, connector: 0 } },
      shape: "rectangular" as const,
      widthIn: 12,
      heightIn: 4,
      flowCfm: 100,
    });
    model.walk = () => ({
      ...whole,
      slots: { ...snapshot.slots, requiredEsp: null },
      nodes: [
        {
          ...unit,
          family: "Fan Coil",
          connectors: [
            port(4),
            { ...port(6), index: 1, direction: "in", classification: "Return Air" },
          ],
        },
        {
          ...snapshot.nodes[3]!,
          connectors: [
            {
              ...port(100),
              classification: "Return Air",
              peer: { kind: "element", target: { elementId: 100, connector: 1 } },
            },
          ],
        },
        {
          ...terminal,
          connectors: [{ ...port(100), direction: "in" }],
          facts: [
            { key: "Pe_Catalog", text: "price-lbp-15a", provenance: "revit-reported", unit: "" },
          ],
        },
      ],
      segments: [],
      walk: {
        startId: 100,
        hops: 1,
        elementsReached: 2,
        openEnds: 0,
        candidates: [],
        truncated: false,
        elapsedMs: 1,
        uncoveredPeers: [],
      },
    });
    const displayed = yield* Context.get(ctx, ReadDoor)
      .value({ read: ductsCoreReads.catalogs.key, args: { target: key } })
      .pipe(Effect.provideService(RequestIdentity, identity));
    const command = fanHost.executors({})["sheet.plan"]!;
    const bind = collectFeedDeps(
      command.bind(
        { work: { key: work, revision } },
        {
          target: { kind: "document", key, fence },
          by,
          requestId: "fan-read",
          admissionId: "fan-read",
          incarnation: "test",
          readReceipts: () => Effect.succeed([]),
        },
      ),
    ).pipe(Effect.provide(ctx), Effect.provideService(RequestIdentity, identity));
    const plan = yield* bind;
    const displayedTables = ductsCoreReads.catalogs.output.parse(displayed.value).tables;
    expect(displayedTables["price-lbp-15a"]?.home.tier).toBe("project");
    expect(plan.value.prepared.evidence.catalogs).toEqual(displayedTables);
    expect(plan.value.prepared.evidence.firm).toMatchObject({
      version: "office",
      criteria: { healBoxIn: 54 },
    });
    expect(plan.deps).toEqual(expect.arrayContaining(displayed.deps));
    expect(plan.value.prepared.p.claim.requiredEspInWg).toBeCloseTo(0.081692, 6);

    yield* store.write(
      { ...project, relPath: "Settings/ducts.json" },
      encode({ criteria: { healBoxIn: 72 } }),
      { priorSha256: null },
    );
    expect((yield* bind).value.prepared.evidence.firm).toMatchObject({
      version: "office",
      criteria: { healBoxIn: 72 },
      served: { healBoxIn: "project" },
    });

    const pauseAtTables = Effect.gen(function* () {
      const paused = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      model.atTables = Deferred.succeed(paused, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
      );
      const pending = yield* Effect.forkChild(bind);
      yield* Deferred.await(paused);
      return { pending, resume: Deferred.succeed(resume, undefined) };
    });
    const edit = yield* pauseAtTables;
    yield* store.remove(source, "any");
    yield* edit.resume;
    const changed = yield* Fiber.join(edit.pending);
    expect(changed.value.prepared.evidence.catalogs).toEqual({});
    expect(changed.value.prepared.p.claim.requiredEspInWg).toBeCloseTo(0.06, 6);
    yield* publishSource;
    const stop = yield* pauseAtTables;
    yield* Fiber.interrupt(stop.pending);
    yield* stop.resume;
    expect(Exit.hasInterrupts(yield* Fiber.await(stop.pending))).toBe(true);

    model.atTables = Effect.void;
    model.atRoster = Effect.suspend(() => {
      model.projectHome = null;
      return Effect.forkDetach(readProjectHome).pipe(
        Effect.andThen(Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)))),
      );
    });
    const moved = yield* Effect.result(bind);
    expect(moved._tag === "Failure" && moved.failure.problem).toBe("document.stale");
    model.atRoster = Effect.void;
    const fresh = yield* bind;
    expect(fresh.value.prepared.evidence.firm).toMatchObject({
      version: "office",
      criteria: { healBoxIn: 54 },
      served: { healBoxIn: "firm" },
    });
    expect(fresh.value.prepared.evidence.catalogs).toEqual({});
    expect(fresh.value.prepared.p.claim.requiredEspInWg).toBeCloseTo(0.06, 6);
    model.current = { ...model.current, fence: { ...fence, incarnationId: "inc-2" } };
    yield* catchUp;
    const closed = yield* Effect.result(bind);
    expect(closed._tag === "Failure" && closed.failure.problem).toBe("target.document-closed");
  }),
);

effectTest(
  "pricing fetches external near neighbors to resolve a split ruling without polluting the open network",
  () =>
    Effect.gen(function* () {
      const { ctx, model, memory, catchUp, readProjectHome, pricing } = yield* boot;
      const store = Context.get(ctx, ContentStore);
      const project = memory.controls.content.registerPointer("Projects/Ducts");
      model.projectHome = "Projects/Ducts";
      model.current = { ...basis, revision: 2 };
      yield* catchUp;
      yield* readProjectHome;

      const ruledKey = rulingDecision("assumptions", "open-end:fixture-5:1");
      const decision = decisionSchema.parse({
        v: 1,
        kind: "value",
        key: ruledKey,
        label: "open end at 8 in duct · #5",
        value: "ignore",
        why: "",
        recordedBy: "ana@firm",
        recordedAt: "2026-12-25T12:00:00.000Z",
        proposedBy: { kind: "person", key: "ana@firm" },
        replaces: [],
        ...ductEnds(openDuct).evidence(ruledKey),
      });
      const bytes = decisionBytes(decision);
      const sha = createHash("sha256").update(bytes).digest("hex");
      yield* store.write(
        { ...project, relPath: `.pe/decisions/${revitAnswers.bound.set}/${sha}.json` },
        bytes,
        { priorSha256: null },
      );

      const split = splitDuct(openDuct, 5, { keep: 0 });
      const newHalf = split.segments.find((segment) => segment.id === NEW_HALF)!;
      const detached: DuctSnapshot = {
        ...split,
        segments: split.segments.filter((segment) => segment.id !== NEW_HALF),
        issues: [
          {
            id: "open-end:fixture-5:1",
            kind: "open-end",
            elementId: 5,
            connector: 1,
            note: "end 1 is open",
            near: {
              ports: [{ elementId: NEW_HALF, connector: 1, gapIn: 0, partnerVacant: true }],
              faces: [],
              bodies: [{ segmentId: NEW_HALF, gapIn: 0 }],
            },
          },
        ],
      };
      model.walk = () => detached;
      model.byIds = (ids) => ({
        ...whole,
        nodes: [],
        segments: ids.includes(NEW_HALF) ? [newHalf] : [],
      });

      const priced = yield* pricing;
      expect(model.idLookups).toEqual([[NEW_HALF]]);
      const expectedTarget = rulingDecision("assumptions", "open-end:new-half:1");
      expect(priced.value).toMatchObject({
        rulingReviews: [
          {
            ruling: sha,
            check: { state: "changed" },
            rebind: {
              key: expectedTarget,
              to: `8 in duct · #${NEW_HALF}`,
              held: false,
              saw: [],
              now: ductEnds(split).evidence(expectedTarget),
            },
          },
        ],
      });
      expect(
        (priced.value as { network: DuctSnapshot }).network.segments.some(
          (segment) => segment.id === NEW_HALF,
        ),
      ).toBe(false);

      const walksAfterFirst = model.walks;
      yield* pricing;
      expect(model.walks).toBe(walksAfterFirst);
    }),
);
