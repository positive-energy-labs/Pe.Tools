import { reveal } from "@pe/host-contracts/credential-read";
import { requireHostMount } from "../src/command-registry.ts";
import { RequestIdentity } from "@pe/host-core";
import { RouteWorkspace } from "@pe/runtime";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import { NetAddress } from "effect/net";
import { linkedCatalog, peRoutes } from "@pe/product-catalog/catalog";
import { pagesRoute } from "../src/pages-route.ts";
import { httpRoutes } from "@pe/host-contracts/agent/pe-api";
import { createPeRoutes, peCoreRoutes } from "../src/pe-routes.ts";
import { effectTest } from "./effect-test.ts";
import { desktopHostLayer } from "../src/compose.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { readFileSync } from "node:fs";
import { hostContextTokenPath } from "@pe/host-contracts/node/service-identity";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Context, Deferred, Effect, Exit, Layer, Schema } from "effect";
import { expect, test } from "vite-plus/test";
import {
  builtinLocalCatalog,
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
  hostSessionSummaryDataSchema,
  ribbonReadDataSchema,
} from "@pe/host-contracts/operation-types";
import { makeHttpLive } from "../src/app.ts";

import type { ServiceHostHandle } from "@pe/host-contracts/node/service-credentials";
import { readServiceFile } from "@pe/host-contracts/node/service-credentials";

/**
 * The one vertical boundary test (owner's philosophy: one seam test, no unit sprawl). It boots the
 * real `makeHttpLive` composition on an ephemeral port, then asserts the whole seam: service file,
 * status, static SPA fallback, the host-owned `/pe` routes, and graceful token-authorized shutdown.
 */

const bootHostMount = (
  method: "GET" | "POST",
  path: `/${string}`,
  kind: "Reading" | "Act" | "File",
) =>
  Effect.scoped(
    Layer.build(
      HttpRouter.use((router) =>
        Effect.gen(function* () {
          const mount = requireHostMount(method, path, kind);
          yield* router.add(mount.method, mount.path, HttpServerResponse.empty());
        }),
      ).pipe(Layer.provide(HttpRouter.layer)),
    ),
  );

const expectMountRefusal = (boot: ReturnType<typeof bootHostMount>, message: string) =>
  Effect.map(Effect.exit(boot), (exit) => {
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({
      message: expect.stringContaining(message),
    });
  });

effectTest("host mount boot refuses both local Reading and Act kind mismatches", () =>
  Effect.gen(function* () {
    expect(() => Reflect.apply(requireHostMount, undefined, ["POST", "/pe/history"])).toThrow();
    yield* bootHostMount("GET", "/pe/history", "Reading");
    yield* bootHostMount("POST", "/pe/history", "Act");
    yield* expectMountRefusal(bootHostMount("GET", "/pe/history", "Act"), "declares a Reading");
    yield* expectMountRefusal(bootHostMount("POST", "/pe/history", "Reading"), "declares an Act");
  }),
);

effectTest("host mount boot accepts captures only as File routes", () =>
  Effect.gen(function* () {
    for (const path of ["/captures/*", "/captures/:asset"] as const) {
      yield* bootHostMount("GET", path, "File");
      yield* expectMountRefusal(bootHostMount("GET", path, "Reading"), "declares a File");
    }
    expect(() => requireHostMount("*", "/*", "Reading", "recorded-spa")).toThrow("declares a File");
  }),
);

async function waitFor<T>(fn: () => Promise<T | null>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value != null) return value;
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test("host boundary: service file, status, static SPA, /pe routes, graceful shutdown", async () => {
  const localAppData = mkdtempSync(join(tmpdir(), "pe-host-boundary-"));
  const webDir = mkdtempSync(join(tmpdir(), "pe-host-web-"));
  writeFileSync(join(webDir, "index.html"), "<!doctype html><title>pe-spa</title>");
  writeFileSync(join(webDir, "a.txt"), "alpha");

  const prevLocalAppData = process.env.LOCALAPPDATA;
  const prevProductHome = process.env.PE_TOOLS_PRODUCT_HOME;
  const prevWebDist = process.env.PE_TOOLS_WEB_DIST;
  process.env.LOCALAPPDATA = localAppData;
  process.env.PE_TOOLS_PRODUCT_HOME = join(localAppData, "content");
  process.env.PE_TOOLS_WEB_DIST = webDir;
  const hostOwnership = resolveDesktopHostConfig();
  // appBase is resolved the same way the running host resolves it (LOCALAPPDATA now = temp).
  const appBase = hostOwnership.rootPath;

  // effect-edge: island, phase 5
  const latch = Effect.runSync(Deferred.make<void>());
  // effect-edge: island, phase 5
  const handle = Effect.runSync(Deferred.make<ServiceHostHandle>());
  const program = Effect.scoped(
    Effect.gen(function* () {
      const HttpLive = makeHttpLive({
        config: hostOwnership,
        capabilities: { revit: true },
        port: 0,
        lifecycle: { latch, handle },
        webRoot: webDir,
      });
      yield* Effect.raceFirst(Layer.launch(HttpLive), Deferred.await(latch));
    }),
  );

  // effect-edge: island, phase 5
  const done = Effect.runPromise(program);

  try {
    // A published service file precedes terminal context creation. The host's handle signals
    // completed acquisition; retain the independent file read below as the boundary assertion.
    await Promise.race([
      // effect-edge: island, phase 5
      Effect.runPromise(Deferred.await(handle)),
      done.then(() => {
        throw new Error("Host exited before readiness");
      }),
    ]);
    // (1) service file exists with the ACTUAL bound port + token.
    const file = await waitFor(() => readServiceFile(appBase, hostOwnership.serviceName));
    expect(file.port).toBeGreaterThan(0);
    expect(reveal(file.token)).toMatch(/^[0-9a-f-]{36}$/);
    expect(file.pid).toBe(process.pid);
    expect(file.lane).toBe("dev");

    const base = `http://127.0.0.1:${file.port}`;
    const terminal = readFileSync(
      hostContextTokenPath(hostOwnership.rootPath, hostOwnership.serviceName),
      "utf8",
    );

    // (2) GET /host/status → 200 (confirms the recorded port is the real bound one).
    const status = await fetch(`${base}/host/status`);
    expect(status.status).toBe(200);
    expect(((await status.json()) as { lane?: string }).lane).toBe("dev");

    // Discovery uses the same selector surface as /call and echoes its resolved identity so
    // typegen can reject an accidental dev-vs-installed lane mismatch.
    const ops = await fetch(`${base}/ops`, {
      headers: { [HOST_RPC_BRIDGE_SESSION_HEADER]: "missing-attachment" },
    });
    expect(ops.status).toBe(200);
    expect(await ops.json()).toMatchObject({
      bridgeCatalogError: "The exact bridge attachment is no longer available",
    });

    // Naming no session serves the static catalog and says why; the host never picks a Revit.
    const unnamedOps = await fetch(`${base}/ops`);
    expect(unnamedOps.status).toBe(200);
    expect(await unnamedOps.json()).toMatchObject({
      bridgeCatalogError: expect.stringContaining("session-required"),
    });
    expect(await (await fetch(`${base}/ops`)).json()).not.toHaveProperty("bridgeSessionId");

    const conflictingOps = await fetch(`${base}/ops?session=other-attachment`, {
      headers: { [HOST_RPC_BRIDGE_SESSION_HEADER]: "missing-attachment" },
    });
    expect(conflictingOps.status).toBe(400);

    // (2b) /call envelope rejects unknown top-level body keys. A `bridgeSessionId` in the body
    // once silently mis-routed to the user's live Revit — it must 400 and point at the header.
    const misTargeted = await fetch(`${base}/call`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pe-context": terminal },
      body: JSON.stringify({ key: "host.status", bridgeSessionId: "session-abc" }),
    });
    expect(misTargeted.status).toBe(400);
    const misTargetedBody = (await misTargeted.json()) as { error: { message: string } };
    expect(misTargetedBody.error.message).toContain("bridgeSessionId");
    expect(misTargetedBody.error.message).toContain(HOST_RPC_BRIDGE_SESSION_HEADER);

    // A clean TS-only envelope still passes the key gate (no Revit session → Disconnected, not 400).
    const cleanCall = await fetch(`${base}/call`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pe-context": terminal },
      body: JSON.stringify({ key: "host.status" }),
    });
    expect(cleanCall.status).toBe(200);

    const call = (key: string, headers?: Record<string, string>) =>
      fetch(`${base}/call`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-pe-context": terminal, ...headers },
        body: JSON.stringify({ key }),
      });

    const ribbon = await call("toolbar.ribbon.read");
    expect.soft(ribbon.status, "toolbar.ribbon.read").toBe(200);
    if (ribbon.ok) {
      const data = Schema.decodeUnknownSync(ribbonReadDataSchema)(await ribbon.json());
      expect(data.projectHome).toBe("no-project");
      expect(data.tiers.map(({ tier }) => tier).sort()).toEqual(["firm", "project", "user"]);
    }

    const summary = await call("bridge.sessions.summary");
    expect.soft(summary.status, "bridge.sessions.summary").toBe(200);
    if (summary.ok) {
      const data = Schema.decodeUnknownSync(hostSessionSummaryDataSchema)(await summary.json());
      expect(data).toMatchObject({
        bridgeIsConnected: false,
        sessionId: null,
        activeDocument: null,
        openDocumentCount: 0,
      });
    }

    const absentSession = await call("bridge.sessions.summary", {
      [HOST_RPC_BRIDGE_SESSION_HEADER]: "missing-attachment",
    });
    expect(absentSession.status).toBe(503);
    expect(await absentSession.json()).toMatchObject({
      error: { message: "No connected Revit session matches the requested selector." },
    });
    const absentDocument = await call("toolbar.ribbon.read", {
      [HOST_RPC_DOCUMENT_KEY_HEADER]: "doc-missing",
    });
    expect(absentDocument.status).toBe(409);
    expect(await absentDocument.json()).toMatchObject({
      error: { message: expect.stringContaining("The requested document opening is unavailable.") },
    });

    for (const { key, effect } of builtinLocalCatalog) {
      if (effect === "Read") continue;
      const mutation = await call(key);
      expect(mutation.status, key).toBe(409);
      expect(mutation.headers.get("x-pe-refusal"), key).toBe("operation.mutation");
    }

    // (3) static: /a.txt serves, and an unknown no-extension route falls back to index.html.
    const asset = await fetch(`${base}/a.txt`);
    expect(asset.status).toBe(200);
    expect(await asset.text()).toBe("alpha");

    const spa = await fetch(`${base}/some/spa/route`, { headers: { accept: "text/html" } });
    expect(spa.status).toBe(200);
    expect(await spa.text()).toContain("pe-spa");
    const opsPage = await fetch(`${base}/ops`, { headers: { accept: "text/html" } });
    expect(opsPage.status).toBe(200);
    expect(opsPage.headers.get("cache-control")).toBe("no-cache");
    expect(await opsPage.text()).toContain("pe-spa");

    // (4) the /pe JSON contract responds cleanly through the host boundary.
    const features = await fetch(`${base}/pe/features`, {
      headers: { "x-pe-context": terminal },
    });
    expect(features.status).toBe(200);
    expect(features.headers.get("content-type")).toContain("application/json");
    expect(await features.json()).toHaveProperty("features");

    // (5) the release readout is lane-truthful: a source-lane host reports no installed release.
    const installStatus = await fetch(`${base}/host/install`);
    expect(installStatus.status).toBe(200);
    expect(await installStatus.json()).toMatchObject({ installed: false, releaseVersion: null });

    // (6) the tray's Open window needs the claim token too; without it nothing is spawned.
    const window = await fetch(`${base}/admin/window`, { method: "POST" });
    expect(window.status).toBe(403);

    // (7) graceful shutdown: the SDK claim token authorizes, then the server stops + file deleted.
    const shutdown = await fetch(`${base}/admin/shutdown`, {
      method: "POST",
      headers: {
        "x-pe-service-token": reveal(file.token),
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(shutdown.status).toBe(200);

    await done; // scope teardown: graceful server close + service-file delete.

    expect(await readServiceFile(appBase, hostOwnership.serviceName)).toBeNull();
    await expect(fetch(`${base}/host/status`)).rejects.toBeDefined();
  } finally {
    // effect-edge: island, phase 5
    Effect.runSync(Deferred.succeed(latch, undefined));
    await done.catch(() => {});
    if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocalAppData;
    if (prevProductHome === undefined) delete process.env.PE_TOOLS_PRODUCT_HOME;
    else process.env.PE_TOOLS_PRODUCT_HOME = prevProductHome;
    if (prevWebDist === undefined) delete process.env.PE_TOOLS_WEB_DIST;
    else process.env.PE_TOOLS_WEB_DIST = prevWebDist;
    rmSync(localAppData, { recursive: true, force: true });
    rmSync(webDir, { recursive: true, force: true });
  }
}, 30_000);

function peMounts() {
  return peCoreRoutes(
    createPeRoutes({
      registrations: [],
      // Boot refusals fire before any Work is touched: a recorded source that refuses every read.
      workspace: new RouteWorkspace({
        registrations: [],
        recorded: {
          begin: () => ({ ok: false, error: Error("no Work in this test") }),
          read: () => Promise.reject(Error("no Work in this test")),
          feed: () => Promise.reject(Error("no Work in this test")),
        },
      }),
    }),
    async () => ({}),
  );
}

async function expectBootRefusal(
  web: {
    handler: (request: Request, context: Context.Context<RequestIdentity>) => Promise<Response>;
    dispose: () => Promise<void>;
  },
  error: string,
) {
  try {
    await expect(
      web.handler(
        new Request("http://host/absent"),
        Context.make(RequestIdentity, {
          caller: { kind: "anonymous" },
          requestId: crypto.randomUUID(),
          readOnly: true,
        }),
      ),
    ).rejects.toThrow(new Error(error));
  } finally {
    await web.dispose();
  }
}

test("boot refuses an undeclared Pe route", async () => {
  const added = "test.unsealed";
  Object.defineProperty(httpRoutes, added, {
    configurable: true,
    enumerable: true,
    value: { ...httpRoutes["work.list"], path: "/pe/test-unsealed" },
  });
  try {
    await expectBootRefusal(
      HttpRouter.toWebHandler(peMounts()),
      "Undeclared host route: GET /pe/test-unsealed",
    );
  } finally {
    Reflect.deleteProperty(httpRoutes, added);
  }
});

test("boot refuses a declared Pe route without a linked policy", async () => {
  const entries = linkedCatalog().entries as Map<string, unknown>;
  const saved = entries.get("route:work.list");
  expect(saved).toBeDefined();
  entries.delete("route:work.list");
  try {
    await expectBootRefusal(HttpRouter.toWebHandler(peMounts()), "Unsealed host route: work.list");
  } finally {
    if (saved !== undefined) entries.set("route:work.list", saved);
  }
});

test("boot refuses a Work Act declared as a Reading", async () => {
  const route = peRoutes["work.apply"];
  const effect = route.catalog.effect;
  Object.defineProperty(route.catalog, "effect", { value: "Read" });
  try {
    await expectBootRefusal(
      HttpRouter.toWebHandler(peMounts()),
      "Host route 'work.apply' declares Read for an Act",
    );
  } finally {
    Object.defineProperty(route.catalog, "effect", { value: effect });
  }
});

test("boot refuses an undeclared Pages route", async () => {
  const added = "page.unsealed";
  Object.defineProperty(httpRoutes, added, {
    configurable: true,
    enumerable: true,
    value: { ...httpRoutes["page.append"], path: "/pe/pages/:slug/unsealed" },
  });
  try {
    await expectBootRefusal(
      HttpRouter.toWebHandler(
        pagesRoute().pipe(
          Layer.provide(desktopHostLayer(resolveDesktopHostConfig())),
          Layer.provide(
            Layer.succeed(
              HttpServer.HttpServer,
              HttpServer.make({
                address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 0),
                serve: () => Effect.void,
              }),
            ),
          ),
        ),
      ),
      "Undeclared host route: POST /pe/pages/:slug/unsealed",
    );
  } finally {
    Reflect.deleteProperty(httpRoutes, added);
  }
});
