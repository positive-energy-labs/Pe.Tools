import { admittedRequestIdentity, RequestIdentity } from "@pe/host-internal/request-identity";
import { memoryLanding } from "@pe/runtime";
import { HttpRouter } from "effect/http";
import { httpRoutes } from "@pe/agent-contracts/pe-api";
import { createPeRoutes, peCoreRoutes } from "../src/pe-routes.ts";
import { hostState } from "../src/host-ownership.ts";
import { testInputContext } from "./effect-test.ts";
import { ActionJournalService } from "../src/receipt-services.ts";
import { readFileSync } from "node:fs";
import { hostContextTokenPath } from "@pe/host-contracts/service-identity";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Deferred, Effect, Layer } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { HOST_RPC_BRIDGE_SESSION_HEADER } from "@pe/host-contracts/operation-types";
import { makeHttpLive } from "../src/app.ts";
import { hostOwnership } from "../src/host-ownership.ts";

import type { ServiceHostHandle } from "@pe/host-contracts/pe-service-host";
import { readServiceFile } from "@pe/host-contracts/pe-service";

vi.mock("../src/pe-revit-launch.ts", async (original) => ({
  ...(await original<typeof import("../src/pe-revit-launch.ts")>()),
  peRevitLauncher: () => ({ cmd: process.execPath, args: [] }),
}));

/**
 * The one vertical boundary test (owner's philosophy: one seam test, no unit sprawl). It boots the
 * real `makeHttpLive` composition on an ephemeral port, then asserts the whole seam: service file,
 * status, static SPA fallback, the host-owned `/pe` routes, and graceful token-authorized shutdown.
 */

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
  // appBase is resolved the same way the running host resolves it (LOCALAPPDATA now = temp).
  const appBase = hostOwnership.rootPath;

  // effect-edge: island, phase 5
  const latch = Effect.runSync(Deferred.make<void>());
  // effect-edge: island, phase 5
  const handle = Effect.runSync(Deferred.make<ServiceHostHandle>());
  const program = Effect.scoped(
    Effect.gen(function* () {
      const HttpLive = makeHttpLive({
        inputs: testInputContext(),
        capabilities: { revit: true },
        port: 0,
        lifecycle: { latch, handle },
        webRoot: webDir,
      }).pipe(Layer.provide(ActionJournalService.live(null)));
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
    expect(file.token).toMatch(/^[0-9a-f-]{36}$/);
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

    // (3) static: /a.txt serves, and an unknown no-extension route falls back to index.html.
    const asset = await fetch(`${base}/a.txt`);
    expect(asset.status).toBe(200);
    expect(await asset.text()).toBe("alpha");

    const spa = await fetch(`${base}/some/spa/route`, { headers: { accept: "text/html" } });
    expect(spa.status).toBe(200);
    expect(await spa.text()).toContain("pe-spa");

    // (4) the host-owned harness surface answers at its absolute path.
    const access = await fetch(`${base}/pe/providers`);
    expect(access.status).toBe(200);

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
        "x-pe-service-token": file.token,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(shutdown.status).toBe(200);

    // Host bootstrap config belongs to the agent's machine state, outside content homes.
    expect(
      await waitFor(async () => {
        try {
          return readFileSync(join(hostState().agent, ".codex", "config.toml"), "utf8");
        } catch {
          return null;
        }
      }),
    ).toContain("Written by Pea");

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

test("the recording HTTP layer refuses to boot a door without a policy declaration", async () => {
  const added = "test.unsealed";
  Object.defineProperty(httpRoutes, added, {
    configurable: true,
    enumerable: true,
    value: { ...httpRoutes["work.list"], path: "/pe/test-unsealed" },
  });
  const routes = peCoreRoutes(
    createPeRoutes({
      registrations: [],
      store: {
        ...memoryLanding(),
        getState: async () => null,
        moveState: async () => false,
        setState: async () => {},
      },
    }),
    async () => ({}),
  );
  const web = HttpRouter.toWebHandler(routes);
  try {
    await expect(
      web.handler(
        new Request("http://host/absent"),
        Context.make(RequestIdentity, admittedRequestIdentity({ kind: "anonymous" }, {})),
      ),
    ).rejects.toThrow(/test.unsealed/);
  } finally {
    await web.dispose();
    Reflect.deleteProperty(httpRoutes, added);
  }
});
