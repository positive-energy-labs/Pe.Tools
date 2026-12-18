/**
 * J10 · one composed host for Decision Compare proofs: `hostCoreLayer` over `:memory:` pe.db with its
 * production migrations and durable blobs, the document open in one Revit session at the observed
 * basis (so a seal attests its model state), and a Layer-swapped Pe.Space engine. No mocks.
 */
import type { WorkKey } from "@pe/host-contracts/agent";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { expect } from "vite-plus/test";
import {
  hostCoreLayer,
  RunRegistry,
  WorkRead,
  WorkWrite,
  writer,
  type HostCoreOptions,
} from "../src/index.ts";
import type { SpaceRunner, SpaceStagingInbox } from "../src/contributions.ts";
import { FeedDeps, RevitFleet } from "../src/services.ts";
import { createInMemoryTestLayer, makeDurableStorage } from "./in-memory-layer.ts";
import { BASIS, KEY } from "./space-pin-fixtures.ts";

const feedSink = Layer.succeed(FeedDeps, { record: () => Effect.void, consume: () => Effect.void });
/** The document open in one Revit session at the observed basis: a seal attests its model state. */
const SESSION = "sess-j10";
const docFrame = (seq = 1, changeRevision = BASIS.revision) =>
  JSON.stringify({
    incarnationId: BASIS.fence.incarnationId,
    seq,
    documents: [
      {
        openId: BASIS.fence.openId,
        key: KEY,
        source: KEY,
        fence: BASIS.fence,
        title: "J10.rvt",
        path: "/models/J10.rvt",
        isActive: true,
        isFamilyDocument: false,
        changeRevision,
        projectHome: null,
        // SDK `LiveDocument.Hosts`: a session document, loading no links (its captures read none).
        hosts: [],
      },
    ],
  });

export const boot = (
  engine: Layer.Layer<SpaceRunner | SpaceStagingInbox>,
  reads: HostCoreOptions["reads"] = [],
) =>
  Effect.gen(function* () {
    const memory = createInMemoryTestLayer({ serviceName: "j10", durable: makeDurableStorage() });
    const scope = yield* Scope.make();
    const ctx = yield* Layer.buildWithScope(
      Layer.mergeAll(hostCoreLayer({ reads }), feedSink, engine).pipe(
        Layer.provideMerge(memory.layer),
      ),
      scope,
    );
    yield* memory.controls.revit.addSession({
      sessionId: SESSION,
      process: { id: 4343, startUtcUnixMs: 1_700_000_000_000, instanceId: "inst-j10" },
      year: 2026,
      sdkSessionId: null,
      buildStamp: null,
      selector: { lane: "test", serviceName: SESSION, sourceRoot: null, installedRoot: null },
    });
    const fleet = Context.get(ctx as Context.Context<RevitFleet>, RevitFleet);
    let seq = 0;
    /** Revit reports the open document at `revision`; settles once the roster says so. */
    const revise = (revision: number) =>
      Effect.gen(function* () {
        seq += 1;
        for (let i = 0; i < 200; i++) {
          yield* memory.controls.revit.pushEvent(SESSION, docFrame(seq, revision));
          const open = (yield* fleet.roster).documents.find((d) => d.act.key === KEY);
          if (open?.changeRevision === revision) return;
          yield* Effect.yieldNow;
        }
      });
    yield* revise(BASIS.revision);
    expect((yield* fleet.roster).documents.map((d) => d.act.key)).toEqual([KEY]);
    return { ctx, revise, stop: Scope.close(scope, Exit.void) };
  });
type Host = Effect.Success<ReturnType<typeof boot>>;
export const on =
  (host: Host) =>
  <A, E>(effect: Effect.Effect<A, E, any>): Effect.Effect<A, E> =>
    effect.pipe(Effect.provideContext(host.ctx as Context.Context<any>)) as Effect.Effect<A, E>;

export const by = Effect.gen(function* () {
  return yield* writer({
    requestId: crypto.randomUUID(),
    caller: { kind: "human", via: "local" },
    readOnly: false,
  }).pipe(Effect.provideService(RunRegistry, yield* RunRegistry));
});
export const put = (key: WorkKey, doc: unknown) =>
  Effect.gen(function* () {
    const { revision } = yield* (yield* WorkRead).get(key);
    return yield* (yield* WorkWrite).put(key, { doc, expectedRevision: revision }, yield* by);
  });
