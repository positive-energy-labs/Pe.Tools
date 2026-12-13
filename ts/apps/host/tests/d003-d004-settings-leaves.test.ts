/**
 * Zero-mock driven-fix witnesses for D-003 and D-004:
 * - D-003: real `@pe/product-catalog/client/actions` (`runSemanticAction`) against a live cutover
 *   host (`settings.adopt` + Stage + `settings.apply`) verifies `receipt.input` equals
 *   `admission.input` verbatim (no double-wrapping), Stage+Save persists to disk, and replay with
 *   a different `target` still fails `intentSha` conflict.
 * - A booted ReadDoor reads project settings, catalogs, raster output and timelines.
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { NodeHttpServer } from "@effect/platform-node";
import { feedDep, feedFactSchema, staleUnder } from "@pe/host-contracts/agent/feed";
import { readFeedUntil } from "./feed-test.ts";
import { bindFile, documentKeySchema, type DocumentKey } from "@pe/host-contracts/agent";
import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import type { ServiceHostHandle } from "@pe/host-contracts/node/service-credentials";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import {
  documentFreshnessVersion,
  AuthorityDb,
  BlobStore,
  RevitFleet,
  RevitTransport,
  RunRegistry,
  WorkRead,
  writer,
  sha256Hex,
  type RevitSessionRef,
  type WireRequest,
} from "@pe/host-core";
import { eq } from "drizzle-orm";
import { closeSharedPeDb, peDbSchema } from "@pe/host-internal/sqlite";
import { takeoffCaptureSchema } from "@pe/rooms-contract/takeoffs";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { runSemanticAction } from "@pe/product-catalog/client/actions";
import { bindHostOrigin } from "@pe/runtime/context";
import { Context, Deferred, Effect, Layer, Option, Scope, Stream } from "effect";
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
import { mintContext, retireContext } from "../src/page-identity.ts";
import { type DesktopReadRuntime } from "../src/reads/desktop-reads.ts";
import { settle } from "./effect-test.ts";

/** A local person's admitted identity, as the door mints it per request. */
const localWriter = () => ({
  requestId: randomUUID(),
  caller: { kind: "human" as const, via: "local" as const },
  readOnly: false,
});

const DOC_KEY: DocumentKey = documentKeySchema.parse("doc-d003-project");
const DOC_FENCE = { incarnationId: "inc-d003", openId: "open-1", keyEpoch: 1 };
const SESSION_ID = "revit-d003-session";
const encoder = new TextEncoder();

// Minimal valid 1x1 transparent PNG bytes.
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

type TestWireReply = { readonly status: number; readonly body: Uint8Array };

const makeFakeRevitTransport = (options: {
  readonly projectHome?: string | null;
  readonly viewImagePngPath?: string;
  readonly inventory?: Stream.Stream<string>;
  readonly exchangeHandler?: (
    sessionId: string,
    request: WireRequest,
  ) => TestWireReply | Promise<TestWireReply>;
}) => {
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
        path: "C:/models/Hospital.rvt",
        isActive: true,
        isFamilyDocument: false,
        changeRevision: 1,
        projectHome: options.projectHome ?? null,
      },
    ],
  });
  return Layer.succeed(
    RevitTransport,
    RevitTransport.of({
      roster: Stream.make({ sessions: [sessionRef], complete: true }).pipe(
        Stream.concat(Stream.never),
      ),
      events: () => options.inventory ?? Stream.make(snapshot).pipe(Stream.concat(Stream.never)),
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
                        types: [{ typeId: 2001, typeName: "24x24" }],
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
  readonly exchangeHandler?: (
    sessionId: string,
    request: WireRequest,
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
  const latch = Deferred.makeUnsafe<void>();
  const handle = Deferred.makeUnsafe<ServiceHostHandle>();
  const readRuntime: DesktopReadRuntime = {};
  const dbPath = desktopPeDbPath(hostOwnership);

  const coreLayer = desktopHostLayer(hostOwnership, {
    readRuntime,
    ports: {
      authorityDb: { path: dbPath },
      cacheDb: { path: join(stateDir, "cache.db") },
      blobs: { rootDir: join(stateDir, "blobs") },
      ...(options?.revit
        ? {
            revitTransportLayer: makeFakeRevitTransport({
              projectHome: projectPointer,
              viewImagePngPath,
              inventory: options.inventory,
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
      port: 0,
      capabilities: { ...toDesktopCapabilities(hostOwnership), revit: Boolean(options?.revit) },
      lifecycle: { latch, handle },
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

describe("D-003 & D-004 live cutover host witnesses", () => {
  test("saved takeoffs remain readable after host restart and cache.db replacement", async () => {
    const root = makeIsolatedTempDir(join(tmpdir(), "pe-takeoff-restart-"));
    const token = mintContext({ kind: "human", via: "cli" });
    const call = (base: string, key: string, request: unknown = {}) =>
      fetch(`${base}/call`, {
        method: "POST",
        headers: { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(token) },
        body: JSON.stringify({ key, request }),
      });
    const saved = async (base: string, request?: unknown) => {
      const response = await call(base, "takeoffs.saved", request);
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(200);
      return body;
    };
    try {
      const host = await bootLiveHost({ root, revit: true });
      const doc = (await settle(Context.get(host.serviceContext, RevitFleet).roster)).documents[0]!;
      const opening = { ...doc.act, version: documentFreshnessVersion(doc) };
      const at = "C:/models/Hospital.rvt";
      const args = {
        target: DOC_KEY,
        snapshot: {
          reading: { at, version: null, observedAt: "2026-01-02T03:04:05.000Z" },
          snapshot: { status: { systems: [] }, zoneFrs: [], regionsByZone: {} },
        },
        views: [{ name: "Level 1", level: "Level 1" }],
      };
      const capture = await (async () => {
        try {
          const unavailable = await call(host.baseUrl, "takeoffs.snapshot");
          expect(unavailable.status).toBe(409);
          expect(unavailable.headers.get("x-pe-refusal")).toBe("operation.unavailable");
          const file = host.readRuntime.productFile!;
          const stale = await settle(
            Effect.result(
              file("takeoff-capture", args, {
                ...opening,
                fence: { ...DOC_FENCE, keyEpoch: 2 },
              }),
            ),
          );
          expect(stale).toMatchObject({ _tag: "Failure", failure: { problem: "stale-fence" } });
          expect(await saved(host.baseUrl)).toEqual([]);
          return takeoffCaptureSchema.parse(await settle(file("takeoff-capture", args, opening)));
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
  test.each(["changeRevision", "openId", "incarnationId", "keyEpoch"] as const)(
    "Rooms preserves saved captures and rejects stale live evidence when %s changes",
    async (change) => {
      const changed = Deferred.makeUnsafe<void>();
      const nextFence = { ...DOC_FENCE };
      if (change === "openId") nextFence.openId = "open-2";
      if (change === "incarnationId") nextFence.incarnationId = "inc-restarted";
      if (change === "keyEpoch") nextFence.keyEpoch++;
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
            Stream.fromEffect(
              Deferred.await(changed).pipe(
                Effect.as(frame(1, change === "changeRevision" ? 2 : 1, nextFence)),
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
        // Surface a premature HTTP failure instead of hanging on a snapshot that never dispatched.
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

      // 1. Adopt empty firm settings file via real action-client (`assertIdentity` checks receipt.input === admission.input)
      const adoptId = randomUUID();
      const adoptInput = {
        sha256: null,
        work: { key: fileWork, revision: workEnv.revision },
      };
      const adoptReceipt = await runSemanticAction(
        "settings.adopt",
        adoptInput,
        { kind: "host" },
        undefined,
        origin.baseUrl,
        () => adoptId,
        10_000,
      );
      expect(adoptReceipt.state).toBe("succeeded");
      if (adoptReceipt.state === "succeeded") {
        expect(adoptReceipt.input).toEqual(adoptInput);
        expect("id" in adoptReceipt.input).toBe(false);
        expect("target" in adoptReceipt.input).toBe(false);
      }

      // Replaying the same id with identical key+input but a DIFFERENT target must still be refused (target stays in intentSha).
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

      // 2. Stage a real declared ducts setting edit on the adopted Work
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

      // 3. Save (`settings.apply`) via real action-client and verify persistence on disk
      const applyInput = { work: { key: fileWork, revision: staged.revision } };
      const applyReceipt = await runSemanticAction(
        "settings.apply",
        applyInput,
        { kind: "host" },
        undefined,
        origin.baseUrl,
        () => randomUUID(),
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

      // Verify staged edit was retired from RouteWorkspace so Save re-disables cleanly.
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

      // 1. Adopt settings basis.
      const work0 = (await (await fetch(workUrl)).json()) as { revision: number };
      const adoptReceipt = await runSemanticAction(
        "settings.adopt",
        { sha256: null, work: { key: fileWork, revision: work0.revision } },
        { kind: "host" },
        undefined,
        origin.baseUrl,
        () => randomUUID(),
        10_000,
      );
      expect(adoptReceipt.state).toBe("succeeded");

      // 2. Stage edit A on fields[""].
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

      // 3. Before post-run retirement runs, enqueue a real Work write of edit B on the exact same
      //    cell as soon as `settings.apply` publishes the updated basis (strictly after `consumedAt`
      //    and strictly before the journal's settle transaction retires the cells it consumed).
      const workspace = host.readRuntime.workspace!;
      let editBWrite: Promise<unknown> | undefined;
      const author = await settle(
        writer(localWriter()).pipe(
          Effect.provideService(RunRegistry, Context.get(host.serviceContext, RunRegistry)),
        ),
      );
      unsubscribe = workspace.subscribe((event) => {
        // The basis publication is the one change past edit A; the door announces it on its
        // write tail, so edit B queues there ahead of the run's own readback and its settle.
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

      // 4. Run settings.apply consuming edit A at `stagedA.revision`.
      const applyReceipt = await runSemanticAction(
        "settings.apply",
        { work: { key: fileWork, revision: stagedA.revision } },
        { kind: "host" },
        undefined,
        origin.baseUrl,
        () => randomUUID(),
        10_000,
      );
      expect(applyReceipt.state).toBe("succeeded");
      expect(editBWrite).toBeDefined();
      const editBResult = (await editBWrite) as { ok?: boolean };
      expect(editBResult.ok).toBe(true);

      // 5. Assert edit A landed on disk AND edit B is STILL staged in Work (not erased by retirement).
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
      const adopted = await runSemanticAction(
        "settings.adopt",
        { sha256: null, work: { key: fileWork, revision: work0.revision } },
        { kind: "host" },
        undefined,
        origin.baseUrl,
        () => randomUUID(),
        10_000,
      );
      expect(adopted.state).toBe("succeeded");

      // Pea stages a settings edit from its own open turn (the host holds one live context at a time).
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

      // The stored edit names Pea (with its thread) as the actor; the adopt before it names no Pea.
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
    const frame = (epoch: number) =>
      JSON.stringify({
        incarnationId: DOC_FENCE.incarnationId,
        seq: epoch - 1,
        documents: [
          {
            key: DOC_KEY,
            openId: DOC_FENCE.openId,
            fence: { ...DOC_FENCE, keyEpoch: epoch },
            title: "Hospital.rvt",
            path: "/models/Hospital.rvt",
            isActive: true,
            isFamilyDocument: false,
            changeRevision: epoch,
          },
        ],
      });
    const probes: number[] = [];
    const host = await bootLiveHost({
      revit: true,
      inventory: Stream.make(frame(1)).pipe(
        Stream.concat(Stream.fromEffect(Deferred.await(rekey).pipe(Effect.as(frame(2))))),
        Stream.concat(Stream.never),
      ),
      exchangeHandler: (_session, req) => {
        const { key, requestId, target } = JSON.parse(req.body!);
        if (key === "project.home.get") probes.push(target.fence.keyEpoch);
        return {
          status: 200,
          body: encoder.encode(
            JSON.stringify({
              key,
              requestId,
              verdict: "ok",
              ranOn: target,
              result: { path: `Projects/Epoch${target?.fence.keyEpoch}` },
            }),
          ),
        };
      },
    });
    try {
      const current = async () =>
        (await settle(Context.get(host.serviceContext, RevitFleet).roster)).documents[0];
      await expect.poll(async () => (await current())?.projectHome).toBe("Projects/Epoch1");
      Deferred.doneUnsafe(rekey, Effect.void);
      await expect.poll(async () => (await current())?.projectHome).toBe("Projects/Epoch2");
      expect((await current())?.act).toEqual({
        key: DOC_KEY,
        fence: { ...DOC_FENCE, keyEpoch: 2 },
      });
      expect(probes).toEqual([1, 2]);
    } finally {
      await host.close();
    }
  });
  test("Desktop timeline, family, raster and project-tier reads share the booted ReadDoor", async () => {
    const host = await bootLiveHost({ revit: true, seedProjectHome: true });
    const cliToken = mintContext({ kind: "human", via: "cli" });
    try {
      // Seed real firm + project settings and a real project-tier duct catalog on disk.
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

      // 1. "work-timeline" (built-in work.timeline)
      const fileWork = bindFile({ home: "firm", path: "Settings/ducts.json" });
      const workTimeline = await postRead("work.timeline", { works: [fileWork] });
      expect(Array.isArray(workTimeline.value.rows)).toBe(true);
      expect(workTimeline.value).toHaveProperty("undo");
      expect(workTimeline.value).toHaveProperty("redo");

      // 2. "shell-timeline" (built-in shell.timeline)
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

      // 9. "home:*" (resolves projectHome from DocumentKey, NOT args.pointer)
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
