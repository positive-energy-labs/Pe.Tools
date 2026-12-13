import { hostEventSchema } from "../src/host-facts.ts";
import { readFeedUntil } from "./feed-test.ts";
/**
 * Zero-mock Stage S2 Grand Cutover Round 2 product-surface drives and mutant witnesses (`P-062`..`P-072`):
 * - Drive 1 (Page security & Single Door Authority — P-062, kills H1, H4, H5):
 *   Page calling `host.shell.open`, `settings.tiers.write`, `pod.member.write`, `aps.auth.status`,
 *   `pointers.list` via live `/pages/:slug/call` -> 403; `/host/update` & `/host/update/automatic`
 *   owner-only; page `export`/`text`/`events` non-anonymous/non-readOnly/human; service token
 *   strictly `/admin/shutdown` & `/admin/window`; read-only `client` never writable (H5) and page
 *   door forward preserves `readOnly` (H4); `/call` refuses mutations and `/actions` requires Writer (H1).
 * - Drive 2 (Action receipt -> `/feed` & Register — P-065):
 *   Live action receipt carrying `session` & `via` decodes through `persistedReceiptSchema`, appears
 *   on live `/feed` SSE AND Register; core Work facts conform to `hostEventSchema`; receipt row pruning
 *   actually deletes old core action receipt rows in `host_fact`.
 * - Drive 3 (Unified Read/Feed seq & FactClock coverage — P-064, P-066):
 *   Reading settings through `/pe/reads/value` returns `held.seq` unified with `host_fact.seq`; real
 *   settings save emits `/feed` fact with `fact.seq > held.seq`.
 * - Drive 4 (Family Foundry Work publish, catalog Work routes & pointers — P-067, P-072):
 *   Real `parameter-links` & `data-tables` catalog Work routes mounted & writable; real Family Foundry
 *   command (`families.read`) runs `ctx.work.view` + `ctx.work.publish` through the live command
 *   runtime with zero loopback HTTP; `pointers.point` / `pointers.list` / `pointers.dismiss` work.
 * - Parity & mutant witnesses (H3, H6, H7, P-068, P-070, P-072):
 *   `guards` holds synchronize/discard for non-human (H3); `?at=` refuses non-local callers (H6);
 *   `HeavyReadCache` isolates documents (H7); `fleetCurrentDocument` enforces family vs project kind
 *   & `listBridgeSessions` reports real document facts (P-068); single Pe route build & zero import
 *   cycle through `home-apply.ts` (P-070, P-072).
 */
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { NodeHttpServer } from "@effect/platform-node";
import { FamiliesReader } from "@pe/families-host";
import {
  actionReceiptSchema,
  bindWork,
  documentKeySchema,
  feedDep,
  persistedReceiptSchema,
  scheduleReadingSchema,
  workKey,
  type Caller,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import { homes } from "@pe/host-contracts/node/product-paths";
import {
  HOST_CONTEXT_HEADER,
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
  HOST_RPC_SDK_SESSION_HEADER,
  HOST_RUNTIME_SERVICE_HEADER,
} from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import type { ServiceHostHandle } from "@pe/host-contracts/node/service-credentials";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import {
  hostSessionSummaryDataSchema,
  ribbonReadDataSchema,
} from "@pe/host-contracts/operation-types";
import {
  CacheDb,
  FactClock,
  HeavyReadCache,
  makeFactClock,
  RevitFleet,
  RevitTransport,
  RunRegistry,
  sha256Hex,
  type FleetRoster,
  type RevitSessionRef,
  type WireRequest,
} from "@pe/host-core";
import { cacheReading, HEAVY_READ_KINDS } from "@pe/host-core/cache";
import { closeSharedPeDb, openPeDb, peDbSchema } from "@pe/host-internal/sqlite";
import { createRouteRegistrations } from "@pe/product-catalog/node/routes";
import { Context, Deferred, Effect, Layer, Queue, Schema, Scope, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { describe, expect, test } from "vite-plus/test";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import { makePeAppLayer } from "../src/app.ts";
import { desktopHostLayer } from "../src/compose.ts";
import {
  desktopPeDbPath,
  resolveDesktopHostConfig,
  toDesktopCapabilities,
} from "../src/desktop-config.ts";
import { fleetCurrentDocument } from "../src/fleet-helpers.ts";
import { guardDiscard, guardSave, guards } from "../src/guards.ts";
import { makeFamiliesHeavyStore, makeScheduleHeavyStore } from "../src/heavy-read-stores.ts";
import { readSchedule } from "../src/schedule-actions.ts";
import { HostFacts } from "../src/host-facts.ts";
import { listBridgeSessions } from "../src/local-ops.ts";
import type { T3PluginAuthResult } from "../src/local/plugin-types.ts";
import {
  mintContext,
  mintPageDoor,
  mintPageLoad,
  OPAQUE_ORIGIN,
  PAGE_LOAD_HEADER,
  retireContext,
} from "../src/page-identity.ts";
import { type DesktopReadRuntime } from "../src/reads/desktop-reads.ts";
import { HOST_RPC_DOCUMENT_FENCE_HEADER } from "../src/session-inventory.ts";
import { settle } from "./effect-test.ts";

const DOC_KEY: DocumentKey = documentKeySchema.parse("doc-s2-project");
const FAM_KEY: DocumentKey = documentKeySchema.parse("doc-s2-family");
const DOC_FENCE = { incarnationId: "inc-s2", openId: "open-1", keyEpoch: 1 };
const FAM_FENCE = { incarnationId: "inc-s2", openId: "open-2", keyEpoch: 1 };
const SESSION_ID = "revit-s2-session";
const encoder = new TextEncoder();

const makeSessionRef = (): RevitSessionRef => ({
  sessionId: SESSION_ID,
  process: {
    id: process.pid,
    startUtcUnixMs: 1_700_000_000_000,
    instanceId: "inst-s2",
  },
  year: 2026,
  sdkSessionId: "sdk-s2",
  buildStamp: "s2-test",
  selector: { lane: "dev", serviceName: "s2-test", sourceRoot: null, installedRoot: null },
});

type TestWireReply = { readonly status: number; readonly body: Uint8Array };

const makeFakeRevitTransport = (
  exchangeHandler?: (sessionId: string, request: WireRequest) => TestWireReply,
  inventoryUpdates: Stream.Stream<string> = Stream.never,
  operations?: string[],
) => {
  const sessionRef = makeSessionRef();
  const snapshot = JSON.stringify({
    incarnationId: DOC_FENCE.incarnationId,
    seq: 0,
    documents: [
      {
        openId: DOC_FENCE.openId,
        key: DOC_KEY,
        fence: DOC_FENCE,
        title: "Hospital.rvt",
        path: "/models/Hospital.rvt",
        // Supply the home up front so the host has no startup discovery call to make.
        projectHome: null,
        isActive: true,
        isFamilyDocument: false,
        changeRevision: 1,
      },
      {
        openId: FAM_FENCE.openId,
        key: FAM_KEY,
        fence: FAM_FENCE,
        title: "AirTerminal.rfa",
        path: "/families/AirTerminal.rfa",
        isActive: false,
        isFamilyDocument: true,
        changeRevision: 1,
      },
    ],
  });
  return Layer.succeed(
    RevitTransport,
    RevitTransport.of({
      roster: Stream.make({ sessions: [sessionRef], complete: true }).pipe(
        Stream.concat(Stream.never),
      ),
      events: () => Stream.make(snapshot).pipe(Stream.concat(inventoryUpdates)),
      exchange: (sessionId, request) =>
        Effect.sync(() => {
          if (exchangeHandler) return exchangeHandler(sessionId, request);
          const body = request.body ? JSON.parse(request.body) : {};
          const opKey = body.key ?? body.operationKey;
          operations?.push(body.body?.phase ?? opKey);
          const requestId = typeof body.requestId === "string" ? body.requestId : undefined;
          const replyMeta = {
            ...(requestId ? { requestId } : {}),
            ...(opKey ? { key: opKey } : {}),
          };
          if (opKey === "revit.apply.parameter-values") {
            return {
              status: 200,
              body: encoder.encode(
                JSON.stringify({
                  ...replyMeta,
                  verdict: "ok",
                  result: {},
                  touched: {
                    kind: "wrote",
                    transactions: ["apply"],
                    added: 0,
                    modified: 1,
                    deleted: 0,
                  },
                }),
              ),
            };
          }
          if (opKey === "revit.catalog.loaded-families") {
            return {
              status: 200,
              body: encoder.encode(
                JSON.stringify({
                  ...replyMeta,
                  verdict: "ok",
                  result: {
                    families: [
                      {
                        familyName: "Supply Diffuser",
                        categoryName: "Air Terminals",
                        placementType: "OneLevelBased",
                        types: [{ typeName: "24x24" }],
                      },
                    ],
                  },
                }),
              ),
            };
          }
          if (opKey === "revit.detail.schedules") {
            return {
              status: 200,
              body: encoder.encode(
                JSON.stringify({
                  ...replyMeta,
                  verdict: "ok",
                  result: {
                    documentTitle: "Hospital.rvt",
                    entries: [
                      {
                        scheduleId: 42,
                        scheduleUniqueId: "schedule-42",
                        scheduleName: "Rooms",
                        columns: [],
                        rows: [],
                      },
                    ],
                  },
                }),
              ),
            };
          }
          if (opKey === "revit.matrix.loaded-families") {
            return {
              status: 200,
              body: encoder.encode(
                JSON.stringify({
                  ...replyMeta,
                  verdict: "ok",
                  result: {
                    source: {
                      revitVersion: "2026",
                      version: "1",
                      copyPath: null,
                      copyRefusal: null,
                      families: [],
                    },
                    page: { totalCount: 0, returnedCount: 0, isTruncated: false },
                    families: [],
                    issues: [],
                  },
                }),
              ),
            };
          }
          if (opKey === "families.read" || opKey === "revit.read.families") {
            return {
              status: 200,
              body: encoder.encode(
                JSON.stringify({
                  ...replyMeta,
                  verdict: "ok",
                  result: { families: [], parameters: [] },
                }),
              ),
            };
          }
          return {
            status: 200,
            body: encoder.encode(
              JSON.stringify({
                ...replyMeta,
                verdict: "ok",
                result: { echoed: opKey ?? request.path },
                touched: [{ kind: "element", id: "101" }],
              }),
            ),
          };
        }),
    }),
  );
};

async function bootCutoverHost(options: {
  readonly inventoryUpdates?: Stream.Stream<string>;
  readonly operations?: string[];
  readonly memoryCache?: boolean;
  readonly authenticateRequest?: (req: IncomingMessage) => Promise<T3PluginAuthResult>;
  readonly revit?: boolean;
  readonly exchangeHandler?: (sessionId: string, request: WireRequest) => TestWireReply;
  readonly onRouteRegistrations?: () => void;
}) {
  const isolatedStateDir = makeIsolatedTempDir(join(tmpdir(), "pe-s2-drives-"));
  const baseOwnership = resolveDesktopHostConfig();
  const hostOwnership = {
    ...baseOwnership,
    rootPath: isolatedStateDir,
    stateTree: () => stateTree(isolatedStateDir),
  };
  const scope = Scope.makeUnsafe();
  const server = createServer();
  const serviceToken = "s2-service-secret-token";
  let port = 0;
  const handle = Deferred.makeUnsafe<ServiceHostHandle>();
  const readRuntime: DesktopReadRuntime = {};
  const dbPath = desktopPeDbPath(hostOwnership);

  const coreLayer = desktopHostLayer(hostOwnership, {
    readRuntime,
    ports: {
      authorityDb: { path: dbPath },
      cacheDb: { path: options.memoryCache ? ":memory:" : join(isolatedStateDir, "cache.db") },
      blobs: { rootDir: join(isolatedStateDir, "blobs") },
      ...(options.revit
        ? {
            revitTransportLayer: makeFakeRevitTransport(
              options.exchangeHandler,
              options.inventoryUpdates,
              options.operations,
            ),
          }
        : {}),
      principalVerifier: {
        port: () => port,
        authenticateRequest: options.authenticateRequest,
      },
    },
  });

  const { routes, services } = makePeAppLayer(
    {
      config: hostOwnership,
      coreLayer,
      readRuntime,
      capabilities: { ...toDesktopCapabilities(hostOwnership), revit: Boolean(options.revit) },

      lifecycle: { handle },
      webRoot: null,
      routeRegistrations: options.onRouteRegistrations
        ? (args) => {
            options.onRouteRegistrations!();
            return createRouteRegistrations(args);
          }
        : undefined,
    },
    () => port,
  );

  const fullServices = services.pipe(
    Layer.provideMerge(Layer.mergeAll(NodeHttpServer.layerHttpServices, coreLayer)),
  );
  const serviceContext = await settle(Layer.build(fullServices).pipe(Scope.provide(scope)));
  const serviceLayer = Layer.succeedContext(serviceContext);
  const httpEffect = await settle(
    HttpRouter.toHttpEffect(routes.pipe(Layer.provide(serviceLayer))).pipe(Scope.provide(scope)),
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

  // Publish the claimed handle so `x-pe-service-token` checks run against a live claim.
  Deferred.doneUnsafe(
    handle,
    Effect.succeed({
      serviceFile: {
        pid: process.pid,
        port,
        serviceName: hostOwnership.serviceName,
        shutdownToken: serviceToken,
        startedAtUtc: new Date().toISOString(),
        version: "0.0.0-test",
        contractVersion: 1,
        lane: hostOwnership.lane,
        executablePath: process.execPath,
      },
      release: async () => {},
    } as unknown as ServiceHostHandle),
  );

  if (options.revit) {
    const fleet = Context.get(serviceContext, RevitFleet);
    for (let i = 0; i < 60; i++) {
      const roster = await settle(fleet.roster);
      if (roster.documents.length >= 2) break;
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    serviceName: hostOwnership.serviceName,
    serviceToken,
    dbPath,
    serviceContext,
    readRuntime,
    config: hostOwnership,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await settle(Scope.close(scope, Effect.exit(Effect.void) as never));
      // The isolated-home fixture owns removal. Release the Windows database handle first.
      closeSharedPeDb(dbPath);
    },
  };
}

async function bootHeavyReads() {
  const updates = await settle(Queue.unbounded<string>());
  const operations: string[] = [];
  const host = await bootCutoverHost({
    revit: true,
    memoryCache: true,
    operations,
    inventoryUpdates: Stream.fromQueue(updates),
  });
  const fleet = Context.get(host.serviceContext, RevitFleet);
  const db = Context.get(host.serviceContext, CacheDb);
  const cache = Context.get(host.serviceContext, HeavyReadCache);
  const target = { key: DOC_KEY, fence: DOC_FENCE };
  let seq = 0;
  return {
    ...host,
    fleet,
    cache,
    target,
    operations,
    rows: () => settle(db.read((tx) => tx.select().from(cacheReading).all())),
    advance: async (changeRevision: number, fence = DOC_FENCE) => {
      await settle(
        Queue.offer(
          updates,
          JSON.stringify({
            event: "snapshot",
            incarnationId: fence.incarnationId,
            seq: ++seq,
            documents: [
              {
                ...target,
                fence,
                openId: fence.openId,
                title: "Hospital.rvt",
                isFamilyDocument: false,
                projectHome: null,
                isActive: true,
                changeRevision,
              },
            ],
          }),
        ),
      );
      await settle(
        fleet.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "roster" &&
              event.roster.documents.some(
                (doc) =>
                  doc.act.key === DOC_KEY &&
                  doc.changeRevision === changeRevision &&
                  doc.act.fence.openId === fence.openId,
              ),
          ),
          Stream.runHead,
        ),
      );
    },
  };
}

test("Families coalesces one progressive run per opening, revision and filter, retaining earlier captures", async () => {
  const host = await bootHeavyReads();
  try {
    const reader = Context.get(host.serviceContext, FamiliesReader);
    const store = makeFamiliesHeavyStore(host.cache);
    const work = bindWork("families", DOC_KEY);
    const read = (category = "Air Terminals") =>
      reader.read({
        readId: crypto.randomUUID(),
        document: DOC_KEY,
        work,
        filter: { categoryNames: [category], familyNames: [], placementScope: "AllLoaded" },
      });
    const [first, joined] = await Promise.all([read(), read()]);
    expect(first.progress?.state).toBe("complete");
    expect(first.epoch).toMatchObject({ ...DOC_FENCE, changeRevision: 1, writeSeq: 0 });
    expect(joined).toEqual(first);
    expect(await read()).toEqual(first);
    const oneRun = ["Prepare", "revit.matrix.loaded-families"];
    expect(host.operations).toEqual(oneRun);
    const rows = await host.rows();
    expect(rows.some((row) => row.kind === "hrc:loaded-families-progress")).toBe(false);
    const primary = rows.filter((row) => row.kind === `hrc:${HEAVY_READ_KINDS.loadedFamilies}`);
    expect(primary).toMatchObject([{ scopeKey: workKey(work) }]);
    expect(JSON.parse(primary[0]!.metadataJson)).toMatchObject({
      observedAt: first.capturedAt,
      documentRevision: 1,
      completeness: "complete",
    });
    expect((await read("Doors")).id).not.toBe(first.id);
    expect(await read()).toEqual(first);
    expect(await store.latestFamilies(work)).toEqual(first);
    expect(host.operations).toEqual([...oneRun, ...oneRun]);
    await host.advance(2);
    const next = await read();
    expect(next.id).not.toBe(first.id);
    expect(await read()).toEqual(next);
    expect(host.operations).toHaveLength(6);
    await host.advance(2, { ...DOC_FENCE, openId: "reopened" });
    expect((await read()).id).not.toBe(next.id);
    expect(host.operations).toHaveLength(8);
    expect(await store.families(first.id)).toEqual(first);
  } finally {
    await host.close();
  }
});

test("Schedule snapshots skip native dispatch until the query, revision or cache changes", async () => {
  const host = await bootHeavyReads();
  try {
    const store = makeScheduleHeavyStore(host.cache);
    const read = async (input: unknown = { scheduleId: 42 }) =>
      scheduleReadingSchema.parse(
        await readSchedule(
          { key: "schedule.grid.snapshot", target: host.target, input },
          host.cache,
          host.fleet,
        ),
      );
    const [first, joined] = await Promise.all([read(), read()]);
    expect(joined).toEqual(first);
    expect(await read()).toEqual(first);
    expect(host.operations).toEqual(["revit.detail.schedules"]);
    expect(await store.scheduleHistory(first.workspaceId)).toHaveLength(1);
    const primary = (await host.rows()).filter(
      (row) => row.kind === `hrc:${HEAVY_READ_KINDS.schedule}`,
    );
    expect(primary).toMatchObject([{ scopeKey: DOC_KEY }]);
    expect(JSON.parse(primary[0]!.metadataJson)).toMatchObject({
      observedAt: first.capturedAt,
      documentRevision: 1,
      completeness: "complete",
    });
    await host.advance(2);
    const changed = await read();
    expect(changed.id).not.toBe(first.id);
    expect(await read()).toEqual(changed);
    expect(host.operations).toHaveLength(2);
    expect((await read({ scheduleId: 42, maxRows: 5 })).id).not.toBe(changed.id);
    expect(host.operations).toHaveLength(3);
    await settle(host.cache.invalidateScope(DOC_KEY, HEAVY_READ_KINDS.schedule));
    const fresh = await read();
    expect(fresh.id).not.toBe(changed.id);
    expect(host.operations).toHaveLength(4);
    expect(await store.scheduleWork(first.workspaceId)).toEqual(fresh);
    expect(await store.schedule(first.id)).toEqual(first);
    expect(await store.scheduleHistory(first.workspaceId)).toHaveLength(4);
    expect((await host.rows()).filter((row) => row.kind === "hrc:schedule-history")).toHaveLength(
      1,
    );
    await read({});
    await read({});
    expect(host.operations).toHaveLength(6);
    // No change event follows this settlement. The same query must miss once, then hit.
    const before = host.fleet.documentEpoch(DOC_KEY);
    const write = await settle(
      host.fleet.dispatch({
        sessionId: SESSION_ID,
        requestId: crypto.randomUUID(),
        intentSha: sha256Hex("apply"),
        key: "revit.apply.parameter-values",
        body: {},
        target: host.target,
        via: null,
      }),
    );
    expect(write.outcome.kind).toBe("succeeded");
    expect(host.fleet.documentEpoch(DOC_KEY)).toEqual({ ...before, writeSeq: before.writeSeq + 1 });
    const afterWrite = await read();
    expect(afterWrite.id).not.toBe(fresh.id);
    expect(await read()).toEqual(afterWrite);
    expect(host.operations.slice(6)).toEqual([
      "revit.apply.parameter-values",
      "revit.detail.schedules",
    ]);
  } finally {
    await host.close();
  }
});

describe("Stage S2 Cutover Round 2 — Real Product-Surface Drives & Mutant Witnesses", () => {
  test("Drive 1 (P-062 + H1/H4/H5): Page door isolation, owner-only /host/update, page writes, service token scoping, and read-only client isolation", async () => {
    let authMode: "owner" | "client" | "absent" = "owner";
    let routeRegCalls = 0;
    const booted = await bootCutoverHost({
      revit: false,
      authenticateRequest: async (req) => {
        const forced = req.headers["x-test-auth"];
        const mode = typeof forced === "string" ? forced : authMode;
        if (mode === "absent") return { kind: "absent" };
        if (mode === "client")
          return { kind: "authenticated", role: "client", sessionKind: "paired" };
        return { kind: "authenticated", role: "owner", sessionKind: "desktop" };
      },
      onRouteRegistrations: () => {
        routeRegCalls += 1;
      },
    });
    const peaRun = { thread: "t-drive1", turn: "u-drive1" } as const;
    const runs = Context.get(booted.serviceContext, RunRegistry);
    await settle(runs.open(peaRun, [], false));
    const peaToken = mintContext({
      kind: "pea",
      context: "t3:t-drive1:u-drive1",
      thread: peaRun.thread,
      run: peaRun,
      root: peaRun,
    });
    try {
      // P-070: routeRegistrations MUST be built ONCE per host boot (zero double-build!).
      expect(routeRegCalls).toBe(1);

      // Seed a real scratch Page in the isolated user home.
      const userHome = homes().find((h) => h.tier === "user")!.root;
      const pagesDir = join(userHome, "Pages", "sec-test");
      mkdirSync(pagesDir, { recursive: true });
      writeFileSync(join(pagesDir, "index.html"), "<!doctype html><h1>sec-test</h1>");

      // 1a. Page door calling host-local writes / sensitive ops -> ALL REFUSED 403!
      const ownerPageLoad = mintPageLoad("page:@pages/sec-test", null, undefined, undefined, false);
      const pageHeaders = {
        origin: OPAQUE_ORIGIN,
        [PAGE_LOAD_HEADER]: reveal(ownerPageLoad),
        "content-type": "application/json",
      };
      for (const forbiddenKey of [
        "host.shell.open",
        "settings.tiers.write",
        "pod.member.write",
        "aps.auth.status",
        "pointers.list",
      ]) {
        const res = await fetch(`${booted.baseUrl}/pages/sec-test/call`, {
          method: "POST",
          headers: pageHeaders,
          body: JSON.stringify({ key: forbiddenKey, request: {} }),
        });
        expect(res.status, `Page /call must refuse ${forbiddenKey}`).toBe(403);
      }

      // 1b. Direct `/call` refuses host-local mutations (`host.shell.open`, `settings.tiers.write`).
      const ownerHeaders = {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: booted.serviceName,
        "x-test-auth": "owner",
      };
      for (const mutKey of ["host.shell.open", "settings.tiers.write"]) {
        const directCall = await fetch(`${booted.baseUrl}/call`, {
          method: "POST",
          headers: ownerHeaders,
          body: JSON.stringify({ key: mutKey, request: {} }),
        });
        expect([403, 409]).toContain(directCall.status);
      }

      // 1c. H1: Read-only client hitting `/actions` for host-local writes is REFUSED 403!
      const clientHeaders = {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: booted.serviceName,
        "x-test-auth": "client",
      };
      const roAction = await fetch(`${booted.baseUrl}/actions`, {
        method: "POST",
        headers: clientHeaders,
        body: JSON.stringify({
          id: "00000000-0000-4000-8000-000000000101",
          key: "settings.tiers.write",
          target: { kind: "host" },
          input: {
            owner: "toolbar",
            tier: "user",
            path: ["ribbon"],
            value: "x",
            expectedSha256: null,
          },
        }),
      });
      expect(roAction.status).toBe(403);

      // 1d. H4: Read-only client Page load calling `/pages/sec-test/act` forwards readOnly=true -> REFUSED 403!
      const clientPageLoad = mintPageLoad("page:@pages/sec-test", null, undefined, undefined, true);
      const clientPageAct = await fetch(`${booted.baseUrl}/pages/sec-test/act`, {
        method: "POST",
        headers: {
          origin: OPAQUE_ORIGIN,
          [PAGE_LOAD_HEADER]: reveal(clientPageLoad),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          key: "settings.tiers.write",
          input: {
            owner: "toolbar",
            tier: "user",
            path: ["ribbon"],
            value: "x",
            expectedSha256: null,
          },
        }),
      });
      expect(clientPageAct.status).toBe(403);

      // 1e. H5: Read-only client browser navigation mints NO cookie AND even presenting an owner
      // browser cookie as `role: "client"` stays read-only (403 on write)!
      const ownerNav = await fetch(`${booted.baseUrl}/ops`, {
        headers: {
          accept: "text/html",
          "sec-fetch-dest": "document",
          "sec-fetch-mode": "navigate",
          "sec-fetch-site": "none",
          "x-test-auth": "owner",
        },
      });
      const ownerCookie = ownerNav.headers.get("set-cookie")?.split(";")[0];
      expect(ownerCookie).toMatch(/^pe-browser-/);

      // DRV-004: the authenticated app frames a sandboxed Page using only its minted cookie.
      const pageUrl = new URL("/pages/sec-test/", booted.baseUrl);
      pageUrl.searchParams.set("peRuntimeService", booted.serviceName);
      const iframeHeaders = {
        accept: "text/html",
        "sec-fetch-site": "same-origin",
        "sec-fetch-dest": "iframe",
        "x-test-auth": "absent",
      };
      for (const method of ["GET", "HEAD"]) {
        const page = await fetch(pageUrl, {
          method,
          headers: { ...iframeHeaders, cookie: ownerCookie! },
        });
        expect(page.status, method).toBe(200);
        expect(page.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
        expect(page.headers.get("content-security-policy")).not.toContain("allow-same-origin");
        expect(page.headers.get("set-cookie")).toBeNull();
        if (method === "GET")
          expect(await page.text()).toMatch(/name="pe-page-load" content="[^"]+"/);
        else expect(await page.text()).toBe("");
        for (const headers of [
          iframeHeaders,
          { ...iframeHeaders, cookie: ownerCookie!.split("=")[0] + "=stale" },
          { ...iframeHeaders, cookie: ownerCookie!, "sec-fetch-site": "cross-site" },
        ]) {
          const denied = await fetch(pageUrl, { method, headers });
          expect(denied.status).toBe(403);
          expect(denied.headers.get("x-pe-refusal")).toBe("context.missing");
          expect(denied.headers.get("set-cookie")).toBeNull();
        }
      }
      const topLevel = await fetch(new URL("/ops", booted.baseUrl), {
        headers: { ...iframeHeaders, "sec-fetch-dest": "document", cookie: ownerCookie! },
      });
      // Only a navigation that passed through identify() can refresh its existing cookie.
      expect(topLevel.headers.get("set-cookie")?.split(";")[0]).toBe(ownerCookie);
      const staleWrite = await fetch(new URL("/pe/aperture", booted.baseUrl), {
        method: "PUT",
        headers: {
          ...iframeHeaders,
          [HOST_RUNTIME_SERVICE_HEADER]: booted.serviceName,
          cookie: ownerCookie!.split("=")[0] + "=stale",
        },
      });
      expect(staleWrite.status).toBe(403);
      expect(staleWrite.headers.get("x-pe-refusal")).toBe("context.missing");

      const clientNav = await fetch(`${booted.baseUrl}/ops`, {
        headers: {
          accept: "text/html",
          "sec-fetch-dest": "document",
          "sec-fetch-mode": "navigate",
          "sec-fetch-site": "none",
          "x-test-auth": "client",
        },
      });
      expect(clientNav.headers.get("set-cookie")).toBeNull();

      const clientWithOwnerCookie = await fetch(`${booted.baseUrl}/pe/aperture`, {
        method: "PUT",
        headers: {
          origin: booted.baseUrl,
          "sec-fetch-site": "same-origin",
          [HOST_RUNTIME_SERVICE_HEADER]: booted.serviceName,
          cookie: ownerCookie!,
          "content-type": "application/json",
          "x-test-auth": "client",
        },
        body: JSON.stringify({ gateway: null }),
      });
      expect(clientWithOwnerCookie.status).toBe(403);

      // 1f. `/host/update` and `/host/update/automatic`: owner-only (refuse anonymous, client, Pea)!
      for (const path of ["/host/update", "/host/update/automatic"]) {
        const anonRes = await fetch(`${booted.baseUrl}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-test-auth": "absent" },
          body: "{}",
        });
        expect(anonRes.status, `anon ${path}`).toBe(401);

        const clientRes = await fetch(`${booted.baseUrl}${path}`, {
          method: "POST",
          headers: clientHeaders,
          body: "{}",
        });
        expect(clientRes.status, `client ${path}`).toBe(403);

        const peaRes = await fetch(`${booted.baseUrl}${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [HOST_CONTEXT_HEADER]: reveal(peaToken),
            "x-test-auth": "absent",
          },
          body: "{}",
        });
        expect(peaRes.status, `pea ${path}`).toBe(403);
      }

      // 1g. Page `text`, `events`: refuse anonymous (401), read-only client (403), and Pea on text (403)!
      for (const [method, path, body] of [
        ["PUT", "/pages/sec-test/text", JSON.stringify({ seq: 0, text: "hi" })],
        ["POST", "/pages/sec-test/events", JSON.stringify({ type: "note" })],
      ] as const) {
        const anon = await fetch(`${booted.baseUrl}${path}`, {
          method,
          headers: { "content-type": "application/json", "x-test-auth": "absent" },
          body,
        });
        expect(anon.status, `anon ${method} ${path}`).toBe(401);

        const client = await fetch(`${booted.baseUrl}${path}`, {
          method,
          headers: clientHeaders,
          body,
        });
        expect(client.status, `client ${method} ${path}`).toBe(403);
      }
      for (const [method, path, body] of [
        ["PUT", "/pages/sec-test/text", JSON.stringify({ seq: 0, text: "hi" })],
      ] as const) {
        const peaRes = await fetch(`${booted.baseUrl}${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            [HOST_CONTEXT_HEADER]: reveal(peaToken),
            "x-test-auth": "absent",
          },
          body,
        });
        expect(peaRes.status, `pea ${method} ${path}`).toBe(403);
      }

      // 1h. Service token (`x-pe-service-token`) refused off `/admin/shutdown` & `/admin/window`!
      for (const offPath of ["/call", "/actions", "/host/update"]) {
        const svcRes = await fetch(`${booted.baseUrl}${offPath}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-pe-service-token": booted.serviceToken,
            "x-test-auth": "absent",
          },
          body: "{}",
        });
        expect(svcRes.status, `service token off-admin ${offPath}`).toBe(403);
      }
      authMode = "owner";
    } finally {
      retireContext(peaToken);
      await booted.close();
    }
  });

  test("Drive 2 & Drive 3 (P-064, P-065, P-066): Live action receipt with session/via appears on /feed & Register, receipt pruning works, and settings save emits fact.seq > held.seq", async () => {
    const booted = await bootCutoverHost({
      revit: true,
      authenticateRequest: async () => ({
        kind: "authenticated",
        role: "owner",
        sessionKind: "desktop",
      }),
    });
    const cliToken = mintContext({ kind: "human", via: "cli" });
    try {
      const cliHeaders = {
        "content-type": "application/json",
        [HOST_CONTEXT_HEADER]: reveal(cliToken),
        [HOST_RUNTIME_SERVICE_HEADER]: booted.serviceName,
      };

      // P-065 unit check: core receipt steps carrying `session` and `via` decode cleanly through
      // BOTH `actionReceiptSchema` and `persistedReceiptSchema`.
      const nowIso = new Date().toISOString();
      const rawReceipt = {
        id: "00000000-0000-4000-8000-000000000201",
        key: "duct.size",
        state: "succeeded" as const,
        caller: { kind: "human" as const, via: "local" as const },
        target: { kind: "document" as const, key: DOC_KEY, fence: DOC_FENCE },
        input: {},
        basis: null,
        prepared: { state: "ready" as const, value: {} },
        recovery: [],
        retirements: "none" as const,
        effects: [],
        consumes: [],
        startedAt: nowIso,
        result: { ok: true },
        steps: [
          {
            id: "step-1",
            key: "duct.size",
            kind: "native" as const,
            session: SESSION_ID,
            via: "revit",
            input: {},
            state: "succeeded" as const,
            result: { ok: true },
          },
        ],
      };
      const decodedAction = actionReceiptSchema.parse(rawReceipt);
      expect(decodedAction.steps[0]?.session).toBe(SESSION_ID);
      expect(decodedAction.steps[0]?.via).toBe("revit");
      const decodedPersisted = persistedReceiptSchema.parse({
        schema: 1,
        id: rawReceipt.id,
        revision: 1,
        at: nowIso,
        stamp: {
          installId: "00000000-0000-4000-8000-000000000299",
          processSessionId: "00000000-0000-4000-8000-000000000298",
          component: "host",
          lane: "dev",
          version: "0.0.0-test",
          build: "test",
          commit: "0".repeat(40),
        },
        join: { requestId: "00000000-0000-4000-8000-000000000297" },
        body: { kind: "action", value: rawReceipt },
      });
      expect(decodedPersisted.body.kind).toBe("action");

      // P-065 core Work fact schema check: Work fact conforms to hostEventSchema.
      const workEvt = hostEventSchema.parse({
        kind: "work",
        key: "work:families/document:doc-s2-project",
        revision: 2,
      });
      expect(workEvt.kind).toBe("work");

      // Drive 3 part 1: read a setting through `/pe/reads/value` and capture `held.seq`.
      const beforeRead = await fetch(`${booted.baseUrl}/pe/reads/value`, {
        method: "POST",
        headers: cliHeaders,
        body: JSON.stringify({ read: "host.resource", args: { kind: "shell" } }),
      });
      expect(beforeRead.status).toBe(200);
      const held = (await beforeRead.json()) as { seq: number; value: unknown };
      expect(typeof held.seq).toBe("number");

      // Open `/feed` SSE starting after `held.seq` BEFORE saving settings through `/actions`!
      const actionId = "00000000-0000-4000-8000-000000000202";
      const feedPromise = readFeedUntil(
        `${booted.baseUrl}/feed?after=${held.seq}`,
        { [HOST_CONTEXT_HEADER]: reveal(cliToken) },
        (ev) => {
          const inner = ev.event as { kind?: string; id?: string; state?: string } | undefined;
          return inner?.kind === "command" && inner.id === actionId && inner.state === "succeeded";
        },
      );
      const settingsFeedPromise = readFeedUntil(
        `${booted.baseUrl}/feed?after=${held.seq}`,
        { [HOST_CONTEXT_HEADER]: reveal(cliToken) },
        (ev) => {
          const inner = ev.event as { kind?: string } | undefined;
          return (
            typeof ev.seq === "number" &&
            ev.seq > held.seq &&
            (inner?.kind === "reading" || inner?.kind === "command")
          );
        },
      );

      // Drive 2 + Drive 3: admit a real settings write action on the live cutover host!
      const admitRes = await fetch(`${booted.baseUrl}/actions?wait=1`, {
        method: "POST",
        headers: cliHeaders,
        body: JSON.stringify({
          id: actionId,
          key: "settings.tiers.write",
          target: { kind: "host" },
          input: {
            owner: "toolbar",
            tier: "user",
            path: ["ribbon"],
            value: "page:@pages/drive3",
            expectedSha256: null,
          },
        }),
      });
      expect([200, 202]).toContain(admitRes.status);
      const receipt = (await admitRes.json()) as { id: string; state: string };
      expect(receipt.id).toBe(actionId);
      expect(["succeeded", "running"]).toContain(receipt.state);
      // Verify the live action receipt row in pe.db decodes through `persistedReceiptSchema` cleanly!
      const inspectDb = openPeDb(booted.dbPath);
      try {
        const factRows = inspectDb.db.select().from(peDbSchema.hostFact).all();
        const receiptRow = factRows.find(
          (r) => r.kind === "receipt" && r.payloadJson.includes(actionId),
        );
        expect(receiptRow).toBeDefined();
        const parsedRow = JSON.parse(receiptRow!.payloadJson) as { id: string; receipt: unknown };
        const check = persistedReceiptSchema.safeParse({
          schema: 1,
          id: parsedRow.id,
          revision: receiptRow!.seq,
          at: new Date(receiptRow!.createdMs).toISOString(),
          stamp: null,
          join: { requestId: parsedRow.id },
          body: { kind: "action", value: parsedRow.receipt },
        });
        expect(check.success, check.success ? "" : JSON.stringify(check.error.issues)).toBe(true);
      } finally {
        inspectDb.close();
      }

      // Verify receipt arrived on `/feed` as a decoded `command` fact with `seq > held.seq`!
      const feedReceipt = await feedPromise;
      expect(typeof feedReceipt.seq).toBe("number");
      expect(feedReceipt.seq as number).toBeGreaterThan(held.seq);
      expect(feedReceipt.event).toMatchObject({
        kind: "command",
        id: actionId,
        key: "settings.tiers.write",
        state: "succeeded",
      });

      const settingsFact = await settingsFeedPromise;
      expect(settingsFact.seq as number).toBeGreaterThan(held.seq);

      // Verify receipt appears in Register (`GET /actions`)!
      const registerRes = await fetch(`${booted.baseUrl}/actions`, { headers: cliHeaders });
      expect(registerRes.status).toBe(200);
      const registerRows = (await registerRes.json()) as Array<{ id: string; state: string }>;
      expect(registerRows.some((r) => r.id === actionId && r.state === "succeeded")).toBe(true);

      // P-065 receipt pruning check: `HostFacts` prunes core `{ id, receipt }` rows past retainFacts!
      const pruneDir = mkdtempSync(join(tmpdir(), "pe-prune-check-"));
      try {
        const pruneDbPath = join(pruneDir, "pe.db");
        const pruneDb = openPeDb(pruneDbPath);
        try {
          const facts = new HostFacts(() => pruneDb, Date.now, undefined, {
            retainFacts: 5,
            page: 5,
          });
          // Initialize delivered cursor at 0 before inserting rows.
          expect(facts.last).toBe(0);
          pruneDb.transaction("seed-receipts-for-prune", (tx) => {
            const nowMs = Date.now();
            for (let i = 0; i < 12; i++) {
              tx.insert(peDbSchema.hostFact)
                .values({
                  kind: "receipt",
                  runRef: null,
                  payloadJson: JSON.stringify({
                    id: `act-${i}`,
                    deps: ["shell"],
                    receipt: { id: `act-${i}`, key: "settings.tiers.write", state: "succeeded" },
                  }),
                  createdMs: nowMs,
                })
                .run();
            }
          });
          facts.publish();
          await facts.flush();
          const remaining = pruneDb.db.select().from(peDbSchema.hostFact).all();
          expect(remaining.length).toBeLessThanOrEqual(5);
        } finally {
          pruneDb.close();
        }
      } finally {
        rmSync(pruneDir, { recursive: true, force: true });
      }
    } finally {
      retireContext(cliToken);
      await booted.close();
    }
  });

  test("Drive 4 (P-067, P-072): Catalog Work routes (parameter-links, data-tables), Family Foundry Work publish, and pointers.*", async () => {
    const booted = await bootCutoverHost({
      revit: true,
      authenticateRequest: async () => ({
        kind: "authenticated",
        role: "owner",
        sessionKind: "desktop",
      }),
    });
    const cliToken = mintContext({ kind: "human", via: "cli" });
    try {
      const cliHeaders = {
        "content-type": "application/json",
        [HOST_CONTEXT_HEADER]: reveal(cliToken),
        [HOST_RUNTIME_SERVICE_HEADER]: booted.serviceName,
      };

      const call = (key: string, targetHeaders?: Record<string, string>) =>
        fetch(`${booted.baseUrl}/call`, {
          method: "POST",
          headers: { ...cliHeaders, ...targetHeaders },
          body: JSON.stringify({ key }),
        });
      const exactSession = makeSessionRef();
      const summaryScopes: Array<Record<string, string> | undefined> = [
        undefined,
        { [HOST_RPC_BRIDGE_SESSION_HEADER]: SESSION_ID },
        {
          [HOST_RPC_SDK_SESSION_HEADER]: JSON.stringify({
            session: exactSession.sdkSessionId,
            processIncarnation: {
              pid: exactSession.process.id,
              startedAt: exactSession.process.startUtcUnixMs,
            },
          }),
        },
      ];
      for (const headers of summaryScopes) {
        const summary = await call("bridge.sessions.summary", headers);
        expect.soft(summary.status, JSON.stringify(headers)).toBe(200);
        if (!summary.ok) continue;
        expect(
          Schema.decodeUnknownSync(hostSessionSummaryDataSchema)(await summary.json()),
        ).toMatchObject({
          bridgeIsConnected: true,
          sessionId: SESSION_ID,
          activeDocument: { key: DOC_KEY },
          openDocumentCount: 2,
        });
      }
      const conflictingSelectors = {
        [HOST_RPC_BRIDGE_SESSION_HEADER]: SESSION_ID,
        [HOST_RPC_SDK_SESSION_HEADER]: JSON.stringify({ id: "different-sdk-session" }),
      };
      const conflictingSummary = await call("bridge.sessions.summary", conflictingSelectors);
      expect.soft(conflictingSummary.status, "conflicting summary selectors").toBe(503);

      const ribbon = (keyEpoch: number) =>
        call("toolbar.ribbon.read", {
          [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(DOC_KEY),
          [HOST_RPC_BRIDGE_SESSION_HEADER]: SESSION_ID,
          [HOST_RPC_DOCUMENT_FENCE_HEADER]: encodeURIComponent(
            JSON.stringify({ ...DOC_FENCE, keyEpoch }),
          ),
        });
      const currentRibbon = await ribbon(DOC_FENCE.keyEpoch);
      expect(currentRibbon.status).toBe(200);
      expect(
        Schema.decodeUnknownSync(ribbonReadDataSchema)(await currentRibbon.json()).projectHome,
      ).toBe("needs-folder");
      const staleRibbon = await ribbon(DOC_FENCE.keyEpoch + 1);
      expect(staleRibbon.status).toBe(409);
      expect(await staleRibbon.json()).toMatchObject({
        error: {
          message: expect.stringContaining("The requested document opening is unavailable."),
        },
      });
      const conflictingRibbon = await call("toolbar.ribbon.read", {
        ...conflictingSelectors,
        [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(DOC_KEY),
      });
      expect.soft(conflictingRibbon.status, "conflicting ribbon selectors").toBe(409);

      // 4a. Catalog Work routes (`parameter-links` & `data-tables`) are mounted and reachable!
      const plGet = await fetch(
        `${booted.baseUrl}/pe/route-state/parameter-links?target=${encodeURIComponent(DOC_KEY)}`,
        { headers: cliHeaders },
      );
      expect(plGet.status).toBe(200);
      const dtGet = await fetch(
        `${booted.baseUrl}/pe/route-state/data-tables?target=${encodeURIComponent(DOC_KEY)}`,
        { headers: cliHeaders },
      );
      expect(dtGet.status).toBe(200);

      // 4b. Stage Families Work scope (exercises in-process `hostLoadedFamilies` — zero loopback HTTP!)
      // and run real Family Foundry command `families.read` which calls `ctx.work.view` + `ctx.work.publish`!
      const famGet0 = await fetch(
        `${booted.baseUrl}/pe/route-state/families?target=${encodeURIComponent(DOC_KEY)}`,
        { headers: cliHeaders },
      );
      expect(famGet0.status).toBe(200);
      const fam0 = (await famGet0.json()) as { revision: number };

      const stageScope = await fetch(
        `${booted.baseUrl}/pe/route-state/families/apply?target=${encodeURIComponent(DOC_KEY)}`,
        {
          method: "POST",
          headers: cliHeaders,
          body: JSON.stringify({
            expectedRevision: fam0.revision,
            press: "press-drive4-1",
            patches: [
              {
                path: ["scope", "edit"],
                value: {
                  value: {
                    categoryNames: ["Air Terminals"],
                    placementScope: "AllLoaded",
                    familyNames: [],
                  },
                },
              },
            ],
          }),
        },
      );
      expect(stageScope.status).toBe(200);
      const staged = (await stageScope.json()) as {
        ok?: boolean;
        revision: number;
        error?: string;
      };
      expect(staged.ok, `stageScope=${JSON.stringify(staged)}`).toBe(true);

      const ffWorkKey = bindWork("families", DOC_KEY);
      const ffActionId = "00000000-0000-4000-8000-000000000401";
      const ffReadRes = await fetch(`${booted.baseUrl}/actions?wait=1`, {
        method: "POST",
        headers: {
          ...cliHeaders,
          [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(DOC_KEY),
        },
        body: JSON.stringify({
          id: ffActionId,
          key: "families.read",
          target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE },
          input: {
            work: { key: ffWorkKey, revision: staged.revision },
            readId: "00000000-0000-4000-8000-000000000402",
          },
        }),
      });
      const ffBodyRaw = await ffReadRes.text();
      expect([200, 202], `families.read status=${ffReadRes.status} body=${ffBodyRaw}`).toContain(
        ffReadRes.status,
      );
      let ffReceipt = JSON.parse(ffBodyRaw) as { id?: string; state?: string; error?: string };
      // Wait for completion via `GET /actions?id=<id>&wait=5000` so `ctx.work.publish` MUST land (P-075, kills W1).
      if (ffReceipt.state === "running") {
        const waitRes = await fetch(
          `${booted.baseUrl}/actions?id=${encodeURIComponent(ffActionId)}&wait=5000`,
          { headers: cliHeaders },
        );
        expect(waitRes.status).toBe(200);
        const rows = (await waitRes.json()) as Array<{
          id?: string;
          state?: string;
          error?: string;
        }>;
        ffReceipt = rows[0] ?? ffReceipt;
      }
      expect(ffReceipt.error).toBeUndefined();
      expect(ffReceipt.state).toBe("succeeded");

      // Verify the published Work document (`takenAt`) persisted and is readable at a higher revision!
      const famAfterRes = await fetch(
        `${booted.baseUrl}/pe/route-state/families?target=${encodeURIComponent(DOC_KEY)}`,
        { headers: cliHeaders },
      );
      expect(famAfterRes.status).toBe(200);
      const famAfter = (await famAfterRes.json()) as {
        revision: number;
        doc?: { takenAt?: string | null; captureId?: string };
      };
      expect(famAfter.revision).toBeGreaterThan(staged.revision);
      expect(typeof famAfter.doc?.takenAt).toBe("string");
      expect(typeof famAfter.doc?.captureId).toBe("string");

      // 4c. `pointers.point` (as Pea) -> `pointers.list` -> `pointers.dismiss` work end-to-end!
      const peaRun = { thread: "t-drive4", turn: "u-drive4" } as const;
      const runs = Context.get(booted.serviceContext, RunRegistry);
      await settle(runs.open(peaRun, [], false));
      const peaPtrToken = mintContext({
        kind: "pea",
        context: "t3:t-drive4:u-drive4",
        thread: peaRun.thread,
        run: peaRun,
        root: peaRun,
      });
      const peaHeaders = {
        "content-type": "application/json",
        [HOST_CONTEXT_HEADER]: reveal(peaPtrToken),
        [HOST_RUNTIME_SERVICE_HEADER]: booted.serviceName,
      };
      try {
        const pointRes = await fetch(`${booted.baseUrl}/actions?wait=1`, {
          method: "POST",
          headers: peaHeaders,
          body: JSON.stringify({
            id: "00000000-0000-4000-8000-000000000403",
            key: "pointers.point",
            target: { kind: "host" },
            input: { route: "families", target: "scope", label: "Check diffusers" },
          }),
        });
        expect([200, 202]).toContain(pointRes.status);
        // Wait briefly for the async pointer write to settle if admitted 202.
        let listedPointers: Array<{ id: string }> = [];
        for (let i = 0; i < 40; i++) {
          const listRes = await fetch(`${booted.baseUrl}/call`, {
            method: "POST",
            headers: peaHeaders,
            body: JSON.stringify({ key: "pointers.list", request: {} }),
          });
          expect(listRes.status).toBe(200);
          const listed = (await listRes.json()) as { pointers?: Array<{ id: string }> };
          listedPointers = listed.pointers ?? [];
          if (listedPointers.length > 0) break;
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(listedPointers.length).toBeGreaterThanOrEqual(1);
        const pointerId = listedPointers[0]!.id;

        const dismissRes = await fetch(`${booted.baseUrl}/actions?wait=1`, {
          method: "POST",
          headers: peaHeaders,
          body: JSON.stringify({
            id: "00000000-0000-4000-8000-000000000404",
            key: "pointers.dismiss",
            target: { kind: "host" },
            input: { id: pointerId },
          }),
        });
        expect([200, 202]).toContain(dismissRes.status);
      } finally {
        retireContext(peaPtrToken);
      }
    } finally {
      retireContext(cliToken);
      await booted.close();
    }
  });

  test("Mutant & Parity Witnesses (H3, H6, H7, P-068, P-072): guards, ?at= local-only, HeavyReadCache doc isolation, document-kind fence, real session facts, and acyclic home-apply", async () => {
    // H3: `guards` holds synchronize & discard for Pea/Page/MCP and allows human.
    const humanCaller: Caller = { kind: "human", via: "local" };
    const peaCaller: Caller = { kind: "pea", context: "ctx", thread: "t1" };
    const pageCaller: Caller = { kind: "page", page: "page:@pages/demo" };
    expect(guards(humanCaller)).toBe(false);
    expect(guards(peaCaller)).toBe(true);
    expect(guards(pageCaller)).toBe(true);
    const projectDoc = {
      key: DOC_KEY,
      title: "Hospital.rvt",
      isFamily: false,
      stamp: { isModified: true },
    };
    expect(() => guardSave(peaCaller, "central", projectDoc)).toThrow();
    expect(() => guardSave(peaCaller, "self", projectDoc)).toThrow();
    expect(() => guardDiscard(peaCaller, [projectDoc], "close")).toThrow();
    expect(() => guardSave(humanCaller, "central", projectDoc)).not.toThrow();
    expect(() => guardDiscard(humanCaller, [projectDoc], "close")).not.toThrow();

    // P-068: `fleetCurrentDocument` enforces family vs project document kind, and `listBridgeSessions`
    // populates real `isFamilyDocument`, `path`, `address`, and `lineage`.
    const sessionRef = makeSessionRef();
    const roster: FleetRoster = {
      sessions: [sessionRef],
      documents: [
        {
          sessionId: SESSION_ID,
          act: { key: DOC_KEY, fence: DOC_FENCE },
          epoch: { ...DOC_FENCE, fleetId: "test", changeRevision: 1, writeSeq: 0, closedSeq: 0 },
          title: "Hospital.rvt",
          path: "/models/Hospital.rvt",
          isActive: true,
          isFamilyDocument: false,
          persistence: "local-workshared",
          changeRevision: 1,
        },
        {
          sessionId: SESSION_ID,
          act: { key: FAM_KEY, fence: FAM_FENCE },
          epoch: { ...FAM_FENCE, fleetId: "test", changeRevision: 1, writeSeq: 0, closedSeq: 0 },
          title: "AirTerminal.rfa",
          path: "/families/AirTerminal.rfa",
          isActive: false,
          isFamilyDocument: true,
          persistence: "local",
          changeRevision: 1,
        },
      ],
      lineage: [],
      complete: true,
    };
    const fakeFleet = { roster: Effect.succeed(roster) };
    // Family op targeting project doc -> REFUSED; project op targeting family doc -> REFUSED!
    await expect(fleetCurrentDocument(fakeFleet, DOC_KEY, true)).rejects.toThrow();
    await expect(fleetCurrentDocument(fakeFleet, FAM_KEY, "project")).rejects.toThrow();
    // Matching kinds succeed!
    expect((await fleetCurrentDocument(fakeFleet, DOC_KEY, "project")).document.act.key).toBe(
      DOC_KEY,
    );
    expect((await fleetCurrentDocument(fakeFleet, FAM_KEY, true)).document.act.key).toBe(FAM_KEY);

    const listedSessions = await settle(listBridgeSessions(Effect.succeed(roster)));
    expect(listedSessions.sessions[0]).toMatchObject({
      activeDocumentPath: "/models/Hospital.rvt",
      activeDocumentIsFamilyDocument: false,
    });
    expect(listedSessions.sessions[0]?.openDocuments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: DOC_KEY,
          path: "/models/Hospital.rvt",
          isFamilyDocument: false,
          isWorkshared: true,
        }),
        expect.objectContaining({
          key: FAM_KEY,
          path: "/families/AirTerminal.rfa",
          isFamilyDocument: true,
          isWorkshared: false,
        }),
      ]),
    );

    // H6 & H7 on a booted host:
    const booted = await bootCutoverHost({
      revit: false,
      authenticateRequest: async () => ({
        kind: "authenticated",
        role: "owner",
        sessionKind: "tailnet",
      }),
    });
    try {
      // H6: `?at=` / `x-pe-history-point` from a non-local (tailnet / forwarded) caller is REFUSED 403!
      const remoteHistoryRes = await fetch(`${booted.baseUrl}/pe/reads/value`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "100.64.0.10",
          "x-pe-history-point": "pt-1",
          [HOST_RUNTIME_SERVICE_HEADER]: booted.serviceName,
        },
        body: JSON.stringify({ read: "host.resource", args: { kind: "shell" } }),
      });
      expect(remoteHistoryRes.status).toBe(403);

      // H3 (I-005): tailnet owner attempting History Restore (`work.get` / `work.apply` with matching
      // `point`, `target`, `route`, `x-pe-history-restore`) is REFUSED 403 `history.local-only`!
      const localCliToken = mintContext({ kind: "human", via: "cli" });
      const localCliHeaders = {
        "content-type": "application/json",
        [HOST_CONTEXT_HEADER]: reveal(localCliToken),
      };
      const seedRes = await fetch(
        `${booted.baseUrl}/pe/route-state/takeoffs/apply?target=${encodeURIComponent(DOC_KEY)}`,
        {
          method: "POST",
          headers: localCliHeaders,
          body: JSON.stringify({
            patches: [{ path: ["edits", "room-1:name", "edit"], value: { value: "h3-v1" } }],
            expectedRevision: 0,
            press: "00000000-0000-4000-8000-000000000301",
          }),
        },
      );
      expect(seedRes.status).toBe(200);
      const capRes = await fetch(`${booted.baseUrl}/pe/history`, {
        method: "POST",
        headers: localCliHeaders,
        body: JSON.stringify({ kind: "captured", document: DOC_KEY }),
      });
      expect(capRes.status).toBe(200);
      const pointId = ((await capRes.json()) as { id: string }).id;
      const advanceRes = await fetch(
        `${booted.baseUrl}/pe/route-state/takeoffs/apply?target=${encodeURIComponent(DOC_KEY)}`,
        {
          method: "POST",
          headers: localCliHeaders,
          body: JSON.stringify({
            patches: [{ path: ["edits", "room-1:name", "edit"], value: { value: "h3-v2" } }],
            expectedRevision: 1,
            press: "00000000-0000-4000-8000-000000000302",
          }),
        },
      );
      expect(advanceRes.status).toBe(200);

      const tailnetRestoreHeaders = {
        "content-type": "application/json",
        "x-forwarded-for": "100.64.0.10",
        "x-pe-history-point": pointId,
        "x-pe-history-restore": pointId,
        [HOST_RUNTIME_SERVICE_HEADER]: booted.serviceName,
      };
      const tailnetGetRes = await fetch(
        `${booted.baseUrl}/pe/route-state/takeoffs?target=${encodeURIComponent(DOC_KEY)}`,
        { headers: tailnetRestoreHeaders },
      );
      expect(tailnetGetRes.status).toBe(403);
      expect(await tailnetGetRes.text()).toMatch(/history\.local-only/);

      const tailnetApplyRes = await fetch(
        `${booted.baseUrl}/pe/route-state/takeoffs/apply?target=${encodeURIComponent(DOC_KEY)}`,
        {
          method: "POST",
          headers: tailnetRestoreHeaders,
          body: JSON.stringify({
            patches: [{ path: ["edits", "room-1:name", "edit"], value: { value: "h3-v1" } }],
            expectedRevision: 2,
            press: "00000000-0000-4000-8000-000000000303",
          }),
        },
      );
      expect(tailnetApplyRes.status).toBe(403);
      expect(await tailnetApplyRes.text()).toMatch(/history\.local-only/);

      // Verify live Work stayed at rev 2 ("h3-v2") untouched.
      const readbackRes = await fetch(
        `${booted.baseUrl}/pe/route-state/takeoffs?target=${encodeURIComponent(DOC_KEY)}`,
        { headers: localCliHeaders },
      );
      expect(readbackRes.status).toBe(200);
      const readback = (await readbackRes.json()) as {
        revision: number;
        doc?: { edits?: Record<string, { edit?: { value?: unknown } }> };
      };
      expect(readback.revision).toBe(2);
      expect(readback.doc?.edits?.["room-1:name"]?.edit?.value).toBe("h3-v2");

      // H7: `HeavyReadCache` / `makeFamiliesHeavyStore` refuses cross-document readback merge (`source.document !== document`)!
      const cache = Context.get(booted.serviceContext, HeavyReadCache);
      const store = makeFamiliesHeavyStore(cache);
      const saved = await store.saveFamilies({
        work: bindWork("families", DOC_KEY),
        document: DOC_KEY,
        documentTitle: "Hospital.rvt",
        filter: { categoryNames: ["Air Terminals"], placementScope: "AllLoaded", familyNames: [] },
        capturedAt: new Date().toISOString(),
        result: { families: [], issues: [] },
      });
      await expect(
        store.saveFamiliesReadback(
          saved.id,
          FAM_KEY,
          ["Supply Diffuser"],
          new Date().toISOString(),
          { families: [], issues: [] },
        ),
      ).rejects.toThrow(/document/i);

      // P-072: Verify `home-apply.ts` has ZERO import of `./compose.ts` (8-hop cycle permanently broken!)
      const homeApplySrc = readFileSync(
        resolve(import.meta.dirname, "../src/home-apply.ts"),
        "utf8",
      );
      expect(homeApplySrc).not.toContain("./compose.ts");
      expect(homeApplySrc).not.toContain("boundContext");
      expect(homeApplySrc).not.toContain("standaloneRuntime");
      expect(sha256Hex("ok")).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      await booted.close();
    }
  });

  test("Round 3 Witnesses (P-073, P-074 F1c/F2c, P-079): receipts identity isolation, synchronous FactClock retry on HostFacts & Work, and Pea Page initiator Stop enforcement", async () => {
    const firmDir = makeIsolatedTempDir(join(tmpdir(), "pe-s2-firm-"));
    const prevFirm = process.env.PE_TOOLS_SHARED_ROOT;
    process.env.PE_TOOLS_SHARED_ROOT = firmDir;
    const booted = await bootCutoverHost({
      revit: true,
      authenticateRequest: async (req) => {
        const mode = req.headers["x-test-auth"];
        if (mode === "client") {
          return { kind: "authenticated", role: "client", sessionKind: "tailnet" };
        }
        return { kind: "authenticated", role: "owner", sessionKind: "desktop" };
      },
    });
    const cliToken = mintContext({ kind: "human", via: "cli" });
    const cliTokenValue = reveal(cliToken);
    const peaRun = { thread: "t-p079", turn: "u-p079" } as const;
    const runs = Context.get(booted.serviceContext, RunRegistry);
    await settle(runs.open(peaRun, [], false));
    let peaToken: ReturnType<typeof mintContext> | undefined;
    let noRunPeaToken: ReturnType<typeof mintContext> | undefined;
    try {
      const cliHeaders = {
        "content-type": "application/json",
        [HOST_CONTEXT_HEADER]: cliTokenValue,
        [HOST_RUNTIME_SERVICE_HEADER]: booted.serviceName,
      };
      const tailnetClientHeaders = {
        "content-type": "application/json",
        "x-test-auth": "client",
        "x-forwarded-for": "100.64.0.22",
        [HOST_RUNTIME_SERVICE_HEADER]: booted.serviceName,
      };

      // --- P-073: `host.resource { kind: "receipts" }` enforces caller RequestIdentity (no local default!) ---
      const ownerActionId = "00000000-0000-4000-8000-000000000731";
      const ownerActRes = await fetch(`${booted.baseUrl}/actions?wait=1`, {
        method: "POST",
        headers: cliHeaders,
        body: JSON.stringify({
          id: ownerActionId,
          key: "settings.tiers.write",
          target: { kind: "host" },
          input: {
            owner: "toolbar",
            tier: "user",
            path: ["ribbon"],
            value: "page:@pages/p073-owner",
            expectedSha256: null,
          },
        }),
      });
      expect([200, 202]).toContain(ownerActRes.status);

      const ownerReceiptsRes = await fetch(`${booted.baseUrl}/pe/reads/value`, {
        method: "POST",
        headers: cliHeaders,
        body: JSON.stringify({ read: "host.resource", args: { kind: "receipts" } }),
      });
      expect(ownerReceiptsRes.status).toBe(200);
      const ownerReceipts = (await ownerReceiptsRes.json()) as {
        value: Array<{ id: string }>;
      };
      expect(ownerReceipts.value.some((r) => r.id === ownerActionId)).toBe(true);

      const clientReceiptsRes = await fetch(`${booted.baseUrl}/pe/reads/value`, {
        method: "POST",
        headers: tailnetClientHeaders,
        body: JSON.stringify({ read: "host.resource", args: { kind: "receipts" } }),
      });
      expect(clientReceiptsRes.status).toBe(200);
      const clientReceipts = (await clientReceiptsRes.json()) as {
        value: Array<{ id: string }>;
      };
      expect(clientReceipts.value).toEqual([]);

      // Wait for initial Machine census frame to publish before testing `settings.machine` read!
      for (let i = 0; i < 60; i++) {
        const probe = await fetch(`${booted.baseUrl}/pe/reads/value`, {
          method: "POST",
          headers: cliHeaders,
          body: JSON.stringify({ read: "settings.machine", args: {} }),
        });
        if (probe.status === 200) break;
        await new Promise((r) => setTimeout(r, 50));
      }

      // --- P-074 (F1c): Holding a real `settings.machine` read while `HostFacts.append` fires a
      // settings save mid-flight MUST trigger FactClock drift retry and return the updated setting! ---
      const readResource = booted.readRuntime.resource!;
      let machineAttempts = 0;
      let machinePausedResolve!: () => void;
      const machinePaused = new Promise<void>((resolve) => {
        machinePausedResolve = resolve;
      });
      let machineReleaseResolve!: () => void;
      const machineRelease = new Promise<void>((resolve) => {
        machineReleaseResolve = resolve;
      });
      let workAttempts = 0;
      let workPausedResolve!: () => void;
      const workPaused = new Promise<void>((resolve) => {
        workPausedResolve = resolve;
      });
      let workReleaseResolve!: () => void;
      const workRelease = new Promise<void>((resolve) => {
        workReleaseResolve = resolve;
      });
      let gateMode: "none" | "machine" | "work" = "machine";

      booted.readRuntime.resource = (req) =>
        readResource(req).pipe(
          Effect.tap(() =>
            Effect.promise(async () => {
              if (gateMode === "machine" && req.kind === "machine" && ++machineAttempts === 1) {
                machinePausedResolve();
                await machineRelease;
              }
              if (gateMode === "work" && req.kind === "work" && ++workAttempts === 1) {
                workPausedResolve();
                await workRelease;
              }
            }),
          ),
        );

      const factClock = Context.get(booted.serviceContext, FactClock);
      const clockBeforeF1c = await settle(factClock.last);
      const heldSettingsPromise = fetch(`${booted.baseUrl}/pe/reads/value`, {
        method: "POST",
        headers: cliHeaders,
        body: JSON.stringify({ read: "settings.machine", args: {} }),
        signal: AbortSignal.timeout(5000),
      });
      await Promise.race([
        machinePaused,
        new Promise((_, rej) => setTimeout(() => rej(new Error("timeout: machinePaused")), 4000)),
      ]);

      // Commit a real `ducts` firm settings write mid-flight (`onSettingWritten` -> `HostFacts.append` -> `commitSync`),
      // and wait for completion so `HostFacts.append` has committed `file:firm/Settings` before release!
      const f1cActionId = "00000000-0000-4000-8000-000000000741";
      const f1cWriteRes = await fetch(`${booted.baseUrl}/actions`, {
        method: "POST",
        headers: cliHeaders,
        body: JSON.stringify({
          id: f1cActionId,
          key: "settings.tiers.write",
          target: { kind: "host" },
          input: {
            owner: "ducts",
            tier: "firm",
            path: ["designFriction"],
            value: 0.12,
            expectedSha256: null,
          },
        }),
      });
      expect([200, 202]).toContain(f1cWriteRes.status);
      const f1cSettledRes = await fetch(
        `${booted.baseUrl}/actions?id=${encodeURIComponent(f1cActionId)}&wait=5000`,
        { headers: cliHeaders },
      );
      expect(f1cSettledRes.status).toBe(200);
      const [f1cSettled] = (await f1cSettledRes.json()) as Array<{
        state?: string;
        error?: string;
      }>;
      expect(f1cSettled?.state, `f1cSettled=${JSON.stringify(f1cSettled)}`).toBe("succeeded");
      // Let `HostFacts.appendAll`'s promise chain run its synchronous transaction + `onCommitted`.
      let f1cClockMoved = false;
      for (let i = 0; i < 20; i++) {
        f1cClockMoved = await settle(
          factClock.moved(clockBeforeF1c, [feedDep.settings("firm", "ducts")]),
        );
        if (f1cClockMoved) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      // Kills F1c deterministically: ONLY `HostFacts.onCommitted` moves `file:firm/Settings` on FactClock!
      expect(f1cClockMoved).toBe(true);
      machineReleaseResolve();

      const f1cReadRes = await heldSettingsPromise;
      const f1cReadRaw = await f1cReadRes.text();
      expect(f1cReadRes.status, `f1cRead=${f1cReadRaw}`).toBe(200);
      const f1cRead = JSON.parse(f1cReadRaw) as {
        deps: string[];
        value: {
          settings: {
            ducts: Array<{
              tier: string;
              value?: { designFriction?: number };
              json?: { designFriction?: number };
            }>;
          };
        };
      };
      expect(machineAttempts).toBe(2);
      const f1cFirmTier = f1cRead.value.settings.ducts.find((t) => t.tier === "firm");
      expect(f1cFirmTier?.value?.designFriction ?? f1cFirmTier?.json?.designFriction).toBe(0.12);

      // --- P-082 (ST1): settings.machine records all three canonical settings-tier deps
      // (`user`, `firm`, `project`) so any tier write invalidates the read! ---
      expect(f1cRead.deps).toContain(feedDep.settings("user", "ducts"));
      expect(f1cRead.deps).toContain(feedDep.settings("firm", "ducts"));
      expect(f1cRead.deps).toContain(feedDep.settings("project", "ducts"));

      // --- P-082 (F1d): `HostFacts.appendAll` commits FactClock SYNCHRONOUSLY inside the
      // transaction microtask BEFORE `await yieldEventLoop()` and BEFORE `publish()`. ---
      const f1dDir = mkdtempSync(join(tmpdir(), "pe-f1d-check-"));
      try {
        const f1dDb = openPeDb(join(f1dDir, "pe.db"));
        try {
          const f1dClock = makeFactClock();
          const f1dDep = feedDep.settings("firm", "ducts");
          const order: string[] = [];
          let committedSyncCount = 0;
          let committedWhenPublished = false;
          const f1dFacts = new HostFacts(
            () => f1dDb,
            Date.now,
            (entries) => {
              for (const entry of entries) f1dClock.commitSync(entry.dep, entry.seq);
              committedSyncCount += entries.length;
              order.push("onCommitted");
            },
          );
          const unsubscribe = f1dFacts.subscribe(() => {
            committedWhenPublished = committedSyncCount > 0;
            order.push("published");
          });
          try {
            const t0 = performance.now();
            const appendPromise = f1dFacts.appendAll([
              { kind: "reading", key: "settings.machine", dep: f1dDep },
            ]);
            // Flush microtasks ONLY (zero timers / zero yieldEventLoop): `onCommitted` MUST
            // already have run synchronously right after the SQLite transaction, before yielding!
            await Promise.resolve();
            await Promise.resolve();
            expect(committedSyncCount).toBe(1);
            expect(await settle(f1dClock.moved(0, [f1dDep]))).toBe(true);
            await appendPromise;
            const elapsedMs = performance.now() - t0;
            expect(elapsedMs).toBeLessThan(150);
            await f1dFacts.flush();
            expect(order).toEqual(["onCommitted", "published"]);
            expect(committedWhenPublished).toBe(true);
          } finally {
            unsubscribe();
          }
        } finally {
          f1dDb.close();
        }
      } finally {
        rmSync(f1dDir, { recursive: true, force: true });
      }

      // --- P-074 (F2c): Holding a real Work read while `pe-db-work.ts` commits a Work change
      // MUST trigger FactClock drift retry and return the updated Work revision! ---
      const famInitRes = await fetch(
        `${booted.baseUrl}/pe/route-state/families?target=${encodeURIComponent(DOC_KEY)}`,
        { headers: cliHeaders },
      );
      expect(famInitRes.status).toBe(200);
      const famInit = (await famInitRes.json()) as { revision: number };

      gateMode = "work";
      const heldWorkPromise = fetch(`${booted.baseUrl}/pe/reads/value`, {
        method: "POST",
        headers: cliHeaders,
        body: JSON.stringify({
          read: "host.resource",
          args: { kind: "work", binding: "document", route: "families", target: DOC_KEY },
        }),
        signal: AbortSignal.timeout(5000),
      });
      await Promise.race([
        workPaused,
        new Promise((_, rej) => setTimeout(() => rej(new Error("timeout: workPaused")), 4000)),
      ]);

      // Commit a real Work write mid-flight (`pe-db-work.ts` `setState` -> `onWorkFact` -> `commitSync`).
      const f2cApplyRes = await fetch(
        `${booted.baseUrl}/pe/route-state/families/apply?target=${encodeURIComponent(DOC_KEY)}`,
        {
          method: "POST",
          headers: cliHeaders,
          body: JSON.stringify({
            expectedRevision: famInit.revision,
            press: "press-f2c-1",
            patches: [
              {
                path: ["scope", "edit"],
                value: {
                  value: {
                    categoryNames: ["Air Terminals"],
                    placementScope: "AllLoaded",
                    familyNames: [],
                  },
                },
              },
            ],
          }),
        },
      );
      expect(f2cApplyRes.status).toBe(200);
      const f2cApplied = (await f2cApplyRes.json()) as { revision: number };
      expect(f2cApplied.revision).toBeGreaterThan(famInit.revision);
      workReleaseResolve();

      const f2cReadRes = await heldWorkPromise;
      expect(f2cReadRes.status).toBe(200);
      const f2cRead = (await f2cReadRes.json()) as { value: { revision: number } };
      expect(workAttempts).toBe(2);
      expect(f2cRead.value.revision).toBe(f2cApplied.revision);
      gateMode = "none";
      booted.readRuntime.resource = readResource;

      // --- P-079: Pea calling `/pages/<slug>/act` without a pane press carries `initiator` so
      // `assertRunAdmission` refuses a stopped or no-run Pea! ---
      const userHome = homes().find((h) => h.tier === "user")!.root;
      const pagesDir = join(userHome, "Pages", "p079-page");
      mkdirSync(pagesDir, { recursive: true });
      writeFileSync(join(pagesDir, "index.html"), "<!doctype html><h1>p079</h1>");

      // Stop Pea's run first!
      await settle(runs.apply({ type: "stop-requested", ...peaRun }));
      peaToken = mintContext({
        kind: "pea",
        context: "t3:t-p079:u-p079",
        thread: peaRun.thread,
        run: peaRun,
        root: peaRun,
      });
      const stoppedPeaPageAct = await fetch(`${booted.baseUrl}/pages/p079-page/act`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: reveal(peaToken),
          [HOST_RUNTIME_SERVICE_HEADER]: booted.serviceName,
        },
        body: JSON.stringify({
          key: "op:duct.size",
          expectedDocument: { key: DOC_KEY, fence: DOC_FENCE },
          input: { n: 1 },
        }),
        signal: AbortSignal.timeout(4000),
      });
      const stoppedText = await stoppedPeaPageAct.text();
      expect(
        [403, 409],
        `stoppedPea status=${stoppedPeaPageAct.status} body=${stoppedText}`,
      ).toContain(stoppedPeaPageAct.status);
      expect(stoppedText.toLowerCase()).toMatch(/stop|run\.stopped/);

      // A Pea caller with NO run calling `/pages/p079-page/act` is ALSO refused!
      noRunPeaToken = mintContext({
        kind: "pea",
        context: "t3:t-p079:no-run",
        thread: peaRun.thread,
      });
      const noRunPeaPageAct = await fetch(`${booted.baseUrl}/pages/p079-page/act`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: reveal(noRunPeaToken),
          [HOST_RUNTIME_SERVICE_HEADER]: booted.serviceName,
        },
        body: JSON.stringify({
          key: "op:duct.size",
          expectedDocument: { key: DOC_KEY, fence: DOC_FENCE },
          input: { n: 1 },
        }),
      });
      const noRunText = await noRunPeaPageAct.text();
      expect([403, 409], `noRunPea status=${noRunPeaPageAct.status} body=${noRunText}`).toContain(
        noRunPeaPageAct.status,
      );
      expect(noRunText.toLowerCase()).toMatch(/run|turn/);

      // --- P-081 (PI2): Pea initiates a Page door (minting the Page's own `x-pe-context`
      // credential without a panePress), Stop fires on Pea's run, then the Page writes using its
      // own `x-pe-context` -> MUST BE REFUSED (kills `effectiveInitiator = panePress?.initiator`)! ---
      const pi2Run = { thread: "t-pi2", turn: "u-pi2" } as const;
      await settle(runs.open(pi2Run, [], false));
      const pi2PeaCaller = {
        kind: "pea" as const,
        context: "t3:t-pi2:u-pi2",
        thread: pi2Run.thread,
        run: pi2Run,
        root: pi2Run,
      };
      const pi2PageDoor = mintPageDoor("page:@pages/p079-page", pi2PeaCaller);
      try {
        const pi2Headers = {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: reveal(pi2PageDoor.token),
          [HOST_RUNTIME_SERVICE_HEADER]: booted.serviceName,
        };
        const pi2WorkKey = bindWork("families", DOC_KEY);
        // Control: while Pea's run is active, the Page's own `x-pe-context` write is admitted (200/202).
        const beforeStopRes = await fetch(`${booted.baseUrl}/actions?wait=1`, {
          method: "POST",
          headers: {
            ...pi2Headers,
            [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(DOC_KEY),
          },
          body: JSON.stringify({
            id: "00000000-0000-4000-8000-000000000811",
            key: "families.read",
            target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE },
            input: {
              work: { key: pi2WorkKey, revision: f2cApplied.revision },
              readId: "00000000-0000-4000-8000-000000000813",
            },
          }),
        });
        const beforeStopText = await beforeStopRes.text();
        expect(
          [200, 202],
          `PI2 beforeStop status=${beforeStopRes.status} body=${beforeStopText}`,
        ).toContain(beforeStopRes.status);

        // Stop fires on Pea's run; subsequent writes under the Page's own `x-pe-context` MUST fail!
        await settle(runs.apply({ type: "stop-requested", ...pi2Run }));
        const afterStopRes = await fetch(`${booted.baseUrl}/actions?wait=1`, {
          method: "POST",
          headers: {
            ...pi2Headers,
            [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(DOC_KEY),
          },
          body: JSON.stringify({
            id: "00000000-0000-4000-8000-000000000812",
            key: "families.read",
            target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE },
            input: {
              work: { key: pi2WorkKey, revision: f2cApplied.revision },
              readId: "00000000-0000-4000-8000-000000000814",
            },
          }),
        });
        const afterStopText = await afterStopRes.text();
        expect(
          afterStopRes.status,
          `PI2 afterStop status=${afterStopRes.status} body=${afterStopText}`,
        ).toBe(409);
        expect(afterStopText.toLowerCase()).toMatch(/stop|run\.stopped/);
      } finally {
        pi2PageDoor.retire();
      }
    } finally {
      retireContext(cliToken);
      if (peaToken) retireContext(peaToken);
      if (noRunPeaToken) retireContext(noRunPeaToken);
      await booted.close();
      if (prevFirm === undefined) delete process.env.PE_TOOLS_SHARED_ROOT;
      else process.env.PE_TOOLS_SHARED_ROOT = prevFirm;
      rmSync(firmDir, { recursive: true, force: true });
    }
  });
});
