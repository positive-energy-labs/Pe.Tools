import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { expect, test } from "vite-plus/test";
import { Effect, Layer } from "effect";
import { HttpServer } from "effect/http";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
} from "@pe/host-contracts/contracts";
import { pagesRoute } from "../src/pages-route.ts";
import { readProjectCatalogs } from "./project-home-fixture.ts";
import { projectFixture } from "./project-home-fixture.ts";
import { createContributionContent } from "../src/content-catalog.ts";
import { detachedBridge, sessionView } from "./effect-test.ts";
import { ActionJournalService } from "../src/receipt-services.ts";
import { serveRoutes } from "./real-server.ts";

test("a scoped browser navigation opens the Page's Place even with a claimed strip header", async ({
  onTestFinished,
}) => {
  const f = await projectFixture(false);
  const page = join(f.project, "Pages", "strip-test");
  await mkdir(page, { recursive: true });
  await writeFile(
    join(page, "index.html"),
    '<title>Scoped strip Page</title><meta name="pe-needs" content="document">',
  );
  const server = await serveRoutes(
    pagesRoute(() => join(f.project, "Pages")).pipe(Layer.provide(ActionJournalService.live(null))),
    detachedBridge({
      list: Effect.succeed([
        sessionView({
          sessionId: f.session,
          connected: true,
          state: {
            openDocuments: [
              { key: f.target.key, openId: "selected-open", projectHome: "Projects/Example" },
            ],
          },
        }),
      ]),
    }),
  );
  onTestFinished(() => server.close());
  const navigate = (path: string, surface?: string, target: string | null = f.target.key) =>
    fetch(
      // A Page's address names its document, never a session (ADR 0062).
      `${server.base}${path}${target ? `?${new URLSearchParams({ target })}` : ""}`,
      {
        redirect: "manual",
        headers: {
          accept: "text/html",
          "sec-fetch-dest": "document",
          "sec-fetch-site": "none",
          ...(surface && { "x-pe-surface": surface }),
        },
      },
    );
  const strip = await navigate("/pages/strip-test/", "revit-strip");
  expect(strip.status).toBe(302);
  expect(strip.headers.get("location")).toMatch(/^\/page\?/);
  const browser = await navigate("/pages/strip-test/");
  expect(browser.status).toBe(302);
  expect(browser.headers.get("location")).toMatch(/^\/page\?/);
  const address = (response: Response) =>
    new URL(response.headers.get("location")!, server.base).searchParams;
  expect(address(browser).has("target")).toBe(true);
  const unbound = await navigate("/pages/strip-test/", undefined, null);
  expect(unbound.status).toBe(302);
  expect(address(unbound).has("target")).toBe(false);
  expect((await navigate("/pages/strip-test/index.html", "revit-strip")).status).toBe(302);
  expect((await navigate("/pages/missing/", "revit-strip")).status).toBe(302);
});

test("Pages and the Catalogs reading read the target document's project home", async () => {
  const f = await projectFixture(false, () =>
    pagesRoute().pipe(
      Layer.provide(
        Layer.succeed(HttpServer.HttpServer, {
          address: { _tag: "TcpAddress", hostname: "127.0.0.1", port: 0 },
        } as never),
      ),
    ),
  );
  await mkdir(join(f.project, "Pages", "project-page"), { recursive: true });
  await writeFile(
    join(f.project, "Pages", "project-page", "index.html"),
    "<title>Project page</title>",
  );
  await mkdir(join(f.project, "Catalogs", "project"), { recursive: true });
  await writeFile(join(f.project, "Catalogs", "project", "fixture.pdf"), "%PDF-fixture");
  const axis = { quantity: "flow", unit: "cfm", values: [1, 2], input: { field: "flowCfm" } };
  await writeFile(
    join(f.project, "Catalogs", "project", "catalog.json"),
    JSON.stringify({
      version: 1,
      tables: [
        {
          id: "project-table",
          title: "Project table",
          source: {
            file: "fixture.pdf",
            title: "Fixture",
            edition: "1",
            url: "https://example.com/fixture",
            page: 1,
            pdfPage: 1,
          },
          rows: axis,
          columns: axis,
          cells: {
            quantity: "pressure",
            unit: "in-wg",
            values: [
              [1, 2],
              [3, 4],
            ],
          },
          result: {
            from: "cells",
            quantity: "static-pressure",
            unit: "in-wg",
            toInWg: 1,
            velocityBasis: "connector",
            note: "fixture",
          },
        },
      ],
    }),
  );
  const headers = {
    [HOST_RPC_BRIDGE_SESSION_HEADER]: f.session,
    [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(f.target.key),
    accept: "application/json",
  };
  const pages = await f.request(new Request("http://fixture/pages", { headers }));
  expect(pages.status).toBe(200);
  expect
    .soft(await pages.json())
    .toMatchObject({ pages: [expect.objectContaining({ slug: "project-page" })] });
  expect(await readProjectCatalogs(f, f.target.key)).toMatchObject({
    tables: { "project-table": { title: "Project table" } },
    findings: [],
  });
  const freePages = await f.request(
    new Request("http://fixture/pages", { headers: { accept: "application/json" } }),
  );
  expect(await freePages.json()).toMatchObject({ pages: [] });
  expect(await readProjectCatalogs(f, null)).toMatchObject({ tables: {} });
  const content = createContributionContent({
    worldRoot: stateFixture(join(f.dir, "agent")),
    homeRoot: join(f.dir, "user"),
  });
  try {
    expect((await content.pages("Projects/Example")).rows).toEqual([
      expect.objectContaining({ key: "page:@pages/project-page" }),
    ]);
    expect((await content.pages()).rows).toEqual([]);
  } finally {
    await content.close();
  }
});
