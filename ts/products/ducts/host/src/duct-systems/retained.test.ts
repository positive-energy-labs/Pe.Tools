import { snapshot } from "@pe/ducts-domain/test-fixture";
import type { DuctSnapshot } from "@pe/ducts-domain/types";
import {
  bindWork,
  canonicalRouteInput,
  documentKeySchema,
  feedDep,
} from "@pe/host-contracts/agent";
import { nativeRequestSchema } from "@pe/host-contracts/native-schemas";
import { BridgeWireFields } from "@pe/host-contracts/pe-revit-contract";
import {
  ActionJournal,
  ContentStore,
  HeavyReadCache,
  hostCoreLayer,
  ReadDoor,
  RequestIdentity,
  RevitFleet,
  RevitTransport,
  WorkWrite,
  writer,
} from "@pe/host-core";
import { HEAVY_READ_KINDS, jsonCacheCodec } from "@pe/host-core/cache";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { HomeFiles } from "@pe/host-internal/home-files";
import { Context, Effect, Layer, Option, Queue, Stream } from "effect";
import { expect } from "vite-plus/test";
import { z } from "zod";
import { effectTest } from "../../../../../packages/host-core/tests/effect-test.ts";
import { createInMemoryTestLayer } from "../../../../../packages/host-core/tests/in-memory-layer.ts";
import { fence, session } from "../../../../../packages/host-core/tests/journal-harness.ts";
import { ductsRefresh } from "../action-runtime.ts";
import { fanRoster, networkCalcsBody } from "../fans/index.ts";
import { designLayers, ductsCoreReads } from "../index.ts";
import { walkOwnerKey } from "../walk-owner.ts";
import { ductSystemsCoreReads } from "./index.ts";

const key = documentKeySchema.parse("ducts-project");
const basis = { key, source: documentKeySchema.parse("central"), fence, revision: 1 };
const whole = { ...snapshot, reach: { complete: true, uncoveredPeers: [] } };
const identity = RequestIdentity.of({
  requestId: "ducts-read",
  caller: { kind: "human", via: "local" },
  readOnly: false,
});

// Only the SDK transport is substituted. The API thread advances independently of
// the roster, so checking the pre-dispatch version alone cannot pass the edit case.
const boot = Effect.gen(function* () {
  const systems = [...snapshot.systems, { ...snapshot.systems[0]!, id: 901, name: "RA" }];
  const model = {
    current: basis,
    unknown: false,
    unrelated: false,
    walk: (ids: number[]): DuctSnapshot => ({
      ...whole,
      systems: systems.filter((s) => ids.includes(s.id)),
    }),
    walks: 0,
    rosters: 0,
    checks: 0,
    refused: false,
    tables: 0,
  };
  const events = yield* Queue.bounded<string>(1);
  const publish = (seq: number) =>
    Queue.offer(
      events,
      JSON.stringify({
        event: "snapshot",
        incarnationId: fence.incarnationId,
        seq,
        documents: [
          {
            key,
            source: model.current.source,
            fence: model.current.fence,
            openId: fence.openId,
            title: "Ducts",
            isActive: true,
            changeRevision: model.current.revision,
          },
        ],
      }),
    );
  yield* publish(1);
  const transport = Layer.succeed(RevitTransport, {
    roster: Stream.make({ sessions: [session("ducts")], complete: true }).pipe(
      Stream.concat(Stream.never),
    ),
    events: () => Stream.fromQueue(events),
    exchange: (_, request) =>
      Effect.sync(() => {
        const envelope = JSON.parse(request.body!);
        const op = envelope[BridgeWireFields.Key];
        const input = envelope[BridgeWireFields.Body];
        let result: unknown;
        switch (op) {
          case "ducts.snapshot.roster":
            model.rosters++;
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
            result = model.walk(z.array(z.number()).parse(input.selector.systemIds));
            break;
          case "ducts.tables":
            model.tables++;
            result = { folder: "/ashrae", tables: {}, missing: [], unsupported: {} };
            break;
          case "revit.context.document-changes": {
            model.checks++;
            const { since, domain } = nativeRequestSchema("revit.context.document-changes").parse(
              input,
            );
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
        return {
          status: 200,
          body: new TextEncoder().encode(
            JSON.stringify({
              requestId: envelope[BridgeWireFields.RequestId],
              key: op,
              verdict: op === "revit.context.document-changes" && model.refused ? "refused" : "ok",
              result,
            }),
          ),
        };
      }),
  });
  const ctx = yield* Layer.build(
    hostCoreLayer({
      reads: [
        ...Object.values(ductSystemsCoreReads),
        designLayers,
        fanRoster,
        networkCalcsBody,
        ductsCoreReads.catalogs,
      ],
    }).pipe(
      Layer.provideMerge(Layer.merge(createInMemoryTestLayer().layer, transport)),
      Layer.provideMerge(HomeFiles.layer()),
    ),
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
              d.source === model.current.source &&
              d.changeRevision === model.current.revision &&
              d.act.fence.keyEpoch === model.current.fence.keyEpoch,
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
    const command = ductsRefresh({ cache, files: yield* HomeFiles });
    const receipt = yield* (yield* ActionJournal).execute(command, {}, yield* writer(identity), {
      target: { kind: "document", key, fence },
      wait: true,
    });
    expect(receipt.state).toBe("succeeded");
  }).pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer));
  return {
    model,
    refresh,
    catchUp: Effect.suspend(() => publish(2)).pipe(Effect.andThen(caughtUp)),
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
    // Each network read checks the roster and walk. Pricing also reads the system and fan rosters.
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

effectTest("changes to the label parameter and served slots each require a new walk", () =>
  Effect.gen(function* () {
    const { network, model, ctx } = yield* boot;
    yield* network();
    const by = yield* writer(identity).pipe(Effect.provide(ctx));
    yield* Context.get(ctx, WorkWrite).put(
      bindWork("duct-systems", key),
      {
        expectedRevision: 0,
        doc: { labelParameter: { edit: { value: "Tag", by: "human" } } },
      },
      by,
    );
    yield* network();
    expect(model.walks).toBe(2);
    const content = Context.get(ctx, ContentStore);
    const firm = (yield* content.homes).find((home) => home.tier === "firm")!;
    yield* content.write(
      { ...firm, relPath: "Settings/ducts.json" },
      new TextEncoder().encode(JSON.stringify({ parameters: { fanFlow: "Supply flow" } })),
      { priorSha256: null },
    );
    yield* network();
    expect(model.walks).toBe(3);
    yield* network();
    expect(model.walks).toBe(3);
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
      if (change === "source") model.current = { ...basis, source: key };
      if (change === "fence") model.current = { ...basis, fence: { ...fence, keyEpoch: 1 } };
      expect((yield* network()).value).not.toHaveProperty("reuse");
      expect(model.walks).toBe(2);
      expect(model.rosters).toBe(2);
      if (model.current !== basis) {
        yield* catchUp;
        // DocumentChanged follows the roster. A ReadDoor retry may already reuse the
        // just-acquired bytes, but the first answer must contain the new walk.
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
    // Systems selector also honors candidateBoxIn consistently with C# DuctSnapshots.Health.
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
