import type { ServiceHostHandle } from "@pe/host-contracts/node/service-credentials";
import { NodeHttpServer } from "@effect/platform-node";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { ReadDoor, Refused, RequestIdentity, RhvacRunner } from "@pe/host-core";
import { readRhvacFile } from "@pe/host-internal/rhvac-file";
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
import { type DesktopReadRuntime } from "../src/reads/desktop-reads.ts";
import { selectedAct, settle, settleExit } from "./effect-test.ts";

function withTempDir<T>(prefix: string, run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return run(dir).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

test.skipIf(process.platform === "win32")(
  "a load report refuses off Windows and says why",
  async () => {
    await withTempDir("pe-loads-report-", async (dir) => {
      const path = join(dir, "report.r10");
      writeFileSync(path, "report");
      const { sourceRoot, rootPath } = resolveDesktopHostConfig();
      const refused = await settle(
        readRhvacFile(path).pipe(
          Effect.provide(desktopRhvacRunnerLayer({ sourceRoot, rootPath })),
          Effect.flip,
        ),
      );
      expect(refused).toMatchObject({ problem: "rhvac.unavailable", status: 501 });
      expect(refused.message).toContain("needs Windows");
    });
  },
);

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
