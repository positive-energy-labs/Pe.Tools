import type { ServiceHostHandle } from "@pe/host-contracts/node/service-credentials";
/**
 * Zero-mock live wiring witnesses for Wave 3 & Wave 4 integrity hold fixes:
 * - P-034 + P-044(a): live duct catalogs read real Catalogs/<folder>/catalog.json files through HomeFiles and reject symlink escapes
 * - P-035 + live /pe/history: live RHVAC ops run the real desktop runner through `makePeAppLayer` + `desktopHostLayer`, and live `GET /pe/history` responds 200 JSON
 * - P-038(b): `host.resource` read on `@pe/host-core` `ReadDoor` enforces timeout/abort instead of hanging forever
 */
import { NodeHttpServer } from "@effect/platform-node";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { catalogsHome, readCatalogs } from "@pe/ducts-host/duct-catalogs";
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { ReadDoor, Refused, RequestIdentity, RhvacRunner } from "@pe/host-core";
import { HomeFiles, desktopHomeDirectorySource } from "@pe/host-internal/home-files";
import { rhvacRunnerOps } from "@pe/rooms-host/rhvac";
import { Context, Deferred, Effect, Exit, Layer, Option, Scope } from "effect";
import { HttpRouter } from "effect/http";
import { expect, test } from "vite-plus/test";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import { makePeAppLayer } from "../src/app.ts";
import { desktopHostLayer } from "../src/compose.ts";
import { resolveDesktopHostConfig, toDesktopCapabilities } from "../src/desktop-config.ts";
import { desktopRhvacRunnerLayer } from "../src/local/contributions.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { productHomeReaders } from "../src/product-executors.generated.ts";
import { type DesktopReadRuntime } from "../src/reads/desktop-reads.ts";
import { selectedAct, settle, settleExit } from "./effect-test.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const PRICE_CATALOG_JSON = readFileSync(
  join(REPO_ROOT, "ts/products/ducts/domain/src/fixtures/catalogs/price-lbp/catalog.json"),
  "utf8",
);

function withTempDir<T>(prefix: string, run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return run(dir).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

test("P-034 & P-044(a): live catalogsHome and HomeFiles read seeded duct catalog tables and refuse symlink escapes outside home root", async () => {
  await withTempDir("pe-p034-catalogs-", async (baseDir) => {
    const homeRoot = join(baseDir, "user-home");
    const outsideRoot = join(baseDir, "outside-secret");
    mkdirSync(join(outsideRoot, "escaped-cat"), { recursive: true });
    writeFileSync(join(outsideRoot, "escaped-cat", "catalog.json"), PRICE_CATALOG_JSON);
    writeFileSync(join(outsideRoot, "escaped-cat", "lbp.pdf"), "%PDF-1.4\n%outside\n");

    const validFolder = join(homeRoot, "Catalogs", "price-lbp");
    mkdirSync(validFolder, { recursive: true });
    writeFileSync(join(validFolder, "catalog.json"), PRICE_CATALOG_JSON);
    writeFileSync(join(validFolder, "lbp.pdf"), "%PDF-1.4\n%stub\n");

    const missingJsonFolder = join(homeRoot, "Catalogs", "incomplete-cat");
    mkdirSync(missingJsonFolder, { recursive: true });
    writeFileSync(join(missingJsonFolder, "readme.txt"), "no catalog.json here");

    // P-044(a) symlink-escape 1: a subfolder symlink inside Catalogs/ pointing outside homeRoot is ignored.
    symlinkSync(
      join(outsideRoot, "escaped-cat"),
      join(homeRoot, "Catalogs", "linked-outside"),
      "dir",
    );

    // 1. Direct catalogsHome.read invocation (only price-lbp is read; symlinked outside folder is NOT read)
    const direct = await catalogsHome.read(
      [{ tier: "user", root: homeRoot }],
      desktopHomeDirectorySource,
    );
    expect(Object.keys(direct.tables)).toEqual(["price-lbp-15a"]);
    expect(direct.tables["price-lbp-15a"]?.title).toBe("Price LBP/LBPH Core 15A");
    expect(direct.tables["price-lbp-15a"]?.home).toEqual({
      tier: "user",
      file: "Catalogs/price-lbp/catalog.json",
    });
    expect(direct.findings).toContain("incomplete-cat: catalog.json is missing");
    expect(direct.findings.some((f) => f.includes("linked-outside"))).toBe(false);

    // P-044(a) symlink-escape 2: a home whose entire Catalogs/ dir symlinks outside root is NOT read.
    const symlinkedHome = join(baseDir, "symlinked-catalogs-home");
    mkdirSync(symlinkedHome, { recursive: true });
    symlinkSync(outsideRoot, join(symlinkedHome, "Catalogs"), "dir");
    const escapedReading = await catalogsHome.read(
      [{ tier: "user", root: symlinkedHome }],
      desktopHomeDirectorySource,
    );
    expect(Object.keys(escapedReading.tables)).toEqual([]);
    expect(escapedReading.findings).toEqual([]);

    // 2. Live HomeFiles layer (instance-owned readers + `readCatalogs(files, null)`)
    const layer = HomeFiles.layer({
      firm: null,
      homes: () => [{ tier: "user", root: homeRoot }],
      readers: productHomeReaders,
    });
    const viaHomeFiles = await settle(
      Effect.gen(function* () {
        const files = yield* HomeFiles;
        return yield* readCatalogs(files, null);
      }).pipe(Effect.provide(layer)),
    );
    expect(Object.keys(viaHomeFiles.tables)).toEqual(["price-lbp-15a"]);
    expect(viaHomeFiles.tables["price-lbp-15a"]?.home.tier).toBe("user");
    expect(viaHomeFiles.findings).toContain("incomplete-cat: catalog.json is missing");

    // 3. Duplicate table id across two homes rejects both and reports a finding
    const secondHome = join(baseDir, "firm-home");
    const dupFolder = join(secondHome, "Catalogs", "dup-price");
    mkdirSync(dupFolder, { recursive: true });
    writeFileSync(join(dupFolder, "catalog.json"), PRICE_CATALOG_JSON);
    writeFileSync(join(dupFolder, "lbp.pdf"), "%PDF-1.4\n%dup\n");
    const dupReading = await catalogsHome.read(
      [
        { tier: "user", root: homeRoot },
        { tier: "firm", root: secondHome },
      ],
      desktopHomeDirectorySource,
    );
    expect(dupReading.tables["price-lbp-15a"]).toBeUndefined();
    expect(
      dupReading.findings.some((f) => f.includes("Duplicate catalog table price-lbp-15a")),
    ).toBe(true);
  });
});

test("P-035 & live /pe/history: live RHVAC ops run through desktopHostLayer + makePeAppLayer and GET /pe/history returns 200 JSON", async () => {
  const hostOwnership = resolveDesktopHostConfig();
  await withTempDir("pe-p035-rhvac-", async (dir) => {
    const alphaPath = join(dir, "alpha.r10");
    const betaPath = join(dir, "beta.r10");
    writeFileSync(alphaPath, "stub-r10-alpha");
    writeFileSync(betaPath, "stub-r10-beta");
    writeFileSync(join(dir, "notes.txt"), "ignore non-r10");
    mkdirSync(join(dir, "takeoff"), { recursive: true });
    writeFileSync(join(dir, "takeoff", "floor1.tsv"), "room\tsqft\n101\t250\n");
    writeFileSync(
      join(dir, "room-map.json"),
      JSON.stringify({ matches: [{ oracleNumber: 1, candidate: "101" }], skip: [] }),
    );

    const roots = { sourceRoot: hostOwnership.sourceRoot, rootPath: hostOwnership.rootPath };
    const rhvacLayer = desktopRhvacRunnerLayer(roots);

    // 1. Direct @pe/rooms-host/rhvac with desktopRhvacRunnerLayer: real list, real takeoff, real 404 (not 501, no recursion!)
    const listed = await settle(rhvacRunnerOps.list({ dir }).pipe(Effect.provide(rhvacLayer)));
    expect(listed.exists).toBe(true);
    expect(listed.files.map((f) => f.name)).toEqual(["alpha.r10", "beta.r10"]);

    const takeoff = await settle(
      rhvacRunnerOps.takeoff({ path: alphaPath }).pipe(Effect.provide(rhvacLayer)),
    );
    expect(takeoff.tsvs.map((t) => t.name)).toEqual(["floor1.tsv"]);
    expect(takeoff.roomMap?.matches).toEqual([{ oracleNumber: 1, candidate: "101" }]);

    const missingOpenExit = await settleExit(
      rhvacRunnerOps.open({ path: join(dir, "missing.r10") }).pipe(Effect.provide(rhvacLayer)),
    );
    expect(Exit.isFailure(missingOpenExit)).toBe(true);
    if (Exit.isFailure(missingOpenExit)) {
      const error = missingOpenExit.cause.reasons[0];
      expect(error?._tag).toBe("Fail");
      if (error?._tag === "Fail") {
        expect(error.error).toBeInstanceOf(Refused);
        const opErr = error.error as Refused;
        expect(opErr.status).toBe(404);
        expect(opErr.message).toContain(".r10 file not found");
        expect(opErr.message).not.toContain("RHVAC runs only on the desktop host");
      }
    }

    // 2. Live host op runtime (`desktopHostLayer` + `makePeAppLayer` + real HTTP `POST /call` & `GET /pe/history`)
    const scope = Scope.makeUnsafe();
    const server = createServer();
    const isolatedStateDir = makeIsolatedTempDir(join(tmpdir(), "pe-p035-state-"));
    const ctxToken = mintContext({ kind: "human", via: "cli" });
    try {
      let port = 0;
      const handle = Deferred.makeUnsafe<ServiceHostHandle>();
      const readRuntime: DesktopReadRuntime = {};
      const coreLayer = desktopHostLayer(hostOwnership, {
        readRuntime,
        ports: {
          authorityDb: { path: join(isolatedStateDir, "pe.db") },
          cacheDb: { path: join(isolatedStateDir, "cache.db") },
          blobs: { rootDir: join(isolatedStateDir, "blobs") },
          principalVerifier: {
            port: () => port,
            authenticateRequest: async () => ({ kind: "authenticated", role: "owner" }),
          },
        },
      });
      const { routes, services } = makePeAppLayer(
        {
          config: hostOwnership,
          coreLayer,
          readRuntime,
          capabilities: { ...toDesktopCapabilities(hostOwnership), revit: false },

          lifecycle: { handle },
          webRoot: null,
        },
        () => port,
      );
      const fullServices = services.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeHttpServer.layerHttpServices, coreLayer)),
      );
      const serviceContext = await settle(Layer.build(fullServices).pipe(Scope.provide(scope)));
      expect(Option.isSome(Context.getOption(serviceContext, RhvacRunner))).toBe(true);
      const serviceLayer = Layer.succeedContext(serviceContext);
      const httpEffect = await settle(
        HttpRouter.toHttpEffect(routes.pipe(Layer.provide(serviceLayer))).pipe(
          Scope.provide(scope),
        ),
      );
      const handler = await settle(
        NodeHttpServer.makeHandler(httpEffect, { scope }).pipe(Effect.provide(serviceLayer)),
      );
      server.on("request", handler);
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP address");
      port = address.port;

      const baseUrl = `http://127.0.0.1:${port}`;
      const callHeaders = {
        "content-type": "application/json",
        [HOST_CONTEXT_HEADER]: reveal(ctxToken),
        [HOST_RUNTIME_SERVICE_HEADER]: hostOwnership.serviceName,
      };

      const listRes = await fetch(`${baseUrl}/call`, {
        method: "POST",
        headers: callHeaders,
        body: JSON.stringify({ key: "rhvac.list", request: { dir } }),
      });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        exists: boolean;
        files: Array<{ name: string }>;
      };
      expect(listJson.exists).toBe(true);
      expect(listJson.files.map((f) => f.name)).toEqual(["alpha.r10", "beta.r10"]);

      const takeoffRes = await fetch(`${baseUrl}/call`, {
        method: "POST",
        headers: callHeaders,
        body: JSON.stringify({ key: "rhvac.takeoff", request: { path: alphaPath } }),
      });
      expect(takeoffRes.status).toBe(200);
      const takeoffJson = (await takeoffRes.json()) as {
        tsvs: Array<{ name: string }>;
        roomMap: { matches: Array<{ candidate: string }> } | null;
      };
      expect(takeoffJson.tsvs.map((t) => t.name)).toEqual(["floor1.tsv"]);
      expect(takeoffJson.roomMap?.matches[0]?.candidate).toBe("101");

      const missingOpenRes = await fetch(`${baseUrl}/call`, {
        method: "POST",
        headers: callHeaders,
        body: JSON.stringify({ key: "rhvac.open", request: { path: join(dir, "missing.r10") } }),
      });
      expect(missingOpenRes.status).toBe(404);
      const missingOpenBody = await missingOpenRes.text();
      expect(missingOpenBody).toContain(".r10 file not found");
      expect(missingOpenBody).not.toContain("RHVAC runs only on the desktop host");

      // Live `/pe/history` returns HTTP 200 JSON on the cutover host!
      const historyRes = await fetch(
        `${baseUrl}/pe/history?document=${encodeURIComponent(selectedAct.key)}`,
        {
          headers: { [HOST_RUNTIME_SERVICE_HEADER]: hostOwnership.serviceName },
        },
      );
      expect(historyRes.status).toBe(200);
      const historyJson = (await historyRes.json()) as { points?: unknown[] };
      expect(Array.isArray(historyJson.points)).toBe(true);
    } finally {
      retireContext(ctxToken);
      server.close();
      await settle(Scope.close(scope, Exit.void));
      rmSync(isolatedStateDir, { recursive: true, force: true });
    }
  });
});

test("P-038(b): stalled host.resource read on @pe/host-core ReadDoor aborts on timeout and interrupts its source", async () => {
  const hostOwnership = resolveDesktopHostConfig();
  const isolatedStateDir = makeIsolatedTempDir(join(tmpdir(), "pe-p038b-state-"));
  let sourceInterrupted = false;
  const readRuntime: DesktopReadRuntime = {
    resourceTimeoutMs: 120,
    resource: () =>
      Effect.never.pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            sourceInterrupted = true;
          }),
        ),
      ),
  };
  try {
    const exit = await settleExit(
      Effect.gen(function* () {
        const door = yield* ReadDoor;
        return yield* door.value({
          read: "host.resource",
          args: { kind: "machine" },
        });
      }).pipe(
        Effect.provideService(RequestIdentity, {
          requestId: "req-p038b",
          caller: { kind: "human", via: "local" },
          readOnly: true,
        }),
        Effect.provide(
          desktopHostLayer(hostOwnership, {
            readRuntime,
            ports: {
              authorityDb: { path: join(isolatedStateDir, "pe.db") },
              cacheDb: { path: join(isolatedStateDir, "cache.db") },
              blobs: { rootDir: join(isolatedStateDir, "blobs") },
            },
          }),
        ),
        Effect.scoped,
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const reason = exit.cause.reasons[0];
      expect(reason?._tag).toBe("Fail");
      if (reason?._tag === "Fail") {
        expect(reason.error).toMatchObject({ status: 504, problem: "read.timeout" });
      }
    }
    expect(sourceInterrupted).toBe(true);
  } finally {
    rmSync(isolatedStateDir, { recursive: true, force: true });
  }
});
