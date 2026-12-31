import revitAnswers from "../../../packages/host-core/tests/project-home-answers.json" with { type: "json" };
import { wrote } from "./write-record.ts";
import {
  actionReceiptSchema,
  bindFile,
  bindWork,
  documentKeySchema,
  familiesObservationSummarySchema,
  familiesRouteState,
  familyCellKey,
  podMemberFile,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import type { ServiceHostHandle } from "@positive-energy/sdk-client/pe-service-host";
import { SSE_EVENT_TYPES, type SseEventEnvelope } from "@pe/host-contracts/pe-revit-contract";
import { NodeFileSystem, NodeHttpServer } from "@effect/platform-node";
import { feedDep, feedFactSchema, staleUnder } from "@pe/host-contracts/agent/feed";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readFeedUntil } from "./feed-test.ts";

import {
  HOST_CONTEXT_HEADER,
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
} from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";

import { stateTree } from "@pe/host-contracts/node/service-identity";
import {
  ActionJournal,
  AuthorityDb,
  BlobStore,
  documentFreshnessVersion,
  HeavyReadCache,
  RevitFleet,
  RevitTransport,
  RhvacError,
  RhvacRunner,
  RunRegistry,
  sha256Hex,
  WorkRead,
  WorkWrite,
  writer,
  type RevitSessionRef,
} from "@pe/host-core";
import { makeSseEvent, makeTrackedDoc } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { exchangeRevitTransport, type TestWireReply, type TestWireRequest } from "./action-host.ts";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { CaptureKinds } from "@pe/host-internal/kept-captures";
import { closeSharedPeDb, peDbSchema } from "@pe/host-internal/sqlite";
import { tools } from "@pe/product-catalog/actions";
import { submitAction } from "@pe/product-catalog/client/actions";
import { localOperations } from "@pe/rooms/contract/local-operations";
import { regionCode, roomsWork, takeoffsWork } from "@pe/rooms/product";
import {
  takeoffCaptureSchema,
  takeoffEditKey,
  takeoffSnapshotSchema,
} from "@pe/rooms/contract/takeoffs";
import { bindHostOrigin } from "@pe/runtime/context";
import { eq } from "drizzle-orm";
import { Context, Deferred, Effect, Layer, Option, Queue, Schema, Scope, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { assert, describe, expect, test } from "vite-plus/test";
import { snapshot as ductSnapshot } from "../../../products/ducts/domain/src/test-fixture.ts";
import {
  parameterLinksRouteState,
  sealedFamilySource,
} from "../../../products/families/host/src/family-actions.ts";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import { makePeAppLayer } from "../src/app.ts";
import { desktopHostLayer } from "../src/compose.ts";
import {
  desktopPeDbPath,
  resolveDesktopHostConfig,
  toDesktopCapabilities,
} from "../src/desktop-config.ts";
import { makeFamiliesHeavyStore } from "../src/heavy-read-stores.ts";
import { DesktopBlobStore } from "../src/local/blob-store.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { type DesktopReadRuntime } from "../src/reads/desktop-reads.ts";
import { HOST_RPC_DOCUMENT_FENCE_HEADER } from "../src/session-inventory.ts";
import { readMember } from "../src/settings.ts";
import { settle } from "./effect-test.ts";

const localWriter = () => ({
  requestId: randomUUID(),
  caller: { kind: "human" as const, via: "local" as const },
  readOnly: false,
});

const DOC_KEY: DocumentKey = documentKeySchema.parse("doc-d003-project");
const DOC_FENCE = { incarnationId: "inc-d003", openId: "1", keyEpoch: 0 };
const SESSION_ID = "revit-d003-session";
const encoder = new TextEncoder();

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

const CATALOG_FIXTURE_JSON = resolve(
  import.meta.dirname,
  "../../../products/ducts/domain/src/fixtures/catalogs/price-lbp/catalog.json",
);

const makeSessionRef = (): RevitSessionRef => ({
  sessionId: SESSION_ID,
  process: {
    id: process.pid,
    startUtcUnixMs: 1_700_000_000_000,
    instanceId: "inst-d003",
  },
  year: 2026,
  sdkSessionId: "sdk-d003",
  buildStamp: "d003-test",
  selector: { lane: "dev", serviceName: "d003-test", sourceRoot: null, installedRoot: null },
});

const parseLegacyFrameToEvent = (raw: string, fallbackSeq: number): SseEventEnvelope => {
  const parsed = JSON.parse(raw) as {
    event?: string;
    seq?: number;
    incarnationId?: string;
    documents?: Array<{
      openId?: string;
      key: DocumentKey;
      fence: { incarnationId: string; openId: string; keyEpoch: number };
      title?: string;
      path?: string;
      isActive?: boolean;
      isFamilyDocument?: boolean;
      changeRevision?: number;
    }>;
  };
  const d = parsed.documents?.[0];
  if (!d) {
    return makeSseEvent(parsed.seq ?? fallbackSeq, SSE_EVENT_TYPES.docClosed, {
      documentKeyId: DOC_KEY,
      closed: true,
    });
  }
  const openSeq = Number.parseInt(String(d.fence.openId).replace(/^\D+/, ""), 10) || 1;
  const doc = makeTrackedDoc({
    key: d.key,
    openIncarnationId: d.fence.incarnationId,
    openSequence: openSeq,
    revisionSequence: d.changeRevision ?? 1,
    title: d.title ?? "Hospital.rvt",
    path: d.path ?? "C:/models/Hospital.rvt",
    isFamily: Boolean(d.isFamilyDocument),
    isActive: d.isActive ?? true,
  });
  return makeSseEvent(
    (parsed.seq ?? fallbackSeq) + 1,
    parsed.event === "DocumentChanged" ? SSE_EVENT_TYPES.docChanged : SSE_EVENT_TYPES.docOpened,
    doc as never,
  );
};

const makeFakeRevitTransport = (options: {
  readonly projectHome?: string | null;
  readonly viewImagePngPath?: string;
  readonly inventory?: Stream.Stream<string>;
  readonly currentRevision?: () => number;
  readonly exchangeHandler?: (
    sessionId: string,
    request: TestWireRequest,
  ) => TestWireReply | Promise<TestWireReply>;
}) => {
  const sessionRef = makeSessionRef();
  const currentDoc = () =>
    makeTrackedDoc({
      key: DOC_KEY,
      openIncarnationId: DOC_FENCE.incarnationId,
      openSequence: Number(DOC_FENCE.openId),
      keyEpoch: DOC_FENCE.keyEpoch,
      revisionSequence: options.currentRevision?.() ?? 1,
      title: "Hospital.rvt",
      path: "C:/models/Hospital.rvt",
      isActive: true,
    });
  let seqCounter = 0;
  return Layer.succeed(
    RevitTransport,
    exchangeRevitTransport({
      roster: Stream.make({ sessions: [sessionRef], complete: true }).pipe(
        Stream.concat(Stream.never),
      ),
      events: () =>
        options.inventory
          ? options.inventory.pipe(Stream.map((raw) => parseLegacyFrameToEvent(raw, ++seqCounter)))
          : Stream.make(makeSseEvent(1, SSE_EVENT_TYPES.docOpened, currentDoc() as never)).pipe(
              Stream.concat(Stream.never),
            ),
      listDocs: () =>
        Effect.sync(() => (options.inventory && !options.currentRevision ? [] : [currentDoc()])),
      exchange: (sessionId, request) =>
        Effect.promise(async () => {
          if (options.exchangeHandler) return options.exchangeHandler(sessionId, request);
          const body = request.body ? JSON.parse(request.body) : {};
          const opKey = body.key ?? body.operationKey;
          const requestId = typeof body.requestId === "string" ? body.requestId : undefined;
          const replyMeta = {
            ...(requestId ? { requestId } : {}),
            ...(opKey ? { key: opKey } : {}),
          };
          if (opKey === "project.home.get") {
            return {
              status: 200,
              body: encoder.encode(
                JSON.stringify({
                  ...replyMeta,
                  verdict: "ok",
                  result: options.projectHome
                    ? { ...revitAnswers.bound, path: options.projectHome }
                    : revitAnswers.unbound,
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
                    summary: {
                      totalFamilies: 1,
                      placedFamilies: 1,
                      unplacedFamilies: 0,
                      totalTypes: 1,
                      totalPlacedInstances: 2,
                      truncated: false,
                    },
                    families: [
                      {
                        familyId: 1001,
                        familyUniqueId: "fam-1001",
                        familyName: "Supply Diffuser",
                        categoryName: "Air Terminals",
                        typeCount: 1,
                        placedInstanceCount: 2,
                        types: [
                          {
                            typeId: 2001,
                            typeUniqueId: "type-2001",
                            typeName: "24x24",
                            placedInstanceCount: 2,
                          },
                        ],
                      },
                    ],
                    issues: [],
                  },
                }),
              ),
            };
          }
          if (opKey === "revit.context.view-image" && options.viewImagePngPath) {
            return {
              status: 200,
              body: encoder.encode(
                JSON.stringify({
                  ...replyMeta,
                  verdict: "ok",
                  result: {
                    view: {
                      kind: "View",
                      documentKey: DOC_KEY,
                      elementId: 42,
                      uniqueId: "view-42",
                      label: "Level 1",
                    },
                    registration: {
                      imageSha256: sha256Hex(TINY_PNG),
                      width: 1,
                      height: 1,
                      topLeft: [0, 1, 0],
                      topRight: [1, 1, 0],
                      bottomLeft: [0, 0, 0],
                    },
                    filePath: options.viewImagePngPath,
                    byteSize: TINY_PNG.length,
                    width: 1,
                    height: 1,
                    lens: { basis: "UserView", viewId: 42 },
                    hidden: [],
                    marks: [],
                    refused: false,
                    notDrawn: [],
                  },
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
              }),
            ),
          };
        }),
    }),
  );
};

async function bootLiveHost(options?: {
  readonly root?: string;
  readonly revit?: boolean;
  readonly seedProjectHome?: boolean;
  readonly inventory?: Stream.Stream<string>;
  readonly currentRevision?: () => number;
  readonly rhvacRunner?: Layer.Layer<RhvacRunner>;
  readonly exchangeHandler?: (
    sessionId: string,
    request: TestWireRequest,
  ) => TestWireReply | Promise<TestWireReply>;
}) {
  const isolatedRoot = options?.root ?? makeIsolatedTempDir(join(tmpdir(), "pe-d003-d004-"));
  const stateDir = join(isolatedRoot, "state");
  const userHome = join(isolatedRoot, "user-home");
  const sharedDrive = join(isolatedRoot, "shared-drive");
  const firmHome = join(sharedDrive, "Software", "Pe.Tools");
  const projectPointer = options?.seedProjectHome ? "Projects/Hospital" : null;
  const projectPeRoot = projectPointer
    ? join(sharedDrive, "Projects", "Hospital", "Pe.Tools")
    : null;
  const viewImagePngPath = join(isolatedRoot, "view-capture.png");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(userHome, { recursive: true });
  mkdirSync(firmHome, { recursive: true });
  if (projectPeRoot) mkdirSync(projectPeRoot, { recursive: true });
  writeFileSync(viewImagePngPath, TINY_PNG);

  const prevProductHome = process.env.PE_TOOLS_PRODUCT_HOME;
  const prevSharedRoot = process.env.PE_TOOLS_SHARED_ROOT;
  process.env.PE_TOOLS_PRODUCT_HOME = userHome;
  process.env.PE_TOOLS_SHARED_ROOT = firmHome;

  const baseOwnership = resolveDesktopHostConfig();
  const hostOwnership = {
    ...baseOwnership,
    rootPath: stateDir,
    stateTree: () => stateTree(stateDir),
  };
  const scope = Scope.makeUnsafe();
  const server = createServer();
  const serviceToken = "d003-service-secret-token";
  let port = 0;
  const handle = Deferred.makeUnsafe<ServiceHostHandle>();
  const readRuntime: DesktopReadRuntime = {};
  const dbPath = desktopPeDbPath(hostOwnership);

  const coreLayer = desktopHostLayer(hostOwnership, {
    readRuntime,
    ports: {
      rhvacRunner: options?.rhvacRunner,
      authorityDb: { path: dbPath },
      cacheDb: { path: join(stateDir, "cache.db") },
      blobs: { rootDir: join(stateDir, "blobs") },
      ...(options?.revit
        ? {
            revitTransportLayer: makeFakeRevitTransport({
              projectHome: projectPointer,
              viewImagePngPath,
              inventory: options.inventory,
              currentRevision: options.currentRevision,
              exchangeHandler: options.exchangeHandler,
            }),
          }
        : {}),
      principalVerifier: {
        port: () => port,
      },
    },
  });

  const { routes, services } = makePeAppLayer(
    {
      config: hostOwnership,
      coreLayer,
      readRuntime,
      capabilities: { ...toDesktopCapabilities(hostOwnership), revit: Boolean(options?.revit) },
      lifecycle: { handle },
      webRoot: null,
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

  if (options?.revit) {
    const fleet = Context.get(serviceContext, RevitFleet);
    for (let i = 0; i < 60; i++) {
      const roster = await settle(fleet.roster);
      if (roster.documents.length >= 1) break;
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    userHome,
    firmHome,
    projectPeRoot,
    readRuntime,
    serviceContext,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await settle(Scope.close(scope, Effect.exit(Effect.void) as never));
      if (prevProductHome === undefined) delete process.env.PE_TOOLS_PRODUCT_HOME;
      else process.env.PE_TOOLS_PRODUCT_HOME = prevProductHome;
      if (prevSharedRoot === undefined) delete process.env.PE_TOOLS_SHARED_ROOT;
      else process.env.PE_TOOLS_SHARED_ROOT = prevSharedRoot;
      closeSharedPeDb(dbPath);
      if (!options?.root) rmSync(isolatedRoot, { recursive: true, force: true });
    },
  };
}

const exactTarget = {
  kind: "document" as const,
  key: DOC_KEY,
  fence: DOC_FENCE,
  session: SESSION_ID,
};

function commandClient(
  host: Awaited<ReturnType<typeof bootLiveHost>>,
  token: ReturnType<typeof mintContext>,
) {
  const headers = { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(token) };
  const journal = Context.get(host.serviceContext, ActionJournal);
  const admit = async (
    key: string,
    input: unknown,
    target: unknown = exactTarget,
    id: string = randomUUID(),
  ) => {
    const res = await fetch(`${host.baseUrl}/actions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id, key, input, target }),
    });
    const text = await res.text();
    expect([200, 202], text).toContain(res.status);
    const body: unknown = JSON.parse(text);
    const receipt = actionReceiptSchema.parse(body);
    expect(receipt.id).toBe(id);
    return receipt;
  };
  return {
    admit,
    headers,
    wait: (id: string) => settle(journal.wait(id)),
    execute: async (key: string, input: unknown, target?: unknown, id?: string) => {
      const row = await admit(key, input, target, id);
      return row.state === "running" ? settle(journal.wait(row.id)) : row;
    },
  };
}

test("Rooms retires only unchanged cells with exact native readback and retains replacement evidence", async () => {
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const regionA = "12345678-1234-1234-1234-1234567890ab-00000001";
  const regionB = "12345678-1234-1234-1234-1234567890ab-00000002";
  const replacement = {
    owner: "regionRecord",
    status: "Invalid",
    reason: "Replace unreadable record",
    rawUtf8Sha256: "a".repeat(64),
  };
  let broken = true;
  let drawBody: unknown;
  const host = await bootLiveHost({
    revit: true,
    exchangeHandler: async (_session, request) => {
      const { key, requestId, target, request: input, body } = JSON.parse(request.body!);
      let result: unknown = {};
      if (key === "takeoffs.record-replacements")
        result = { regions: broken ? replacement : null, registry: null };
      if (key === "rooms.draw") {
        drawBody = input ?? body;
        result = { uniqueId: "drawn-region", elementId: 7 };
      }
      if (key === "rooms.roster")
        result = { levels: [], regions: [], trackedRegionIds: [regionA, regionB] };
      if (key === "ducts.snapshot.roster" || key === "ducts.snapshot.walk") result = ductSnapshot;
      if (key === "rooms.write") {
        held.resolve();
        await release.promise;
        result = {
          cells: [
            { uniqueId: regionA, field: "name", value: "Office" },
            { uniqueId: regionB, field: "name", value: "Other" },
            { uniqueId: regionA, field: "people", value: 3 },
          ],
        };
      }
      return {
        status: 200,
        body: encoder.encode(
          JSON.stringify({ key, requestId, verdict: "ok", ranOn: target, result }),
        ),
      };
    },
  });
  const token = mintContext({ kind: "human", via: "cli" });
  try {
    const client = commandClient(host, token);
    const write = Context.get(host.serviceContext, WorkWrite);
    const by = await settle(writer(localWriter()).pipe(Effect.provideContext(host.serviceContext)));
    const key = bindWork("rooms", DOC_KEY);
    const nameA = regionCode(regionA);
    const nameB = regionCode(regionB);
    const seed = roomsWork.schema.parse({
      writeIntent: {
        "rooms.draw": {
          edit: {
            by: "human",
            value: {
              view: "view-level-1",
              loops: [
                [
                  [0, 0],
                  [1, 0],
                  [1, 1],
                  [0, 0],
                ],
              ],
              name: "Zone",
            },
          },
        },
      },
      name: {
        [nameA]: { edit: { value: "Office", by: "human" } },
        [nameB]: { edit: { value: "Conference", by: "human" } },
      },
      people: { [nameA]: { edit: { value: 3, by: "human" } } },
    });
    const first = await settle(write.put(key, { doc: seed, expectedRevision: 0 }, by));
    const input = { work: { key, revision: first.revision } };
    const preview = await client.execute("rooms.draw.preview", input);
    expect(preview).toMatchObject({
      state: "succeeded",
      result: { evidence: { regions: replacement } },
    });
    const drawn = await client.execute("rooms.draw", { ...input, previewRef: preview.id });
    expect(drawn).toMatchObject({ state: "succeeded", previewRef: preview.id });
    expect(drawBody).toMatchObject({ replacing: replacement });
    broken = false;

    const get = () =>
      settle(
        Context.get(host.serviceContext, WorkRead).get(key).pipe(Effect.provide(FeedDepsNoopLayer)),
      );
    const { revision } = await get();
    const sheetInput = { work: { key, revision } };
    const planned = await client.execute("sheet.plan", sheetInput);
    expect(planned).toMatchObject({ state: "succeeded", result: { evidence: { regions: null } } });
    const ductKey = bindWork("duct-systems", DOC_KEY);
    const ductWork = await settle(
      write.put(ductKey, { doc: tools.ducts.work.schema.parse({}), expectedRevision: 0 }, by),
    );
    const ductPlan = await client.execute("sheet.plan", {
      work: { key: ductKey, revision: ductWork.revision },
    });
    expect(ductPlan).toMatchObject({ state: "succeeded", target: planned.target });
    const apply = await client.admit("sheet.apply", { ...sheetInput, previewRef: planned.id });
    expect(apply.state, JSON.stringify(apply)).toBe("running");
    await Promise.race([
      held.promise,
      client.wait(apply.id).then((row) => {
        throw Error(`The Rooms write settled before dispatch: ${JSON.stringify(row)}`);
      }),
    ]);
    await settle(
      write.put(
        key,
        {
          expectedRevision: revision,
          patches: [{ path: ["people", nameA, "edit"], value: { value: 12, by: "human" } }],
        },
        by,
      ),
    );
    release.resolve();
    const settled = await client.wait(apply.id);
    expect(settled).toMatchObject({
      state: "succeeded",
      previewRef: planned.id,
      retirements: [
        {
          paths: [["name", nameA, "edit"]],
          changed: [["people", nameA, "edit"]],
        },
      ],
    });
    const saved = roomsWork.schema.parse((await get()).doc);
    expect(saved.name[nameA]?.edit).toBeUndefined();
    expect(saved.name[nameB]?.edit?.value).toBe("Conference");
    expect(saved.people[nameA]?.edit?.value).toBe(12);
  } finally {
    release.resolve();
    retireContext(token);
    await host.close();
  }
});

test("RHVAC local writes reach one journal-owned contribution and act on real temporary files", async () => {
  const root = makeIsolatedTempDir(join(tmpdir(), "pe-rhvac-journal-"));
  const file = join(root, "sample.r10");
  const launched = join(root, "launch.txt");
  writeFileSync(file, "before");
  const fileIdentity = {
    fileName: "sample.r10",
    projectTitle: "Hospital",
    clientName: "",
    stamp: "0123456789abcdef",
  };
  const tables = {
    Room: {
      rows: [
        {
          Identifier: 101,
          Number: 1,
          Description: "Office",
          SystemNumber: 1,
          ZoneNumber: 1,
          Length: 100,
          Width: 1,
          Height: 8,
          PeopleNumber: 2,
          LightingWatts: 0,
          EquipmentSensible: 0,
          EquipmentLatent: 0,
          VentilationCFM: 0,
          FloorLength: null,
          RoofLength: null,
          WallLength: null,
          GlassWidth: null,
          DoorWidth: null,
        },
      ],
    },
    System: { rows: [{ Number: 1, Description: "System 1" }] },
  };
  const inspected: string[] = [];
  const versionOf = (input: unknown) =>
    sha256Hex(
      readFileSync(Schema.decodeUnknownSync(localOperations["rhvac.open"].request)(input).path),
    );
  const rhvacRunner = Layer.succeed(RhvacRunner, {
    run: ({ op, input, expectedVersion }) =>
      Effect.try({
        try: () => {
          if (op === "hash") return versionOf(input);
          if (op === "inspect") {
            const sha256 = versionOf(input);
            inspected.push(sha256);
            return { schemaVersion: 1, source: { sha256 }, tables };
          }
          if (op === "sync") {
            const request = Schema.decodeUnknownSync(localOperations["rhvac.sync"].request)(input);
            const prior = readFileSync(request.targetPath);
            if (request.updates.length && expectedVersion !== sha256Hex(prior))
              throw Error("The admitted version did not reach the RHVAC writer");
            writeFileSync(request.targetPath + ".backup", prior);
            writeFileSync(
              request.targetPath,
              request.updates.length ? JSON.stringify(request.updates) : "committed",
            );
            return {
              targetPath: request.targetPath,
              backupPath: request.targetPath + ".backup",
              swapped: true,
              fileIdentity,
              systems: [],
              insertedRooms: [],
              updated: request.updates.length,
              seedRoom: { identifier: 1, action: "deleted", reason: "untouched" },
              assemblyFallbacks: [],
              roomsBefore: 1,
              roomsAfter: 0,
              log: "saved",
            };
          }
          if (op !== "launch") throw Error(`Unexpected RHVAC operation ${op}`);
          const { path } = Schema.decodeUnknownSync(localOperations["rhvac.launch"].request)(input);
          writeFileSync(launched, readFileSync(path));
          return { path, launched: true };
        },
        catch: (error) => new RhvacError({ op, code: "failed", message: String(error) }),
      }),
  });
  const host = await bootLiveHost({
    root,
    rhvacRunner,
    revit: true,
    exchangeHandler: (_session, request) => {
      const { key, requestId, target } = JSON.parse(request.body!);
      return {
        status: 200,
        body: encoder.encode(
          JSON.stringify({
            key,
            requestId,
            verdict: "ok",
            ranOn: target,
            result: { regions: null, registry: null },
          }),
        ),
      };
    },
  });
  const token = mintContext({ kind: "human", via: "cli" });
  try {
    const client = commandClient(host, token);
    const sync = { targetPath: file, inserts: [], updates: [], deleteUntouchedSeedRoom: true };
    const denied = await fetch(`${host.baseUrl}/call`, {
      method: "POST",
      headers: client.headers,
      body: JSON.stringify({ key: "rhvac.sync", request: sync }),
    });
    expect(denied.status).toBe(409);
    expect(readFileSync(file, "utf8")).toBe("before");
    for (const [key, request] of [
      ["rhvac.sync", sync],
      ["rhvac.launch", { path: file }],
    ] as const) {
      const row = await client.execute(key, request, { kind: "host" });
      expect(row).toMatchObject({ state: "succeeded", steps: [{ key, state: "succeeded" }] });
      const { opAttempt } = peDbSchema;
      const attempts = await settle(
        Context.get(host.serviceContext, AuthorityDb).read((tx) =>
          tx.select().from(opAttempt).where(eq(opAttempt.commandId, row.id)).all(),
        ),
      );
      expect(attempts).toMatchObject([
        { opKey: key, state: "succeeded", evidenceSha: expect.stringMatching(/^[a-f0-9]{64}$/) },
      ]);
    }
    expect(readFileSync(file + ".backup", "utf8")).toBe("before");
    expect(readFileSync(launched, "utf8")).toBe("committed");
    const db = Context.get(host.serviceContext, AuthorityDb);
    const fleet = Context.get(host.serviceContext, RevitFleet);
    const kept = new CaptureKinds({
      db,
      blobs: Context.get(host.serviceContext, DesktopBlobStore),
      roster: fleet.roster,
      run: settle,
    });
    const document = (await settle(fleet.roster)).documents[0]!;
    const work = bindWork("takeoffs", DOC_KEY);
    const at = "C:/models/Hospital.rvt";
    const capturedAt = new Date().toISOString();
    const lane = { view: "view-level-1", label: "Level 1", replayPath: null };
    const roomId = "room-101";
    const capture = await settle(
      kept.of("takeoff", takeoffCaptureSchema).acquire(
        { ...document.act, version: documentFreshnessVersion(document) },
        Effect.succeed({
          provenance: { kind: "live", target: document.act },
          capturedAt,
          snapshot: takeoffSnapshotSchema.parse({
            reading: { at, version: null, observedAt: capturedAt },
            world: {
              docName: "Hospital",
              r10Path: file,
              lanes: [lane],
              systems: [],
              zones: [
                {
                  zone: {
                    guid: "zone-1",
                    elementId: 1,
                    key: "zone-1",
                    ordinal: 1,
                    lane,
                    color: "",
                    loops: [],
                    declaredSqft: 100,
                    bounds: { minX: 0, minY: 0, maxX: 10, maxY: 10 },
                  },
                  stage: "synced",
                  tags: ["System 1"],
                  name: "Floor",
                  driftSqft: 0,
                  residues: [],
                  runs: [],
                  heldSqft: 0,
                  rooms: [
                    {
                      guid: roomId,
                      elementId: 101,
                      name: "Office",
                      type: "office",
                      sqft: 100,
                      ceilingFt: 8,
                      label: [5, 5],
                      flags: [],
                      analysis: { state: "current" },
                      outer: null,
                      holes: [],
                      data: null,
                      provenance: { runId: "run", sourceRoomId: roomId, sourceSqft: 100 },
                      r10: {
                        identifier: 101,
                        fileIdentity: "sample.r10#0123456789abcdef",
                        syncedAt: capturedAt,
                        lastSyncedSqft: 100,
                      },
                    },
                  ],
                },
              ],
            },
            zoneFrs: [],
            regionsByZone: {},
          }),
        }),
      ),
    );
    const by = await settle(writer(localWriter()).pipe(Effect.provideContext(host.serviceContext)));
    const addr = takeoffEditKey(roomId, "people");
    const doc = takeoffsWork.schema.parse({
      writeIntent: {
        "takeoffs.sync": {
          edit: {
            by: "human",
            value: {
              path: file,
              captureId: capture.id,
              zones: ["zone-1"],
              fileVersion: sha256Hex(readFileSync(file)),
            },
          },
        },
      },
      edits: { [addr]: { edit: { value: 6, by: "human" } } },
    });
    const staged = await settle(
      Context.get(host.serviceContext, WorkWrite).put(work, { doc, expectedRevision: 0 }, by),
    );
    const input = { work: { key: work, revision: staged.revision } };
    const plan = await client.execute("takeoffs.sync.preview", input);
    expect(plan).toMatchObject({ state: "succeeded" });
    const applied = await client.execute("takeoffs.sync", { ...input, previewRef: plan.id });
    expect(applied).toMatchObject({
      state: "succeeded",
      previewRef: plan.id,
      steps: [{ key: "rhvac.sync", state: "succeeded" }],
      retirements: [{ paths: [["edits", addr, "edit"]] }],
      boundRetirement: {
        confirmed: [{ evidence: { kind: "op-attempt", stepId: applied.steps[0]!.id } }],
      },
    });
    const live = await settle(
      Context.get(host.serviceContext, WorkRead).get(work).pipe(Effect.provide(FeedDepsNoopLayer)),
    );
    expect(takeoffsWork.schema.parse(live.doc).edits[addr]?.edit).toBeUndefined();
    expect(inspected).toHaveLength(1);
    const appliedFile = readFileSync(file);
    expect(JSON.parse(appliedFile.toString())).toMatchObject([{ identifier: 101, people: 6 }]);

    const snapshot = structuredClone(capture.snapshot);
    const room = snapshot.world.zones[0]!.rooms[0]!;
    room.r10 = null;
    room.ceilingFt = 0;
    room.data = { people: 6, lightingW: 0, equipSensible: 0, equipLatent: 0, ventilationCfm: 0 };
    const badCapture = await settle(
      kept.of("takeoff", takeoffCaptureSchema).acquire(
        { ...document.act, version: documentFreshnessVersion(document) },
        Effect.succeed({
          provenance: { kind: "live", target: document.act },
          capturedAt,
          snapshot,
        }),
      ),
    );
    const invalid = takeoffsWork.schema.parse({
      writeIntent: {
        "takeoffs.sync": {
          edit: {
            by: "human",
            value: {
              path: file,
              captureId: badCapture.id,
              zones: ["zone-1"],
              fileVersion: sha256Hex(appliedFile),
            },
          },
        },
      },
    });
    const badWork = await settle(
      Context.get(host.serviceContext, WorkWrite).put(
        work,
        { doc: invalid, expectedRevision: live.revision },
        by,
      ),
    );
    const refused = await fetch(`${host.baseUrl}/actions`, {
      method: "POST",
      headers: client.headers,
      body: JSON.stringify({
        id: randomUUID(),
        key: "takeoffs.sync.preview",
        target: exactTarget,
        input: { work: { key: work, revision: badWork.revision } },
      }),
    });
    expect(refused.headers.get("x-pe-refusal")).toBe("rhvac.insert");
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("invalid ceiling height 0");
    expect(readFileSync(file)).toEqual(appliedFile);
  } finally {
    retireContext(token);
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Family Foundry verifies the bytes of a BOM root and its ordered Pod includes", async () => {
  const root = makeIsolatedTempDir(join(tmpdir(), "pe-family-sources-"));
  const pod = "fixtures";
  const podDir = join(root, pod);
  const familyFixtures = resolve(
    import.meta.dirname,
    "../../../../dotnet/Pe.Revit.Tests/Fixtures/FamilyModel",
  );
  try {
    mkdirSync(join(podDir, "settings"), { recursive: true });
    writeFileSync(
      join(podDir, "pod.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: pod,
        name: "Fixture",
        version: "1.0.0",
        entrypoints: [],
      }),
    );
    const original = readFileSync(join(familyFixtures, "a-box.json"));
    const extra = readFileSync(join(familyFixtures, "b-grd.json"));
    writeFileSync(join(podDir, "settings/plain.json"), original);
    writeFileSync(
      join(podDir, "settings/with-bom.json"),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), extra]),
    );
    const rootBytes = Buffer.from(
      `﻿${JSON.stringify({ $include: ["@local/plain", "@local/with-bom"] })}`,
    );
    writeFileSync(join(podDir, "settings/root.json"), rootBytes);
    const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
    const read = async (path: string) => {
      const { sha256, bytesBase64 } = await settle(
        readMember({ pod, path }, { podsRoot: root }).pipe(Effect.provide(NodeFileSystem.layer)),
      );
      return { id: pod, path, sha256, bytesBase64 };
    };
    const source = sealedFamilySource.parse({
      root: { ...(await read("settings/root.json")), origin: "SavedMember" },
      dependencies: await Promise.all(["settings/plain.json", "settings/with-bom.json"].map(read)),
    });
    expect(source.dependencies.map((entry) => entry.path)).toEqual([
      "settings/plain.json",
      "settings/with-bom.json",
    ]);
    for (const entry of [source.root, ...source.dependencies]) {
      const expected = readFileSync(join(podDir, entry.path));
      expect(Buffer.from(entry.bytesBase64, "base64")).toEqual(expected);
      expect(entry.sha256).toBe(hash(expected));
    }
    const bytes = source.root.bytesBase64;
    for (const invalid of [bytes + "!", bytes.slice(0, 4) + "\n " + bytes.slice(4)]) {
      expect(
        sealedFamilySource.safeParse({
          ...source,
          root: { ...source.root, bytesBase64: invalid },
        }).success,
      ).toBe(false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Families seals one preview reference, retires evidenced leaves and invalidates loaded families before readback", async () => {
  const names = ["Supply Diffuser", "Transfer Grille"];
  const category = "Air Terminals";
  const filter = {
    categoryNames: [category],
    familyNames: names,
    placementScope: "AllLoaded" as const,
  };
  const idOf = (name: string) => names.indexOf(name) + 1;
  const rowOf = (name: string) => ({
    familyId: idOf(name),
    familyUniqueId: `family-${idOf(name)}`,
    familyName: name,
    categoryName: category,
  });
  const catalog = names.map((name) => ({
    ...rowOf(name),
    typeCount: 1,
    placedInstanceCount: 0,
    types: [
      {
        typeId: idOf(name) + 10,
        typeUniqueId: `type-${idOf(name) + 10}`,
        typeName: "Standard",
        placedInstanceCount: 0,
      },
    ],
  }));
  const authored = (selected: string[]) =>
    selected.map((name) => ({
      ...rowOf(name),
      typeNames: ["Standard"],
      authoredParameters: [],
      issues: [],
      isPartial: false,
    }));
  const matrix = (selected: string[]) => ({
    issues: [],
    families: selected.map((name) => ({
      ...rowOf(name),
      typeNames: ["Standard"],
      parameters: [],
      issues: [],
      isPartial: false,
      placedInstanceCount: 0,
    })),
  });
  const nativeInputs: unknown[] = [];
  let convergedPatch: boolean | undefined;
  let cachedAtReadback: string | null | undefined;
  let latest: () => Promise<{ id: string } | null>;
  const host = await bootLiveHost({
    revit: true,
    exchangeHandler: async (_session, request) => {
      const { key, requestId, target, request: input, body } = JSON.parse(request.body!);
      const args = input ?? body;
      let result: unknown = {};
      if (key === "revit.catalog.loaded-families")
        result = {
          summary: {
            totalFamilies: 2,
            placedFamilies: 0,
            unplacedFamilies: 2,
            totalTypes: 2,
            totalPlacedInstances: 0,
            truncated: false,
          },
          issues: [],
          families: catalog,
        };
      if (key === "families.plan")
        result = {
          diagnostics: [],
          families: args.familyNames.map((name: string) => ({
            familyId: idOf(name),
            familyName: name,
            planHash: sha256Hex(name),
            changes: [
              { section: "types", key: "Standard.Mark", kind: "Set", before: "old", after: "new" },
            ],
            runEffects: [],
            refusals: [],
            warnings: [],
          })),
        };
      if (key === "families.apply") {
        nativeInputs.push(args);
        const selected = Object.values(args.familyNames) as string[];
        const receipts = selected.map((name) => {
          const success = convergedPatch !== undefined || name === names[0];
          return {
            familyId: idOf(name),
            familyName: name,
            success,
            converged: success && (name === names[0] || convergedPatch === true),
            residue: [],
            errors: [],
          };
        });
        result = {
          diagnostics: receipts.some(({ success }) => !success)
            ? [{ code: "Cancelled", path: "", message: "Second leaf cancelled" }]
            : [],
          receipts,
        };
      }
      if (key === "revit.matrix.loaded-families") {
        if (!args.phase && !args.snapshots) cachedAtReadback = (await latest())?.id ?? null;
        result =
          args.phase === "Check"
            ? {
                families: [],
                issues: [],
                relevance: {
                  verdict: "Unaffected",
                  familyIds: [],
                  span: { before: args.since, after: args.since },
                },
              }
            : args.phase === "Prepare"
              ? {
                  families: [],
                  issues: [],
                  authoredSnapshots: authored(args.filter.familyNames),
                  source: { families: catalog, revitVersion: "2026", version: "1" },
                }
              : matrix(args.filter.familyNames);
      }
      return {
        status: 200,
        body: encoder.encode(
          JSON.stringify({ key, requestId, verdict: "ok", ranOn: target, result }),
        ),
      };
    },
  });
  const token = mintContext({ kind: "human", via: "cli" });
  const run = { thread: "families-review", turn: "one" };
  const planner = {
    kind: "pea",
    context: "t3:families-review:one",
    thread: run.thread,
    run,
  } as const;
  const peaToken = mintContext(planner);
  try {
    await settle(Context.get(host.serviceContext, RunRegistry).open(run, [], false));
    const peaClient = commandClient(host, peaToken);
    const client = commandClient(host, token);
    const work = bindWork("families", DOC_KEY);
    const store = makeFamiliesHeavyStore(Context.get(host.serviceContext, HeavyReadCache));
    latest = () => store.latestFamilies(work);
    const readScope = async (revision: number) => {
      const reading = await client.execute("families.read", {
        work: { key: work, revision },
        readId: randomUUID(),
      });
      expect(reading).toMatchObject({ state: "succeeded" });
      assert("result" in reading);
      const { documentMark, envelope } = familiesObservationSummarySchema.parse(reading.result);
      expect(documentMark).toMatchObject({ key: DOC_KEY, fence: DOC_FENCE, changeRevision: 1 });
      assert(envelope);
      return { work: { key: work, revision: envelope.revision } };
    };
    const cells = names.map((familyName) =>
      familyCellKey({ familyName, typeName: "Standard", parameter: "Mark" }),
    );
    const staged = familiesRouteState.schema.parse({
      scope: { edit: { value: filter, by: "human" } },
      cells: Object.fromEntries(
        cells.map((cell) => [
          cell,
          { edit: { value: { value: "new", storageType: "String" }, by: "human" } },
        ]),
      ),
    });
    const by = await settle(writer(localWriter()).pipe(Effect.provideContext(host.serviceContext)));
    const seeded = await settle(
      Context.get(host.serviceContext, WorkWrite).put(
        work,
        { doc: staged, expectedRevision: 0 },
        by,
      ),
    );
    const input = await readScope(seeded.revision);
    const captured = (await store.latestFamilies(work))!;
    const preview = await client.execute("families.apply.preview", input);
    expect(preview).toMatchObject({ state: "succeeded" });
    expect(nativeInputs).toHaveLength(0);
    const applied = await peaClient.execute("families.apply", { ...input, previewRef: preview.id });
    expect(applied).toMatchObject({
      caller: planner,
      claims: [{ kind: "receipt", id: preview.id }],
      state: "incomplete",
      error: expect.stringContaining("Not every reviewed family"),
      previewRef: preview.id,
      retirements: [{ paths: [["cells", cells[0], "edit"]] }],
      result: {
        results: [
          { readback: { id: expect.any(String) } },
          { native: { receipts: [{ success: false }] } },
        ],
      },
    });
    expect(applied.id).not.toBe(preview.id);
    expect(nativeInputs).toHaveLength(2);
    expect(preview).toMatchObject({ result: { derivedRequest: nativeInputs } });
    expect(nativeInputs[0]).toMatchObject({
      plan: `${sha256Hex(preview.id).slice(0, 24)}:prepared`,
    });
    expect(cachedAtReadback).toBeNull();
    expect(await store.families(captured.id)).toEqual(captured);
    expect(await latest()).toMatchObject({
      readback: { sourceId: captured.id, verifiedFamilies: [{ name: names[0] }] },
    });
    const live = await settle(
      Context.get(host.serviceContext, WorkRead).get(work).pipe(Effect.provide(FeedDepsNoopLayer)),
    );
    const saved = familiesRouteState.schema.parse(live.doc);
    expect(saved.cells[cells[0]!]?.edit).toBeUndefined();
    expect(saved.cells[cells[1]!]?.edit?.value.value).toBe("new");
    const writes = Context.get(host.serviceContext, WorkWrite);
    const patch = {
      edit: {
        by: "human" as const,
        value: {
          path: "edit/patch.json",
          content: JSON.stringify({
            $schema: "/schemas/settings/FamilyFoundry/patches.json",
            select: { names },
            patch: { types: { Standard: { Mark: "new" } } },
          }),
        },
      },
    };
    const patched = await settle(
      writes.put(
        work,
        { doc: { ...saved, cells: {}, patch }, expectedRevision: live.revision },
        by,
      ),
    );
    const patchInput = await readScope(patched.revision);
    convergedPatch = false;
    const patchPlan = await client.execute("families.apply.preview", patchInput);
    expect(patchPlan).toMatchObject({
      state: "succeeded",
    });
    expect(
      await client.execute("families.apply", { ...patchInput, previewRef: patchPlan.id }),
    ).toMatchObject({
      state: "incomplete",
      error: expect.stringContaining("Not every reviewed family"),
      retirements: [],
    });
    const afterPartial = await settle(
      Context.get(host.serviceContext, WorkRead).get(work).pipe(Effect.provide(FeedDepsNoopLayer)),
    );
    expect(familiesRouteState.schema.parse(afterPartial.doc).patch).toEqual(patch);
    const namedPlanId = randomUUID();
    const namedInput = await readScope(afterPartial.revision);
    const namedRequest = { ...namedInput, plan: namedPlanId };
    expect(
      await peaClient.execute("families.plan", namedInput, exactTarget, namedPlanId),
    ).toMatchObject({
      state: "succeeded",
      prepared: { state: "unprepared" },
      result: { sealedPlan: { kind: "batch" } },
    });
    convergedPatch = true;
    const shared = await peaClient.execute("families.apply.preview", namedRequest);
    expect(shared).toMatchObject({
      state: "succeeded",
      caller: planner,
      result: { seal: { caller: planner } },
    });
    const author = { kind: "human", via: "cli" };
    expect(
      await client.execute("families.apply", { ...namedRequest, previewRef: shared.id }),
    ).toMatchObject({
      state: "succeeded",
      caller: author,
      result: { seal: { caller: author } },
      claims: [
        { kind: "receipt", id: namedPlanId },
        { kind: "receipt", id: shared.id },
      ],
      retirements: [{ paths: [["patch", "edit"]] }],
    });
    expect(nativeInputs.at(-1)).toMatchObject({ plan: namedPlanId });
  } finally {
    retireContext(peaToken);
    retireContext(token);
    await host.close();
  }
});

for (const mode of ["lagging", "delivered", "foreign", "foreign-delivered"] as const)
  test(`Families batch Apply chains each step on the basis the previous one returned (${mode})`, async () => {
    const names = ["Supply Diffuser", "Transfer Grille"];
    const category = "Air Terminals";
    const idOf = (name: string) => names.indexOf(name) + 1;
    const rowOf = (name: string) => ({
      familyId: idOf(name),
      familyUniqueId: `family-${idOf(name)}`,
      familyName: name,
      categoryName: category,
    });
    const catalog = names.map((name) => ({
      ...rowOf(name),
      typeCount: 1,
      placedInstanceCount: 0,
      types: [
        {
          typeId: idOf(name) + 10,
          typeUniqueId: `type-${idOf(name) + 10}`,
          typeName: "Standard",
          placedInstanceCount: 0,
        },
      ],
    }));
    const authored = (selected: string[]) =>
      selected.map((name) => ({
        ...rowOf(name),
        typeNames: ["Standard"],
        authoredParameters: [],
        issues: [],
        isPartial: false,
      }));
    const matrix = (selected: string[]) => ({
      issues: [],
      families: selected.map((name) => ({
        ...rowOf(name),
        typeNames: ["Standard"],
        parameters: [],
        issues: [],
        isPartial: false,
        placedInstanceCount: 0,
      })),
    });
    let revision = 1;
    let seq = 0;
    const basis = () => ({ key: DOC_KEY, source: DOC_KEY, fence: DOC_FENCE, revision });
    const frame = (event?: string) =>
      JSON.stringify({
        ...(event ? { event } : {}),
        incarnationId: DOC_FENCE.incarnationId,
        seq: seq++,
        documents: [
          {
            openId: DOC_FENCE.openId,
            key: DOC_KEY,
            source: DOC_KEY,
            fence: DOC_FENCE,
            title: "Hospital.rvt",
            path: "C:/models/Hospital.rvt",
            isActive: true,
            isFamilyDocument: false,
            changeRevision: revision,
            projectHome: null,
          },
        ],
      });
    const events = await settle(Queue.unbounded<string>());
    const inventory = Stream.concat(Stream.make(frame()), Stream.fromQueue(events));
    const deliver = async () => {
      await settle(Queue.offer(events, frame("DocumentChanged")));
      for (let i = 0; i < 200; i++) {
        const roster = await settle(Context.get(host.serviceContext, RevitFleet).roster);
        if (roster.documents[0]?.changeRevision === revision) return;
        await new Promise((r) => setTimeout(r, 5));
      }
      throw Error("The roster never delivered the edit.");
    };
    const applied: { names: string[]; reviewed: number; refused: boolean }[] = [];
    const host: Awaited<ReturnType<typeof bootLiveHost>> = await bootLiveHost({
      revit: true,
      inventory,
      currentRevision: () => revision,
      exchangeHandler: async (_session, request) => {
        const { key, requestId, target, request: input, body } = JSON.parse(request.body!);
        const args = input ?? body;
        const reply = (fields: Record<string, unknown>) => ({
          status: 200,
          body: encoder.encode(JSON.stringify({ key, requestId, ranOn: target, ...fields })),
        });
        let result: unknown = {};
        if (key === "revit.catalog.loaded-families")
          result = {
            summary: {
              totalFamilies: 2,
              placedFamilies: 0,
              unplacedFamilies: 2,
              totalTypes: 2,
              totalPlacedInstances: 0,
              truncated: false,
            },
            issues: [],
            families: catalog,
          };
        if (key === "families.plan")
          result = {
            diagnostics: [],
            families: args.familyNames.map((name: string) => ({
              familyId: idOf(name),
              familyName: name,
              planHash: sha256Hex(name),
              changes: [
                {
                  section: "types",
                  key: "Standard.Mark",
                  kind: "Set",
                  before: "old",
                  after: "new",
                },
              ],
              runEffects: [],
              refusals: [],
              warnings: [],
            })),
          };
        if (key === "families.apply") {
          const selected = Object.values(args.familyNames) as string[];
          expect(request.expectedFence?.revisionSequence).toBe(target.changeRevision);
          const stale = target.changeRevision !== revision || target.source !== DOC_KEY;
          applied.push({ names: selected, reviewed: target.changeRevision, refused: stale });
          if (stale)
            return reply({
              verdict: "refused",
              code: "stale-fence",
              detail: "The reviewed document changed. Read and plan again.",
              touched: { kind: "none" },
            });
          revision++;
          const evidence = { documentKey: DOC_KEY, revision, after: basis() };
          if (mode.startsWith("foreign")) revision++;
          if (mode.endsWith("delivered")) await deliver();
          return reply({
            verdict: "ok",
            touched: wrote(["apply"], { modified: [1] }),
            evidence,
            result: {
              diagnostics: [],
              receipts: selected.map((name) => ({
                familyId: idOf(name),
                familyName: name,
                success: true,
                converged: true,
                residue: [],
                errors: [],
              })),
            },
          });
        }
        if (key === "revit.matrix.loaded-families")
          result =
            args.phase === "Check"
              ? {
                  families: [],
                  issues: [],
                  relevance: {
                    verdict: "Unaffected",
                    familyIds: [],
                    span: { before: args.since, after: basis() },
                  },
                }
              : args.phase === "Prepare"
                ? {
                    families: [],
                    issues: [],
                    authoredSnapshots: authored(args.filter.familyNames),
                    source: { families: catalog, revitVersion: "2026", version: "1" },
                  }
                : matrix(args.filter.familyNames);
        return reply({ verdict: "ok", result });
      },
    });
    const token = mintContext({ kind: "human", via: "cli" });
    try {
      const client = commandClient(host, token);
      const work = bindWork("families", DOC_KEY);
      const cells = names.map((familyName) =>
        familyCellKey({ familyName, typeName: "Standard", parameter: "Mark" }),
      );
      const by = await settle(
        writer(localWriter()).pipe(Effect.provideContext(host.serviceContext)),
      );
      const seeded = await settle(
        Context.get(host.serviceContext, WorkWrite).put(
          work,
          {
            doc: familiesRouteState.schema.parse({
              scope: {
                edit: {
                  value: {
                    categoryNames: [category],
                    familyNames: names,
                    placementScope: "AllLoaded",
                  },
                  by: "human",
                },
              },
              cells: Object.fromEntries(
                cells.map((cell) => [
                  cell,
                  { edit: { value: { value: "new", storageType: "String" }, by: "human" } },
                ]),
              ),
            }),
            expectedRevision: 0,
          },
          by,
        ),
      );
      const reading = await client.execute("families.read", {
        work: { key: work, revision: seeded.revision },
        readId: randomUUID(),
      });
      expect(reading).toMatchObject({ state: "succeeded" });
      assert("result" in reading);
      const { envelope } = familiesObservationSummarySchema.parse(reading.result);
      assert(envelope);
      const input = { work: { key: work, revision: envelope.revision } };
      const plan = await client.execute("families.apply.preview", input);
      expect(plan).toMatchObject({
        state: "succeeded",
      });
      const apply = await client.execute("families.apply", { ...input, previewRef: plan.id });
      const store = makeFamiliesHeavyStore(Context.get(host.serviceContext, HeavyReadCache));
      const after = familiesRouteState.schema.parse(
        (
          await settle(
            Context.get(host.serviceContext, WorkRead)
              .get(work)
              .pipe(Effect.provide(FeedDepsNoopLayer)),
          )
        ).doc,
      );
      if (mode.startsWith("foreign")) {
        expect(applied).toEqual([
          { names: [names[0]], reviewed: 1, refused: false },
          ...(mode === "foreign" ? [{ names: [names[1]], reviewed: 2, refused: true }] : []),
        ]);
        expect(apply).toMatchObject({ retirements: [{ paths: [["cells", cells[0], "edit"]] }] });
        expect(apply.state).not.toBe("succeeded");
        expect(after.cells[cells[0]!]?.edit).toBeUndefined();
        expect(after.cells[cells[1]!]?.edit?.value.value).toBe("new");
        return;
      }
      expect(applied).toEqual([
        { names: [names[0]], reviewed: 1, refused: false },
        { names: [names[1]], reviewed: 2, refused: false },
      ]);
      expect(apply).toMatchObject({
        state: "succeeded",
        retirements: [
          {
            paths: [
              ["cells", cells[0], "edit"],
              ["cells", cells[1], "edit"],
            ],
          },
        ],
        result: {
          results: [
            { readback: { id: expect.any(String) } },
            { readback: { id: expect.any(String) } },
          ],
        },
      });
      expect(after.cells[cells[0]!]?.edit).toBeUndefined();
      expect(after.cells[cells[1]!]?.edit).toBeUndefined();
      expect(await store.latestFamilies(work)).toMatchObject({
        readback: { verifiedFamilies: names.map((name) => ({ name })) },
      });
    } finally {
      retireContext(token);
      await host.close();
    }
  });

test("Family reading refuses malformed input and a valid evaluation with no staged profile edits", async () => {
  const token = mintContext({ kind: "human", via: "cli" });
  const host = await bootLiveHost({
    revit: true,
    exchangeHandler: (_session, request) => {
      const { key, requestId, target } = JSON.parse(request.body!);
      if (key === "project.home.get") {
        return {
          status: 200,
          body: encoder.encode(
            JSON.stringify({
              key,
              requestId,
              verdict: "ok",
              ranOn: target,
              result: revitAnswers.unbound,
            }),
          ),
        };
      }
      expect(key).toBe("revit.detail.parameter-links");
      const result = {
        profile: null,
        evaluation: null,
        status: {
          hasStoredProfile: false,
          updaterRegistered: false,
          activeDefinitionCount: 0,
          activeAssignmentCount: 0,
        },
        profileChanged: false,
        appliedWriteCount: 0,
      };
      return {
        status: 200,
        body: encoder.encode(
          JSON.stringify({
            key,
            requestId,
            verdict: "ok",
            ranOn: target,
            result,
          }),
        ),
      };
    },
  });
  try {
    const scope = bindWork("parameter-links", DOC_KEY);
    const by = await settle(writer(localWriter()).pipe(Effect.provideContext(host.serviceContext)));
    await settle(
      Context.get(host.serviceContext, WorkWrite).put(
        scope,
        { doc: parameterLinksRouteState.schema.parse({}), expectedRevision: 0 },
        by,
      ),
    );
    const post = (key: string, input: unknown) =>
      fetch(`${host.baseUrl}/family/readings`, {
        method: "POST",
        headers: {
          ...commandClient(host, token).headers,
          [HOST_RPC_BRIDGE_SESSION_HEADER]: SESSION_ID,
          [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(DOC_KEY),
          [HOST_RPC_DOCUMENT_FENCE_HEADER]: encodeURIComponent(JSON.stringify(DOC_FENCE)),
        },
        body: JSON.stringify({ key, input, scope }),
      });
    const malformed = await post("family.saved", { id: 5 });
    expect(malformed.status).toBe(422);
    expect(malformed.headers.get("x-pe-refusal")).toBe("input.invalid");
    const refused = await post("parameter-links.read", { evaluate: true });
    expect(refused.status).toBe(409);
    expect(refused.headers.get("x-pe-refusal")).toBe("family.read");
    expect(await refused.text()).toContain("Stage a parameter-link definition or assignment first");
  } finally {
    retireContext(token);
    await host.close();
  }
});

test("Settings member save retires the staged value with the exact applied Homes receipt", async () => {
  const host = await bootLiveHost();
  const token = mintContext({ kind: "human", via: "cli" });
  try {
    const pod = "member-proof";
    const path = "settings/result.json";
    const podDir = join(host.userHome, "Pods", pod);
    mkdirSync(join(podDir, "settings"), { recursive: true });
    writeFileSync(
      join(podDir, "pod.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: pod,
        name: "Proof",
        version: "1.0.0",
        entrypoints: [],
      }),
    );
    const content = '{"name":"previous"}\n';
    writeFileSync(join(podDir, path), content);
    const file = podMemberFile({ pod, path });
    const key = bindFile(file);
    const by = await settle(writer(localWriter()).pipe(Effect.provideContext(host.serviceContext)));
    const write = Context.get(host.serviceContext, WorkWrite);
    const staged = await settle(
      write.put(
        key,
        {
          expectedRevision: 0,
          doc: {
            basis: { file, rawContent: content, sha256: sha256Hex(content) },
            fields: { "/name": { edit: { value: "accepted", by: "human" } } },
          },
        },
        by,
      ),
    );
    const result = await commandClient(host, token).execute(
      "settings.write",
      { work: { key, revision: staged.revision } },
      { kind: "host" },
    );
    const written = readFileSync(join(podDir, path), "utf8");
    expect(JSON.parse(written)).toEqual({ name: "accepted" });
    expect(result).toMatchObject({
      state: "succeeded",
      retirements: [{ paths: [["fields", "/name", "edit"]] }],
      boundRetirement: {
        confirmed: [
          { evidence: { kind: "home-write", seq: expect.any(Number), sha256: sha256Hex(written) } },
        ],
      },
    });
    const { homeWrite } = peDbSchema;
    const writes = await settle(
      Context.get(host.serviceContext, AuthorityDb).read((tx) =>
        tx
          .select()
          .from(homeWrite)
          .where(eq(homeWrite.relPath, `Pods/${pod}/${path}`))
          .all(),
      ),
    );
    expect(writes).toMatchObject([{ state: "applied", sha256: sha256Hex(written) }]);
    expect(result).toMatchObject({
      boundRetirement: { confirmed: [{ evidence: { seq: writes[0]!.seq } }] },
    });
  } finally {
    retireContext(token);
    await host.close();
  }
});

describe("D-003 & D-004 live cutover host witnesses", () => {
  test("saved takeoffs remain readable after host restart and cache.db replacement", async () => {
    const root = makeIsolatedTempDir(join(tmpdir(), "pe-takeoff-restart-"));
    const token = mintContext({ kind: "human", via: "cli" });
    const headers = { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(token) };
    const exactHeaders = {
      ...headers,
      [HOST_RPC_BRIDGE_SESSION_HEADER]: SESSION_ID,
      [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(DOC_KEY),
      [HOST_RPC_DOCUMENT_FENCE_HEADER]: encodeURIComponent(JSON.stringify(DOC_FENCE)),
    };
    const call = (base: string, key: string, request: unknown = {}, targetHeaders = headers) =>
      fetch(`${base}/call`, {
        method: "POST",
        headers: targetHeaders,
        body: JSON.stringify({ key, request }),
      });
    const saved = async (base: string, request?: unknown) => {
      const response = await call(base, "takeoffs.saved", request);
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(200);
      return body;
    };
    try {
      const at = "C:/models/Hospital.rvt";
      const nativeReply = {
        reading: { at, version: null, observedAt: "2026-01-02T03:04:05.000Z" },
        snapshot: { status: { systems: [] }, zoneFrs: [], regionsByZone: {} },
      };
      let snapshots = 0;
      const host = await bootLiveHost({
        root,
        revit: true,
        exchangeHandler: (_session, request) => {
          const { key, requestId, target } = JSON.parse(request.body!);
          const result =
            key === "revit.catalog.project-index"
              ? {
                  summary: {
                    levelCount: 0,
                    sheetCount: 0,
                    viewCount: 0,
                    scheduleCount: 0,
                    categoryCount: 0,
                    familyCount: 0,
                    truncated: false,
                  },
                  levels: [],
                  sheets: [],
                  views: [],
                  schedules: [],
                  categories: [],
                  families: [],
                  browserOrganizations: [],
                  issues: [],
                }
              : key === "takeoffs.snapshot"
                ? nativeReply
                : { path: null };
          if (key === "takeoffs.snapshot") {
            snapshots++;
            expect(target).toEqual({ key: DOC_KEY, fence: DOC_FENCE });
          }
          return {
            status: 200,
            body: encoder.encode(
              JSON.stringify({ key, requestId, ranOn: target, verdict: "ok", result }),
            ),
          };
        },
      });
      const doc = (await settle(Context.get(host.serviceContext, RevitFleet).roster)).documents[0]!;
      const opening = { ...doc.act, version: documentFreshnessVersion(doc) };
      const capture = await (async () => {
        try {
          const unavailable = await call(host.baseUrl, "takeoffs.snapshot");
          expect(unavailable.status).toBe(409);
          expect(unavailable.headers.get("x-pe-refusal")).toBe("read.target");
          expect(snapshots).toBe(0);
          const file = host.readRuntime.productFile!;
          const stale = await settle(
            Effect.result(
              file(
                "takeoff-capture",
                { target: DOC_KEY, snapshot: nativeReply, views: [] },
                {
                  ...opening,
                  fence: { ...DOC_FENCE, keyEpoch: 2 },
                },
              ),
            ),
          );
          expect(stale).toMatchObject({ _tag: "Failure", failure: { problem: "stale-fence" } });
          expect(await saved(host.baseUrl)).toEqual([]);
          const response = await call(host.baseUrl, "takeoffs.snapshot", {}, exactHeaders);
          const body = await response.json();
          expect(response.status, JSON.stringify(body)).toBe(200);
          expect(body).toEqual(nativeReply);
          const malformed = await call(
            host.baseUrl,
            "takeoffs.snapshot",
            { views: "bad" },
            exactHeaders,
          );
          expect(malformed.status).toBe(422);
          expect(malformed.headers.get("x-pe-refusal")).toBe("input.invalid");
          expect(snapshots).toBe(1);
          const rows = await saved(host.baseUrl);
          expect(rows).toHaveLength(1);
          const capture = takeoffCaptureSchema.parse(
            await saved(host.baseUrl, { captureId: rows[0].id }),
          );
          expect(capture.provenance).toEqual({
            kind: "live",
            target: { key: DOC_KEY, fence: DOC_FENCE },
          });
          const httpStatus = await fetch(`${host.baseUrl}/takeoffs/observations`, {
            headers: exactHeaders,
          });
          expect(httpStatus.status).toBe(200);
          expect(await httpStatus.json()).toMatchObject({
            kind: "ready",
            target: DOC_KEY,
            captureId: capture.id,
          });
          const httpSaved = await fetch(
            `${host.baseUrl}/takeoffs/observations?saved&document=${encodeURIComponent(at)}`,
            { headers },
          );
          expect(httpSaved.status).toBe(200);
          expect(await httpSaved.json()).toEqual(rows);
          return capture;
        } finally {
          await host.close();
        }
      })();
      rmSync(join(root, "state", "cache.db"));
      const restarted = await bootLiveHost({ root });
      try {
        expect(await saved(restarted.baseUrl)).toMatchObject([{ id: capture.id, document: at }]);
        expect(await saved(restarted.baseUrl, { captureId: capture.id })).toEqual(capture);
        const reading = await fetch(`${restarted.baseUrl}/pe/reads/value`, {
          method: "POST",
          headers: { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(token) },
          body: JSON.stringify({
            read: "takeoffs.captures",
            args: { target: DOC_KEY, capture: capture.id },
          }),
        });
        const envelope = await reading.json();
        expect(reading.status, JSON.stringify(envelope)).toBe(200);
        expect(envelope.value).toMatchObject({ captures: [{ id: capture.id }], saved: capture });
        const artifact = await saved(restarted.baseUrl, { captureId: capture.id, text: true });
        expect(readFileSync(artifact.path, "utf8")).toBe(artifact.text);
        expect(JSON.parse(artifact.text)).toEqual(capture);
        const bytes = Buffer.from(artifact.text);
        const blob = await settle(
          Context.get(restarted.serviceContext, BlobStore).get(sha256Hex(bytes)),
        );
        expect(Option.isSome(blob)).toBe(true);
        expect(Option.getOrThrow(blob)).toEqual(new Uint8Array(bytes));
      } finally {
        await restarted.close();
      }
    } finally {
      retireContext(token);
      rmSync(root, { recursive: true, force: true });
    }
  });
  test.each(["changeRevision", "openId", "incarnationId"] as const)(
    "Rooms preserves saved captures and rejects stale live evidence when %s changes",
    async (change) => {
      const changed = Deferred.makeUnsafe<void>();
      const nextFence = { ...DOC_FENCE };
      if (change === "openId") nextFence.openId = "2";
      if (change === "incarnationId") nextFence.incarnationId = "inc-restarted";
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const at = "C:/models/Hospital.rvt";
      const view = "view-level-1";
      const frame = (seq: number, changeRevision: number, fence: typeof DOC_FENCE) =>
        JSON.stringify({
          event: "snapshot",
          incarnationId: fence.incarnationId,
          seq,
          documents: [
            {
              key: DOC_KEY,
              source: DOC_KEY,
              openId: fence.openId,
              fence,
              title: "Hospital.rvt",
              path: at,
              isActive: true,
              isFamilyDocument: false,
              changeRevision,
            },
          ],
        });
      const initialAt = "2026-01-02T03:04:05.000Z";
      const obsoleteAt = "2026-01-02T03:05:05.000Z";
      const freshAt = "2026-01-02T03:06:05.000Z";
      let nextSnapshot = initialAt;
      const host = await bootLiveHost({
        revit: true,
        inventory: Stream.make(frame(0, 1, DOC_FENCE)).pipe(
          Stream.concat(
            Stream.fromIterable(
              change === "openId" ? [JSON.stringify({ seq: 1, documents: [] })] : [],
            ).pipe(
              Stream.flatMap((closeFrame) =>
                Stream.fromEffect(Deferred.await(changed).pipe(Effect.as(closeFrame))),
              ),
            ),
          ),
          Stream.concat(
            Stream.fromEffect(
              Deferred.await(changed).pipe(
                Effect.as(frame(2, change === "changeRevision" ? 2 : 1, nextFence)),
              ),
            ),
          ),
          Stream.concat(Stream.never),
        ),
        exchangeHandler: async (_session, request) => {
          const { key, requestId, target } = JSON.parse(request.body!);
          let result: unknown;
          if (key === "rooms.roster")
            result = {
              levels: [
                {
                  name: "Level 1",
                  elevation: 0,
                  views: [{ name: "Floor plan", uniqueId: view, type: "FloorPlan" }],
                },
              ],
              regions: [],
            };
          else if (key === "takeoffs.candidates") result = { regions: [] };
          else if (key === "takeoffs.snapshot") {
            const observedAt = nextSnapshot;
            if (observedAt === obsoleteAt) {
              held.resolve();
              await release.promise;
            }
            result = {
              reading: { at, version: null, observedAt },
              snapshot: {
                status: { systems: [] },
                zoneFrs: [],
                regionsByZone: {},
                unreadable: [{ elementId: null, parameter: "registry", reason: observedAt }],
              },
            };
          } else result = { path: null };
          return {
            status: 200,
            body: encoder.encode(
              JSON.stringify({ key, requestId, ranOn: target, verdict: "ok", result }),
            ),
          };
        },
      });
      const token = mintContext({ kind: "human", via: "cli" });
      const post = async (path: string, input: unknown) => {
        const res = await fetch(host.baseUrl + path, {
          method: "POST",
          headers: { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(token) },
          body: JSON.stringify(input),
        });
        const body = await res.json();
        expect(res.status, JSON.stringify(body)).toBe(200);
        return body;
      };
      const read = async (read: string, args: unknown) =>
        (await post("/pe/reads/value", { read, args })).value;
      const adoption = () => read("takeoffs.adoption", { target: DOC_KEY, views: [view] });
      const saved = (): Promise<Array<{ id: string; capturedAt: string }>> =>
        post("/call", { key: "takeoffs.saved", request: {} });
      const status = () => read("takeoffs.observations", { target: DOC_KEY });
      const document = async () =>
        (await settle(Context.get(host.serviceContext, RevitFleet).roster)).documents[0];
      try {
        expect((await adoption()).unreadable[0].reason).toBe(initialAt);
        const [initial] = await saved();
        expect(initial!.capturedAt).toBe(initialAt);
        expect(await status()).toMatchObject({ kind: "ready", captureId: initial!.id });
        if (change !== "changeRevision") {
          Deferred.doneUnsafe(changed, Effect.void);
          await expect.poll(document).toMatchObject({ act: { key: DOC_KEY, fence: nextFence } });
          expect(await status()).toMatchObject({ kind: "failed", previousId: initial!.id });
          expect(await saved()).toEqual([initial]);
          expect(
            await post("/call", { key: "takeoffs.saved", request: { captureId: initial!.id } }),
          ).toMatchObject({
            id: initial!.id,
            capturedAt: initialAt,
            provenance: { target: { key: DOC_KEY, fence: DOC_FENCE } },
          });
          return;
        }
        nextSnapshot = obsoleteAt;
        const raced = adoption();
        await Promise.race([
          held.promise,
          raced.then(() => {
            throw Error("snapshot was never held");
          }),
        ]);
        Deferred.doneUnsafe(changed, Effect.void);
        await expect
          .poll(document)
          .toMatchObject({ act: { key: DOC_KEY, fence: DOC_FENCE }, changeRevision: 2 });
        nextSnapshot = freshAt;
        release.resolve();
        expect((await raced).unreadable[0].reason).toBe(freshAt);
        const captures = await saved();
        const fresh = captures[0]!;
        expect(captures.map((c) => c.capturedAt)).toEqual([freshAt, initialAt]);
        const { kv } = peDbSchema;
        const rows = await settle(
          Context.get(host.serviceContext, AuthorityDb).read((db) =>
            db.select({ id: kv.key }).from(kv).where(eq(kv.ns, "kept:takeoff")).all(),
          ),
        );
        expect(rows.map((row) => row.id).sort()).toEqual([initial!.id, fresh.id].sort());
        expect(await status()).toMatchObject({ kind: "ready", captureId: fresh.id });
      } finally {
        release.resolve();
        retireContext(token);
        await host.close();
      }
    },
  );
  test("D-003: real action-client settings.adopt + Stage + settings.apply passes assertIdentity, persists firm file, and binds target in intentSha", async () => {
    const host = await bootLiveHost();
    const cliToken = mintContext({ kind: "human", via: "cli" });
    const origin = bindHostOrigin(async (req) => {
      const parsed = new URL(req.url);
      const headers = new Headers(req.headers);
      headers.set(HOST_CONTEXT_HEADER, reveal(cliToken));
      const body =
        req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
      return fetch(`${host.baseUrl}${parsed.pathname}${parsed.search}`, {
        method: req.method,
        headers,
        body,
      });
    });
    try {
      const fileWork = bindFile({ home: "firm", path: "Settings/ducts.json" });
      const workRes = await fetch(
        `${host.baseUrl}/pe/route-state/settings?file=${encodeURIComponent("firm/Settings/ducts.json")}`,
      );
      expect(workRes.status).toBe(200);
      const workEnv = (await workRes.json()) as { revision: number };

      const adoptId = randomUUID();
      const adoptInput = {
        sha256: null,
        work: { key: fileWork, revision: workEnv.revision },
      };
      const adoptReceipt = await submitAction(
        { id: adoptId, key: "settings.adopt", target: { kind: "host" }, input: adoptInput },
        origin.baseUrl,
        10_000,
      );
      expect(adoptReceipt.state).toBe("succeeded");
      if (adoptReceipt.state === "succeeded") {
        expect(adoptReceipt.input).toEqual(adoptInput);
        expect("id" in adoptReceipt.input).toBe(false);
        expect("target" in adoptReceipt.input).toBe(false);
      }

      const mismatchRes = await fetch(`${host.baseUrl}/actions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: reveal(cliToken),
        },
        body: JSON.stringify({
          id: adoptId,
          key: "settings.adopt",
          target: { kind: "session", session: "other-session" },
          input: adoptInput,
        }),
      });
      expect(mismatchRes.status).toBe(409);

      const afterAdopt = (await (
        await fetch(
          `${host.baseUrl}/pe/route-state/settings?file=${encodeURIComponent("firm/Settings/ducts.json")}`,
        )
      ).json()) as { revision: number; doc: { basis: { sha256: string | null } | null } };
      expect(afterAdopt.doc.basis).not.toBeNull();
      expect(afterAdopt.doc.basis?.sha256).toBeNull();

      const stageRes = await fetch(
        `${host.baseUrl}/pe/route-state/settings/apply?file=${encodeURIComponent("firm/Settings/ducts.json")}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [HOST_CONTEXT_HEADER]: reveal(cliToken),
          },
          body: JSON.stringify({
            expectedRevision: afterAdopt.revision,
            press: "press-d003-1",
            label: "Edit ducts firm settings",
            patches: [
              {
                path: ["fields", "", "edit"],
                value: { value: JSON.stringify({ designFriction: 0.09 }, null, 2) },
              },
            ],
          }),
        },
      );
      expect(stageRes.status).toBe(200);
      const staged = (await stageRes.json()) as { ok: boolean; revision: number };
      expect(staged.ok).toBe(true);

      const applyInput = { work: { key: fileWork, revision: staged.revision } };
      const applyReceipt = await submitAction(
        { id: randomUUID(), key: "settings.apply", target: { kind: "host" }, input: applyInput },
        origin.baseUrl,
        10_000,
      );
      expect(applyReceipt.state).toBe("succeeded");
      if (applyReceipt.state === "succeeded") {
        expect(applyReceipt.input).toEqual(applyInput);
        expect("id" in applyReceipt.input).toBe(false);
        expect("target" in applyReceipt.input).toBe(false);
      }

      const persisted = JSON.parse(
        readFileSync(join(host.firmHome, "Settings", "ducts.json"), "utf8"),
      ) as { designFriction: number };
      expect(persisted.designFriction).toBe(0.09);

      const afterApply = (await (
        await fetch(
          `${host.baseUrl}/pe/route-state/settings?file=${encodeURIComponent("firm/Settings/ducts.json")}`,
        )
      ).json()) as { doc: { fields?: Record<string, { edit?: unknown }> } };
      expect(afterApply.doc.fields?.[""]?.edit ?? null).toBeNull();
    } finally {
      origin.release();
      retireContext(cliToken);
      await host.close();
    }
  });

  test("D-003 (P-087 / DA4): concurrent edit B written after consumption and before retirement survives settings.apply retirement", async () => {
    const host = await bootLiveHost();
    const cliToken = mintContext({ kind: "human", via: "cli" });
    const origin = bindHostOrigin(async (req) => {
      const parsed = new URL(req.url);
      const headers = new Headers(req.headers);
      headers.set(HOST_CONTEXT_HEADER, reveal(cliToken));
      const body =
        req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
      return fetch(`${host.baseUrl}${parsed.pathname}${parsed.search}`, {
        method: req.method,
        headers,
        body,
      });
    });
    let unsubscribe = () => {};
    try {
      const fileWork = bindFile({ home: "firm", path: "Settings/ducts.json" });
      const workUrl = `${host.baseUrl}/pe/route-state/settings?file=${encodeURIComponent("firm/Settings/ducts.json")}`;
      const applyUrl = `${host.baseUrl}/pe/route-state/settings/apply?file=${encodeURIComponent("firm/Settings/ducts.json")}`;

      const work0 = (await (await fetch(workUrl)).json()) as { revision: number };
      const adoptReceipt = await submitAction(
        {
          id: randomUUID(),
          key: "settings.adopt",
          target: { kind: "host" },
          input: { sha256: null, work: { key: fileWork, revision: work0.revision } },
        },
        origin.baseUrl,
        10_000,
      );
      expect(adoptReceipt.state).toBe("succeeded");

      const afterAdopt = (await (await fetch(workUrl)).json()) as { revision: number };
      const editA = JSON.stringify({ designFriction: 0.09 }, null, 2);
      const editB = JSON.stringify({ designFriction: 0.14 }, null, 2);
      const stageARes = await fetch(applyUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: reveal(cliToken),
        },
        body: JSON.stringify({
          expectedRevision: afterAdopt.revision,
          press: "press-da4-a",
          label: "Stage edit A",
          patches: [{ path: ["fields", "", "edit"], value: { value: editA } }],
        }),
      });
      expect(stageARes.status).toBe(200);
      const stagedA = (await stageARes.json()) as { ok: boolean; revision: number };
      expect(stagedA.ok).toBe(true);

      const workspace = host.readRuntime.workspace!;
      let editBWrite: Promise<unknown> | undefined;
      const author = await settle(
        writer(localWriter()).pipe(
          Effect.provideService(RunRegistry, Context.get(host.serviceContext, RunRegistry)),
        ),
      );
      unsubscribe = workspace.subscribe((event) => {
        if (editBWrite || event.route !== "settings" || event.revision !== stagedA.revision + 1) {
          return;
        }
        editBWrite = workspace.write(fileWork, "settings", author, {
          kind: "apply",
          expectedRevision: event.revision,
          press: "press-da4-b",
          label: "Stage concurrent edit B",
          patches: [{ path: ["fields", "", "edit"], value: { value: editB } }],
        });
      });

      const applyReceipt = await submitAction(
        {
          id: randomUUID(),
          key: "settings.apply",
          target: { kind: "host" },
          input: { work: { key: fileWork, revision: stagedA.revision } },
        },
        origin.baseUrl,
        10_000,
      );
      expect(applyReceipt.state).toBe("succeeded");
      expect(editBWrite).toBeDefined();
      const editBResult = (await editBWrite) as { ok?: boolean };
      expect(editBResult.ok).toBe(true);

      const persisted = JSON.parse(
        readFileSync(join(host.firmHome, "Settings", "ducts.json"), "utf8"),
      ) as { designFriction: number };
      expect(persisted.designFriction).toBe(0.09);

      const afterApply = (await (await fetch(workUrl)).json()) as {
        doc: { fields?: Record<string, { edit?: { value?: unknown } | null }> };
      };
      expect(afterApply.doc.fields?.[""]?.edit?.value).toBe(editB);
    } finally {
      unsubscribe();
      origin.release();
      retireContext(cliToken);
      await host.close();
    }
  });

  test("W5 (P-103): a Pea-authored settings write is stamped with Pea as its Work actor", async () => {
    const host = await bootLiveHost();
    const cliToken = mintContext({ kind: "human", via: "cli" });
    const origin = bindHostOrigin(async (req) => {
      const parsed = new URL(req.url);
      const headers = new Headers(req.headers);
      headers.set(HOST_CONTEXT_HEADER, reveal(cliToken));
      const body =
        req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
      return fetch(`${host.baseUrl}${parsed.pathname}${parsed.search}`, {
        method: req.method,
        headers,
        body,
      });
    });
    const peaRun = { thread: "thr-w5-settings", turn: "turn-w5-settings-1" };
    try {
      const fileWork = bindFile({ home: "firm", path: "Settings/ducts.json" });
      const workUrl = `${host.baseUrl}/pe/route-state/settings?file=${encodeURIComponent("firm/Settings/ducts.json")}`;
      const applyUrl = `${host.baseUrl}/pe/route-state/settings/apply?file=${encodeURIComponent("firm/Settings/ducts.json")}`;
      const work0 = (await (await fetch(workUrl)).json()) as { revision: number };
      const adopted = await submitAction(
        {
          id: randomUUID(),
          key: "settings.adopt",
          target: { kind: "host" },
          input: { sha256: null, work: { key: fileWork, revision: work0.revision } },
        },
        origin.baseUrl,
        10_000,
      );
      expect(adopted.state).toBe("succeeded");

      await settle(Context.get(host.serviceContext, RunRegistry).open(peaRun, [], false));
      const afterAdopt = (await (await fetch(workUrl)).json()) as { revision: number };
      const peaToken = mintContext({
        kind: "pea",
        context: `t3:${peaRun.thread}:${peaRun.turn}`,
        thread: peaRun.thread,
        run: peaRun,
      });
      const staged = await fetch(applyUrl, {
        method: "POST",
        headers: { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(peaToken) },
        body: JSON.stringify({
          expectedRevision: afterAdopt.revision,
          press: "press-w5-pea-settings",
          label: "Pea stages design friction",
          patches: [
            {
              path: ["fields", "", "edit"],
              value: { value: JSON.stringify({ designFriction: 0.11 }, null, 2) },
            },
          ],
        }),
      });
      retireContext(peaToken);
      expect(staged.status, await staged.clone().text()).toBe(200);
      const written = (await staged.json()) as { ok: boolean; revision: number };
      expect(written.ok).toBe(true);

      const edits = await settle(
        Context.get(host.serviceContext, WorkRead)
          .history(fileWork)
          .pipe(Effect.provide(FeedDepsNoopLayer)),
      );
      const peaEdit = edits.find((edit) => edit.revision === written.revision)!;
      expect(peaEdit.record).toMatchObject({
        kind: "apply",
        press: "press-w5-pea-settings",
        actor: { kind: "pea", thread: peaRun.thread },
      });
      expect(
        edits.filter((edit) => edit.revision < written.revision).map((e) => e.record.actor.kind),
      ).not.toContain("pea");
    } finally {
      origin.release();
      retireContext(cliToken);
      await host.close();
    }
  });

  test("A re-keyed document opening probes and publishes its own project home", async () => {
    const rekey = Deferred.makeUnsafe<void>();
    const frame = (openSeq: number) =>
      JSON.stringify({
        incarnationId: DOC_FENCE.incarnationId,
        seq: openSeq * 2,
        documents: [
          {
            key: DOC_KEY,
            source: DOC_KEY,
            openId: String(openSeq),
            fence: { ...DOC_FENCE, openId: String(openSeq) },
            title: "Hospital.rvt",
            path: "/models/Hospital.rvt",
            isActive: true,
            isFamilyDocument: false,
            changeRevision: openSeq,
          },
        ],
      });
    const probes: string[] = [];
    const host = await bootLiveHost({
      revit: true,
      inventory: Stream.make(frame(1)).pipe(
        Stream.concat(
          Stream.fromEffect(
            Deferred.await(rekey).pipe(Effect.as(JSON.stringify({ seq: 3, documents: [] }))),
          ),
        ),
        Stream.concat(Stream.fromEffect(Deferred.await(rekey).pipe(Effect.as(frame(2))))),
        Stream.concat(Stream.never),
      ),
      exchangeHandler: (_session, req) => {
        const { key, requestId, target } = JSON.parse(req.body!);
        if (key === "project.home.get") probes.push(target.fence.openId);
        return {
          status: 200,
          body: encoder.encode(
            JSON.stringify({
              key,
              requestId,
              verdict: "ok",
              ranOn: target,
              result: {
                ...revitAnswers.bound,
                path: `Projects/Open${target?.fence.openId}`,
              },
            }),
          ),
        };
      },
    });
    try {
      const current = async () =>
        (await settle(Context.get(host.serviceContext, RevitFleet).roster)).documents[0];
      await expect.poll(async () => (await current())?.projectHome).toBe("Projects/Open1");
      Deferred.doneUnsafe(rekey, Effect.void);
      await expect.poll(async () => (await current())?.projectHome).toBe("Projects/Open2");
      expect((await current())?.act).toEqual({
        key: DOC_KEY,
        fence: { ...DOC_FENCE, openId: "2" },
      });
      expect(probes).toEqual(["1", "2"]);
    } finally {
      await host.close();
    }
  });
  test("Desktop timeline, family, raster and project-tier reads share the booted ReadDoor", async () => {
    const host = await bootLiveHost({ revit: true, seedProjectHome: true });
    const cliToken = mintContext({ kind: "human", via: "cli" });
    try {
      mkdirSync(join(host.firmHome, "Settings"), { recursive: true });
      writeFileSync(
        join(host.firmHome, "Settings", "ducts.json"),
        JSON.stringify({ designFriction: 0.08 }, null, 2),
      );
      const projectPeRoot = host.projectPeRoot!;
      mkdirSync(join(projectPeRoot, "Settings"), { recursive: true });
      writeFileSync(
        join(projectPeRoot, "Settings", "ducts.json"),
        JSON.stringify({ designFriction: 0.12 }, null, 2),
      );
      const projCatalogDir = join(projectPeRoot, "Catalogs", "proj-lbp");
      mkdirSync(projCatalogDir, { recursive: true });
      copyFileSync(CATALOG_FIXTURE_JSON, join(projCatalogDir, "catalog.json"));
      writeFileSync(join(projCatalogDir, "lbp.pdf"), "%PDF-1.4\n");

      const postRead = async (readName: string, args: unknown) => {
        const res = await fetch(`${host.baseUrl}/pe/reads/value`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [HOST_CONTEXT_HEADER]: reveal(cliToken),
          },
          body: JSON.stringify({ read: readName, args }),
        });
        const body = await res.json();
        expect(
          res.status,
          `read '${readName}' returned HTTP ${res.status}: ${JSON.stringify(body)}`,
        ).toBe(200);
        return body as { value: any; seq: number; deps: string[] };
      };

      const fileWork = bindFile({ home: "firm", path: "Settings/ducts.json" });
      const workTimeline = await postRead("work.timeline", { works: [fileWork] });
      expect(Array.isArray(workTimeline.value.rows)).toBe(true);
      expect(workTimeline.value).toHaveProperty("undo");
      expect(workTimeline.value).toHaveProperty("redo");

      const shellTimeline = await postRead("shell.timeline", { document: DOC_KEY });
      expect(Array.isArray(shellTimeline.value.events)).toBe(true);

      const familiesView = await postRead("families.view", { target: DOC_KEY });
      expect(familiesView.value.catalog.families).toHaveLength(1);
      expect(familiesView.value.catalog.families[0].familyName).toBe("Supply Diffuser");

      const viewImage = await postRead("rooms.plan-image", { target: DOC_KEY, view: "view-42" });
      expect(viewImage.value.raster.href).toContain(sha256Hex(TINY_PNG));
      const settingsRead = await postRead("ducts.design-layers", DOC_KEY);
      const tiers = settingsRead.value.settings as Array<{
        tier: string;
        json?: { designFriction?: number };
      }>;
      expect(tiers.find((t) => t.tier === "project")?.json?.designFriction).toBe(0.12);
      expect(tiers.find((t) => t.tier === "firm")?.json?.designFriction).toBe(0.08);

      for (const [tier, home] of [
        ["user", host.userHome],
        ["project", projectPeRoot],
      ] as const) {
        const dep = feedDep.settings(tier, "ducts");
        mkdirSync(join(home, "Settings"), { recursive: true });
        writeFileSync(
          join(home, "Settings", "ducts.json"),
          JSON.stringify({ designFriction: 0.14 }),
        );
        const fact = await readFeedUntil(
          `${host.baseUrl}/feed?after=${settingsRead.seq}`,
          { [HOST_CONTEXT_HEADER]: reveal(cliToken) },
          (raw) => feedFactSchema.safeParse(raw).data?.event.dep === dep,
        );
        expect(staleUnder(settingsRead, feedFactSchema.parse(fact))).toBe(true);
      }

      const withDocCatalogs = await postRead("ducts.catalogs", { target: DOC_KEY });
      expect(Object.keys(withDocCatalogs.value.tables)).toContain("price-lbp-15a");
      const withoutDocCatalogs = await postRead("ducts.catalogs", { target: null });
      expect(Object.keys(withoutDocCatalogs.value.tables)).not.toContain("price-lbp-15a");
    } finally {
      retireContext(cliToken);
      await host.close();
    }
  });
});

async function bootHostWithBusyFirstProbe(firstAnswer: Promise<void>) {
  const change = Deferred.makeUnsafe<void>();
  const frame = (changeRevision: number) =>
    JSON.stringify({
      event: changeRevision === 1 ? "snapshot" : "DocumentChanged",
      incarnationId: DOC_FENCE.incarnationId,
      seq: changeRevision,
      documents: [
        {
          key: DOC_KEY,
          source: DOC_KEY,
          openId: DOC_FENCE.openId,
          fence: DOC_FENCE,
          title: "Hospital.rvt",
          path: "/models/Hospital.rvt",
          isActive: true,
          isFamilyDocument: false,
          changeRevision,
        },
      ],
    });
  let probes = 0;
  const host = await bootLiveHost({
    revit: true,
    inventory: Stream.make(frame(1)).pipe(
      Stream.concat(Stream.fromEffect(Deferred.await(change).pipe(Effect.as(frame(2))))),
      Stream.concat(Stream.never),
    ),
    exchangeHandler: async (_session, req) => {
      const { key, requestId, target } = JSON.parse(req.body!);
      const failed = key === "project.home.get" && ++probes === 1;
      if (failed) await firstAnswer;
      return {
        status: failed ? 409 : 200,
        body: new TextEncoder().encode(
          JSON.stringify(
            failed
              ? { key, requestId, verdict: "failed", code: "Unavailable", detail: "busy" }
              : {
                  key,
                  requestId,
                  verdict: "ok",
                  ranOn: target,
                  result: {
                    ...revitAnswers.bound,
                    path: "Projects/Hospital",
                  },
                },
          ),
        ),
      };
    },
  });
  const fleet = Context.get(host.serviceContext, RevitFleet);
  return {
    host,
    fleet,
    probes: () => probes,
    changeModel: () => Deferred.doneUnsafe(change, Effect.void),
    home: async () => (await settle(fleet.roster)).documents[0]?.projectHome,
  };
}

test("A model whose project folder could not be read when it opened is asked again at its next change", async () => {
  const { host, probes, changeModel, home } = await bootHostWithBusyFirstProbe(Promise.resolve());
  try {
    await expect.poll(probes).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(probes()).toBe(1);
    changeModel();
    await expect.poll(home).toBe("Projects/Hospital");
  } finally {
    await host.close();
  }
});

test("A model that changes while its project folder read is still failing is asked again without another change", async () => {
  const answer = Promise.withResolvers<void>();
  const { host, fleet, probes, changeModel, home } = await bootHostWithBusyFirstProbe(
    answer.promise,
  );
  try {
    await expect.poll(probes).toBe(1);
    await settle(
      fleet.events.pipe(
        Stream.tap(() => Effect.sync(changeModel)),
        Stream.takeUntil((event) => event.type === "document-changed"),
        Stream.runDrain,
      ),
    );
    expect(probes()).toBe(1);
    answer.resolve();
    await expect.poll(home).toBe("Projects/Hospital");
    expect(probes()).toBe(2);
  } finally {
    answer.resolve();
    await host.close();
  }
});

test("A project folder opens through /actions with no Revit running and shows its decision sets", async () => {
  const host = await bootLiveHost({ seedProjectHome: true });
  const token = mintContext({ kind: "human", via: "cli" });
  try {
    const set = "c".repeat(32);
    mkdirSync(join(host.projectPeRoot!, ".pe", "decisions", set), { recursive: true });
    const receipt = await commandClient(host, token).execute(
      "decisions.folders",
      { open: resolve(host.projectPeRoot!, "..") },
      { kind: "host" },
    );
    expect(receipt).toMatchObject({
      state: "succeeded",
      result: [{ folder: "Projects/Hospital", sets: [set] }],
    });
  } finally {
    retireContext(token);
    await host.close();
  }
});
