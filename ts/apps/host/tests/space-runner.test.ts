import { SpaceRunner, SpaceRunnerError } from "@pe/host-core";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Cause, Effect, Exit, Fiber } from "effect";
import { describe, expect, test } from "vite-plus/test";
import {
  desktopSpaceRunnerLayer,
  encodeSpaceReplayFrame,
  resolveSpaceRunnerExecutable,
  type DesktopSpaceRunnerOptions,
  type SpaceRunnerCommand,
} from "../src/local/index.ts";
import {
  REPO_ROOT,
  RUNNER_BINARY,
  REFLECTED_LINK,
  ROTATED_LINK,
  IDENTITY,
  encodeSolidBoxChunk,
  type Aabb,
} from "./space-fixtures.ts";
import { settle, settleExit } from "./effect-test.ts";

const HOST_PLACEMENT = { hostDocumentKey: "host-doc", linkUniqueId: null };
const OPEN_FENCE = { incarnationId: "inc-1", openId: "open-1", keyEpoch: 0 };
const OBSERVED_AT = "2026-12-16T10:30:00Z";

function search(box: Aabb, sources: string[] = ["Host"]) {
  return {
    boxes: [box],
    detail: "mesh",
    rules: {
      sources,
      categories: [],
      kinds: ["Solid", "Mesh"],
      layers: [],
      exclusions: [],
      acquisitionRequested: true,
    },
    omissions: [],
  };
}

function hostSourceObs(revision = 9) {
  return {
    placement: HOST_PLACEMENT,
    documentKey: "host-doc",
    revision: {
      kind: "observed",
      changeRevision: revision,
      version: "v1",
      reason: null,
      opening: OPEN_FENCE,
      basis: { key: "host-doc", source: "local", fence: OPEN_FENCE, revision },
    },
    toHost: IDENTITY,
    availability: "loaded",
    openWorksets: "1,3",
  };
}

function linkSourceObs(linkUniqueId: string, toHost: number[], revision = 5) {
  return {
    placement: { hostDocumentKey: "host-doc", linkUniqueId },
    documentKey: "link-doc",
    revision: {
      kind: "observed",
      changeRevision: revision,
      version: "lv1",
      reason: null,
      opening: OPEN_FENCE,
      basis: { key: "link-doc", source: "link", fence: OPEN_FENCE, revision },
    },
    toHost,
    availability: "loaded",
    openWorksets: "",
  };
}

const DEFAULT_ROUTE = {
  corridor: [0, 0, 0.5, 32, 20, 11.5],
  from: { point: [2, 10, 6], direction: [1, 0, 0], leadFt: 1 },
  to: { point: [30, 10, 6], direction: [-1, 0, 0], leadFt: 1 },
  widthFt: 1,
  heightFt: 1,
  clearanceFt: 0.167,
  cellFt: 0.25,
  maxOptions: 1,
};

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

describe("desktop SpaceRunner (real Pe.Space.Runner process)", () => {
  test("real Pe.Space.Runner binary is built and present", () => {
    expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
  });

  test("covered offline replay parity across empty corridor and repeated rotated/reflected link placements", async () => {
    const sharedBeam = encodeSolidBoxChunk({
      docKey: "link-doc",
      elementId: 501,
      uniqueId: "beam-shared",
      category: "Structural Framing",
      box: { minX: 0, minY: 0, minZ: 5.5, maxX: 1, maxY: 20, maxZ: 12 },
    });

    const reach: Aabb = { minX: 0, minY: -5, minZ: 0, maxX: 40, maxY: 25, maxZ: 14 };
    const linkA = linkSourceObs("inst-rotated", ROTATED_LINK);
    const linkB = linkSourceObs("inst-reflected", REFLECTED_LINK);
    const sources = [hostSourceObs(), linkA, linkB];

    const snapshot = {
      schemaVersion: 1,
      observationId: "obs-linux-parity-1",
      observedAt: OBSERVED_AT,
      ruleVersion: "space-replay/1",
      frame: "host-internal-ft",
      basis: { hostDocumentKey: "host-doc", fence: OPEN_FENCE, revision: 9, sources },
      searches: [search(reach, ["Host", "RevitLink"])],
      coverage: [],
      sources: [
        {
          sourceIndex: 0,
          kind: "Host",
          placement: HOST_PLACEMENT,
          documentKey: "host-doc",
          elements: [],
        },
        {
          sourceIndex: 1,
          kind: "RevitLink",
          placement: linkA.placement,
          documentKey: "link-doc",
          elements: [
            {
              elementId: 501,
              subjectUniqueId: "beam-shared",
              chunkSha256: sharedBeam.ref.sha256,
              outcome: "acquired",
              reason: "none",
            },
          ],
        },
        {
          sourceIndex: 2,
          kind: "RevitLink",
          placement: linkB.placement,
          documentKey: "link-doc",
          elements: [
            {
              elementId: 501,
              subjectUniqueId: "beam-shared",
              chunkSha256: sharedBeam.ref.sha256,
              outcome: "acquired",
              reason: "none",
            },
          ],
        },
      ],
      chunks: [sharedBeam.ref],
    };

    const runnerCommand: SpaceRunnerCommand = { executable: RUNNER_BINARY };
    const runnerOptions: DesktopSpaceRunnerOptions = { command: runnerCommand };
    const layer = desktopSpaceRunnerLayer(runnerOptions);

    // 1. Straight polyline is blocked by the reflected link placement (matching Pe.Space.Replay in-process).
    const blocked = (await settle(
      Effect.gen(function* () {
        const runner = yield* SpaceRunner;
        return yield* runner.replay({
          request: {
            schemaVersion: 1,
            snapshot,
            question: {
              kind: "route",
              route: {
                ...DEFAULT_ROUTE,
                checkPolyline: [
                  [2, 10, 6],
                  [30, 10, 6],
                ],
              },
            },
          },
          chunks: [sharedBeam.chunk],
        });
      }).pipe(Effect.provide(layer)),
    )) as Record<string, any>;

    expect(blocked.status).toBe("answered");
    expect(blocked.provenance.observationId).toBe("obs-linux-parity-1");
    expect(blocked.provenance.observedAt).toBe(OBSERVED_AT);
    expect(blocked.route.certified).toEqual([]);
    expect(blocked.route.advisory[0].verdict).toBe("BLOCKED");
    expect(blocked.route.advisory[0].obstacle).toEqual({
      documentKey: "link-doc",
      placement: { hostDocumentKey: "host-doc", linkUniqueId: "inst-reflected" },
      subjectUniqueId: "beam-shared",
    });
    expect(blocked.route.evidence.observationId).toBe("obs-linux-parity-1");

    // 2. Full route search finds a certified ducking detour around the reflected beam!
    const detour = (await settle(
      Effect.gen(function* () {
        const runner = yield* SpaceRunner;
        return yield* runner.replay({
          request: {
            schemaVersion: 1,
            snapshot,
            question: { kind: "route", route: DEFAULT_ROUTE },
          },
          chunks: [sharedBeam.chunk],
        });
      }).pipe(Effect.provide(layer)),
    )) as Record<string, any>;

    expect(detour.status).toBe("answered");
    expect(detour.route.certified).toHaveLength(1);
    expect(detour.route.certified[0].verdict).toBe("CLEAR");
    expect(detour.route.certified[0].lengthFt).toBeGreaterThan(28);
  });

  test("crossing searched boundary returns honest outside-reach gap (never CLEAR)", async () => {
    const reach: Aabb = { minX: 0, minY: 0, minZ: 0.5, maxX: 32, maxY: 20, maxZ: 11.5 };
    const snapshot = {
      schemaVersion: 1,
      observationId: "obs-boundary-1",
      observedAt: OBSERVED_AT,
      ruleVersion: "space-replay/1",
      frame: "host-internal-ft",
      basis: {
        hostDocumentKey: "host-doc",
        fence: OPEN_FENCE,
        revision: 9,
        sources: [hostSourceObs()],
      },
      searches: [search(reach)],
      coverage: [],
      sources: [
        {
          sourceIndex: 0,
          kind: "Host",
          placement: HOST_PLACEMENT,
          documentKey: "host-doc",
          elements: [],
        },
      ],
      chunks: [],
    };

    const runnerCommand: SpaceRunnerCommand = { executable: RUNNER_BINARY };
    const runnerOptions: DesktopSpaceRunnerOptions = { command: runnerCommand };
    const layer = desktopSpaceRunnerLayer(runnerOptions);
    const response = (await settle(
      Effect.gen(function* () {
        const runner = yield* SpaceRunner;
        return yield* runner.replay({
          request: {
            schemaVersion: 1,
            snapshot,
            question: {
              kind: "route",
              route: { ...DEFAULT_ROUTE, corridor: [0, 0, 0.5, 33, 20, 11.5] },
            },
          },
          chunks: [],
        });
      }).pipe(Effect.provide(layer)),
    )) as Record<string, any>;

    expect(response.status).toBe("gap");
    expect(response.gap.kind).toBe("outside-reach");
    expect(response.gap.regionGap).toBe("outside-reach");
    expect(response.route).toBeUndefined();
  });

  test("corrupted chunk bytes return explicit corrupt-chunk gap", async () => {
    const wall = encodeSolidBoxChunk({
      docKey: "host-doc",
      elementId: 901,
      uniqueId: "wall-1",
      category: "Walls",
      box: { minX: 15, minY: 5, minZ: 5, maxX: 16, maxY: 15, maxZ: 11 },
    });
    const corrupted = new Uint8Array(wall.chunk.bytes);
    corrupted[corrupted.length - 1] ^= 0x01; // Same-length single-bit corruption

    const reach: Aabb = { minX: 0, minY: 0, minZ: 0.5, maxX: 32, maxY: 20, maxZ: 11.5 };
    const snapshot = {
      schemaVersion: 1,
      observationId: "obs-corrupt-1",
      observedAt: OBSERVED_AT,
      ruleVersion: "space-replay/1",
      frame: "host-internal-ft",
      basis: {
        hostDocumentKey: "host-doc",
        fence: OPEN_FENCE,
        revision: 9,
        sources: [hostSourceObs()],
      },
      searches: [search(reach)],
      coverage: [],
      sources: [
        {
          sourceIndex: 0,
          kind: "Host",
          placement: HOST_PLACEMENT,
          documentKey: "host-doc",
          elements: [
            {
              elementId: 901,
              subjectUniqueId: "wall-1",
              chunkSha256: wall.ref.sha256,
              outcome: "acquired",
              reason: "none",
            },
          ],
        },
      ],
      chunks: [wall.ref],
    };

    const runnerCommand: SpaceRunnerCommand = { executable: RUNNER_BINARY };
    const runnerOptions: DesktopSpaceRunnerOptions = { command: runnerCommand };
    const layer = desktopSpaceRunnerLayer(runnerOptions);
    const response = (await settle(
      Effect.gen(function* () {
        const runner = yield* SpaceRunner;
        return yield* runner.replay({
          request: {
            schemaVersion: 1,
            snapshot,
            question: { kind: "corridor", corridor: { box: [0, 0, 0.5, 32, 20, 11.5] } },
          },
          chunks: [{ sha256: wall.ref.sha256, bytes: corrupted }],
        });
      }).pipe(Effect.provide(layer)),
    )) as Record<string, any>;

    expect(response.status).toBe("gap");
    expect(response.gap.kind).toBe("corrupt-chunk");
    expect(response.gap.chunkSha256).toBe(wall.ref.sha256);
  });

  test("timeout kills real Pe.Space.Runner cleanly with zero orphan process", async () => {
    // Heavy fine-grid corridor search guarantees the real Pe.Space.Runner process is busy past 5ms.
    const beam = encodeSolidBoxChunk({
      docKey: "host-doc",
      elementId: 801,
      uniqueId: "heavy-beam",
      category: "Structural Framing",
      box: { minX: 14, minY: 0, minZ: 5.5, maxX: 16, maxY: 20, maxZ: 12 },
    });
    const reach: Aabb = { minX: 0, minY: 0, minZ: 0.5, maxX: 32, maxY: 20, maxZ: 11.5 };
    const snapshot = {
      schemaVersion: 1,
      observationId: "obs-timeout-1",
      observedAt: OBSERVED_AT,
      ruleVersion: "space-replay/1",
      frame: "host-internal-ft",
      basis: {
        hostDocumentKey: "host-doc",
        fence: OPEN_FENCE,
        revision: 9,
        sources: [hostSourceObs()],
      },
      searches: [search(reach)],
      coverage: [],
      sources: [
        {
          sourceIndex: 0,
          kind: "Host",
          placement: HOST_PLACEMENT,
          documentKey: "host-doc",
          elements: [
            {
              elementId: 801,
              subjectUniqueId: "heavy-beam",
              chunkSha256: beam.ref.sha256,
              outcome: "acquired",
              reason: "none",
            },
          ],
        },
      ],
      chunks: [beam.ref],
    };

    let spawnedPid: number | undefined;
    const layer = desktopSpaceRunnerLayer({
      command: { executable: RUNNER_BINARY },
      onSpawn: (pid) => {
        spawnedPid = pid;
      },
    });

    const exit = await settleExit(
      Effect.gen(function* () {
        const runner = yield* SpaceRunner;
        return yield* runner.replay({
          request: {
            schemaVersion: 1,
            snapshot,
            question: {
              kind: "route",
              route: { ...DEFAULT_ROUTE, cellFt: 0.1, maxOptions: 5 },
            },
          },
          chunks: [beam.chunk],
          timeoutMs: 5,
        });
      }).pipe(Effect.provide(layer)),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = Cause.squash(exit.cause);
      expect(error).toBeInstanceOf(SpaceRunnerError);
      expect((error as SpaceRunnerError).code).toBe("timeout");
    }
    expect(spawnedPid).toBeTypeOf("number");
    expect(isProcessAlive(spawnedPid!)).toBe(false);
  });

  test("AbortSignal and Effect Fiber.interrupt kill real Pe.Space.Runner with zero orphan processes", async () => {
    const beam = encodeSolidBoxChunk({
      docKey: "host-doc",
      elementId: 802,
      uniqueId: "heavy-beam-cancel",
      category: "Structural Framing",
      box: { minX: 14, minY: 0, minZ: 5.5, maxX: 16, maxY: 20, maxZ: 12 },
    });
    const reach: Aabb = { minX: 0, minY: 0, minZ: 0.5, maxX: 32, maxY: 20, maxZ: 11.5 };
    const snapshot = {
      schemaVersion: 1,
      observationId: "obs-cancel-1",
      observedAt: OBSERVED_AT,
      ruleVersion: "space-replay/1",
      frame: "host-internal-ft",
      basis: {
        hostDocumentKey: "host-doc",
        fence: OPEN_FENCE,
        revision: 9,
        sources: [hostSourceObs()],
      },
      searches: [search(reach)],
      coverage: [],
      sources: [
        {
          sourceIndex: 0,
          kind: "Host",
          placement: HOST_PLACEMENT,
          documentKey: "host-doc",
          elements: [
            {
              elementId: 802,
              subjectUniqueId: "heavy-beam-cancel",
              chunkSha256: beam.ref.sha256,
              outcome: "acquired",
              reason: "none",
            },
          ],
        },
      ],
      chunks: [beam.ref],
    };

    // 1. AbortSignal cancellation immediately after real child spawn.
    const abortController = new AbortController();
    let abortPid: number | undefined;
    const abortLayer = desktopSpaceRunnerLayer({
      command: { executable: RUNNER_BINARY },
      onSpawn: (pid) => {
        abortPid = pid;
        abortController.abort();
      },
    });
    const abortExit = await settleExit(
      Effect.gen(function* () {
        const runner = yield* SpaceRunner;
        return yield* runner.replay({
          request: {
            schemaVersion: 1,
            snapshot,
            question: { kind: "route", route: { ...DEFAULT_ROUTE, cellFt: 0.1, maxOptions: 5 } },
          },
          chunks: [beam.chunk],
          timeoutMs: 15_000,
          signal: abortController.signal,
        });
      }).pipe(Effect.provide(abortLayer)),
    );
    expect(Exit.isFailure(abortExit)).toBe(true);
    if (Exit.isFailure(abortExit)) {
      const error = Cause.squash(abortExit.cause);
      expect(error).toBeInstanceOf(SpaceRunnerError);
      expect((error as SpaceRunnerError).code).toBe("cancelled");
    }
    expect(abortPid).toBeTypeOf("number");
    expect(isProcessAlive(abortPid!)).toBe(false);

    // 2. Effect Fiber.interrupt cancellation immediately after real child spawn.
    let fiberPid: number | undefined;
    let resolveSpawned!: () => void;
    const spawnedPromise = new Promise<void>((r) => {
      resolveSpawned = r;
    });
    const interruptLayer = desktopSpaceRunnerLayer({
      command: { executable: RUNNER_BINARY },
      onSpawn: (pid) => {
        fiberPid = pid;
        resolveSpawned();
      },
    });
    const interruptOutcome = await settle(
      Effect.gen(function* () {
        const runner = yield* SpaceRunner;
        const fiber = yield* Effect.forkChild(
          runner.replay({
            request: {
              schemaVersion: 1,
              snapshot,
              question: { kind: "route", route: { ...DEFAULT_ROUTE, cellFt: 0.1, maxOptions: 5 } },
            },
            chunks: [beam.chunk],
            timeoutMs: 15_000,
          }),
        );
        yield* Effect.promise(() => spawnedPromise);
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      }).pipe(Effect.provide(interruptLayer)),
    );
    expect(Exit.isFailure(interruptOutcome)).toBe(true);
    if (Exit.isFailure(interruptOutcome)) {
      expect(Cause.hasInterrupts(interruptOutcome.cause)).toBe(true);
    }
    expect(fiberPid).toBeTypeOf("number");
    expect(isProcessAlive(fiberPid!)).toBe(false);
  });

  test("installed-root resolution refuses missing binary and never falls back to PATH or cwd", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "pe-space-runner-root-"));
    const fakePathDir = join(tempDir, "path-bin");
    const installedRoot = join(tempDir, "installed");
    const originalPath = process.env.PATH;
    try {
      mkdirSync(fakePathDir, { recursive: true });
      mkdirSync(installedRoot, { recursive: true });
      // Put a decoy binary on PATH to prove resolution NEVER searches PATH.
      writeFileSync(join(fakePathDir, "Pe.Space.Runner.exe"), "decoy");
      writeFileSync(join(fakePathDir, "Pe.Space.Runner"), "decoy");
      process.env.PATH = `${fakePathDir}:${originalPath ?? ""}`;

      // 1. Missing product.payloads.json at installed root -> unavailable.
      const noManifestExit = await settleExit(
        resolveSpaceRunnerExecutable({
          config: { lane: "installed", installedRoot, sourceRoot: REPO_ROOT },
        }),
      );
      expect(Exit.isFailure(noManifestExit)).toBe(true);
      if (Exit.isFailure(noManifestExit)) {
        const err = Cause.squash(noManifestExit.cause) as SpaceRunnerError;
        expect(err).toBeInstanceOf(SpaceRunnerError);
        expect(err.code).toBe("unavailable");
        expect(err.message).toContain("product.payloads.json");
      }

      // 2a. Manifest without VersionedApp:space entry -> unavailable!
      writeFileSync(
        join(installedRoot, "product.payloads.json"),
        JSON.stringify({ version: "0.7.43", payloads: [] }),
      );
      const missingEntryExit = await settleExit(
        resolveSpaceRunnerExecutable({
          config: { lane: "installed", installedRoot, sourceRoot: REPO_ROOT },
        }),
      );
      expect(Exit.isFailure(missingEntryExit)).toBe(true);
      if (Exit.isFailure(missingEntryExit)) {
        const err = Cause.squash(missingEntryExit.cause) as SpaceRunnerError;
        expect(err).toBeInstanceOf(SpaceRunnerError);
        expect(err.code).toBe("unavailable");
        expect(err.message).toContain("VersionedApp:space");
      }

      // 2b. Valid product.payloads.json declaring VersionedApp:space, but missing binary -> unavailable!
      //     Must NOT fall back to sourceRoot checkout or PATH decoy!
      writeFileSync(
        join(installedRoot, "product.payloads.json"),
        JSON.stringify({
          version: "0.7.43",
          payloads: [{ type: "VersionedApp", name: "space", entry: "Pe.Space.Runner.exe" }],
        }),
      );
      const missingExeExit = await settleExit(
        resolveSpaceRunnerExecutable({
          config: { lane: "installed", installedRoot, sourceRoot: REPO_ROOT },
        }),
      );
      expect(Exit.isFailure(missingExeExit)).toBe(true);
      if (Exit.isFailure(missingExeExit)) {
        const err = Cause.squash(missingExeExit.cause) as SpaceRunnerError;
        expect(err).toBeInstanceOf(SpaceRunnerError);
        expect(err.code).toBe("unavailable");
        expect(err.message).toContain(join(installedRoot, "bin", "space", "Pe.Space.Runner.exe"));
      }

      // 3. Present bin/space/Pe.Space.Runner.exe under verified installed root -> resolves exact path!
      const spaceBinDir = join(installedRoot, "bin", "space");
      mkdirSync(spaceBinDir, { recursive: true });
      const installedExe = join(spaceBinDir, "Pe.Space.Runner.exe");
      writeFileSync(installedExe, "placeholder-exe");
      const resolved = await settle(
        resolveSpaceRunnerExecutable({
          config: { lane: "installed", installedRoot, sourceRoot: null },
        }),
      );
      expect(resolved).toEqual({ executable: installedExe, args: [] });

      // 4. Frame encoder rejects invalid non-hex digest cleanly.
      const badFrameExit = await settleExit(
        encodeSpaceReplayFrame({ schemaVersion: 1 }, [
          { sha256: "not-a-sha", bytes: new Uint8Array([1]) },
        ]),
      );
      expect(Exit.isFailure(badFrameExit)).toBe(true);
    } finally {
      process.env.PATH = originalPath;
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("persistent --serve reuses one PID across all replay kinds, stages PSC1 scene, and exits cleanly", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "pe-space-serve-"));
    const stagingRoot = join(tempDir, "staging");
    const beam = encodeSolidBoxChunk({
      docKey: "host-doc",
      elementId: 701,
      uniqueId: "beam-serve-1",
      category: "Structural Framing",
      box: { minX: 14, minY: 6, minZ: 5.5, maxX: 16, maxY: 14, maxZ: 9.5 },
    });
    const reach: Aabb = { minX: 0, minY: 0, minZ: 0, maxX: 32, maxY: 20, maxZ: 12 };
    const snapshot = {
      schemaVersion: 1,
      observationId: "obs-serve-all-1",
      observedAt: OBSERVED_AT,
      ruleVersion: "space-replay/1",
      frame: "host-internal-ft",
      basis: {
        hostDocumentKey: "host-doc",
        fence: OPEN_FENCE,
        revision: 9,
        sources: [hostSourceObs()],
      },
      searches: [search(reach)],
      coverage: [],
      sources: [
        {
          sourceIndex: 0,
          kind: "Host",
          placement: HOST_PLACEMENT,
          documentKey: "host-doc",
          elements: [
            {
              elementId: 701,
              subjectUniqueId: "beam-serve-1",
              chunkSha256: beam.ref.sha256,
              outcome: "acquired",
              reason: "none",
              category: "Structural Framing",
            },
          ],
        },
      ],
      chunks: [beam.ref],
      levels: {
        sources: [
          {
            source: 0,
            documentKey: "host-doc",
            linkInstanceId: null,
            name: "host-doc",
            status: "loaded",
            countedLevels: 1,
            unavailableLevelIds: [],
            reason: null,
          },
        ],
        planes: [
          {
            point: [0, 0, 0],
            normal: [0, 0, 1],
            members: [
              {
                source: 0,
                elementId: 10,
                uniqueId: "lvl-1",
                name: "Level 1",
                projectElevationFt: 0,
                buildingStory: true,
                scope: null,
              },
            ],
          },
        ],
        work: { nativeMilliseconds: 0.1, startPrivateBytes: 0, endPrivateBytes: 0 },
      },
    };

    const spawnedPids: number[] = [];
    const layer = desktopSpaceRunnerLayer({
      command: { executable: RUNNER_BINARY },
      stagingRoot,
      onSpawn: (pid) => {
        spawnedPids.push(pid);
      },
    });

    try {
      const results = (await settle(
        Effect.gen(function* () {
          const runner = yield* SpaceRunner;
          const region = { kind: "box", box: [0, 0, 0, 32, 20, 12] };
          const census = yield* runner.replay({
            request: {
              schemaVersion: 1,
              snapshot,
              question: { kind: "census", census: { box: [0, 0, 0, 32, 20, 12] } },
            },
            chunks: [beam.chunk],
          });
          const slice = yield* runner.replay({
            request: {
              schemaVersion: 1,
              snapshot,
              question: {
                kind: "slice",
                slice: { region, z0: 6.5, z1: 8.5, maxPieces: 50 },
              },
            },
            chunks: [beam.chunk],
          });
          const probe = yield* runner.replay({
            request: {
              schemaVersion: 1,
              snapshot,
              question: {
                kind: "probe",
                probe: {
                  region,
                  at: [15, 10, 4],
                  maxDistanceFt: 3.5,
                  purpose: "Obstructions",
                },
              },
            },
            chunks: [beam.chunk],
          });
          const sweep = yield* runner.replay({
            request: {
              schemaVersion: 1,
              snapshot,
              question: {
                kind: "sweep",
                sweep: {
                  region,
                  polyline: [
                    [2, 10, 7.5],
                    [30, 10, 7.5],
                  ],
                  widthFt: 1,
                  heightFt: 1,
                  clearanceFt: 0.25,
                },
              },
            },
            chunks: [beam.chunk],
          });
          const scene = yield* runner.replay({
            request: {
              schemaVersion: 1,
              snapshot,
              question: {
                kind: "scene",
                scene: {
                  focus: [
                    {
                      documentKey: "host-doc",
                      placement: HOST_PLACEMENT,
                      subjectUniqueId: "beam-serve-1",
                    },
                  ],
                  contextPaddingFt: 4,
                  contextRepresentation: "overview",
                  maxTriangles: 50_000,
                  bounds: { minX: 0, minY: 0, minZ: 0, maxX: 32, maxY: 20, maxZ: 12 },
                },
              },
            },
            chunks: [beam.chunk],
          });
          return { census, slice, probe, sweep, scene };
        }).pipe(Effect.provide(layer)),
      )) as Record<string, any>;

      // Exactly ONE persistent Pe.Space.Runner --serve process served all 5 questions.
      expect(spawnedPids).toHaveLength(1);
      // And scope shutdown terminated it cleanly (zero orphans).
      expect(isProcessAlive(spawnedPids[0]!)).toBe(false);

      expect(results.census.status).toBe("answered");
      expect(results.census.census.buckets).toHaveLength(1);
      expect(results.census.census.buckets[0].elements).toBe(1);

      expect(results.slice.status).toBe("answered");
      expect(results.slice.slice.elements).toHaveLength(1);
      expect(results.slice.slice.pieces).toBeGreaterThan(0);
      expect(results.slice.slice.truncated).toBe(false);

      expect(results.probe.status).toBe("answered");
      expect(results.probe.probe.ceiling).not.toBeNull();
      expect(results.probe.probe.ceiling.distanceFt).toBeCloseTo(1.5, 2);

      expect(results.sweep.status).toBe("answered");
      expect(results.sweep.sweep.verdict).toBe("full-blocked");
      expect(results.sweep.sweep.obstructions).toHaveLength(1);
      expect(results.sweep.sweep.obstructions[0].subject.subjectUniqueId).toBe("beam-serve-1");

      expect(results.scene.status).toBe("answered");
      expect(results.scene.scene.artifact.evidence.staging).toBeTruthy();

      const staging = results.scene.scene.artifact.evidence.staging;
      const stagedPath = join(stagingRoot, staging.token, "scene.psc1");
      expect(existsSync(stagedPath)).toBe(true);
      const stagedBytes = readFileSync(stagedPath);
      expect(stagedBytes.subarray(0, 4).toString("ascii")).toBe("PSC1");
      expect(stagedBytes.byteLength).toBe(staging.scene.byteLength);
      const sha = createHash("sha256").update(stagedBytes).digest("hex");
      expect(sha).toBe(results.scene.scene.artifact.id);
      expect(sha).toBe(staging.scene.sha256);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("persistent --serve recovers once after unexpected crash and enforces bounded crash cap", async () => {
    const reach: Aabb = { minX: 0, minY: 0, minZ: 0, maxX: 10, maxY: 10, maxZ: 10 };
    const snapshot = {
      schemaVersion: 1,
      observationId: "obs-crash-recovery-1",
      observedAt: OBSERVED_AT,
      ruleVersion: "space-replay/1",
      frame: "host-internal-ft",
      basis: {
        hostDocumentKey: "host-doc",
        fence: OPEN_FENCE,
        revision: 1,
        sources: [hostSourceObs(1)],
      },
      searches: [search(reach)],
      coverage: [],
      sources: [
        {
          sourceIndex: 0,
          kind: "Host",
          placement: HOST_PLACEMENT,
          documentKey: "host-doc",
          elements: [],
        },
      ],
      chunks: [],
    };
    const censusReq = {
      request: {
        schemaVersion: 1,
        snapshot,
        question: { kind: "census", census: { box: [0, 0, 0, 10, 10, 10] } },
      },
      chunks: [],
    };

    const pids: number[] = [];
    const layer = desktopSpaceRunnerLayer({
      command: { executable: RUNNER_BINARY },
      onSpawn: (pid) => {
        pids.push(pid);
      },
    });

    const recovered = (await settle(
      Effect.gen(function* () {
        const runner = yield* SpaceRunner;
        const first = yield* runner.replay(censusReq);
        const killedPid = pids[0]!;
        process.kill(killedPid, "SIGKILL");
        yield* Effect.promise(
          () =>
            new Promise<void>((resolveWait) => {
              const check = () => {
                if (!isProcessAlive(killedPid)) resolveWait();
                else setTimeout(check, 10);
              };
              check();
            }),
        );
        const second = yield* runner.replay(censusReq);
        return { first, second };
      }).pipe(Effect.provide(layer)),
    )) as { first: Record<string, any>; second: Record<string, any> };

    expect(recovered.first.status).toBe("answered");
    expect(recovered.second.status).toBe("answered");
    expect(pids).toHaveLength(2);
    expect(pids[1]).not.toBe(pids[0]);
    expect(isProcessAlive(pids[1]!)).toBe(false);

    // Bounded restart limit: a crashing executable stops respawning after maxConsecutiveCrashes.
    const crashDir = mkdtempSync(join(tmpdir(), "pe-space-crash-bin-"));
    try {
      const crashBin = join(crashDir, "crash-runner.sh");
      writeFileSync(crashBin, "#!/bin/sh\nexit 1\n");
      chmodSync(crashBin, 0o755);
      let crashSpawns = 0;
      const cappedLayer = desktopSpaceRunnerLayer({
        command: { executable: crashBin },
        maxConsecutiveCrashes: 2,
        onSpawn: () => {
          crashSpawns++;
        },
      });
      const outcomes = await settle(
        Effect.gen(function* () {
          const runner = yield* SpaceRunner;
          const e1 = yield* Effect.exit(runner.replay(censusReq));
          const e2 = yield* Effect.exit(runner.replay(censusReq));
          const e3 = yield* Effect.exit(runner.replay(censusReq));
          return { e1, e2, e3 };
        }).pipe(Effect.provide(cappedLayer)),
      );
      expect(crashSpawns).toBe(2);
      expect(Exit.isFailure(outcomes.e3)).toBe(true);
      if (Exit.isFailure(outcomes.e3)) {
        const err = Cause.squash(outcomes.e3.cause) as SpaceRunnerError;
        expect(err).toBeInstanceOf(SpaceRunnerError);
        expect(err.message).toContain("bounded restart limit");
      }
    } finally {
      rmSync(crashDir, { recursive: true, force: true });
    }
  });

  test("installed product root copy runs real Pe.Space.Runner via product.payloads.json with zero checkout", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "pe-space-installed-copy-"));
    const installedRoot = join(tempDir, "product");
    const spaceBinDir = join(installedRoot, "bin", "space");
    try {
      mkdirSync(spaceBinDir, { recursive: true });
      cpSync(dirname(RUNNER_BINARY), spaceBinDir, { recursive: true });

      const entryName = process.platform === "win32" ? "Pe.Space.Runner.exe" : "Pe.Space.Runner";
      const realManifest = JSON.parse(
        readFileSync(join(REPO_ROOT, "product.payloads.json"), "utf8"),
      ) as {
        version: string;
        payloads: Array<{ type: string; name: string; entry?: string }>;
      };
      const installedManifest = {
        version: realManifest.version,
        payloads: realManifest.payloads.map((p) =>
          p.type === "VersionedApp" && p.name === "space" ? { ...p, entry: entryName } : p,
        ),
      };
      writeFileSync(
        join(installedRoot, "product.payloads.json"),
        JSON.stringify(installedManifest),
      );

      const layer = desktopSpaceRunnerLayer({
        config: { lane: "installed", installedRoot, sourceRoot: null },
      });
      const reach: Aabb = { minX: 0, minY: 0, minZ: 0, maxX: 10, maxY: 10, maxZ: 10 };
      const response = (await settle(
        Effect.gen(function* () {
          const runner = yield* SpaceRunner;
          return yield* runner.replay({
            request: {
              schemaVersion: 1,
              snapshot: {
                schemaVersion: 1,
                observationId: "obs-installed-copy-1",
                observedAt: OBSERVED_AT,
                ruleVersion: "space-replay/1",
                frame: "host-internal-ft",
                basis: {
                  hostDocumentKey: "host-doc",
                  fence: OPEN_FENCE,
                  revision: 1,
                  sources: [hostSourceObs(1)],
                },
                searches: [search(reach)],
                coverage: [],
                sources: [
                  {
                    sourceIndex: 0,
                    kind: "Host",
                    placement: HOST_PLACEMENT,
                    documentKey: "host-doc",
                    elements: [],
                  },
                ],
                chunks: [],
              },
              question: { kind: "census", census: { box: [0, 0, 0, 10, 10, 10] } },
            },
            chunks: [],
          });
        }).pipe(Effect.provide(layer)),
      )) as Record<string, any>;

      expect(response.status).toBe("answered");
      expect(response.census.buckets).toEqual([]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("a malformed count or deferral is a typed invalid-snapshot for its own --serve frame; the runner reads on", async () => {
    // The integrity hold's probe: a mesh search over [0,20]³ deferring a duct at [4,6]³, under a 1 ft
    // sweep from (3,5,5) to (7,5,5). `count: 1.5` or `2147483648` once ended the runner with exit 4
    // and lost the next frame; 2147483647 + 7 composed ended it with exit 1 (an overflow).
    const duct = { minX: 4, minY: 4, minZ: 4, maxX: 6, maxY: 6, maxZ: 6 };
    const capture = (observationId: string, deferred: number | string | null, paired = true) => ({
      schemaVersion: 1,
      observationId,
      observedAt: OBSERVED_AT,
      ruleVersion: "space-replay/1",
      frame: "host-internal-ft",
      basis: {
        hostDocumentKey: "host-doc",
        fence: OPEN_FENCE,
        revision: 9,
        sources: [hostSourceObs()],
      },
      searches: [
        {
          ...search({ minX: 0, minY: 0, minZ: 0, maxX: 20, maxY: 20, maxZ: 20 }),
          omissions:
            deferred !== null && paired
              ? [{ placement: HOST_PLACEMENT, reason: "deferred", box: duct }]
              : [],
        },
      ],
      coverage:
        deferred === null
          ? []
          : [{ placement: HOST_PLACEMENT, reason: "deferred", count: deferred, box: duct }],
      sources: [
        {
          sourceIndex: 0,
          kind: "Host",
          placement: HOST_PLACEMENT,
          documentKey: "host-doc",
          elements: [],
        },
      ],
      chunks: [],
    });
    const ask = (snapshot: unknown, ...additionalSnapshots: unknown[]) => ({
      schemaVersion: 1,
      snapshot,
      question: {
        kind: "clearance",
        clearance: {
          polyline: [
            [3, 5, 5],
            [7, 5, 5],
          ],
          widthFt: 1,
          heightFt: 1,
          clearanceFt: 0,
        },
      },
      ...(additionalSnapshots.length ? { additionalSnapshots } : {}),
    });
    const frames: ReadonlyArray<readonly [string, unknown, (r: Record<string, any>) => void]> = [
      [
        "clean",
        ask(capture("obs-clean", null)),
        (r) => expect(r.clearance?.verdict).toBe("full-clear"),
      ],
      ["deferred", ask(capture("obs-deferred", 1)), (r) => expect(r.gap?.kind).toBe("omitted")],
      ...([1.5, "1", 2_147_483_648, 0] as const).map(
        (count) =>
          [`count ${JSON.stringify(count)}`, ask(capture("obs-deferred", count)), invalid] as const,
      ),
      [
        "2147483647 + 7 composed",
        ask(capture("obs-west", 2_147_483_647), capture("obs-east", 7)),
        invalid,
      ],
      [
        "an unpaired deferral beside a disjoint clean capture",
        ask(capture("obs-deferred", 1, false), {
          ...capture("obs-clean-east", null),
          searches: [search({ minX: 10, minY: 0, minZ: 0, maxX: 20, maxY: 20, maxZ: 20 })],
        }),
        invalid,
      ],
      [
        "clean again",
        ask(capture("obs-clean", null)),
        (r) => expect(r.clearance?.verdict).toBe("full-clear"),
      ],
    ];
    function invalid(r: Record<string, any>) {
      expect(r.status).toBe("gap");
      expect(r.gap?.kind).toBe("invalid-snapshot");
      expect(r.clearance).toBeUndefined();
    }

    const stdin = Buffer.concat(
      await settle(Effect.forEach(frames, ([, request]) => encodeSpaceReplayFrame(request, []))),
    );
    const { code, stdout, stderr } = await new Promise<{
      code: number | null;
      stdout: Buffer;
      stderr: string;
    }>((resolveResult, reject) => {
      const child = spawn(RUNNER_BINARY, ["--serve"], { stdio: ["pipe", "pipe", "pipe"] });
      const out: Buffer[] = [];
      let err = "";
      child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (err += chunk));
      child.once("error", reject);
      child.once("close", (exit) =>
        resolveResult({ code: exit, stdout: Buffer.concat(out), stderr: err }),
      );
      child.stdin.end(stdin);
    });
    expect(code, stderr).toBe(0);
    const responses: Array<Record<string, any>> = [];
    for (let at = 0; at < stdout.byteLength; ) {
      expect(stdout.subarray(at, at + 4).toString("latin1")).toBe("PESR");
      const length = stdout.readUInt32LE(at + 8);
      responses.push(JSON.parse(stdout.subarray(at + 12, at + 12 + length).toString("utf8")));
      expect(stdout.readUInt32LE(at + 12 + length)).toBe(0);
      at += 16 + length;
    }
    expect(responses).toHaveLength(frames.length);
    frames.forEach(([name, , check], i) => {
      try {
        check(responses[i]!);
      } catch (error) {
        throw new Error(`${name}: ${JSON.stringify(responses[i]?.gap ?? responses[i]?.status)}`, {
          cause: error,
        });
      }
    });
  });

  test("Pe.Space.Runner --serve exits 0 on clean EOF and nonzero with stderr on malformed/truncated frames", async () => {
    const runRawServe = (stdinPayload: Uint8Array) =>
      new Promise<{ code: number | null; stderr: string }>((resolveResult, reject) => {
        const child = spawn(RUNNER_BINARY, ["--serve"], { stdio: ["pipe", "pipe", "pipe"] });
        let stderr = "";
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          stderr += chunk;
        });
        child.once("error", reject);
        child.once("close", (code) => resolveResult({ code, stderr }));
        if (stdinPayload.byteLength > 0) child.stdin.write(stdinPayload);
        child.stdin.end();
      });

    // Clean EOF between frames (0 bytes) -> exit 0.
    const cleanEof = await runRawServe(new Uint8Array(0));
    expect(cleanEof.code).toBe(0);

    // Bad magic -> exit 2 + stderr diagnostic.
    const badMagic = await runRawServe(
      Buffer.from("BAD!\x01\x00\x00\x00\x00\x00\x00\x00", "latin1"),
    );
    expect(badMagic.code).toBe(2);
    expect(badMagic.stderr).toContain("magic");

    // Truncated header (6 bytes) -> exit 2 + stderr diagnostic.
    const truncHeader = await runRawServe(Buffer.from("PESR\x01\x00", "latin1"));
    expect(truncHeader.code).toBe(2);
    expect(truncHeader.stderr).toContain("Truncated");

    // Truncated JSON payload -> exit 2 + stderr diagnostic.
    const truncBody = Buffer.alloc(17);
    truncBody.write("PESR", 0, "ascii");
    truncBody.writeUInt32LE(1, 4);
    truncBody.writeUInt32LE(100, 8);
    truncBody.write("short", 12, "ascii");
    const truncBodyResult = await runRawServe(truncBody);
    expect(truncBodyResult.code).toBe(2);
    expect(truncBodyResult.stderr).toContain("Truncated");
  });
});
