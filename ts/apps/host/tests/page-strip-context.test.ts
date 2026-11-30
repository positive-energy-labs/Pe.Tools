import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { HttpServer } from "effect/http";
import { documentKeySchema } from "@pe/agent-contracts";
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

test("strip and pane bootstrap through Host HTTP with exact openings and read-only authority", async ({
  onTestFinished,
}) => {
  const dir = await mkdtemp(join(tmpdir(), "pe-strip-context-"));
  vi.stubEnv(productPathNames.productHomeVariable, join(dir, "user-home"));
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const pod = join(userRoot(), productPathNames.podsDirectoryName, "strip-witness");
  await mkdir(join(userRoot(), "Settings"), { recursive: true });
  await writeFile(
    join(userRoot(), "Settings", "toolbar.json"),
    JSON.stringify({ ribbon: "page:@strip-witness/pages/panel" }),
  );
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
  const origin = new URL((await request(new Request(path + "target"))).url).origin;
  const bootstrap = (
    url: string,
    surface: "revit-strip" | "revit-pane",
    tier?: string,
    exact = opening,
    trusted = true,
  ) =>
    request(
      new Request(url, {
        headers: {
          "x-pe-native-view": JSON.stringify({ surface, tier, origin }),
          "x-pe-bridge-session-id": session,
          "x-pe-document-key": encodeURIComponent(exact.key),
          "x-pe-document-fence": encodeURIComponent(JSON.stringify(exact.fence)),
        },
      }),
      trusted ? { kind: "human", via: "cli" } : { kind: "anonymous" },
    );
  const claim = await bootstrap(path + "?" + selected, "revit-strip", "user");
  expect(claim.status).toBe(200);
  expect(claim.headers.get("content-type")).toContain("application/json");
  const { proof: stripBoot } = await claim.json();
  const strip = await request(
    new Request(path + "?" + selected, {
      headers: {
        "sec-fetch-site": "none",
        "sec-fetch-dest": "document",
        "x-pe-native-view": stripBoot,
        accept: "text/html",
      },
    }),
    { kind: "anonymous" },
  );
  const html = await strip.text();
  expect(html).toContain("<title>Strip witness</title>");
  expect(html).toContain('data-surface="revit-strip"');
  const proof = stripBoot;
  expect(html).toContain(`name="pe-native-view" content="${proof}"`);
  const pageRequest = (path: string, view?: string, body?: unknown, referer = strip.url) =>
    request(
      new Request(path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          referer,
          "sec-fetch-site": "same-origin",
          [HOST_RUNTIME_SERVICE_HEADER]: hostOwnership.serviceName,
          "content-type": "application/json",
          ...(view && { "x-pe-native-view": view }),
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
  expect((await bootstrap(path + "?" + selected, "revit-strip", "firm")).status).toBe(403);
  expect(
    (await bootstrap(path + "?" + selected, "revit-strip", "user", opening, false)).status,
  ).toBe(403);
  expect((await bootstrap(path + "?" + selected, "revit-pane", "user")).status).toBe(403);
  const second = {
    key: documentKeySchema.parse(openDocuments[1]!.key),
    fence: openDocuments[1]!.fence!,
  };
  const paneUrl = path + "?" + new URLSearchParams({ target: second.key, session });
  expect((await bootstrap(paneUrl, "revit-pane", undefined, opening)).status).toBe(403);
  const paneBoot = await bootstrap(paneUrl, "revit-pane", undefined, second);
  expect(paneBoot.status).toBe(200);
  const { proof: paneProof } = await paneBoot.json();
  expect((await (await bootstrap(paneUrl, "revit-pane", undefined, second)).json()).proof).not.toBe(
    paneProof,
  );
  const pane = await request(
    new Request(paneUrl, {
      headers: {
        accept: "text/html",
        referer: origin + "/bind?view=true",
        "sec-fetch-dest": "iframe",
        "sec-fetch-site": "same-origin",
        "x-pe-native-view": paneProof,
      },
    }),
    { kind: "anonymous" },
  );
  expect(pane.status).toBe(200);
  expect(await pane.text()).toContain(
    `name="pe-native-view" content="${paneProof}" data-surface="revit-pane"`,
  );
  expect(
    await (await pageRequest(path + "target", paneProof, undefined, pane.url)).json(),
  ).toMatchObject({
    resolution: { kind: "resolved", target: { ...second, session } },
  });
  const openTool = (view: string, referer: string) =>
    pageRequest(path + "act", view, { key: "route:settings.open" }, referer);
  expect(await (await openTool(paneProof, pane.url)).json()).toMatchObject({
    kind: "opened",
    destination: { kind: "tool", href: `/settings?target=${encodeURIComponent(second.key)}` },
  });
  expect((await openTool(paneProof, strip.url)).status).toBe(403);
  expect(
    (
      await openTool(
        paneProof,
        "https://other.invalid" + new URL(pane.url).pathname + new URL(pane.url).search,
      )
    ).status,
  ).toBe(403);
  const ordinary = await request(
    new Request(path + "?" + selected + "&surface=revit-strip", {
      headers: { accept: "text/html", "sec-fetch-dest": "iframe", "x-pe-surface": "revit-strip" },
    }),
    { kind: "anonymous" },
  );
  expect(ordinary.status).toBe(200);
  expect(await ordinary.text()).not.toContain('name="pe-native-view"');
  expect(
    (
      await pageRequest(
        path + "act",
        undefined,
        {
          key: "route:settings.open",
          surface: "revit-strip",
        },
        ordinary.url,
      )
    ).status,
  ).toBe(400);
  expect(
    await (
      await pageRequest(
        path + "act",
        undefined,
        {
          key: "route:settings.open",
        },
        ordinary.url,
      )
    ).json(),
  ).toMatchObject({ kind: "opened", destination: { href: "/settings" } });
  expect(await readTarget()).toMatchObject({ resolution: { kind: "choose", reason: "missing" } });
  expect((await pageRequest(path + "target", proof + ".forged")).status).toBe(403);
  const otherView = new URL(strip.url);
  otherView.searchParams.set("session", "another-session");
  expect((await pageRequest(path + "target", proof, undefined, otherView.href)).status).toBe(403);
  const stream = new URL("http://host/pe/resources");
  stream.searchParams.set("keys", JSON.stringify([{ kind: "page-target", slug }]));
  stream.searchParams.set("peNativeView", proof!);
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
  expect((await openTool(paneProof, pane.url)).status).toBe(409);
  expect(native.calls.filter(({ key }) => key === "scripting.execute")).toHaveLength(1);
});
