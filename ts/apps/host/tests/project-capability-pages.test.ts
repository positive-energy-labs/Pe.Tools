import { expect, test, vi } from "vite-plus/test";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import {
  mintBrowserContext,
  pageLoadOf,
  PAGE_LOAD_HEADER,
  PAGE_LOAD_QUERY,
} from "../src/control.ts";
import { hostOwnership } from "../src/host-ownership.ts";
import { nativeViewHeader } from "../src/page-native-view.ts";
import { hostMachineFace } from "../src/machine.ts";
import { serviceHeaders } from "./callers.ts";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { bootHost } from "./real-server.ts";
import { detachedBridge, sessionView } from "./effect-test.ts";
import { RevitBridge, type HostBridgeEvent } from "@pe/host-internal/bridge";
import {
  HOST_RPC_DOCUMENT_KEY_HEADER,
  HOST_RUNTIME_SERVICE_QUERY,
} from "@pe/host-contracts/contracts";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/agent-contracts/tests/document-fixture.ts";
import type { Capability } from "@pe/agent-contracts";
import { machineAttachments } from "@pe/agent-contracts";
import { machineFixture } from "../../../packages/agent-contracts/tests/machine-fixture.ts";

vi.mock("../src/pe-revit-launch.ts", async (original) => ({
  ...(await original<typeof import("../src/pe-revit-launch.ts")>()),
  peRevitLauncher: () => ({ cmd: process.execPath, args: [] }),
}));

test.each([
  [false, null],
  [true, null],
  [false, "revit-strip"],
  [false, "revit-pane"],
] as const)(
  "cold capabilities and project Page assets (unscoped first: %s, native surface: %s)",
  async (unscopedFirst, surface) => {
    const root = await mkdtemp(join(tmpdir(), "pe-cap-pages-"));
    const firm = join(root, "04 PE Software Files", "Pe.Tools"),
      project = join(root, "Projects", "Example", "Pe.Tools");
    for (const [home, tier] of [
      [firm, "firm"],
      [project, "project"],
    ]) {
      await mkdir(home!, { recursive: true });
    }
    await mkdir(join(project, "Pages", "project-page"), { recursive: true });
    await writeFile(
      join(project, "Pages", "project-page", "index.html"),
      "<title>Project page</title>",
    );
    const pageDir = join(project, "Pods", "project-pod", "pages", "report");
    await mkdir(pageDir, { recursive: true });
    await writeFile(join(pageDir, "..", "..", "pod.json"), '{"id":"project-pod"}');
    await writeFile(
      join(pageDir, "index.html"),
      '<title>Project report</title><link rel="icon" href="mark.svg"><link rel="stylesheet" href="./layout.css"><script type="module" src="./details.mjs"></script><a href="#details">Details</a><section id="details"><a href="./companion.html">Companion</a></section>',
    );
    await writeFile(join(pageDir, "mark.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    await writeFile(join(pageDir, "layout.css"), "body { color: red; }");
    await writeFile(join(pageDir, "details.mjs"), "export const projectAsset = true;");
    await writeFile(join(pageDir, "companion.html"), "<title>Companion</title>");
    vi.stubEnv("PE_TOOLS_SHARED_ROOT", firm);
    const key = fixtureDocumentKey("fixture/project");
    const sessions = [
      sessionView({
        sessionId: "fixture",
        connected: true,
        state: { openDocuments: [{ openId: "project", key, projectHome: "Projects/Example" }] },
      }),
    ];
    const bridge = detachedBridge({
      list: Effect.sync(() => sessions.slice()),
    });

    const host = await bootHost({
      revitCompositionFactory: () => ({
        provider: Layer.succeed(RevitBridge, bridge),
        routes: Layer.empty,
      }),
    });
    try {
      const headers = {
        "x-pe-context": host.terminal,
        [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(key),
      };
      if (unscopedFirst) {
        const free = await (
          await fetch(`${host.base}/pe/capabilities`, {
            headers: { "x-pe-context": host.terminal },
          })
        ).json();
        expect(
          free.capabilities.some((row: { key: string }) => row.key === "page:@pages/project-page"),
        ).toBe(false);
      }
      const scoped = await fetch(
        `${host.base}/pe/capabilities?${new URLSearchParams({ target: key, session: "fixture" })}`,
        { headers },
      );
      // A Page's address names its document, never a session (ADR 0062).
      const query = new URLSearchParams({ target: key });
      expect(scoped.status, await scoped.clone().text()).toBe(200);
      const value = await scoped.json();
      expect(value.capabilities, JSON.stringify(value)).toContainEqual(
        expect.objectContaining({ key: "page:@pages/project-page" }),
      );
      expect(value.capabilities).toContainEqual(
        expect.objectContaining({
          key: "page:@project-pod/pages/report",
          icon: { image: `/pages/project-pod--report/mark.svg?${query}` },
        }),
      );
      const favicon = await fetch(`${host.base}/pages/project-pod--report/mark.svg?${query}`);
      expect(favicon.status, await favicon.clone().text()).toBe(200);
      expect(favicon.headers.get("content-type")).toContain("image/svg+xml");
      // A host document header can resolve a content home even when the Page address has no act target.
      const href = `${host.base}/pages/project-pod--report/${unscopedFirst ? "" : `?${query}`}`;
      let navigationHeaders: Record<string, string>;
      if (surface) {
        const registration = await fetch(`${host.base}/pe/native-view`, {
          method: "POST",
          headers: { "x-pe-context": host.terminal, "content-type": "application/json" },
          body: JSON.stringify({ surface, session: "fixture" }),
        });
        expect(registration.status, await registration.clone().text()).toBe(200);
        const { credential } = await registration.json();
        navigationHeaders = {
          [nativeViewHeader]: credential,
          "sec-fetch-dest": surface === "revit-strip" ? "document" : "iframe",
        };
      } else {
        navigationHeaders = {
          ...serviceHeaders(),
          cookie: mintBrowserContext({ kind: "local" }).split(";")[0]!,
          "sec-fetch-site": "same-origin",
          referer: `${host.base}/page`,
        };
      }
      const page = await fetch(href, {
        headers: {
          ...navigationHeaders,
          ...(unscopedFirst ? { [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(key) } : {}),
        },
      });
      expect(page.status, await page.clone().text()).toBe(200);
      const html = await page.text();
      expect(html).toContain("<title>Project report</title>");
      const load = /<meta name="pe-page-load" content="([^"]+)">/.exec(html)?.[1];
      expect(pageLoadOf(load)?.target).toBe(unscopedFirst ? null : key);
      if (surface) expect(pageLoadOf(load)?.view).toMatchObject({ surface, session: "fixture" });
      expect(html).not.toContain("<base");
      const fragment = /<a href="([^"]+)">Details/.exec(html)?.[1];
      expect(new URL(fragment!, href).href).toBe(`${href}#details`);
      const companion = /<a href="([^"]+)">Companion/.exec(html)?.[1];
      expect(new URL(companion!, href).pathname).toBe("/pages/project-pod--report/companion.html");
      const script = new URL(/type="module" src="([^"]+)"/.exec(html)![1]!, href);
      const base = new URL("./", script);
      expect(base.href).not.toContain(load!);
      const attachment = sessions.pop()!;
      try {
        for (const [element, destination, content] of [
          [/rel="stylesheet" href="([^"]+)"/, "style", "body { color: red; }"],
          [/type="module" src="([^"]+)"/, "script", "export const projectAsset = true;"],
        ] as const) {
          const url = new URL(element.exec(html)![1]!, href);
          expect(url.pathname.startsWith(base.pathname)).toBe(true);
          expect(url.search).toBe("");
          const asset = await fetch(url, {
            headers: { origin: "null", "sec-fetch-dest": destination },
          });
          expect(asset.status, await asset.clone().text()).toBe(200);
          expect(await asset.text()).toBe(content);
        }
        const wrongPage = script.href.replace("/project-pod--report/", "/carriage/");
        expect((await fetch(wrongPage)).status).toBe(404);
        expect(
          (
            await fetch(script, {
              method: "POST",
              headers: { "x-pe-context": host.terminal },
            })
          ).status,
        ).toBe(405);
        expect((await fetch(new URL("index.html", base))).status).toBe(404);
      } finally {
        sessions.push(attachment);
      }
      const assetKey = base.pathname.split("/").at(-2)!;
      const act = await fetch(new URL("act", href), {
        method: "POST",
        headers: {
          ...serviceHeaders(),
          origin: "null",
          [PAGE_LOAD_HEADER]: assetKey,
          [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(key),
        },
        body: "{}",
      });
      expect(act.status).toBe(403);
      expect(act.headers.get("x-pe-refusal")).toBe("identity.origin");
      const elsewhere = new URLSearchParams({ target: fixtureDocumentKey("foreign/doc") });
      const foreign = `${host.base}/pages/project-pod--report/?${elsewhere}`;
      expect((await fetch(foreign)).status).toBe(404);
      expect(
        (await fetch(`${host.base}/pages/project-pod--report/details.mjs?${elsewhere}`)).status,
      ).toBe(404);
      const free = await (
        await fetch(`${host.base}/pe/capabilities`, { headers: { "x-pe-context": host.terminal } })
      ).json();
      expect(
        free.capabilities.some((row: { key: string }) => row.key === "page:@pages/project-page"),
      ).toBe(false);
      sessions.push(
        sessionView({
          sessionId: "duplicate",
          connected: true,
          state: { openDocuments: [{ openId: "other", key }] },
        }),
      );
      const ambiguous = await fetch(
        `${host.base}/pe/capabilities?${new URLSearchParams({ target: key })}`,
        { headers },
      );
      expect(ambiguous.status).toBe(200);
      expect((await ambiguous.json()).capabilities).not.toContainEqual(
        expect.objectContaining({ key: "page:@pages/project-page" }),
      );
    } finally {
      await host.close();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
  30000,
);

test("the live HTTP catalog serves Page, Pod script and Revit command icons", async () => {
  const root = await mkdtemp(join(tmpdir(), "pe-cap-icons-"));
  const firm = join(root, "Pe.Tools");
  const pod = join(firm, "Pods", "icons");
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPacAAAAASUVORK5CYII=",
    "base64",
  );
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><path d="M0 0h1v1H0z"/></svg>';
  for (const [base, files] of [
    [
      firm,
      {
        "Pages/scratch/index.html": '<title>Scratch</title><link rel="icon" href="mark.svg">',
        "Pages/scratch/mark.svg": svg,
      },
    ],
    [
      pod,
      {
        "pod.json": JSON.stringify({
          id: "icons",
          entrypoints: [
            { sourcePath: "Run.cs", icon: "command.png" },
            { sourcePath: "Other.cs", icon: "command.svg" },
          ],
        }),
        "Run.cs": "",
        "Other.cs": "",
        "command.png": png,
        "command.svg": svg,
        "unused.svg": svg,
        "pages/tour/index.html": '<title>Tour</title><link rel="icon" href="mark.svg">',
        "pages/tour/mark.svg": svg,
      },
    ],
  ] as const) {
    for (const [path, bytes] of Object.entries(files)) {
      await mkdir(join(base, path, ".."), { recursive: true });
      await writeFile(join(base, path), bytes);
    }
  }
  vi.stubEnv("PE_TOOLS_SHARED_ROOT", firm);
  const key = fixtureDocumentKey("fixture/ribbon");
  const session = sessionView({
    sessionId: "fixture",
    connected: true,
    state: { openDocuments: [{ openId: "ribbon", key, isActive: true }] },
  });
  let sessions = [session];
  let canPost = false;
  const read = vi.fn((operation: string) =>
    operation === "revit.read.commands.list"
      ? Effect.succeed({
          value: {
            rows: [
              {
                id: "ID_LINE",
                title: "Line",
                canPost,
                iconPngBase64: png.toString("base64"),
              },
            ],
            page: { totalCount: 1, returnedCount: 1, isTruncated: false },
          },
          target: { session: "fixture", document: "ribbon" },
        })
      : Effect.succeed({
          value: { operations: [] },
          target: { session: "fixture", document: null },
        }),
  );
  const bridge = detachedBridge({ invoke: read, list: Effect.sync(() => sessions) });
  const host = await bootHost({
    revitCompositionFactory: () => ({
      provider: Layer.succeed(RevitBridge, bridge),
      routes: Layer.empty,
    }),
  });
  try {
    const get = (path: string) =>
      fetch(host.base + path, { headers: { "x-pe-context": host.terminal } });
    const query = new URLSearchParams({ target: key, session: "fixture" });
    const response = await get(`/pe/capabilities?${query}`);
    expect(response.status, await response.clone().text()).toBe(200);
    const { capabilities }: { capabilities: Capability[] } = await response.json();
    const imageFor = (key: string) => {
      const rows = capabilities.filter((row) => row.key === key);
      expect(rows).toHaveLength(1);
      const icon = rows[0]!.icon;
      if ("image" in icon) return icon.image;
      throw Error(`No image for ${key}`);
    };
    expect(imageFor("page:@pages/scratch")).toBe("/pages/scratch/mark.svg");
    expect(imageFor("page:@icons/pages/tour")).toBe("/pages/icons--tour/mark.svg");
    for (const [key, type] of [
      ["script:@icons/Run.cs", "image/png"],
      ["script:@icons/Other.cs", "image/svg+xml"],
      ["revit:ID_LINE", "image/png"],
    ]) {
      const icon = await get(imageFor(key!));
      expect(icon.status).toBe(200);
      expect(icon.headers.get("content-type")).toBe(type);
      expect(icon.headers.get("cache-control")).toBe("private, no-cache");
      expect(icon.headers.get("x-content-type-options")).toBe("nosniff");
      expect(Buffer.from(await icon.arrayBuffer())).toEqual(
        type === "image/png" ? png : Buffer.from(svg),
      );
    }
    const lineRead = read.mock.calls.find(([key]) => key === "revit.read.commands.list");
    expect(lineRead).toBeDefined();
    const availability = async (init?: RequestInit) => {
      const reply = await fetch(`${host.base}/pe/capabilities?${query}`, {
        headers: { "x-pe-context": host.terminal, ...init?.headers },
      });
      const { capabilities }: { capabilities: Capability[] } = await reply.json();
      return capabilities.find(({ key }) => key === "revit:ID_LINE")?.availability?.state;
    };
    canPost = true;
    expect(await availability()).toBe("unavailable");
    expect(await availability({ headers: { "cache-control": "no-cache" } })).toBe("available");
    const hash = createHash("sha256").update(svg).digest("hex");
    expect((await get(`/pe/pod-icons/icons/${hash}/unused.svg`)).status).toBe(404);
    expect((await get(`/pe/revit-command-icons/${"a".repeat(64)}.png`)).status).toBe(404);
    sessions = [];
    const disconnected = await (await get("/pe/capabilities")).json();
    expect(disconnected.capabilities).not.toContainEqual(
      expect.objectContaining({ key: "revit:ID_LINE" }),
    );
    expect(disconnected.capabilities).toContainEqual(
      expect.objectContaining({ key: "page:@pages/scratch" }),
    );
  } finally {
    await host.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("native Page catalogs contain only their Revit session with or without a target", async () => {
  const own = fixtureDocumentKey("fixture/own");
  const other = fixtureDocumentKey("fixture/other");
  const bridge = detachedBridge({
    list: Effect.succeed([
      sessionView({
        sessionId: "A",
        connected: true,
        state: { openDocuments: [{ key: own, openId: "own" }] },
      }),
      sessionView({
        sessionId: "B",
        connected: true,
        state: { openDocuments: [{ key: other, openId: "other" }] },
      }),
    ]),
  });
  const host = await bootHost({
    revitCompositionFactory: () => ({
      provider: Layer.succeed(RevitBridge, bridge),
      routes: Layer.empty,
    }),
  });
  const machine = machineFixture(
    [
      { session: "A", key: own },
      { session: "B", key: other },
    ].map(({ session, key }) => ({
      session,
      documents: [
        {
          key,
          openId: session,
          title: session,
          address: null,
          isFamilyDocument: false,
          isActive: true,
        },
      ],
    })),
  );
  const current = vi.spyOn(hostMachineFace, "current").mockReturnValue(machine);
  const refresh = vi.spyOn(hostMachineFace, "refresh").mockResolvedValue(machine);
  try {
    const registration = await fetch(`${host.base}/pe/native-view`, {
      method: "POST",
      headers: { "x-pe-context": host.terminal, "content-type": "application/json" },
      body: JSON.stringify({ surface: "revit-strip", session: "A" }),
    });
    expect(registration.status).toBe(200);
    const { credential } = await registration.json();
    for (const target of [null, own]) {
      const query = target ? `?${new URLSearchParams({ target })}` : "";
      const frame = await fetch(`${host.base}/pages/carriage/${query}`, {
        headers: { [nativeViewHeader]: credential, "sec-fetch-dest": "document" },
      });
      expect(frame.status, await frame.clone().text()).toBe(200);
      const load = /<meta name="pe-page-load" content="([^"]+)">/.exec(await frame.text())?.[1];
      const found = await fetch(`${host.base}/pages/carriage/find`, {
        headers: { ...serviceHeaders(), origin: "null", [PAGE_LOAD_HEADER]: load! },
      });
      expect(found.status, await found.clone().text()).toBe(200);
      const catalog = await found.json();
      expect(machineAttachments(catalog.machine).map(({ session }) => session)).toEqual(["A"]);
      expect(
        catalog.capabilities
          .filter(({ kind }: Capability) => kind === "document")
          .map(({ key }: Capability) => key),
      ).toEqual([own]);
    }
    const browser = await fetch(`${host.base}/pe/capabilities`, {
      headers: { "x-pe-context": host.terminal },
    });
    const catalog = await browser.json();
    expect(
      machineAttachments(catalog.machine)
        .map(({ session }) => session)
        .sort(),
    ).toEqual(["A", "B"]);
  } finally {
    current.mockRestore();
    refresh.mockRestore();
    await host.close();
  }
});

test("a Page catalog with no document does no native work and a scoped read reads only its document", async () => {
  const key = fixtureDocumentKey("fixture/active");
  const otherKey = fixtureDocumentKey("fixture/other");
  const fence = fixtureFence({ openId: "active" });
  const session = "fixture";
  const listeners = new Set<(event: HostBridgeEvent) => void>();
  let closed = false;
  let canPost = true;
  const bridge = detachedBridge({
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    list: Effect.sync(() => [
      sessionView({
        sessionId: session,
        connected: true,
        state: {
          openDocuments: [
            ...(closed ? [] : [{ key, fence, openId: "active", isActive: true }]),
            { key: otherKey, openId: "other", isActive: false },
          ],
        },
      }),
    ]),
  });
  const read = vi.spyOn(bridge, "invoke").mockImplementation(() =>
    Effect.succeed({
      value: {
        rows: [{ id: "ID_WALL", title: "Wall", canPost }],
        page: { totalCount: 1, returnedCount: 1, isTruncated: false },
      },
      target: { session, document: "active", documentKey: key, ranOn: null },
    }),
  );
  const ops = vi.fn();
  const host = await bootHost({
    revitCompositionFactory: () => ({
      provider: Layer.succeed(RevitBridge, bridge),
      routes: HttpRouter.add("GET", "/ops", (request) =>
        Effect.sync(() => {
          ops(request.headers);
          return HttpServerResponse.jsonUnsafe(
            closed
              ? { bridgeCatalogError: "document-closed" }
              : { operations: [{ key: "revit.context.summary" }], bridgeSessionId: session },
          );
        }),
      ),
    }),
  });
  const streams = new AbortController();
  try {
    const headers = {
      cookie: mintBrowserContext({ kind: "local" }).split(";")[0]!,
      ...serviceHeaders(),
      origin: host.base,
      "sec-fetch-site": "same-origin",
      referer: host.base + "/pages/carriage/",
    };
    const get = async (path: string) => {
      const reply = await fetch(host.base + path, { headers });
      expect(reply.status, await reply.clone().text()).toBe(200);
      return reply.json();
    };
    for (const filter of [
      new URLSearchParams(),
      new URLSearchParams({ session }),
      new URLSearchParams({ target: key }),
    ]) {
      const browsed = await get(`/pe/capabilities?${filter}`);
      expect(read).not.toHaveBeenCalled();
      expect(ops).not.toHaveBeenCalled();
      expect(browsed.capabilities).toContainEqual(
        expect.objectContaining({
          key: "page:@pages/carriage",
          needs: "nothing",
        }),
      );
      expect(
        browsed.capabilities.every(
          (row: Capability) => row.needs === "nothing" || row.needs === "session",
        ),
      ).toBe(true);
      expect(browsed.sources).toMatchObject({
        catalog: {
          state: "unknown",
          reason: expect.stringContaining("Select a Revit session and document"),
        },
        "Revit commands": {
          state: "unknown",
          reason: expect.stringContaining("Select a Revit session and document"),
        },
      });
    }
    const scopeUrl = `/pe/capabilities?${new URLSearchParams({ target: key, session })}`;
    const scoped = await get(scopeUrl);
    expect(scoped.capabilities).toContainEqual(expect.objectContaining({ key: "revit:ID_WALL" }));
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.slice(0, 4)).toEqual([
      "revit.read.commands.list",
      {},
      { key, fence },
      session,
    ]);
    expect(ops).toHaveBeenCalledTimes(1);
    expect(ops.mock.calls[0]?.[0]).toMatchObject({
      "x-pe-bridge-session-id": session,
      [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(key),
    });

    const native = (capabilities: Capability[]) =>
      capabilities.find(({ key }) => key === "op:revit.context.summary")?.availability?.state;
    expect(native(scoped.capabilities)).toBe("available");

    const base = host.base + "/pages/carriage/";
    const openPage = async (document: typeof key) => {
      const html = await (
        await fetch(base + "?" + new URLSearchParams({ target: document }), {
          headers,
        })
      ).text();
      const load = /<meta name="pe-page-load" content="([^"]+)">/.exec(html)?.[1];
      expect(load).toBeTruthy();
      const find = async () => {
        const response = await fetch(base + "find", {
          headers: { ...serviceHeaders(), origin: "null", [PAGE_LOAD_HEADER]: load! },
        });
        expect(response.status).toBe(200);
        return response.json();
      };
      const catalog = await find();
      const stream = await fetch(
        base +
          "events?" +
          new URLSearchParams({
            [HOST_RUNTIME_SERVICE_QUERY]: hostOwnership.serviceName,
            [PAGE_LOAD_QUERY]: load!,
          }),
        { headers: { origin: "null" }, signal: streams.signal },
      );
      expect(stream.status).toBe(200);
      const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
      const through = async (marker: string) => {
        let frames = "";
        const timeout = setTimeout(() => streams.abort(), 5_000);
        try {
          while (!frames.includes(marker)) {
            const { value, done } = await reader.read();
            if (done) throw Error(`Page stream closed before ${marker}`);
            frames += value;
          }
          return frames;
        } finally {
          clearTimeout(timeout);
        }
      };
      return { catalog, find, through };
    };
    const active = await openPage(key);
    const other = await openPage(otherKey);
    const wall = (catalog: { capabilities: Capability[] }) =>
      catalog.capabilities.find(({ key }) => key === "revit:ID_WALL")?.availability?.state;
    expect(wall(active.catalog)).toBe("available");
    canPost = false;
    for (const listener of listeners)
      listener({
        kind: "event",
        sessionId: session,
        eventName: "document-changed",
        changedDocuments: [key],
      });
    await vi.waitFor(async () => expect(wall(await active.find())).toBe("unavailable"));
    const marker = "catalog-test-boundary";
    expect(
      (
        await fetch(base + "events", {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ type: marker }),
        })
      ).status,
    ).toBe(201);
    const [activeFrames, otherFrames] = await Promise.all([
      active.through(marker),
      other.through(marker),
    ]);
    expect(activeFrames).toContain("event: catalog");
    expect(otherFrames).not.toContain("event: catalog");

    closed = true;
    for (const listener of listeners)
      listener({ kind: "state-sync", sessionId: session, closedDocuments: [key] });
    await vi.waitFor(async () => {
      const updated = await get(scopeUrl);
      expect(updated.sources.catalog).toEqual({ state: "unknown", reason: "document-closed" });
      expect(native(updated.capabilities)).toBe("unknown");
    });
  } finally {
    streams.abort();
    await host.close();
  }
}, 30_000);
