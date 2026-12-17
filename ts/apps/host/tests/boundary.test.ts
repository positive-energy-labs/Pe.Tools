import { httpRoutes } from "@pe/host-contracts/agent/pe-api";
import { isReadEffect } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { hostContextTokenPath } from "@pe/host-contracts/node/service-identity";
import {
  builtinLocalCatalog,
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
  builtinLocalSchemas,
} from "@pe/host-contracts/operation-types";
import { RequestIdentity } from "@pe/host-core";
import { linkedCatalog, peRoutes } from "@pe/product-catalog/catalog";
import { Cause, Context, Effect, Exit, Layer, Schema } from "effect";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import { NetAddress } from "effect/net";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vite-plus/test";
import { exited, stopOwned } from "../../../tests/e2e/owned-runtime.ts";
import { requireHostMount } from "../src/command-registry.ts";
import { desktopHostLayer } from "../src/compose.ts";
import { desktopPeDbPath, resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { httpProblems } from "../src/http-problems.ts";
import { pagesRoute } from "../src/pages-route.ts";
import { addPeHttpRoutes } from "../src/pe-routes.ts";
import { serviceCredentials } from "@pe/host-contracts/node/service-credentials";
import { effectTest } from "./effect-test.ts";

/**
 * The one vertical boundary test (owner's philosophy: one seam test, no unit sprawl). It boots the
 * built host plugin on an ephemeral port, then asserts the whole seam: service file,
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

  writeFileSync(
    join(webDir, "pe-web-build.json"),
    JSON.stringify({ service: hostOwnership.serviceName }),
  );
  const host = spawn(process.execPath, ["scripts/run-t3-pe.ts"], {
    cwd: join(import.meta.dirname, ".."),
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { ...process.env, PE_NO_WEB: undefined },
    windowsHide: true,
  });
  let log = "";
  const capture = (chunk: Buffer) => {
    log = (log + chunk).slice(-12_000);
  };
  host.stdout!.on("data", capture);
  host.stderr!.on("data", capture);
  try {
    const contextPath = hostContextTokenPath(hostOwnership.rootPath, hostOwnership.serviceName);
    await expect
      .poll(
        () => {
          if (host.exitCode !== null) throw Error(`T3 exited at startup: ${log}`);
          return existsSync(contextPath);
        },
        { timeout: 90_000 },
      )
      .toBe(true);
    // (1) service file exists with the ACTUAL bound port + token.
    const file = await waitFor(() =>
      serviceCredentials.readServiceFile(appBase, hostOwnership.serviceName),
    );
    expect(file.port).toBeGreaterThan(0);
    expect(reveal(file.token)).toMatch(/^[0-9a-f-]{36}$/);
    expect(log).toContain(`Plugin host pid=${file.pid}\n`);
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
      const data = Schema.decodeUnknownSync(builtinLocalSchemas["toolbar.ribbon.read"].response)(
        await ribbon.json(),
      );
      expect(data.projectHome).toBe("no-project");
      expect(data.tiers.map(({ tier }) => tier).sort()).toEqual(["firm", "project", "user"]);
    }

    const summary = await call("bridge.sessions.summary");
    expect.soft(summary.status, "bridge.sessions.summary").toBe(200);
    if (summary.ok) {
      const data = Schema.decodeUnknownSync(
        builtinLocalSchemas["bridge.sessions.summary"].response,
      )(await summary.json());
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

    // /call reads what rolls back (TransactRead) as it reads a Read; every other builtin is a mutation.
    for (const { key, effect } of builtinLocalCatalog) {
      if (isReadEffect(effect)) continue;
      const mutation = await call(key);
      expect(mutation.status, key).toBe(409);
      expect(mutation.headers.get("x-pe-refusal"), key).toBe("operation.mutation");
    }
    // A document read with no document named is a typed refusal, never a host failure.
    const untargeted = await call("rehearsal.run");
    expect(untargeted.status).toBe(409);
    expect(untargeted.headers.get("x-pe-refusal")).toBe("read.target");

    // (3) The plugin serves static bytes and falls back to the SPA on a Pe navigation.
    const asset = await fetch(`${base}/a.txt`);
    expect(asset.status).toBe(200);
    expect(await asset.text()).toBe("alpha");

    const spa = await fetch(`${base}/work/fans`, { headers: { accept: "text/html" } });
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

    await exited(host, 15_000);
    expect(host.exitCode).toBe(0);
    const db = new DatabaseSync(desktopPeDbPath(hostOwnership), { readOnly: true });
    try {
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM host_fact WHERE json_extract(payload_json, '$.body.event') = 'app_boot'",
          )
          .get()?.count,
      ).toBe(1);
    } finally {
      db.close();
    }
    expect(await serviceCredentials.readServiceFile(appBase, hostOwnership.serviceName)).toBeNull();
    await expect(fetch(`${base}/host/status`)).rejects.toBeDefined();
  } finally {
    if (host.connected) host.disconnect();
    await exited(host, 15_000).catch(() => stopOwned(host));
    if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocalAppData;
    if (prevProductHome === undefined) delete process.env.PE_TOOLS_PRODUCT_HOME;
    else process.env.PE_TOOLS_PRODUCT_HOME = prevProductHome;
    if (prevWebDist === undefined) delete process.env.PE_TOOLS_WEB_DIST;
    else process.env.PE_TOOLS_WEB_DIST = prevWebDist;
    rmSync(localAppData, { recursive: true, force: true });
    rmSync(webDir, { recursive: true, force: true });
  }
}, 120_000);

function peMounts() {
  return HttpRouter.use((router) =>
    addPeHttpRoutes(router, {
      pe: async () => {
        throw Error("Boot refusal expected before dispatch");
      },
    }),
  ).pipe(Layer.provide(httpProblems));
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
