import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { expect, vi } from "vite-plus/test";
import { historyListSchema, historyPointSchema } from "@pe/host-contracts/agent";
import { openCacheDbSync } from "@pe/host-internal/sqlite";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { hostInputs, recordingInputSelection } from "../src/host-program.ts";
import { nativeCatalogIdentity } from "../src/native-recording.ts";
import { admitBuild } from "../src/receipt-export.ts";
import { effectTest } from "./effect-test.ts";
import { fixture, path } from "./host-read-graph.test-support.ts";

const sandbox = vi.hoisted(() => ({ root: "" }));

vi.mock("@pe/runtime/analytics", async (original) => ({
  ...(await original<typeof import("@pe/runtime/analytics")>()),
  readOrCreateInstallId: () => "7f183ae6-a157-4eb4-838a-931b950a0bdf",
}));

vi.mock("../src/host-ownership.ts", async (original) => {
  const { stateTree } = await import("@pe/host-contracts/service-identity");
  const actual = await original<typeof import("../src/host-ownership.ts")>();
  return {
    ...actual,
    hostState: () => stateTree(sandbox.root),
    hostOwnership: {
      ...actual.hostOwnership,
      get rootPath() {
        return sandbox.root;
      },
      get lane() {
        return "dev" as const;
      },
    },
  };
});

const metadata = { version: "dev", build: "b".repeat(12), commit: "b".repeat(40) };
const makeStamp = () => admitBuild("host", metadata, randomUUID(), randomUUID());

const historyDirFor = (root: string, serviceName: string) => {
  const build = JSON.stringify(metadata);
  return join(
    root,
    "state",
    "recordings",
    createHash("sha256").update(build).digest("hex"),
    nativeCatalogIdentity(),
    serviceName,
    "history",
  );
};

const countFilesRecursive = (dir: string): number => {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    total += entry.isDirectory() ? countFilesRecursive(full) : 1;
  }
  return total;
};

const countTakings = (dbPath: string): number => {
  if (!existsSync(dbPath)) return 0;
  const opened = openCacheDbSync(dbPath);
  try {
    const row = opened.raw
      .prepare("SELECT COUNT(*) AS count FROM reading WHERE kind = 'recording-taking'")
      .get() as { count: number } | undefined;
    return Number(row?.count ?? 0);
  } finally {
    opened.close();
  }
};

effectTest(
  "default config runs a full live read session with zero new takings and zero new History CAS blobs",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), "pe-history-dormant-"))),
        (root) => Effect.promise(() => rm(root, { recursive: true, force: true })),
      );
      sandbox.root = dir;
      const { hostOwnership } = yield* Effect.promise(() => import("../src/host-ownership.ts"));
      const historyDir = historyDirFor(dir, hostOwnership.serviceName);

      const selection = yield* recordingInputSelection([]);
      expect(selection).toEqual({ kind: "live", capture: "off" });

      const inputs = yield* hostInputs(makeStamp(), selection);
      expect(inputs.source).toEqual({ kind: "live", capturing: false });

      const f = yield* Effect.acquireRelease(
        Effect.promise(() => fixture(false, { inputs })),
        (handle) => Effect.promise(() => handle.close()),
      );
      const first = yield* Effect.promise(() => f.send(1, []));
      expect(first.value?.data).toBeDefined();

      const listed = historyListSchema.parse(
        yield* Effect.promise(() => f.history(`?document=${encodeURIComponent(path)}`)),
      );
      expect(listed).toEqual({
        points: [],
        unavailable: [],
        problem: null,
        capturing: false,
      });

      // No cache.db, no recording rows, no CAS blobs created under historyDir.
      expect(existsSync(join(historyDir, "cache.db"))).toBe(false);
      expect(countTakings(join(historyDir, "cache.db"))).toBe(0);
      expect(countFilesRecursive(join(historyDir, "blobs"))).toBe(0);
      expect(countFilesRecursive(historyDir)).toBe(0);
    }),
);

effectTest(
  "pre-populated History store stays readable (list, publication, ?at=) with default capture off",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), "pe-history-dormant-read-"))),
        (root) => Effect.promise(() => rm(root, { recursive: true, force: true })),
      );
      sandbox.root = dir;
      const { hostOwnership } = yield* Effect.promise(() => import("../src/host-ownership.ts"));
      const historyDir = historyDirFor(dir, hostOwnership.serviceName);
      const stamp = makeStamp();

      let capturedPointId = "";

      // 1. Seed a real History store on disk with explicit --capture-recording opt-in.
      const optInSelection = yield* recordingInputSelection(["--capture-recording"]);
      expect(optInSelection).toEqual({ kind: "live", capture: "automatic" });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const optInInputs = yield* hostInputs(stamp, optInSelection);
          expect(optInInputs.source).toEqual({ kind: "live", capturing: true });
          const seeded = yield* Effect.acquireRelease(
            Effect.promise(() => fixture(false, { inputs: optInInputs })),
            (handle) => Effect.promise(() => handle.close()),
          );
          yield* Effect.promise(() => seeded.send(1, []));
          const point = historyPointSchema.parse(
            yield* Effect.promise(() => seeded.history("", { kind: "captured", document: path })),
          );
          capturedPointId = point.id;
        }),
      );

      const takingsAfterSeed = countTakings(join(historyDir, "cache.db"));
      const blobsAfterSeed = countFilesRecursive(join(historyDir, "blobs"));
      expect(takingsAfterSeed).toBeGreaterThan(0);
      expect(blobsAfterSeed).toBeGreaterThan(0);

      // 2. Reopen with default config (capture off) and verify existing History stays readable
      //    while a new live read session writes zero new takings and zero new CAS blobs.
      const defaultSelection = yield* recordingInputSelection([]);
      expect(defaultSelection).toEqual({ kind: "live", capture: "off" });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const dormantInputs = yield* hostInputs(stamp, defaultSelection);
          expect(dormantInputs.source).toEqual({ kind: "live", capturing: false });
          expect(
            dormantInputs.lane.kind === "live" && dormantInputs.lane.captureStore,
          ).toBeUndefined();

          const f = yield* Effect.acquireRelease(
            Effect.promise(() => fixture(false, { inputs: dormantInputs })),
            (handle) => Effect.promise(() => handle.close()),
          );
          // Live read succeeds without recording any new takings or blobs.
          const liveRead = yield* Effect.promise(() => f.send(1, []));
          expect(liveRead.value?.data).toBeDefined();

          // List returns existing point with capturing: false.
          const listed = historyListSchema.parse(
            yield* Effect.promise(() => f.history(`?document=${encodeURIComponent(path)}`)),
          );
          expect(listed.capturing).toBe(false);
          expect(listed.points.map((p) => p.id)).toContain(capturedPointId);
          expect(listed.unavailable).toEqual([]);

          // ?at= metadata & work read succeeds.
          const atSnapshot = (yield* Effect.promise(() =>
            f.history(`?at=${encodeURIComponent(capturedPointId)}`),
          )) as { point: unknown; work: unknown[] };
          expect(historyPointSchema.parse(atSnapshot.point).id).toBe(capturedPointId);
          expect(Array.isArray(atSnapshot.work)).toBe(true);

          // Historical publication read (?at= via x-pe-history-point) succeeds.
          const replayed = yield* Effect.promise(() =>
            f.send(1, [], undefined, "history-replay", false, capturedPointId),
          );
          expect(replayed.value?.data).toBeDefined();

          // Explicit capture POST is refused when capture is off.
          const captureResponse = yield* Effect.promise(() =>
            f.request(
              new Request("http://host/pe/history", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ kind: "captured", document: path }),
              }),
            ),
          );
          expect(captureResponse.status).toBe(409);
        }),
      );

      // Zero new takings and zero new CAS blobs written during the dormant session.
      expect(countTakings(join(historyDir, "cache.db"))).toBe(takingsAfterSeed);
      expect(countFilesRecursive(join(historyDir, "blobs"))).toBe(blobsAfterSeed);
    }),
);
