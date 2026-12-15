/**
 * SCT-75's real in-process host: real HTTP, real SQLite, real fleet intake and a real service
 * receipt. Revit is replaced only at the transport, by a bridge-frame peer that answers each
 * `POST /op/run` with the verdict a case installs and records every dispatch. With `webRoot`, the
 * host also serves the built web app, for the browser lane.
 */
import { NodeHttpServer } from "@effect/platform-node";
import { documentKeySchema, type DocumentKey } from "@pe/host-contracts/agent";
import {
  HOST_CONTEXT_HEADER,
  HOST_CONTEXT_VARIABLE,
  hostProcessIdentity,
} from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import {
  type ServiceHostHandle,
  serviceCredentials,
} from "@pe/host-contracts/node/service-credentials";
import { productRoot, stateTree } from "@pe/host-contracts/node/service-identity";

import { RevitFleet, RevitTransport, type RevitRoster, type RevitSessionRef } from "@pe/host-core";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";

import { Context, Deferred, Effect, Layer, Queue, Scope, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { once } from "node:events";

import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "vite-plus/test";

import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { makePeAppLayer } from "../src/app.ts";
import { desktopHostLayer } from "../src/compose.ts";
import {
  desktopPeDbPath,
  resolveDesktopHostConfig,
  toDesktopCapabilities,
} from "../src/desktop-config.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { type DesktopReadRuntime } from "../src/reads/desktop-reads.ts";

import { settle } from "./effect-test.ts";

export const evidence = (line: object) => {
  const text = JSON.stringify(line);
  console.log("sct75.control", text);
  if (process.env.SCT75_EVIDENCE) appendFileSync(process.env.SCT75_EVIDENCE, text + "\n");
};
export const KEY: DocumentKey = documentKeySchema.parse("sct75-model");
export const READ = "revit.detail.element-digest-diff";
const encoder = new TextEncoder();
export const fenceOf = (t: string) => ({
  incarnationId: `inc-${t}`,
  openId: `open-${t}`,
  keyEpoch: 1,
});
const ref = (t: string, pid: number): RevitSessionRef => ({
  sessionId: `revit-${t}`,
  process: { id: pid, startUtcUnixMs: 1_700_000_000_000 + pid, instanceId: t },
  year: 2026,
  sdkSessionId: `sdk-${t}`,
  buildStamp: "sct75",
  selector: { lane: "dev", serviceName: `sct75-${t}`, sourceRoot: null, installedRoot: null },
});
const snapshot = (t: string, openId = fenceOf(t).openId, seq = 1) =>
  JSON.stringify({
    event: "snapshot",
    incarnationId: fenceOf(t).incarnationId,
    seq,
    documents: [
      {
        openId,
        key: KEY,
        fence: { ...fenceOf(t), openId },
        title: "Model.rvt",
        path: `C:/models/${t}/Model.rvt`,
        isActive: true,
        isFamilyDocument: false,
        changeRevision: 1,
        projectHome: null,
      },
    ],
  });

export type Wire = { requestId: string; key: string; target: unknown };
/** What the peer answers one `POST /op/run`: an HTTP status and a bridge op frame. */
export type Answer = { status: number; frame: object };
export type Reply = (sent: Wire) => Answer | Promise<Answer>;

export async function boot(options: { webRoot?: string | null } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pe-sct75-"));
  const stateDir = join(root, "state");
  const userHome = join(root, "user-home");
  const firmHome = join(root, "shared-drive", "Software", "Pe.Tools");
  for (const dir of [stateDir, userHome, firmHome]) mkdirSync(dir, { recursive: true });
  // The action client's Node outbox lives under the runtime root, owned by the terminal context.
  const ENV = [
    "PE_TOOLS_PRODUCT_HOME",
    "PE_TOOLS_SHARED_ROOT",
    "PE_HOST_RUNTIME_ROOT",
    HOST_CONTEXT_VARIABLE,
  ] as const;
  const previous = ENV.map((name) => process.env[name]);
  process.env.PE_TOOLS_PRODUCT_HOME = userHome;
  process.env.PE_TOOLS_SHARED_ROOT = firmHome;
  process.env.PE_HOST_RUNTIME_ROOT = stateDir;

  const sent: Array<Wire & { session: string }> = [];
  let reply: Reply = (w) => ({ status: 200, frame: { ...w, verdict: "ok", result: null } });
  const rosters = await settle(Queue.unbounded<RevitRoster>());
  const feeds = new Map<string, Queue.Queue<string>>();
  for (const t of ["a", "c"]) feeds.set(`revit-${t}`, await settle(Queue.unbounded<string>()));
  // A holds the document; C is connected but never reports its documents, so the fleet's
  // document list stays incomplete and a bare key cannot be admitted.
  await settle(
    Queue.offer(rosters, { sessions: [ref("a", 7501), ref("c", 7503)], complete: true }),
  );
  await settle(Queue.offer(feeds.get("revit-a")!, snapshot("a")));
  const transport = Layer.succeed(
    RevitTransport,
    RevitTransport.of({
      roster: Stream.fromQueue(rosters),
      events: (sessionId) => Stream.fromQueue(feeds.get(sessionId)!),
      exchange: (session, request) =>
        Effect.promise(async () => {
          const { key, requestId, target } = JSON.parse(request.body ?? "{}");
          if (request.method !== "POST" || request.path !== "/op/run")
            return { status: 404, body: encoder.encode("{}") };
          sent.push({ session, key, requestId, target });
          const { status, frame } = await reply({ requestId, key, target });
          return { status, body: encoder.encode(JSON.stringify(frame)) };
        }),
    }),
  );

  const owner = resolveDesktopHostConfig();
  const config = {
    ...owner,
    rootPath: stateDir,
    stateTree: () => stateTree(stateDir),
  };
  const dbPath = desktopPeDbPath(config);
  const scope = Scope.makeUnsafe();
  const server = createServer();
  let port = 0;
  const handle = Deferred.makeUnsafe<ServiceHostHandle>();
  const readRuntime: DesktopReadRuntime = {};
  const coreLayer = desktopHostLayer(config, {
    readRuntime,
    ports: {
      authorityDb: { path: dbPath },
      cacheDb: { path: join(stateDir, "cache.db") },
      blobs: { rootDir: join(stateDir, "blobs") },
      revitTransportLayer: transport,
      principalVerifier: { port: () => port },
    },
  });
  const { routes, services } = makePeAppLayer(
    {
      config,
      coreLayer,
      readRuntime,
      capabilities: { ...toDesktopCapabilities(config), revit: true },
      lifecycle: { handle },
      webRoot: options.webRoot ?? null,
    },
    () => port,
  );
  const ctx = await settle(
    Layer.build(
      services.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeHttpServer.layerHttpServices, coreLayer)),
      ),
    ).pipe(Scope.provide(scope)),
  );
  const serviceLayer = Layer.succeedContext(ctx);
  const http = await settle(
    HttpRouter.toHttpEffect(routes.pipe(Layer.provide(serviceLayer))).pipe(Scope.provide(scope)),
  );
  server.on(
    "request",
    await settle(NodeHttpServer.makeHandler(http, { scope }).pipe(Effect.provide(serviceLayer))),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  port = (server.address() as { port: number }).port;
  // A real service receipt, as a running host leaves one: the CLI trusts only this address.
  const claimed = await serviceCredentials.claimServiceHost(productRoot(owner), {
    name: config.serviceName,
    port,
    version: "0.0.0-test",
    lane: config.lane,
    sourceRoot: config.sourceRoot ?? undefined,
    executablePath: process.execPath,
    shutdown: hostProcessIdentity.shutdownPath,
    health: hostProcessIdentity.healthPath,
    policy: { evicts: [] },
  });
  if (!claimed.claimed) throw new Error("the test host could not claim its service receipt");
  Deferred.doneUnsafe(handle, Effect.succeed(claimed.handle));

  const fleet = Context.get(ctx, RevitFleet);
  const roster = () => settle(fleet.roster);
  await expect
    .poll(async () => (await roster()).documents.some((d) => d.sessionId === "revit-a"))
    .toBe(true);
  const token = mintContext({ kind: "human", via: "cli" });
  process.env[HOST_CONTEXT_VARIABLE] = reveal(token);
  const auth = { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(token) };
  return {
    ctx,
    dbPath,
    stateDir,
    fleet,
    sent,
    roster,
    auth,
    base: `http://127.0.0.1:${port}`,
    answer: (next: Reply) => {
      reply = next;
    },
    /** A's document closes and reopens under a new opening; resolves once the fleet sees it. */
    reopen: async (openId: string, seq: number) => {
      await settle(Queue.offer(feeds.get("revit-a")!, snapshot("a", openId, seq)));
      await expect
        .poll(async () => (await roster()).documents.find((d) => d.sessionId === "revit-a"))
        .toMatchObject({ act: { fence: { openId } } });
    },
    close: async () => {
      retireContext(token);
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      await settle(Scope.close(scope, Effect.exit(Effect.void) as never));
      await claimed.handle.release();
      ENV.forEach((name, i) => {
        if (previous[i] === undefined) delete process.env[name];
        else process.env[name] = previous[i];
      });
      closeSharedPeDb(dbPath);
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {}
    },
  };
}
export type H = Awaited<ReturnType<typeof boot>>;

export const frame =
  (verdict: string, extra: object = {}) =>
  (w: Wire): Answer => ({
    status: 200,
    frame: { requestId: w.requestId, key: w.key, verdict, ...extra },
  });
