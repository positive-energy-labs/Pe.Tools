import { workStoreFixture } from "./storage.ts";
import { reveal } from "@pe/host-contracts/credential-read";
import {
  mintPageLoad as registeredMintPageLoad,
  OPAQUE_ORIGIN,
  PAGE_LOAD_HEADER,
} from "../src/control.ts";
const mintPageLoad = (...args: Parameters<typeof registeredMintPageLoad>) =>
  reveal(registeredMintPageLoad(...args));
import { fixtureDocumentKey } from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { serviceHeaders, contextHeaders } from "./callers.ts";
import { fixtureNative } from "./fixture-native.ts";
import { RouteWorkspace } from "@pe/runtime";
import { address, bindWork } from "@pe/host-contracts/agent";
import { product, takeoffsWork } from "@pe/rooms-contract/product";
import { createPeClient } from "@pe/mcps/product-catalog";
import {
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
} from "@pe/host-contracts/operation-types";
import type { z } from "zod";
import { testHostInputs, callRouteOver } from "./effect-test.ts";
import { Layer } from "effect";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, expectTypeOf, test, vi } from "vite-plus/test";
import { ActionJournal } from "../src/action-journal.ts";
import { serveRoutes } from "./real-server.ts";
import { fakeT3RunSource } from "./t3-run-source.ts";
import * as receipts from "../src/receipt-export.ts";

let root: string, journal: ActionJournal, server: Awaited<ReturnType<typeof serveRoutes>>;
let native: Awaited<ReturnType<typeof fixtureNative>>;
let t3: ReturnType<typeof fakeT3RunSource>;
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${server.base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
const pea = () => t3.bearerHeaders({ thread: "foreign", turn: null });
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pe-refusal-doors-"));
  native = await fixtureNative(join(root, "native"));
  journal = native.journal;
  t3 = fakeT3RunSource();
  const workspace = new RouteWorkspace({
    registrations: [{ spec: takeoffsWork }],
    store: workStoreFixture(join(root, "work")),
  });
  server = await serveRoutes(
    callRouteOver(journal, undefined, { workspace }).pipe(Layer.provide(testHostInputs)),
    native.bridge,
    undefined,
    undefined,
    t3.resolve,
  );
  const response = await post(
    "/actions",
    {
      id: "human-action",
      key: "work.start",
      target: { kind: "host" },
      input: {
        key: bindWork("takeoffs", fixtureDocumentKey(address("C:/Models/guard.rvt"))),
        seed: takeoffsWork.schema.parse({}),
      },
    },
    contextHeaders(),
  );
  expect([200, 202]).toContain(response.status);
  expect(await journal.wait("human-action")).toMatchObject({ state: "succeeded" });
});
afterEach(async () => {
  await server.close();
  await native.close();
  await rm(root, { recursive: true, force: true });
  expect(
    (await journal.list()).flatMap((row) => row.steps).filter((step) => step.kind === "native"),
  ).toEqual([]);
});

test("RHVAC launch requires journaled action admission for authenticated callers", async () => {
  // A Page's own request (ADR 0062): an opaque origin carrying the load its document holds.
  const page = {
    origin: OPAQUE_ORIGIN,
    "sec-fetch-site": "cross-site",
    [PAGE_LOAD_HEADER]: mintPageLoad("page:@pages/refusals", null),
    ...serviceHeaders(),
  };
  for (const headers of [
    contextHeaders(),
    pea(),
    contextHeaders({ kind: "external-mcp", label: "unpaired" }),
  ]) {
    const response = await post(
      "/call",
      { key: "rhvac.launch", request: { path: "test.r10" } },
      headers,
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      message: "Submit the original exact admission to /actions; raw mutation dispatch is retired",
      notDispatched: true,
    });
  }
  // A Page's load names it only under its own Page's paths (ADR 0062 rule 3); raw /call refuses it.
  const fromPage = await post(
    "/call",
    { key: "rhvac.launch", request: { path: "test.r10" } },
    page,
  );
  expect(fromPage.status).toBe(403);
  expect(await fromPage.text()).toContain('"page.use-page-door"');
  const anonymous = await post("/call", { key: "rhvac.launch", request: { path: "test.r10" } });
  expect(anonymous.status).toBe(403);
});
test("a product's local mutation is admitted with the files its declaration names", async () => {
  const targetPath = join(root, "missing.r10");
  const response = await post(
    "/actions",
    {
      id: "sync-effects",
      key: "rhvac.sync",
      target: { kind: "host" },
      input: { targetPath, inserts: [], updates: [], whatIf: true },
    },
    contextHeaders(),
  );
  expect([200, 202]).toContain(response.status);
  // The footprint is bound at admission, whatever the sync of a missing file then answers.
  expect((await journal.wait("sync-effects")).effects).toEqual([
    { kind: "file", path: targetPath },
  ]);
});
test("an unavailable Pod query has one typed refusal before dispatch", async () => {
  const response = await post(
    "/call",
    { key: "pod.fixture.unavailable", request: {} },
    contextHeaders(),
  );
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({
    refusal: {
      code: "permission.undeclared",
      door: "/call",
      reason: "Pod query has no admitted route: pod.fixture.unavailable",
    },
  });
});

test("a successful /call records a succeeded host operation", async () => {
  const record = vi.spyOn(receipts, "recordHostFact").mockImplementation(() => {});
  try {
    const response = await post("/call", { key: "takeoffs.saved", request: {} }, contextHeaders());
    expect(response.status).toBe(200);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "host_op",
        counters: expect.objectContaining({
          op: "takeoffs.saved",
          outcome: "succeeded",
        }),
      }),
      expect.objectContaining({ requestId: expect.any(String) }),
    );
  } finally {
    record.mockRestore();
  }
});
test("the catalog client reads saved and live observations with the declared product type", async () => {
  const client = createPeClient(server.base, (url, init) => {
    const headers = new Headers(init?.headers);
    for (const [key, value] of Object.entries(contextHeaders())) headers.set(key, value);
    return fetch(url, { ...init, headers });
  });
  const saved = await client.call("takeoffs.observations", { query: { saved: true } });
  expectTypeOf(saved).toEqualTypeOf<z.output<typeof product.readings.observations.handle.data>>();
  expect(saved).toEqual([]);
  const target = fixtureDocumentKey("observed-session/observed-document");
  const live = await client.call(
    "takeoffs.observations",
    {},
    {
      headers: {
        [HOST_RPC_BRIDGE_SESSION_HEADER]: "observed-session",
        [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(target),
      },
    },
  );
  expect(live).toEqual({ kind: "empty", target });
});
test("action controls cannot borrow a human receipt across caller threads", async () => {
  for (const verb of ["cancel"]) {
    const response = await post(`/actions/${verb}`, { id: "human-action" }, pea());
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      notDispatched: true,
      refusal: {
        code: "context.foreign-thread",
        door: "/actions",
        reason: "This command belongs to another authenticated caller",
      },
    });
  }
  expect((await journal.list(undefined, "human-action"))[0]!.state).toBe("succeeded");
});
