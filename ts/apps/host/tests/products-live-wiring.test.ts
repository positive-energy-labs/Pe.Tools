/**
 * Zero-mock live wiring witnesses for Wave 3 integrity hold fixes:
 * - P-034: live duct catalogs read real Catalogs/<folder>/catalog.json files through HomeFiles
 * - P-035: live RHVAC ops run the real desktop runner without 501 or infinite recursion
 * - P-036: dead POST /pe/reading route removed & borrowed-mode dev-proxy allows POST /pe/reads/value
 * - P-038(b): host.resource read enforces timeout/abort instead of hanging forever
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { NodeHttpServer } from "@effect/platform-node";
import type { ServiceHostHandle } from "@pe/host-contracts/node/service-credentials";
import { reveal } from "@pe/host-contracts/credential-read";
import { httpRoutes } from "@pe/host-contracts/agent/pe-api";
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { mintContext } from "../src/control.ts";
import { RhvacRunner } from "@pe/host-core";
import { HomeFiles } from "@pe/host-internal/home-files";
import { LocalOpError } from "@pe/host-internal/local-error";
import { catalogs, catalogsHome } from "@pe/ducts-host/duct-catalogs";
import { rhvacList, rhvacOpen, rhvacTakeoff } from "@pe/rooms-host/rhvac";
import { Context, Deferred, Effect, Exit, Layer, Option, Scope } from "effect";
import { HttpRouter } from "effect/http";
import { expect, test } from "vite-plus/test";
import { checkoutIngress, checkoutServiceName } from "../../web/dev-proxy.ts";
import { makePeAppLayer } from "../src/app.ts";
import { makeReadOwner } from "../src/builtin-inputs.ts";
import { HostInputContext } from "../src/input-context.ts";
import { openJournal } from "../src/host-program.ts";
import {
  hostCapabilities,
  hostOwnership,
  hostState,
  hostWorkStore,
} from "../src/host-ownership.ts";
import { desktopRhvacRunnerLayer } from "../src/local/contributions.ts";
import { HostDocumentMarks } from "../src/document-marks.ts";
import { HostSessionInventory } from "../src/session-inventory.ts";
import { HostNativeRead } from "@pe/host-internal/native-read";
import { retainedReadings } from "@pe/host-internal/sqlite";
import { RevitBridgeDetached } from "../src/bridge.ts";
import { RevitBridge } from "@pe/host-internal/bridge";
import { admittedRequestIdentity, RequestIdentity } from "@pe/host-internal/request-identity";
import {
  stateFixture,
  mkdtempSync as makeIsolatedTempDir,
} from "../../../tests/isolated-home/storage.ts";
import { SdkDriverLive, SdkSession } from "../src/sdk-session.ts";
import { settle, settleExit } from "./effect-test.ts";
import "../src/product-executors.generated.ts";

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

test("P-034: live catalogsHome and HomeFiles read seeded duct catalog tables and findings", async () => {
  await withTempDir("pe-p034-catalogs-", async (homeRoot) => {
    const validFolder = join(homeRoot, "Catalogs", "price-lbp");
    mkdirSync(validFolder, { recursive: true });
    writeFileSync(join(validFolder, "catalog.json"), PRICE_CATALOG_JSON);
    writeFileSync(join(validFolder, "lbp.pdf"), "%PDF-1.4\n%stub\n");

    const missingJsonFolder = join(homeRoot, "Catalogs", "incomplete-cat");
    mkdirSync(missingJsonFolder, { recursive: true });
    writeFileSync(join(missingJsonFolder, "readme.txt"), "no catalog.json here");

    // 1. Direct catalogsHome.read invocation
    const direct = await catalogsHome.read([{ tier: "user", root: homeRoot }], hostState().home);
    expect(Object.keys(direct.tables)).toEqual(["price-lbp-15a"]);
    expect(direct.tables["price-lbp-15a"]?.title).toBe("Price LBP/LBPH Core 15A");
    expect(direct.tables["price-lbp-15a"]?.home).toEqual({
      tier: "user",
      file: "Catalogs/price-lbp/catalog.json",
    });
    expect(direct.findings).toContain("incomplete-cat: catalog.json is missing");

    // 2. Live HomeFiles layer (`declared("catalogs").read(...)` + `catalogs.from(files, null)`)
    const layer = HomeFiles.layer(hostState().home, {
      firm: null,
      homes: () => [{ tier: "user", root: homeRoot }],
    });
    const viaHomeFiles = await settle(
      Effect.gen(function* () {
        const files = yield* HomeFiles;
        return yield* catalogs.from(files, null);
      }).pipe(Effect.provide(layer)),
    );
    expect(Object.keys(viaHomeFiles.tables)).toEqual(["price-lbp-15a"]);
    expect(viaHomeFiles.tables["price-lbp-15a"]?.home.tier).toBe("user");
    expect(viaHomeFiles.findings).toContain("incomplete-cat: catalog.json is missing");

    // 3. Duplicate table id across two homes rejects both and reports a finding
    const secondHome = join(homeRoot, "firm-home");
    const dupFolder = join(secondHome, "Catalogs", "dup-price");
    mkdirSync(dupFolder, { recursive: true });
    writeFileSync(join(dupFolder, "catalog.json"), PRICE_CATALOG_JSON);
    writeFileSync(join(dupFolder, "lbp.pdf"), "%PDF-1.4\n%dup\n");
    const dupReading = await catalogsHome.read(
      [
        { tier: "user", root: homeRoot },
        { tier: "firm", root: secondHome },
      ],
      hostState().home,
    );
    expect(dupReading.tables["price-lbp-15a"]).toBeUndefined();
    expect(
      dupReading.findings.some((f) => f.includes("Duplicate catalog table price-lbp-15a")),
    ).toBe(true);
  });
});

test("P-035: live RHVAC ops execute desktop runner directly and through live host HTTP /call (no 501, no recursion)", async () => {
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
    const listed = await settle(rhvacList({ dir }).pipe(Effect.provide(rhvacLayer)));
    expect(listed.exists).toBe(true);
    expect(listed.files.map((f) => f.name)).toEqual(["alpha.r10", "beta.r10"]);

    const takeoff = await settle(
      rhvacTakeoff({ path: alphaPath }).pipe(Effect.provide(rhvacLayer)),
    );
    expect(takeoff.tsvs.map((t) => t.name)).toEqual(["floor1.tsv"]);
    expect(takeoff.roomMap?.matches).toEqual([{ oracleNumber: 1, candidate: "101" }]);

    const missingOpenExit = await settleExit(
      rhvacOpen(roots, { path: join(dir, "missing.r10") }).pipe(Effect.provide(rhvacLayer)),
    );
    expect(Exit.isFailure(missingOpenExit)).toBe(true);
    if (Exit.isFailure(missingOpenExit)) {
      const error = missingOpenExit.cause.reasons[0];
      expect(error?._tag).toBe("Fail");
      if (error?._tag === "Fail") {
        expect(error.error).toBeInstanceOf(LocalOpError);
        const opErr = error.error as LocalOpError;
        expect(opErr.statusCode).toBe(404);
        expect(opErr.message).toContain(".r10 file not found");
        expect(opErr.message).not.toContain("RHVAC runs only on the desktop host");
      }
    }

    // 2. Live host op runtime (`makePeAppLayer` + `openJournal` + real HTTP `POST /call`)
    const scope = Scope.makeUnsafe();
    const server = createServer();
    const isolatedStateDir = makeIsolatedTempDir(join(tmpdir(), "pe-p035-state-"));
    try {
      const stateDir = stateFixture(isolatedStateDir);
      const inputs = await settle(
        HostInputContext.pipe(Effect.provide(HostInputContext.layer({ kind: "live" }))),
      );
      const journalCtx = await settle(openJournal(null, stateDir).pipe(Scope.provide(scope)));
      expect(Option.isSome(Context.getOption(journalCtx, RhvacRunner))).toBe(true);

      let port = 0;
      const latch = Deferred.makeUnsafe<void>();
      const handle = Deferred.makeUnsafe<ServiceHostHandle>();
      const { routes, services } = makePeAppLayer(
        {
          inputs,
          port: 0,
          capabilities: { ...hostCapabilities, revit: false },
          authenticateRequest: async () => ({ kind: "authenticated", role: "owner" }),
          lifecycle: { latch, handle },
          webRoot: null,
        },
        () => port,
      );
      const fullServices = services.pipe(
        Layer.provideMerge(
          Layer.mergeAll(NodeHttpServer.layerHttpServices, Layer.succeedContext(journalCtx)),
        ),
      );
      const serviceContext = await settle(Layer.build(fullServices).pipe(Scope.provide(scope)));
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
        [HOST_CONTEXT_HEADER]: reveal(mintContext({ kind: "human", via: "cli" })),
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
    } finally {
      server.close();
      await settle(Scope.close(scope, Exit.void));
      rmSync(isolatedStateDir, { recursive: true, force: true });
    }
  });
});

test("P-036: dead POST /pe/reading is removed and borrowed-mode dev-proxy allows POST /pe/reads/value while refusing writes", async () => {
  expect("reading.get" in httpRoutes).toBe(false);

  const upstreamHits: Array<{ method: string; url: string; body: string }> = [];
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      upstreamHits.push({ method: req.method ?? "", url: req.url ?? "", body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ proxied: true, url: req.url }));
    });
  });

  const middlewares: Array<
    (
      req: IncomingMessage,
      res: ServerResponse,
      next: (err?: unknown) => void,
    ) => void | Promise<void>
  > = [];
  const plugin = checkoutIngress();
  const configureServer = plugin.configureServer;
  if (typeof configureServer !== "function") throw new Error("Expected configureServer hook");
  Reflect.apply(configureServer, undefined, [
    {
      middlewares: {
        use: (fn: (typeof middlewares)[number]) => {
          middlewares.push(fn);
        },
      },
    },
  ]);

  const proxy = createServer((req, res) => {
    const run = middlewares[0];
    if (!run) {
      res.statusCode = 500;
      res.end("No middleware");
      return;
    }
    void Promise.resolve(
      run(req, res, () => {
        res.statusCode = 204;
        res.end();
      }),
    );
  });

  const prevCheckout = process.env.PE_WEB_READ_HOST_CHECKOUT;
  const prevBaseUrl = process.env.PE_TOOLS_HOST_BASE_URL;
  const prevService = process.env.PE_TOOLS_HOST_SERVICE_NAME;
  try {
    upstream.listen(0, "127.0.0.1");
    proxy.listen(0, "127.0.0.1");
    await Promise.all([once(upstream, "listening"), once(proxy, "listening")]);
    const upAddr = upstream.address();
    const proxyAddr = proxy.address();
    if (!upAddr || typeof upAddr === "string" || !proxyAddr || typeof proxyAddr === "string") {
      throw new Error("Expected TCP addresses");
    }

    process.env.PE_WEB_READ_HOST_CHECKOUT = REPO_ROOT;
    process.env.PE_TOOLS_HOST_BASE_URL = `http://127.0.0.1:${upAddr.port}`;
    delete process.env.PE_TOOLS_HOST_SERVICE_NAME;
    const serviceName = checkoutServiceName();
    const proxyOrigin = `http://127.0.0.1:${proxyAddr.port}`;

    // 1. Safe POST /pe/reads/value (`host.resource` -> `shell`) is allowed and forwarded
    const shellRes = await fetch(`${proxyOrigin}/pe/reads/value`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: serviceName,
      },
      body: JSON.stringify({ read: "host.resource", args: { kind: "shell" } }),
    });
    expect(shellRes.status).toBe(200);
    expect(await shellRes.json()).toEqual({ proxied: true, url: "/pe/reads/value" });

    // 2. Non-host.resource read over POST /pe/reads/value is allowed and forwarded
    const settingsRes = await fetch(`${proxyOrigin}/pe/reads/value`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: serviceName,
      },
      body: JSON.stringify({ read: "settings.tiers", args: {} }),
    });
    expect(settingsRes.status).toBe(200);

    // 3. Invalid POST /pe/reads/value body is refused with 403
    const badReadRes = await fetch(`${proxyOrigin}/pe/reads/value`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: serviceName,
      },
      body: JSON.stringify({}),
    });
    expect(badReadRes.status).toBe(403);

    // 4. Retired POST /pe/reading is refused with 403
    const retiredRes = await fetch(`${proxyOrigin}/pe/reading`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: serviceName,
      },
      body: JSON.stringify({ kind: "shell" }),
    });
    expect(retiredRes.status).toBe(403);

    // 5. Write routes remain blocked with 403
    const writeWorkRes = await fetch(`${proxyOrigin}/pe/route-state/fans/apply`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: serviceName,
      },
      body: JSON.stringify({}),
    });
    expect(writeWorkRes.status).toBe(403);

    const writeActionRes = await fetch(`${proxyOrigin}/actions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: serviceName,
      },
      body: JSON.stringify({}),
    });
    expect(writeActionRes.status).toBe(403);

    expect(upstreamHits.map((h) => `${h.method} ${h.url}`)).toEqual([
      "POST /pe/reads/value",
      "POST /pe/reads/value",
    ]);
  } finally {
    if (prevCheckout === undefined) delete process.env.PE_WEB_READ_HOST_CHECKOUT;
    else process.env.PE_WEB_READ_HOST_CHECKOUT = prevCheckout;
    if (prevBaseUrl === undefined) delete process.env.PE_TOOLS_HOST_BASE_URL;
    else process.env.PE_TOOLS_HOST_BASE_URL = prevBaseUrl;
    if (prevService === undefined) delete process.env.PE_TOOLS_HOST_SERVICE_NAME;
    else process.env.PE_TOOLS_HOST_SERVICE_NAME = prevService;
    upstream.close();
    proxy.close();
  }
});

test("P-038(b): stalled host.resource read aborts on timeout and releases observer", async () => {
  const scope = Scope.makeUnsafe();
  try {
    const inputs = await settle(
      HostInputContext.pipe(Effect.provide(HostInputContext.layer({ kind: "live" }))),
    );
    const bridge = await settle(
      RevitBridge.pipe(Effect.provide(RevitBridgeDetached()), Scope.provide(scope)),
    );
    const bridgeLayer = Layer.succeed(RevitBridge, bridge);
    const sdkLayer = SdkSession.layer.pipe(
      Layer.provide(Layer.mergeAll(SdkDriverLive, bridgeLayer)),
    );
    const owner = await settle(
      makeReadOwner(inputs, {
        store: hostWorkStore(),
        resourceTimeoutMs: 120,
        live: {
          owner: retainedReadings(bridge),
          native: Layer.succeed(HostNativeRead, {
            resolve: () => Effect.die(new Error("unused")),
            read: () => Effect.die(new Error("unused")),
          }),
          files: HomeFiles.layer(hostState().home, { firm: null, homes: () => [] }),
          marks: HostDocumentMarks.layer.pipe(Layer.provide(bridgeLayer)),
          inventory: HostSessionInventory.layer.pipe(
            Layer.provide(Layer.mergeAll(bridgeLayer, sdkLayer)),
          ),
        },
      }).pipe(Effect.provideService(RevitBridge, bridge), Scope.provide(scope)),
    );

    let observerStopped = false;
    const identity = admittedRequestIdentity({ kind: "human", via: "local" }, {});
    const reqCtx = Context.make(RequestIdentity, identity);
    const body = { read: "host.resource", args: { kind: "machine" } };
    const inv = await owner.invocation(
      reqCtx,
      new Request("http://127.0.0.1/pe/reads/value", { method: "POST" }),
      () => () => {
        observerStopped = true;
      },
      {
        id: "reads.value",
        route: httpRoutes["reads.value"],
        params: {},
        input: { body, params: {}, query: {} } as never,
      },
    );

    await expect(inv.readGraph!(body)).rejects.toMatchObject({
      status: 504,
      problem: "read.timeout",
    });
    expect(observerStopped).toBe(true);
  } finally {
    await settle(Scope.close(scope, Exit.void));
  }
});
