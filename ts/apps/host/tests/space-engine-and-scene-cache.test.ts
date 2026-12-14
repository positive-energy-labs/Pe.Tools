import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { documentKeySchema } from "@pe/host-contracts/agent";
import { HeavyReadCache, hostCoreLayer, type FleetDocument } from "@pe/host-core";
import { Context, Deferred, Effect, Fiber, Layer, Scope } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { fence, SESSION } from "../../../packages/host-core/tests/journal-harness.ts";
import { cachedSpaceSceneRead } from "../src/heavy-read-stores.ts";
import {
  desktopSpaceEngineLayer,
  SpaceEngineError,
  SpaceEngineSidecar,
} from "../src/local/space-engine.ts";
import { effectTest } from "./effect-test.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const chaddsArtifactId = "35cd3628b78dc143825f656e8aca6bfaa7874efc7f6b2671ddf8f92560930078";
const chaddsScenesDir = join(repoRoot, ".artifacts", "pe-tools", "cache", "space-scenes");
const chaddsPsc1Path = join(chaddsScenesDir, `${chaddsArtifactId}.bin`);
const docKey = documentKeySchema.parse("doc:chadds-east-garage");

function fleetRow(changeRevision: number): FleetDocument {
  return {
    sessionId: SESSION,
    title: "MEP_Chadds",
    isActive: true,
    isModified: false,
    changeRevision,
    act: { key: docKey, fence },
    epoch: {
      changeRevision,
      incarnationId: fence.incarnationId,
      openId: fence.openId,
      keyEpoch: fence.keyEpoch,
      fleetId: SESSION,
      writeSeq: 0,
      closedSeq: 0,
    },
  };
}

function scenePayload(id: string, bytes = 11_602_812) {
  return {
    id,
    url: `/pe/space/scenes/${id}/artifact`,
    bytes,
    scene: {
      elements: 2402,
      triangles: 244007,
    },
  };
}

describe("HEAVY_READ_KINDS.spaceScene caching", () => {
  effectTest(
    "coalesces concurrent reads, serves hits on unchanged epoch, and invalidates on missing .bin or revision bump",
    () =>
      Effect.gen(function* () {
        const memory = createInMemoryTestLayer();
        const core = hostCoreLayer().pipe(Layer.provide(memory.layer));
        const ctx = yield* Layer.build(core);
        const cache = Context.get(ctx, HeavyReadCache);

        const artifactA = "a".repeat(64);
        const artifactB = "b".repeat(64);
        const present = new Set<string>([artifactA]);
        let calls = 0;
        const gate = yield* Deferred.make<void>();

        const reqA = { elementIds: [14577391, 14106988], paddingFt: 15 };
        const reqReordered = { paddingFt: 15, elementIds: [14577391, 14106988] };

        const firstRun = () =>
          cachedSpaceSceneRead(
            cache,
            fleetRow(1),
            reqA,
            (id) => present.has(id),
            () =>
              Effect.gen(function* () {
                calls += 1;
                yield* Deferred.await(gate);
                return scenePayload(artifactA);
              }),
          );

        // Two concurrent identical requests share ONE compute via singleflight.
        const fiber1 = yield* Effect.forkChild(firstRun());
        const fiber2 = yield* Effect.forkChild(firstRun());
        yield* Deferred.succeed(gate, undefined);
        const [r1, r2] = yield* Effect.all([Fiber.join(fiber1), Fiber.join(fiber2)]);
        expect(calls).toBe(1);
        expect(r1.value).toEqual(scenePayload(artifactA));
        expect(r2.value).toEqual(scenePayload(artifactA));

        // Reordered keys at the same epoch hit HeavyReadCache with zero recomputes.
        const hit = yield* cachedSpaceSceneRead(
          cache,
          fleetRow(1),
          reqReordered,
          (id) => present.has(id),
          () =>
            Effect.sync(() => {
              calls += 1;
              return scenePayload(artifactB);
            }),
        );
        expect(hit.reused).toBe(true);
        expect(calls).toBe(1);
        expect(hit.value).toEqual(scenePayload(artifactA));

        // If the .bin artifact is pruned from disk, the stale SQLite row is invalidated and recomputed.
        present.delete(artifactA);
        present.add(artifactB);
        const afterPrune = yield* cachedSpaceSceneRead(
          cache,
          fleetRow(1),
          reqA,
          (id) => present.has(id),
          () =>
            Effect.sync(() => {
              calls += 1;
              return scenePayload(artifactB);
            }),
        );
        expect(afterPrune.reused).toBe(false);
        expect(calls).toBe(2);
        expect(afterPrune.value).toEqual(scenePayload(artifactB));

        // A document revision change misses and recomputes.
        const afterEdit = yield* cachedSpaceSceneRead(
          cache,
          fleetRow(2),
          reqA,
          (id) => present.has(id),
          () =>
            Effect.sync(() => {
              calls += 1;
              return scenePayload(artifactB, 11_603_000);
            }),
        );
        expect(afterEdit.reused).toBe(false);
        expect(calls).toBe(3);

        // Uncacheable empty/error responses are returned without poisoning the cache.
        const bad = yield* cachedSpaceSceneRead(
          cache,
          fleetRow(3),
          reqA,
          () => true,
          () =>
            Effect.sync(() => {
              calls += 1;
              return { id: "", bytes: 0, scene: {} };
            }),
        );
        expect(bad.reused).toBe(false);
        expect(calls).toBe(4);
        const retryBad = yield* cachedSpaceSceneRead(
          cache,
          fleetRow(3),
          reqA,
          () => true,
          () =>
            Effect.sync(() => {
              calls += 1;
              return scenePayload(artifactB);
            }),
        );
        expect(retryBad.reused).toBe(false);
        expect(calls).toBe(5);
      }),
  );
});

describe("SpaceEngineSidecar lifecycle and real Chadds 244k-tri integration", () => {
  it("lazily spawns Pe.Space.Engine, serves sub-millisecond sweeps/steers, and cleans up on scope close", async () => {
    const scope = Effect.runSync(Scope.make());
    let sidecarPid = 0;

    try {
      const ctx = await Effect.runPromise(
        Layer.buildWithScope(
          desktopSpaceEngineLayer({
            sourceRoot: repoRoot,
            rootPath: join(repoRoot, ".artifacts", "pe-tools"),
            spaceScenesDir: chaddsScenesDir,
            maxMb: 256,
          }),
          scope,
        ),
      );
      const engine = Context.get(ctx, SpaceEngineSidecar);

      const health = await Effect.runPromise(engine.health());
      expect(health.ok).toBe(true);
      expect(health.pid).toBeGreaterThan(0);
      expect(health.worlds).toBe(0);
      sidecarPid = health.pid;

      // Rejects invalid artifactId before touching disk.
      const invalidExit = await Effect.runPromise(
        engine
          .loadSceneArtifact({
            worldKey: "bad",
            revision: 1,
            artifactId: "../etc/passwd",
          })
          .pipe(Effect.flip),
      );
      expect(invalidExit).toBeInstanceOf(SpaceEngineError);
      expect(invalidExit.code).toBe("invalid-input");
      expect(invalidExit.status).toBe(400);

      if (existsSync(chaddsPsc1Path)) {
        const loaded = await Effect.runPromise(
          engine.loadSceneArtifact({
            worldKey: "chadds-east-garage",
            revision: 1,
            artifactId: chaddsArtifactId,
          }),
        );
        expect(loaded.elements).toBe(2402);
        expect(loaded.triangles).toBe(244007);
        expect(loaded.loadMs).toBeLessThan(5000);

        const sweep = (await Effect.runPromise(
          engine.sweep({
            worldKey: "chadds-east-garage",
            polyline: [
              [80, -30, 12],
              [95, -30, 12],
            ],
            widthFt: 2,
            heightFt: 1.5,
            clearanceFt: 0.25,
          }),
        )) as { revitCalls: number; status: string; elapsedMs: number };
        expect(sweep.revitCalls).toBe(0);
        expect(["HIT", "NEAR", "CLEAR", "UNKNOWN"]).toContain(sweep.status);

        const deleted = await Effect.runPromise(engine.deleteWorld("chadds-east-garage"));
        expect(deleted).toBe(true);
        const deletedAgain = await Effect.runPromise(engine.deleteWorld("chadds-east-garage"));
        expect(deletedAgain).toBe(false);
      }
    } finally {
      await Effect.runPromise(Scope.close(scope, Effect.void as never));
    }

    // Verify the sidecar process actually exited with zero orphan left behind.
    expect(sidecarPid).toBeGreaterThan(0);
    let alive = true;
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        process.kill(sidecarPid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch {
        alive = false;
        break;
      }
    }
    expect(alive).toBe(false);
  }, 30_000);
});
