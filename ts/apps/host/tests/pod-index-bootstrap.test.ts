/**
 * Real-filesystem, real-SQLite (`pe.db` + `HomesService`) tests for Wave 2 C1:
 * - Single walker + per-home SWR cache + hung-drive last-good survival + per-(home, pod) KV flag
 * - Direct `HomesService.apply` shipped-Pod bootstrap (< 2 s, `home_write.seq` undo, user-edit &
 *   deletion detection, upstream file deletion, vendored settings & captures)
 * - Direct `HomesService.apply` `op:pod.promote` (move semantics + exact response shape)
 * - Zero `pod-transfer.ts` callers outside `pod.export` / `pod.import`
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { FetchHttpClient } from "effect/http";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import {
  AuthorityDb,
  ContentStore,
  HomesService,
  RequestIdentity,
  RunRegistry,
  type RequestIdentityValue,
} from "@pe/host-core";
import { homesServiceLayer } from "@pe/host-core/homes";
import type { ActionExecution } from "@pe/host-internal/action-execution";
import { closeAllSharedPeDbs, peDbSchema, sharedPeDb } from "@pe/host-internal/sqlite";
import type { CommandContext, CommandFleet } from "@pe/host-internal/product";
import { mkdtemp, stateFixture, stateMachine } from "../../../tests/isolated-home/storage.ts";
import { PictureCaptures } from "../src/captures-route.ts";
import { gatewayExecutor } from "../src/gateway-actions.ts";
import { homeWriteLog, undoHome, type HomesServices } from "../src/home-apply.ts";
import { importShippedPods } from "../src/installed-pods.ts";
import { desktopAuthorityDbLayer } from "../src/local/authority-db.ts";
import { desktopBlobStoreLayer } from "../src/local/blob-store.ts";
import { desktopContentStoreLayer } from "../src/local/content-store.ts";
import {
  createPodIndex,
  listPackages,
  PackageDiscoveryExceeded,
  stopPackageDiscovery,
} from "../src/pod-index.ts";
import { pictureCaptures, settle } from "./effect-test.ts";
import { ledgerFixture } from "./storage.ts";

const repoRoot = resolve(import.meta.dirname, "../../../..");
const cleanup: string[] = [];
const scopes: Scope.Closeable[] = [];

afterEach(async () => {
  stopPackageDiscovery();
  for (const scope of scopes.splice(0)) await settle(Scope.close(scope, Exit.void));
  closeAllSharedPeDbs();
  for (const dir of cleanup.splice(0))
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const humanIdentity: RequestIdentityValue = {
  requestId: "pod-index-bootstrap-test",
  caller: { kind: "human", via: "local" },
  readOnly: false,
};

async function makeHomesEnv(root: string, homeRoot: string) {
  const stateDir = join(root, "state");
  const machine = stateMachine(stateDir);
  const dbLayer = desktopAuthorityDbLayer(join(stateDir, "pe.db"));
  const blobsLayer = desktopBlobStoreLayer(join(stateDir, "blobs"));
  const contentLayer = desktopContentStoreLayer({
    resolveHomes: async () => [{ tier: "user", root: homeRoot, writable: true }],
    stateRoot: () => stateTree(dirname(machine.state)),
  });
  const runsLayer = Layer.succeed(
    RunRegistry,
    RunRegistry.of({
      open: () => Effect.void,
      apply: () => Effect.void,
      assertRunAdmission: () => Effect.void,
    }),
  );
  const baseLayer = Layer.mergeAll(dbLayer, blobsLayer, contentLayer, runsLayer);
  const fullLayer = Layer.mergeAll(baseLayer, homesServiceLayer.pipe(Layer.provide(baseLayer)));
  const scope = Scope.makeUnsafe();
  scopes.push(scope);
  const built = await settle(Layer.buildWithScope(fullLayer, scope));
  const services: Context.Context<HomesServices> = Context.make(
    HomesService,
    Context.get(built, HomesService),
  ).pipe(
    Context.add(ContentStore, Context.get(built, ContentStore)),
    Context.add(AuthorityDb, Context.get(built, AuthorityDb)),
    Context.add(RunRegistry, Context.get(built, RunRegistry)),
  );
  return { stateDir, machine, services };
}

describe("pod-index and HomesService bootstrap/promote", () => {
  test("fresh bootstrap of shipped example completes in < 2s with real home_write.seq undo history and admits all repo examples", async () => {
    const root = await mkdtemp(join(tmpdir(), "pe-pod-boot-"));
    cleanup.push(root);
    const home = join(root, "home");
    const podsRoot = join(home, "Pods");
    const stagedShipped = join(root, "staged-pods");
    await mkdir(home, { recursive: true });
    await cp(
      join(repoRoot, "examples", "pods", "snowdon-ducts"),
      join(stagedShipped, "snowdon-ducts"),
      {
        recursive: true,
      },
    );
    const { stateDir, machine, services } = await makeHomesEnv(root, home);
    const ledger = ledgerFixture(join(stateDir, "shipped-pods.json"));
    const captures = pictureCaptures(join(stateDir, "captures"));

    // 1. Staged installed-mode shipped Pod (`snowdon-ducts` + `default`) bootstraps well under < 2s even under parallel suite I/O.
    const started = performance.now();
    const shippedReport = await importShippedPods({
      shippedRoot: stagedShipped,
      podsRoot,
      machine,
      ledger,
      captures,
      homesServices: services,
    });
    const elapsedMs = performance.now() - started;

    expect(elapsedMs).toBeLessThan(2_000);
    expect(shippedReport.outcomes).toHaveLength(1);
    expect(shippedReport.outcomes[0]!.outcome).toBe("imported");

    // 2. Full dev-mode `examples/pods/` bootstrap admits all remaining repo examples while keeping `snowdon-ducts` idempotent.
    const allReport = await importShippedPods({
      shippedRoot: join(repoRoot, "examples", "pods"),
      podsRoot,
      machine,
      ledger,
      captures,
      homesServices: services,
    });
    expect(allReport.outcomes.length).toBeGreaterThanOrEqual(5);
    expect(allReport.outcomes.some((o) => o.outcome === "refused")).toBe(false);

    // Every example Pod + default Pod is discoverable by the ONE walker with its contributions intact.
    const listing = await listPackages({ podsRoots: podsRoot });
    expect(listing.unreadable).toEqual([]);
    const ids = listing.packages.map((p) => p.id).sort();
    expect(ids).toContain("default");
    expect(ids).toContain("snowdon-ducts");
    const ducts = listing.packages.find((p) => p.id === "snowdon-ducts")!;
    expect(ducts.contributions.some((c) => c.key === "page:@snowdon-ducts/pages/tour")).toBe(true);
    expect(ducts.contributions.some((c) => c.key === "skill:@snowdon-ducts/skills/duct-loss")).toBe(
      true,
    );
    expect(ducts.contributions.some((c) => c.key.startsWith("script:@snowdon-ducts/"))).toBe(true);

    // Real home_write.seq undo history was stamped for every bootstrapped file.
    const writes = await homeWriteLog(services);
    expect(writes.length).toBeGreaterThan(20);
    const readmeWrite = writes.find((w) => w.at.relPath === "Pods/snowdon-ducts/README.md")!;
    expect(readmeWrite).toBeDefined();
    expect(readmeWrite.priorSha256).toBeNull();
    expect(readmeWrite.sha256).toMatch(/^[a-f0-9]{64}$/);

    // Undoing a bootstrap write removes that file via real HomesService.undo.
    const undone = await undoHome(services, readmeWrite.seq, humanIdentity);
    expect(undone.ok).toBe(true);
    expect(existsSync(join(podsRoot, "snowdon-ducts", "README.md"))).toBe(false);
  });

  test("bootstrap preserves user-edit/deletion detection, vendored settings/captures, and applies upstream file deletions cleanly", async () => {
    const root = await mkdtemp(join(tmpdir(), "pe-pod-upd-"));
    cleanup.push(root);
    const home = join(root, "home");
    const podsRoot = join(home, "Pods");
    const shippedV1 = join(root, "shipped-v1");
    const shippedV2 = join(root, "shipped-v2");
    await mkdir(join(shippedV1, "lib", "settings"), { recursive: true });
    await mkdir(join(shippedV1, "demo", "settings"), { recursive: true });
    await mkdir(join(shippedV1, "demo", "captures"), { recursive: true });

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const pngSha = createHash("sha256").update(pngBytes).digest("hex");

    await writeFile(
      join(shippedV1, "lib", "pod.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: "lib",
        name: "Lib",
        version: "1.0.0",
        entrypoints: [],
      }),
    );
    await writeFile(
      join(shippedV1, "lib", "settings", "shared.json"),
      JSON.stringify({ sharedValue: 42 }),
    );
    await writeFile(
      join(shippedV1, "demo", "pod.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: "demo",
        name: "Demo",
        version: "1.0.0",
        entrypoints: [],
      }),
    );
    await writeFile(
      join(shippedV1, "demo", "settings", "main.json"),
      JSON.stringify({ $include: "@lib/shared" }),
    );
    await writeFile(
      join(shippedV1, "demo", "settings", "obsolete.json"),
      JSON.stringify({ old: true }),
    );
    await writeFile(join(shippedV1, "demo", "README.md"), "v1 readme\n");
    await writeFile(join(shippedV1, "demo", "captures", `${pngSha}.png`), pngBytes);

    const { stateDir, machine, services } = await makeHomesEnv(root, home);
    const captures = pictureCaptures(join(stateDir, "captures"));
    const ledger = ledgerFixture(join(stateDir, "shipped-pods.json"));

    const first = await importShippedPods({
      shippedRoot: shippedV1,
      podsRoot,
      machine,
      ledger,
      captures,
      homesServices: services,
    });
    expect(first.outcomes.find((o) => o.archive === "demo")?.outcome).toBe("imported");
    const demoF1 = first.outcomes.find((o) => o.archive === "demo")!.sha256;
    const readInstalledFp = async (id: string) => {
      const parsed = JSON.parse(await readFile(join(stateDir, "shipped-pods.json"), "utf8")) as {
        installed?: Record<string, { fingerprint: string }>;
      };
      return parsed.installed?.[id]?.fingerprint;
    };
    expect(await readInstalledFp("demo")).toBe(demoF1);
    // Vendored settings + captures adoption preserved:
    expect(existsSync(join(podsRoot, "demo", "settings", "_vendor", "lib", "shared.json"))).toBe(
      true,
    );
    const rewritten = JSON.parse(
      await readFile(join(podsRoot, "demo", "settings", "main.json"), "utf8"),
    );
    expect(rewritten.$include).toBe("@local/_vendor/lib/shared.json");
    expect(await captures.blob(pngSha)).not.toBeNull();

    // Falsifier 2: user deletion (both full delete and deleting all files leaving empty dir) stays offered-before and writes nothing:
    await rm(join(podsRoot, "lib"), { recursive: true, force: true });
    await mkdir(join(podsRoot, "lib"), { recursive: true });
    const writesBeforeDeleteBoot = (await homeWriteLog(services)).length;
    const afterDelete = await importShippedPods({
      shippedRoot: shippedV1,
      podsRoot,
      machine,
      ledger,
      captures,
      homesServices: services,
    });
    expect(afterDelete.outcomes.find((o) => o.archive === "lib")?.outcome).toBe("offered-before");
    expect(existsSync(join(podsRoot, "lib", "pod.json"))).toBe(false);
    expect((await homeWriteLog(services)).length).toBe(writesBeforeDeleteBoot);

    // Prepare upstream v2 where `settings/obsolete.json` is DELETED and `README.md` is updated.
    await cp(shippedV1, shippedV2, { recursive: true });
    await rm(join(shippedV2, "demo", "settings", "obsolete.json"));
    await writeFile(join(shippedV2, "demo", "README.md"), "v2 readme\n");
    await writeFile(
      join(shippedV2, "demo", "settings", "added.json"),
      JSON.stringify({ added: 1 }),
    );

    // Falsifier 3: local user edit blocks overwrite, preserves user bytes, keeps installedFingerprint = F1, and surfaces diagnostic warning:
    await writeFile(join(podsRoot, "demo", "README.md"), "my custom edit\n");
    const withEdit = await importShippedPods({
      shippedRoot: shippedV2,
      podsRoot,
      machine,
      ledger,
      captures,
      homesServices: services,
    });
    expect(withEdit.outcomes.find((o) => o.archive === "demo")?.outcome).toBe("present");
    expect(await readFile(join(podsRoot, "demo", "README.md"), "utf8")).toBe("my custom edit\n");
    expect(await readInstalledFp("demo")).toBe(demoF1);
    const diagListing = await listPackages({ podsRoots: podsRoot });
    expect(
      diagListing.packages
        .find((p) => p.id === "demo")
        ?.diagnostics.some((d) => d.code === "ShippedExampleUpdateKept"),
    ).toBe(true);

    // Falsifiers 3 & 4: revert local edit -> next bootstrap cleanly updates to F2 AND deletes `settings/obsolete.json` with undoable home_write.seq:
    await writeFile(join(podsRoot, "demo", "README.md"), "v1 readme\n");
    const updated = await importShippedPods({
      shippedRoot: shippedV2,
      podsRoot,
      machine,
      ledger,
      captures,
      homesServices: services,
    });
    const demoF2 = updated.outcomes.find((o) => o.archive === "demo")!.sha256;
    expect(updated.outcomes.find((o) => o.archive === "demo")?.outcome).toBe("updated");
    expect(demoF2).not.toBe(demoF1);
    expect(await readInstalledFp("demo")).toBe(demoF2);
    expect(await readFile(join(podsRoot, "demo", "README.md"), "utf8")).toBe("v2 readme\n");
    expect(existsSync(join(podsRoot, "demo", "settings", "obsolete.json"))).toBe(false);
    expect(existsSync(join(podsRoot, "demo", "settings", "added.json"))).toBe(true);

    // Verify deletion stamped a real home_write row (`sha256: null`, `priorSha256 != null`) that undoes cleanly!
    const writes = await homeWriteLog(services);
    const deleteWrite = writes.find(
      (w) => w.at.relPath === "Pods/demo/settings/obsolete.json" && w.sha256 === null,
    )!;
    expect(deleteWrite).toBeDefined();
    expect(deleteWrite.priorSha256).toMatch(/^[a-f0-9]{64}$/);
    const restored = await undoHome(services, deleteWrite.seq, humanIdentity);
    expect(restored.ok).toBe(true);
    expect(existsSync(join(podsRoot, "demo", "settings", "obsolete.json"))).toBe(true);
  });

  test("per-home SWR cache survives a hung drive with last-good snapshot and per-(home, pod) pe.db KV enabled flag", async () => {
    const root = await mkdtemp(join(tmpdir(), "pe-pod-swr-"));
    cleanup.push(root);
    const homeA = join(root, "home-a", "Pods");
    const coldHung = join(root, "home-cold-hung", "Pods");
    await mkdir(join(homeA, "alpha"), { recursive: true });
    await writeFile(
      join(homeA, "alpha", "pod.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: "alpha",
        name: "Alpha",
        version: "1.0.0",
        entrypoints: [],
      }),
    );
    await writeFile(join(homeA, "alpha", "README.md"), "hello alpha");

    // 1. Healthy scan populates last-good snapshot.
    const initial = await listPackages({ podsRoots: homeA });
    expect(initial.packages.map((p) => p.id)).toEqual(["alpha"]);
    expect(initial.packages[0]!.rereadFailure).toBeUndefined();

    // 2. Drive hangs on next scan: last-good snapshot survives past deadline!
    const neverResolves = () => new Promise<never>(() => {});
    const hung1 = await listPackages({
      podsRoots: homeA,
      timeoutMs: 40,
      walkHome: neverResolves,
    });
    expect(hung1.packages.map((p) => p.id)).toEqual(["alpha"]);
    expect(hung1.packages[0]!.rereadFailure).toContain("exceeded 40 ms");
    expect(hung1.unknownHomes).toEqual([resolve(homeA)]);

    // 3. Subsequent call while still hung returns last-good immediately (no second wait).
    const t0 = performance.now();
    const hung2 = await listPackages({
      podsRoots: homeA,
      timeoutMs: 500,
      walkHome: neverResolves,
    });
    expect(performance.now() - t0).toBeLessThan(100);
    expect(hung2.packages.map((p) => p.id)).toEqual(["alpha"]);

    // 4. Cold hung home (no prior last-good) throws typed PackageDiscoveryExceeded.
    await expect(
      listPackages({ podsRoots: coldHung, timeoutMs: 30, walkHome: neverResolves }),
    ).rejects.toBeInstanceOf(PackageDiscoveryExceeded);

    // 5. Direct pe.db KV enabled flag per (home, pod slug):
    const stateDir = join(root, "state");
    const machine = stateMachine(stateDir);
    const index = createPodIndex({
      machine,
      packages: () => listPackages({ podsRoots: homeA }),
    });
    await index.ready;
    expect(index.active("alpha")).toBe(true);
    expect(index.inventory().find((p) => p.id === "pod:alpha")?.status).toBe("active");

    await index.setEnabled("pod:alpha", false);
    expect(index.active("alpha")).toBe(false);
    expect(index.packages()).toEqual([]);
    expect(index.inventory().find((p) => p.id === "pod:alpha")?.status).toBe("disabled");

    // Verify ONE KV row in pe.db (`ns = "pod-enabled"`):
    const kvRows = sharedPeDb(join(stateDir, "pe.db"))
      .db.select({ ns: peDbSchema.kv.ns, key: peDbSchema.kv.key, value: peDbSchema.kv.value })
      .from(peDbSchema.kv)
      .all()
      .filter((row) => row.ns === "pod-enabled");
    expect(kvRows).toHaveLength(1);
    expect(kvRows[0]!.key).toMatch(/^home_[a-f0-9]{16}\/alpha$/);
    expect(kvRows[0]!.value).toBe("false");

    await index.setEnabled("pod:alpha", true);
    expect(index.active("alpha")).toBe(true);
    expect(index.packages().map((p) => p.id)).toEqual(["alpha"]);
    await index.close();
  });

  test("op:pod.promote moves scratch Page directly via HomesService.apply with real home_write.seq and exact wire shape", async () => {
    const root = await mkdtemp(join(tmpdir(), "pe-pod-promote-"));
    cleanup.push(root);
    const home = join(root, "home");
    const scratchDir = join(home, "Pages", "quick-calc");
    await mkdir(scratchDir, { recursive: true });
    await writeFile(join(scratchDir, "index.html"), "<!doctype html><title>Quick Calc</title>");
    await writeFile(join(scratchDir, "math.js"), "export const add = (a, b) => a + b;\n");

    const prevHome = process.env.PE_TOOLS_PRODUCT_HOME;
    process.env.PE_TOOLS_PRODUCT_HOME = home;
    try {
      const { stateDir, services } = await makeHomesEnv(root, home);
      const pictures = pictureCaptures(join(stateDir, "captures"));
      const emptyFleet = {
        roster: Effect.succeed({ sessions: [], documents: [] }),
      } as unknown as CommandFleet;

      const executor = gatewayExecutor("pod.promote", emptyFleet, () => Effect.void, pictures, {
        homesServices: services,
      });
      const ctx: CommandContext = {
        admission: {
          id: "act-promote-1",
          key: "pod.promote",
          target: { kind: "host" },
          input: { page: "quick-calc", id: "quick-calc-pod", name: "Quick Calc Pod" },
        },
        caller: { kind: "human", via: "local" },
        act: () => {
          throw Error("no doc act");
        },
      } as unknown as CommandContext;

      const bound = await executor.bind(ctx);
      const prepared = await bound.prepare!();
      const execution = {
        prepared,
        step: ((_kind, _key, _input, run) => run("req-promote-1")) as ActionExecution["step"],
      } as ActionExecution;

      const result = (await settle(
        executor
          .run(ctx, execution)
          .pipe(
            Effect.provide(
              Layer.mergeAll(
                NodeServices.layer,
                FetchHttpClient.layer,
                Layer.succeed(RequestIdentity, humanIdentity),
              ),
            ),
          ),
      )) as Record<string, unknown>;
      expect(result).toEqual({
        id: "quick-calc-pod",
        folder: "quick-calc-pod",
        directory: join(home, "Pods", "quick-calc-pod"),
        key: "page:@quick-calc-pod/pages/quick-calc",
      });

      // Target Pod files written byte-for-byte:
      expect(
        await readFile(
          join(home, "Pods", "quick-calc-pod", "pages", "quick-calc", "index.html"),
          "utf8",
        ),
      ).toBe("<!doctype html><title>Quick Calc</title>");
      expect(
        await readFile(
          join(home, "Pods", "quick-calc-pod", "pages", "quick-calc", "math.js"),
          "utf8",
        ),
      ).toBe("export const add = (a, b) => a + b;\n");
      const manifest = JSON.parse(
        await readFile(join(home, "Pods", "quick-calc-pod", "pod.json"), "utf8"),
      );
      expect(manifest.id).toBe("quick-calc-pod");
      expect(manifest.name).toBe("Quick Calc Pod");

      // Move semantics: scratch Page folder removed!
      expect(existsSync(scratchDir)).toBe(false);

      // Real home_write.seq rows stamped for BOTH creations and scratch removals:
      const writes = await homeWriteLog(services);
      expect(writes.some((w) => w.at.relPath === "Pods/quick-calc-pod/pod.json" && w.sha256)).toBe(
        true,
      );
      expect(
        writes.some(
          (w) => w.at.relPath === "Pods/quick-calc-pod/pages/quick-calc/index.html" && w.sha256,
        ),
      ).toBe(true);
      expect(
        writes.some((w) => w.at.relPath === "Pages/quick-calc/index.html" && w.sha256 === null),
      ).toBe(true);
    } finally {
      if (prevHome === undefined) delete process.env.PE_TOOLS_PRODUCT_HOME;
      else process.env.PE_TOOLS_PRODUCT_HOME = prevHome;
    }
  });

  test("PUR-013: op:pod.promote rolls back target and preserves source on read-only scratch subdir or concurrent edit, and retries cleanly", async () => {
    const root = await mkdtemp(join(tmpdir(), "pe-pod-promote-fail-"));
    cleanup.push(root);
    const home = join(root, "home");
    const lockedDir = join(home, "Pages", "locked-page");
    const lockedSub = join(lockedDir, "sub");
    const raceDir = join(home, "Pages", "race-page");
    await mkdir(lockedSub, { recursive: true });
    await mkdir(raceDir, { recursive: true });
    await writeFile(join(lockedDir, "index.html"), "<!doctype html><title>Locked</title>");
    await writeFile(join(lockedSub, "helper.js"), "export const v = 1;\n");
    await writeFile(join(raceDir, "index.html"), "<!doctype html><title>Race</title>");
    await writeFile(join(raceDir, "math.js"), "export const n = 1;\n");

    const prevHome = process.env.PE_TOOLS_PRODUCT_HOME;
    process.env.PE_TOOLS_PRODUCT_HOME = home;
    try {
      const { stateDir, services } = await makeHomesEnv(root, home);
      const pictures = pictureCaptures(join(stateDir, "captures"));
      const emptyFleet = {
        roster: Effect.succeed({ sessions: [], documents: [] }),
      } as unknown as CommandFleet;
      const attemptLayer = Layer.mergeAll(
        NodeServices.layer,
        FetchHttpClient.layer,
        Layer.succeed(RequestIdentity, humanIdentity),
      );
      const runPromote = async (page: string, id: string, beforeRun?: () => Promise<void>) => {
        const executor = gatewayExecutor("pod.promote", emptyFleet, () => Effect.void, pictures, {
          homesServices: services,
        });
        const ctx: CommandContext = {
          admission: {
            id: `act-${id}`,
            key: "pod.promote",
            target: { kind: "host" },
            input: { page, id },
          },
          caller: { kind: "human", via: "local" },
          act: () => {
            throw Error("no doc act");
          },
        } as unknown as CommandContext;
        const bound = await executor.bind(ctx);
        const prepared = await bound.prepare!();
        if (beforeRun) await beforeRun();
        const execution = {
          prepared,
          step: ((_k, _key, _in, run) => run(`req-${id}`)) as ActionExecution["step"],
        } as ActionExecution;
        return settle(executor.run(ctx, execution).pipe(Effect.provide(attemptLayer)));
      };

      // A. Read-only scratch subdirectory causes real EACCES on unchanged bytes: must refuse, roll back target, keep full source intact.
      try {
        await expect(
          runPromote("locked-page", "locked-pod", async () => {
            await chmod(lockedSub, 0o555);
          }),
        ).rejects.toThrow();
        expect(existsSync(join(lockedDir, "index.html"))).toBe(true);
        expect(existsSync(join(lockedSub, "helper.js"))).toBe(true);
        expect(existsSync(join(home, "Pods", "locked-pod"))).toBe(false);
      } finally {
        await chmod(lockedSub, 0o755);
      }
      // Retry after restoring permissions succeeds cleanly and moves the page:
      const retriedLocked = (await runPromote("locked-page", "locked-pod")) as Record<
        string,
        unknown
      >;
      expect(retriedLocked.key).toBe("page:@locked-pod/pages/locked-page");
      expect(existsSync(lockedDir)).toBe(false);
      expect(
        existsSync(join(home, "Pods", "locked-pod", "pages", "locked-page", "sub", "helper.js")),
      ).toBe(true);

      // B. Concurrent edit to math.js after capture: must refuse (409), retain edited math.js AND index.html, and roll back target.
      await expect(
        runPromote("race-page", "race-pod", async () => {
          await writeFile(join(raceDir, "math.js"), "export const n = 2;\n");
        }),
      ).rejects.toThrow();
      expect(existsSync(join(raceDir, "index.html"))).toBe(true);
      expect(await readFile(join(raceDir, "math.js"), "utf8")).toBe("export const n = 2;\n");
      expect(existsSync(join(home, "Pods", "race-pod"))).toBe(false);

      // Retry after concurrent edit captures the updated math.js cleanly:
      const retriedRace = (await runPromote("race-page", "race-pod")) as Record<string, unknown>;
      expect(retriedRace.key).toBe("page:@race-pod/pages/race-page");
      expect(existsSync(raceDir)).toBe(false);
      expect(
        await readFile(join(home, "Pods", "race-pod", "pages", "race-page", "math.js"), "utf8"),
      ).toBe("export const n = 2;\n");
    } finally {
      if (prevHome === undefined) delete process.env.PE_TOOLS_PRODUCT_HOME;
      else process.env.PE_TOOLS_PRODUCT_HOME = prevHome;
    }
  });

  test("PUR-016 Falsifiers 1 & 5: obstructed pod.json (leaving empty dir) and manifest-less occupied folder both refuse unstamped and recover cleanly", async () => {
    const root = await mkdtemp(join(tmpdir(), "pe-pod-obstruct-"));
    cleanup.push(root);
    const home = join(root, "home");
    const podsRoot = join(home, "Pods");
    const shippedRoot = join(root, "shipped");
    await mkdir(join(shippedRoot, "demo"), { recursive: true });
    await writeFile(
      join(shippedRoot, "demo", "pod.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: "demo",
        name: "Demo",
        version: "1.0.0",
        entrypoints: [],
      }),
    );
    await writeFile(join(shippedRoot, "demo", "README.md"), "hello demo\n");
    await mkdir(join(shippedRoot, "occupied"), { recursive: true });
    await writeFile(
      join(shippedRoot, "occupied", "pod.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: "occupied",
        name: "Occupied",
        version: "1.0.0",
        entrypoints: [],
      }),
    );
    await writeFile(join(shippedRoot, "occupied", "README.md"), "hello occupied\n");

    const { stateDir, machine, services } = await makeHomesEnv(root, home);
    const ledgerPath = join(stateDir, "shipped-pods.json");
    const ledger = ledgerFixture(ledgerPath);
    const captures = pictureCaptures(join(stateDir, "captures"));
    const readLedger = async () =>
      JSON.parse(await readFile(ledgerPath, "utf8")) as {
        offered: Record<string, { archive: string; outcome: string }>;
      };

    // Falsifier 1 setup: obstruct `Pods/demo/pod.json/` with a directory.
    await mkdir(join(podsRoot, "demo", "pod.json"), { recursive: true });
    // Falsifier 5 setup: create `Pods/occupied/notes.txt` with no `pod.json`.
    await mkdir(join(podsRoot, "occupied"), { recursive: true });
    await writeFile(join(podsRoot, "occupied", "notes.txt"), "user notes\n");

    // Boot 1: BOTH return `refused`; 0 files remain in `demo`; `occupied/notes.txt` untouched; ledger unstamped for BOTH!
    const boot1 = await importShippedPods({
      shippedRoot,
      podsRoot,
      machine,
      ledger,
      captures,
      homesServices: services,
    });
    expect(boot1.outcomes.find((o) => o.archive === "demo")?.outcome).toBe("refused");
    expect(boot1.outcomes.find((o) => o.archive === "occupied")?.outcome).toBe("refused");
    expect(existsSync(join(podsRoot, "demo", "README.md"))).toBe(false);
    expect(await readFile(join(podsRoot, "occupied", "notes.txt"), "utf8")).toBe("user notes\n");
    expect(existsSync(join(podsRoot, "occupied", "pod.json"))).toBe(false);
    expect(Object.keys((await readLedger()).offered)).toEqual([]);

    // Falsifier 1 recovery: remove ONLY `Pods/demo/pod.json/` (leaving empty `Pods/demo/` intact!).
    await rmdir(join(podsRoot, "demo", "pod.json"));
    expect(existsSync(join(podsRoot, "demo"))).toBe(true);
    // Falsifier 5 recovery: remove ONLY `Pods/occupied/notes.txt` (leaving empty `Pods/occupied/` intact!).
    await rm(join(podsRoot, "occupied", "notes.txt"));
    expect(existsSync(join(podsRoot, "occupied"))).toBe(true);

    // Boot 2: BOTH return `imported` with valid Pods, real `home_write.seq` rows, and stamped ledger!
    const boot2 = await importShippedPods({
      shippedRoot,
      podsRoot,
      machine,
      ledger,
      captures,
      homesServices: services,
    });
    expect(boot2.outcomes.find((o) => o.archive === "demo")?.outcome).toBe("imported");
    expect(boot2.outcomes.find((o) => o.archive === "occupied")?.outcome).toBe("imported");
    expect(existsSync(join(podsRoot, "demo", "README.md"))).toBe(true);
    expect(existsSync(join(podsRoot, "demo", "pod.json"))).toBe(true);
    expect(existsSync(join(podsRoot, "occupied", "README.md"))).toBe(true);
    expect(existsSync(join(podsRoot, "occupied", "pod.json"))).toBe(true);
    const listing = await listPackages({ podsRoots: podsRoot });
    expect(listing.packages.map((p) => p.id).sort()).toEqual(["default", "demo", "occupied"]);
    expect(listing.unreadable).toEqual([]);
    const writes = await homeWriteLog(services);
    expect(writes.some((w) => w.at.relPath === "Pods/demo/pod.json" && w.sha256)).toBe(true);
    expect(writes.some((w) => w.at.relPath === "Pods/occupied/pod.json" && w.sha256)).toBe(true);
    const stamped = Object.values((await readLedger()).offered);
    expect(stamped.some((e) => e.archive === "demo" && e.outcome === "imported")).toBe(true);
    expect(stamped.some((e) => e.archive === "occupied" && e.outcome === "imported")).toBe(true);

    // PUR-016 edge: after successful import of `demo`, replacing `Pods/demo` with a manifest-less folder containing only `notes.txt` returns `refused` (NOT `offered-before`) and leaves `notes.txt` intact!
    await rm(join(podsRoot, "demo"), { recursive: true, force: true });
    await mkdir(join(podsRoot, "demo"), { recursive: true });
    await writeFile(join(podsRoot, "demo", "notes.txt"), "keep after import\n");
    const boot3 = await importShippedPods({
      shippedRoot,
      podsRoot,
      machine,
      ledger,
      captures,
      homesServices: services,
    });
    expect(boot3.outcomes.find((o) => o.archive === "demo")?.outcome).toBe("refused");
    expect(await readFile(join(podsRoot, "demo", "notes.txt"), "utf8")).toBe("keep after import\n");
    expect(existsSync(join(podsRoot, "demo", "pod.json"))).toBe(false);
  });

  test("PUR-018: full PictureCaptures store refuses before writing Pod files, recovers when capacity returns, and updates cleanly to F2", async () => {
    const root = await mkdtemp(join(tmpdir(), "pe-pod-cap-full-"));
    cleanup.push(root);
    const home = join(root, "home");
    const podsRoot = join(home, "Pods");
    const shippedV1 = join(root, "shipped-v1");
    const shippedV2 = join(root, "shipped-v2");
    await mkdir(join(shippedV1, "cap-pod", "captures"), { recursive: true });

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
    const pngSha = createHash("sha256").update(pngBytes).digest("hex");
    await writeFile(
      join(shippedV1, "cap-pod", "pod.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: "cap-pod",
        name: "Cap Pod",
        version: "1.0.0",
        entrypoints: [],
      }),
    );
    await writeFile(join(shippedV1, "cap-pod", "README.md"), "cap v1\n");
    await writeFile(join(shippedV1, "cap-pod", "captures", `${pngSha}.png`), pngBytes);

    const { stateDir, machine, services } = await makeHomesEnv(root, home);
    const ledgerPath = join(stateDir, "shipped-pods.json");
    const ledger = ledgerFixture(ledgerPath);
    const capturesDir = join(stateDir, "captures");

    // 1. Real PictureCaptures at capacity (4 bytes < 12-byte PNG) -> refuses BEFORE writing any Pod files or manifest!
    const fullCaptures = new PictureCaptures(stateFixture(capturesDir), 4, Date.now);
    const boot1 = await importShippedPods({
      shippedRoot: shippedV1,
      podsRoot,
      machine,
      ledger,
      captures: fullCaptures,
      homesServices: services,
    });
    expect(boot1.outcomes.find((o) => o.archive === "cap-pod")?.outcome).toBe("refused");
    expect(existsSync(join(podsRoot, "cap-pod"))).toBe(false);
    const ledgerAfterRefusal = JSON.parse(await readFile(ledgerPath, "utf8")) as {
      offered: Record<string, unknown>;
      installed?: Record<string, unknown>;
    };
    expect(Object.keys(ledgerAfterRefusal.offered)).toEqual([]);
    expect(ledgerAfterRefusal.installed?.["cap-pod"]).toBeUndefined();

    // 2. Restore capacity -> retry succeeds cleanly (`imported`) with capture available and single ledger state stamped!
    const roomyCaptures = new PictureCaptures(stateFixture(capturesDir), 1024 * 1024, Date.now);
    const boot2 = await importShippedPods({
      shippedRoot: shippedV1,
      podsRoot,
      machine,
      ledger,
      captures: roomyCaptures,
      homesServices: services,
    });
    expect(boot2.outcomes.find((o) => o.archive === "cap-pod")?.outcome).toBe("imported");
    expect(existsSync(join(podsRoot, "cap-pod", "pod.json"))).toBe(true);
    expect(await readFile(join(podsRoot, "cap-pod", "README.md"), "utf8")).toBe("cap v1\n");
    expect(await roomyCaptures.blob(pngSha)).not.toBeNull();

    // 3. Subsequent pristine F2 update succeeds cleanly (`updated`) using the single ledger state!
    await cp(shippedV1, shippedV2, { recursive: true });
    await writeFile(join(shippedV2, "cap-pod", "README.md"), "cap v2\n");
    const boot3 = await importShippedPods({
      shippedRoot: shippedV2,
      podsRoot,
      machine,
      ledger,
      captures: roomyCaptures,
      homesServices: services,
    });
    expect(boot3.outcomes.find((o) => o.archive === "cap-pod")?.outcome).toBe("updated");
    expect(await readFile(join(podsRoot, "cap-pod", "README.md"), "utf8")).toBe("cap v2\n");
    const finalLedger = JSON.parse(await readFile(ledgerPath, "utf8")) as {
      installed?: Record<string, { fingerprint: string }>;
    };
    expect(finalLedger.installed?.["cap-pod"]?.fingerprint).toBe(
      boot3.outcomes.find((o) => o.archive === "cap-pod")!.sha256,
    );
  });

  test("zero pod-transfer.ts callers remain in installed-pods.ts, stage-web.ts, or pod.promote", async () => {
    const installedPods = await readFile(
      join(repoRoot, "ts/apps/host/src/installed-pods.ts"),
      "utf8",
    );
    const stageWeb = await readFile(join(repoRoot, "ts/apps/host/scripts/stage-web.ts"), "utf8");
    const gatewayActions = await readFile(
      join(repoRoot, "ts/apps/host/src/gateway-actions.ts"),
      "utf8",
    );

    expect(installedPods).not.toContain("pod-transfer");
    expect(stageWeb).not.toContain("pod-transfer");
    expect(gatewayActions).not.toContain("promotedArchive");
    expect(gatewayActions).not.toContain("retireScratchPage");
    expect(gatewayActions).not.toContain("writeZip");
    expect(gatewayActions).not.toContain("readZip");
  });
});
