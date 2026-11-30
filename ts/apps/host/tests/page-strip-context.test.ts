import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { HttpServer } from "effect/http";
import { JSDOM } from "jsdom";
import { expect, test, vi } from "vite-plus/test";
import { HOST_RUNTIME_SERVICE_HEADER, productPathNames } from "@pe/host-contracts/contracts";
import { userRoot } from "@pe/host-contracts/product-paths";
import { stateTree } from "@pe/host-contracts/service-identity";
import { fixtureNative } from "./fixture-native.ts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { hostOwnership } from "../src/host-ownership.ts";
import { PageDoors, pageDoorsLive, pagesRoute } from "../src/pages-route.ts";
import { createPeRoutes, peCoreRoutes } from "../src/pe-routes.ts";
import { fileRouteDocumentStore } from "../src/route-document-store.ts";
import { ActionJournalService } from "../src/receipt-services.ts";
import { opsCatalogRoute } from "../src/ops-catalog.ts";
import { resolvePodActScript } from "../src/operation-script.ts";
import { bindControl } from "../src/control.ts";

test("a served strip carries an exact read-only opening without binding the Page", async ({
  onTestFinished,
}) => {
  const dir = await mkdtemp(join(tmpdir(), "pe-strip-context-"));
  vi.stubEnv(productPathNames.productHomeVariable, join(dir, "user-home"));
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const pod = join(userRoot(), productPathNames.podsDirectoryName, "strip-witness");
  await mkdir(join(pod, "pages", "panel"), { recursive: true });
  await writeFile(join(pod, "pages", "panel", "index.html"), "<title>Strip witness</title>");
  await writeFile(
    join(pod, "pod.json"),
    JSON.stringify({
      id: "strip-witness",
      entrypoints: [
        { sourcePath: "Read.csx", mode: "ReadOnly" },
        { sourcePath: "Write.csx", mode: "WriteTransaction" },
      ],
    }),
  );
  await writeFile(join(pod, "Read.csx"), "Result(1);");
  await writeFile(join(pod, "Write.csx"), "Result(2);");
  const native = await fixtureNative(
    join(dir, "native"),
    "retained-script-Succeeded",
    "retained-host-ops-catalog",
    "sdk-revit.detail.parameter-links",
  );
  onTestFinished(() => native.close());
  const {
    target: { session, ...opening },
    openDocuments,
  } = await native.connect();
  native.reportTouched("scripting.execute", { kind: "none" });
  const ports = Layer.unwrap(
    Effect.gen(function* () {
      const { address } = yield* HttpServer.HttpServer;
      if (address._tag === "UnixPathAddress") throw Error("Expected a TCP fixture");
      const pages = yield* PageDoors;
      return peCoreRoutes(
        createPeRoutes({
          registrations: [],
          store: fileRouteDocumentStore(stateTree(join(dir, "routes")).directory("work")),
          observePageTarget: pages.observe,
          capabilityAct: {
            hostBaseUrl: `http://127.0.0.1:${address.port}`,
            script: (key, _scope, page) => resolvePodActScript(key, page),
            pages: async () => [],
            postRevit: async () => {
              throw Error("Unexpected Revit post");
            },
          },
        }),
        async () => ({}),
      );
    }),
  ).pipe(Layer.provide(pageDoorsLive));
  const routes = Layer.mergeAll(
    pagesRoute(),
    ports,
    opsCatalogRoute(() => Effect.die("not navigation")),
  ).pipe(Layer.provide(Layer.succeed(ActionJournalService, native.journal)));
  const { request } = native.actions({}, undefined, {}, routes);
  const slug = "strip-witness--panel";
  const path = `http://host/pages/${slug}/`;
  const selected = new URLSearchParams({ target: opening.key, session });
  const strip = await request(
    new Request(path + "?" + selected, {
      headers: {
        "sec-fetch-site": "none",
        "sec-fetch-dest": "document",
        "x-pe-surface": "revit-strip",
        accept: "text/html",
      },
    }),
    { kind: "anonymous" },
  );
  const html = await strip.text();
  expect(html).toContain("<title>Strip witness</title>");
  const proof = /<meta name="pe-strip-view" content="([^"]+)"/.exec(html)?.[1];
  const pageRequest = (path: string, view?: string, body?: unknown, referer = strip.url) =>
    request(
      new Request(path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          referer,
          "sec-fetch-site": "same-origin",
          [HOST_RUNTIME_SERVICE_HEADER]: hostOwnership.serviceName,
          "content-type": "application/json",
          ...(view && { "x-pe-strip-view": view }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      { kind: "anonymous" },
    );
  const readTarget = async (view?: string) => (await pageRequest(path + "target", view)).json();
  const resolved = { kind: "resolved", target: { kind: "document", ...opening, session } };
  expect(await readTarget(proof)).toMatchObject({
    binding: { kind: "none" },
    resolution: resolved,
    write: { kind: "read" },
  });
  expect(proof).toBeTruthy();
  const ordinary = await request(
    new Request(path + "?" + selected, {
      headers: { accept: "text/html", "sec-fetch-dest": "iframe" },
    }),
  );
  expect(await ordinary.text()).not.toContain('name="pe-strip-view"');
  expect(await readTarget()).toMatchObject({ resolution: { kind: "choose", reason: "missing" } });
  expect((await pageRequest(path + "target", proof + ".forged")).status).toBe(403);
  const otherView = new URL(strip.url);
  otherView.searchParams.set("session", "another-session");
  expect((await pageRequest(path + "target", proof, undefined, otherView.href)).status).toBe(403);
  const stream = new URL("http://host/pe/resources");
  stream.searchParams.set("keys", JSON.stringify([{ kind: "page-target", slug }]));
  stream.searchParams.set("peStripView", proof!);
  const reader = (await pageRequest(stream.href)).body!.getReader();
  try {
    expect(
      JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6)),
    ).toMatchObject({ kind: "snapshot", value: { resolution: resolved } });
  } finally {
    await reader.cancel();
  }
  const dom = new JSDOM(html, { url: strip.url, runScripts: "outside-only" });
  onTestFinished(() => dom.window.close());
  Object.assign(dom.window, { Headers, Request, Response });
  dom.window.fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("referer", strip.url);
    headers.set("sec-fetch-site", "same-origin");
    return request(new Request(new URL(String(input), strip.url), { ...init, headers }), {
      kind: "anonymous",
    });
  };
  dom.window.eval(await (await pageRequest("http://host/pages/pe.js")).text());
  expect(await dom.window.eval("pe.documentAct()")).toEqual(opening);
  expect(await dom.window.eval('pe.read("revit.detail.parameter-links")')).toBeDefined();
  const script = (name: string, expectedDocument = opening) =>
    pageRequest(path + "act", proof, {
      key: `script:@strip-witness/${name}.csx`,
      mode: "full",
      surface: "revit-strip",
      expectedDocument,
      id: crypto.randomUUID(),
    });
  expect(await (await script("Read")).json()).toMatchObject({
    kind: "executed",
    result: {
      kind: "receipt",
      receipt: {
        state: "succeeded",
        target: { kind: "document", ...opening },
        input: { permissionMode: "ReadOnly" },
        effects: [],
        basis: null,
      },
    },
  });
  bindControl({ acquired: () => "acquired-for-another-flow" });
  try {
    expect(await (await script("Write")).json()).toMatchObject({
      kind: "refused",
      code: "page.unbound",
    });
  } finally {
    bindControl({ acquired: () => null });
  }
  expect(
    (await script("Read", { ...opening, fence: { ...opening.fence, openId: "another" } })).status,
  ).toBe(403);
  await native.connect({
    openDocuments: openDocuments.map((doc) => ({
      ...doc,
      openId: doc.openId + "-reopened",
      ...(doc.fence && { fence: { ...doc.fence, openId: doc.openId + "-reopened" } }),
    })),
  });
  expect(await readTarget(proof)).toMatchObject({
    resolution: { kind: "choose", reason: "document-closed" },
  });
  expect((await script("Read")).status).toBe(409);
  expect(native.calls.filter(({ key }) => key === "scripting.execute")).toHaveLength(1);
});
