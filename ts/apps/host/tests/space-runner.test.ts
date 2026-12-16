import { SpaceRunner, SpaceRunnerError, type SpaceRunnerChunk } from "@pe/host-core";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Cause, Effect, Exit, Fiber } from "effect";
import { describe, expect, test } from "vite-plus/test";
import {
  desktopSpaceRunnerLayer,
  encodeSpaceReplayFrame,
  resolveSpaceRunnerExecutable,
  type DesktopSpaceRunnerOptions,
  type SpaceRunnerCommand,
} from "../src/local/index.ts";
import { settle, settleExit } from "./effect-test.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const RUNNER_BINARY = join(
  REPO_ROOT,
  "dotnet",
  "Pe.Space.Runner",
  "bin",
  "Release",
  "net8.0",
  process.platform === "win32" ? "Pe.Space.Runner.exe" : "Pe.Space.Runner",
);

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
// 90-degree rotation around Z (+X -> +Y, +Y -> -X, +Z -> +Z) translated to (24, 14, 0), det = +1.
const ROTATED_LINK = [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 24, 14, 0, 1];
// Mirror across X (-X, +Y, +Z) translated to (16, 0, 0), det = -1 (reflected placement).
const REFLECTED_LINK = [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 16, 0, 0, 1];

const HOST_PLACEMENT = { hostDocumentKey: "host-doc", linkUniqueId: null };
const OPEN_FENCE = { incarnationId: "inc-1", openId: "open-1", epoch: 0 };
const OBSERVED_AT = "2026-12-16T10:30:00Z";

interface Aabb {
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
}

function boxCorners(b: Aabb): number[] {
  return [
    b.minX,
    b.minY,
    b.minZ,
    b.minX,
    b.minY,
    b.maxZ,
    b.minX,
    b.maxY,
    b.minZ,
    b.minX,
    b.maxY,
    b.maxZ,
    b.maxX,
    b.minY,
    b.minZ,
    b.maxX,
    b.minY,
    b.maxZ,
    b.maxX,
    b.maxY,
    b.minZ,
    b.maxX,
    b.maxY,
    b.maxZ,
  ];
}

function boxTriangles(b: Aabb): Array<readonly [number, number, number]> {
  const c: Array<readonly [number, number, number]> = [
    [b.minX, b.minY, b.minZ],
    [b.maxX, b.minY, b.minZ],
    [b.maxX, b.maxY, b.minZ],
    [b.minX, b.maxY, b.minZ],
    [b.minX, b.minY, b.maxZ],
    [b.maxX, b.minY, b.maxZ],
    [b.maxX, b.maxY, b.maxZ],
    [b.minX, b.maxY, b.maxZ],
  ];
  const verts: Array<readonly [number, number, number]> = [];
  const quad = (i0: number, i1: number, i2: number, i3: number) => {
    verts.push(c[i0]!, c[i1]!, c[i2]!, c[i0]!, c[i2]!, c[i3]!);
  };
  quad(0, 1, 5, 4);
  quad(1, 2, 6, 5);
  quad(2, 3, 7, 6);
  quad(3, 0, 4, 7);
  quad(0, 3, 2, 1);
  quad(4, 5, 6, 7);
  return verts;
}

/** Deterministic PESG v1 binary encoder matching `Pe.Space.SpaceGeometryChunkCodec`. */
function encodeSolidBoxChunk(opts: {
  readonly docKey: string;
  readonly elementId: number;
  readonly uniqueId: string;
  readonly category: string;
  readonly box: Aabb;
}) {
  const verts = boxTriangles(opts.box);
  const triCount = verts.length / 3;
  const uidBytes = Buffer.from(opts.uniqueId, "utf8");
  const catBytes = Buffer.from(opts.category, "utf8");

  const rowSize =
    8 + // elementId
    4 +
    uidBytes.byteLength +
    4 +
    catBytes.byteLength +
    1 + // PrimKind.Solid = 0
    1 + // HeightRole.None = 0
    48 + // 6 * float64 box
    4 + // row.Triangles
    4 + // nullable layer = -1
    1; // hasExtrusion = 0
  const totalBytes = 16 + rowSize + triCount * 72;
  const buf = Buffer.alloc(totalBytes);
  let off = 0;

  buf.write("PESG", off, 4, "ascii");
  off += 4;
  buf.writeUInt16LE(1, off);
  off += 2;
  buf.writeUInt8(0, off); // Float64
  off += 1;
  buf.writeUInt8(0, off); // reserved
  off += 1;
  buf.writeInt32LE(1, off); // rowCount
  off += 4;
  buf.writeInt32LE(triCount, off);
  off += 4;

  buf.writeBigInt64LE(BigInt(opts.elementId), off);
  off += 8;
  buf.writeInt32LE(uidBytes.byteLength, off);
  off += 4;
  uidBytes.copy(buf, off);
  off += uidBytes.byteLength;
  buf.writeInt32LE(catBytes.byteLength, off);
  off += 4;
  catBytes.copy(buf, off);
  off += catBytes.byteLength;
  buf.writeUInt8(0, off); // PrimKind.Solid
  off += 1;
  buf.writeUInt8(0, off); // HeightRole.None
  off += 1;
  for (const v of [
    opts.box.minX,
    opts.box.minY,
    opts.box.minZ,
    opts.box.maxX,
    opts.box.maxY,
    opts.box.maxZ,
  ]) {
    buf.writeDoubleLE(v, off);
    off += 8;
  }
  buf.writeInt32LE(triCount, off);
  off += 4;
  buf.writeInt32LE(-1, off); // layer = null
  off += 4;
  buf.writeUInt8(0, off); // hasExtrusion = 0
  off += 1;

  for (const [x, y, z] of verts) {
    buf.writeDoubleLE(x, off);
    off += 8;
    buf.writeDoubleLE(y, off);
    off += 8;
    buf.writeDoubleLE(z, off);
    off += 8;
  }

  const sha256 = createHash("sha256").update(buf).digest("hex");
  return {
    chunk: {
      sha256,
      bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
    } satisfies SpaceRunnerChunk,
    ref: {
      sha256,
      byteLength: buf.byteLength,
      key: {
        sourceDocumentKey: opts.docKey,
        uniqueId: opts.uniqueId,
        versionGuid: `ver-${opts.uniqueId}`,
        representation: "native-mesh",
      },
      category: opts.category,
      precision: "float64",
      rowCount: 1,
      triangleCount: triCount,
      hasCurves: false,
      formatVersion: 1,
    },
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
      region: {
        hostDocumentKey: "host-doc",
        fence: OPEN_FENCE,
        revision: 9,
        reach,
        rules: {
          sources: ["Host", "RevitLink"],
          categories: [],
          kinds: ["Solid", "Mesh"],
          layers: [],
          exclusions: [],
          scope: reach,
          reach: [boxCorners(reach)],
          representation: "native-mesh",
          acquisitionRequested: true,
        },
        omissions: [],
        sources,
      },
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
      region: {
        hostDocumentKey: "host-doc",
        fence: OPEN_FENCE,
        revision: 9,
        reach,
        rules: {
          sources: ["Host"],
          categories: [],
          kinds: ["Solid", "Mesh"],
          layers: [],
          exclusions: [],
          scope: reach,
          reach: [boxCorners(reach)],
          representation: "native-mesh",
          acquisitionRequested: true,
        },
        omissions: [],
        sources: [hostSourceObs()],
      },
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
      region: {
        hostDocumentKey: "host-doc",
        fence: OPEN_FENCE,
        revision: 9,
        reach,
        rules: {
          sources: ["Host"],
          categories: [],
          kinds: ["Solid", "Mesh"],
          layers: [],
          exclusions: [],
          scope: reach,
          reach: [boxCorners(reach)],
          representation: "native-mesh",
          acquisitionRequested: true,
        },
        omissions: [],
        sources: [hostSourceObs()],
      },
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
      region: {
        hostDocumentKey: "host-doc",
        fence: OPEN_FENCE,
        revision: 9,
        reach,
        rules: {
          sources: ["Host"],
          categories: [],
          kinds: ["Solid", "Mesh"],
          layers: [],
          exclusions: [],
          scope: reach,
          reach: [boxCorners(reach)],
          representation: "native-mesh",
          acquisitionRequested: true,
        },
        omissions: [],
        sources: [hostSourceObs()],
      },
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
      region: {
        hostDocumentKey: "host-doc",
        fence: OPEN_FENCE,
        revision: 9,
        reach,
        rules: {
          sources: ["Host"],
          categories: [],
          kinds: ["Solid", "Mesh"],
          layers: [],
          exclusions: [],
          scope: reach,
          reach: [boxCorners(reach)],
          representation: "native-mesh",
          acquisitionRequested: true,
        },
        omissions: [],
        sources: [hostSourceObs()],
      },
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

      // 2. Valid product.payloads.json at installed root, but missing bin/space/Pe.Space.Runner.exe -> unavailable!
      //    Must NOT fall back to sourceRoot checkout or PATH decoy!
      writeFileSync(
        join(installedRoot, "product.payloads.json"),
        JSON.stringify({ version: "0.7.43" }),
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
});
