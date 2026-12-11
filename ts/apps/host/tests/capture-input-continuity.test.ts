import { workStoreFixture } from "./storage.ts";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { hostState } from "../src/host-ownership.ts";
import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { serviceHeaders } from "./callers.ts";
import { unavailableFieldOptions } from "./effect-test.ts";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeHttpServer } from "@effect/platform-node";
import { Effect, Exit, Layer, Schema, Scope } from "effect";
import { HttpRouter } from "effect/http";
import { expect, test, vi } from "vite-plus/test";
import { HostNativeRead, canonicalJson } from "@pe/host-internal/native-read";
import { NATIVE_BODY_VERSION_HEADER, address } from "@pe/host-contracts/agent";
import {
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
} from "@pe/host-contracts/operation-types";
import { readInputRoutes } from "../src/app.ts";
import { HostInputContext } from "../src/input-context.ts";
import { HomeFiles } from "@pe/host-internal/home-files";
import { HostDocumentMarks, hostMarks } from "../src/document-marks.ts";
import { HostSessionInventory } from "../src/session-inventory.ts";
import { RetainedReadings } from "@pe/host-internal/sqlite";
import { FIRM_SEED } from "@pe/ducts-host/ducts-inputs";
import { mintBrowserContext } from "../src/control.ts";
import { requestIdentityLayer } from "../src/request-identity.ts";
import { nativeCatalogIdentity, openRecordingWriter } from "../src/native-recording.ts";
import { HostInputReadSets, defaultReadSetLimits } from "../src/input-occurrence.ts";
import { admitNativeCaller } from "../src/native-read-policy.ts";
import { settle } from "./effect-test.ts";

const ref = fixtureDocumentKey("C:/Models/receipt.rvt");
const addressValue = address("C:/Models/receipt.rvt");
const actualTarget = {
  processIncarnation: { pid: 42, startedAt: 1000 },
  openDocumentLifetime: { key: ref, fence: fixtureFence({ openId: "receipt-open" }) },
};
const identity = { build: "receipt-coupled", catalog: nativeCatalogIdentity() };
const snapshotPath =
  process.env.PE_RECEIPT_SNAPSHOT ??
  fileURLToPath(
    import.meta.resolve("@pe/ducts-host/tests/native-recordings/driver-ducts.snapshot.walk.json"),
  );
const snapshotRaw = JSON.parse(readFileSync(snapshotPath, "utf8").replace(/^\uFEFF/, ""));
const snapshot = Schema.decodeUnknownSync(Schema.Json)(snapshotRaw.result ?? snapshotRaw);

async function setup(mode = "normal") {
  const dir = await mkdtemp(join(tmpdir(), "pe-capture-continuity-"));
  await mkdir(join(dir, "Catalogs"));
  await mkdir(join(dir, "Settings"), { recursive: true });
  await writeFile(join(dir, "Settings", "ducts.json"), JSON.stringify(FIRM_SEED));
  const writer = await settle(
    openRecordingWriter(stateFixture(join(dir, "bundle")), identity, {
      maxBytes: 64 * 1024 * 1024,
      maxTakings: mode === "full" ? 1 : 2048,
    }),
  );
  if (mode === "metadata") {
    const layer = HostInputReadSets.layer.bind(HostInputReadSets);
    vi.spyOn(HostInputReadSets, "layer").mockImplementation((lane) =>
      layer(lane, { ...defaultReadSetLimits, metadataBytesPerRoot: 1 }),
    );
  }
  if (mode === "io") {
    await rm(join(dir, "bundle", "blobs"), { recursive: true, force: true });
    await writeFile(join(dir, "bundle", "blobs"), "blocker");
  }
  const inputs = await settle(
    HostInputContext.pipe(
      Effect.provide(HostInputContext.layer({ kind: "live", captureStore: writer })),
    ),
  );
  let nativeCount = 0;
  const native = Layer.succeed(HostNativeRead, {
    resolve: (input) =>
      admitNativeCaller(input.key).pipe(
        Effect.as({
          operationKey: input.key,
          ...actualTarget,
          ...(input.key === "ducts.tables"
            ? { openDocumentLifetime: { kind: "session-only" as const } }
            : {}),
          normalizedInput: canonicalJson(input.input as Schema.Json),
          freshnessGeneration: "receipt-g1",
          representation: "overview" as const,
        }),
      ),
    read: (input) =>
      admitNativeCaller(input.key).pipe(
        Effect.map(() => ({
          value:
            input.key === "revit.catalog.field-options"
              ? unavailableFieldOptions
              : input.key === "ducts.tables"
                ? {
                    folder: "test",
                    tables: {},
                    missing: (input.input as { ids: string[] }).ids,
                    unsupported: {},
                  }
                : snapshot,
          nativeRequestId: `receipt-native-${++nativeCount}`,
          actualTarget:
            input.key === "ducts.tables"
              ? { ...actualTarget, openDocumentLifetime: { kind: "session-only" as const } }
              : actualTarget,
          freshness: { freshnessGeneration: "receipt-g1" },
          cost: {},
          outcome: "committed" as const,
        })),
      ),
  });
  const live = {
    owner: new RetainedReadings(),
    native,
    files: HomeFiles.layer(hostState().home, {
      firm: join(dir, "Settings"),
      homes: () => [{ tier: "firm", root: dir }],
    }),
    marks: Layer.succeed(
      HostDocumentMarks,
      hostMarks({ observedSince: 1, changedAt: () => 2, subscribe: () => () => {} }),
    ),
    inventory: Layer.succeed(HostSessionInventory, {
      list: () => Effect.die("no inventory list"),
      subscribe: () => () => {},
      document: () =>
        Effect.succeed({
          key: ref,
          session: "receipt-session",
          fence: fixtureFence({ openId: "receipt-open" }),
          address: addressValue,
        }),
      session: () => Effect.succeed({ sessionId: "receipt-session" }),
      attachment: () => Effect.succeed({ sessionId: "receipt-session" }),
    }),
  };
  const server = createServer();
  const port = () => (server.address() as import("node:net").AddressInfo).port;
  const admission = requestIdentityLayer({
    port,
    frontendOrigin: Effect.succeed(undefined),
  });
  const scope = Scope.makeUnsafe();
  // effect-edge: island, phase 5
  await Effect.runPromise(
    Layer.build(
      HttpRouter.serve(
        readInputRoutes(inputs, {
          live,
          store: workStoreFixture(join(dir, "work")),
        }).pipe(Layer.provide(admission)),
        { disableLogger: true },
      ).pipe(Layer.provide(NodeHttpServer.layer(() => server, { host: "127.0.0.1", port: 0 }))),
    ).pipe(Scope.provide(scope)),
  );
  if (!server.listening) await once(server, "listening");
  const serverBase = `http://127.0.0.1:${port()}`;
  const cookie = mintBrowserContext({ kind: "local" }).split(";")[0]!;
  const send = (path: string, body?: unknown, extraHeaders: Record<string, string> = {}) =>
    fetch(serverBase + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        origin: serverBase,
        referer: `${serverBase}/fans`,
        cookie,
        ...serviceHeaders(),
        [HOST_RPC_BRIDGE_SESSION_HEADER]: "receipt-session",
        [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(ref),
        "content-type": "application/json",
        ...extraHeaders,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return {
    writer,
    dir,
    send,
    close: async () => {
      server.closeAllConnections();
      // effect-edge: island, phase 5
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await settle(writer.close);
      vi.restoreAllMocks();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test.each(["metadata", "full", "io"])(
  "faithful %s capture bound preserves the exact retained live body despite ancillary capture failure",
  async (mode) => {
    const owner = await setup(mode);
    try {
      const response = await owner.send("/call", { key: "ducts.snapshot.roster", request: {} });
      expect(response.status, await response.clone().text()).toBe(200);
      expect(JSON.stringify(await response.json())).toBe(JSON.stringify(snapshot));
      await settle(owner.writer.flush);
      expect(owner.writer.capture.truncated()).not.toBeNull();
      const refused = await owner.send(
        "/call",
        { key: "ducts.snapshot.roster", request: {} },
        { [NATIVE_BODY_VERSION_HEADER]: "missing-version" },
      );
      expect(refused.status, await refused.clone().text()).toBe(409);
    } finally {
      await owner.close();
    }
  },
);
