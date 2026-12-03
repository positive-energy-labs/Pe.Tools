import { reveal } from "@pe/host-contracts/credential-read";
import { memoryLanding } from "@pe/runtime";
import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { testInputContext } from "./effect-test.ts";
import { ActionJournalService } from "../src/receipt-services.ts";
import { fixtureDocumentKey } from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { machineFixture } from "../../../packages/agent-contracts/tests/machine-fixture.ts";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer as createNodeServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { productPathNames } from "@pe/host-contracts/contracts";
import type { ServiceHostHandle } from "@pe/host-contracts/pe-service-host";
import { readServiceFile } from "@pe/host-contracts/pe-service";
import { hostContextTokenPath } from "@pe/host-contracts/service-identity";
import { makeHttpLive } from "../src/app.ts";
import { createContributionContent, createPeRoutes } from "../src/pe-routes.ts";
import { contentRootsRefreshMs } from "../src/content-roots.ts";
import { listPackages } from "../src/packages.ts";
import { packagePageDescriptors } from "../src/page-libraries.ts";
import { buildCapabilities, createCapabilityCatalogSource } from "@pe/mcps";
import { findCapabilities, type CapabilityCatalog } from "@pe/agent-contracts";
import { hostOwnership } from "../src/host-ownership.ts";

vi.mock("../src/machine.ts", async (original) => {
  const real = await original<typeof import("../src/machine.ts")>();
  const { Effect } = await import("effect");
  return {
    ...real,
    machineSources: (...args: Parameters<typeof real.machineSources>) => {
      const sources = real.machineSources(...args);
      const value = machineFixture();
      return {
        ...sources,
        host: () => Effect.fail(Error("fixture has no host record")),
        peers: () => Effect.succeed([]),
        sessions: () => Effect.succeed([]),
        years: () => Effect.succeed([]),
        attachments: () => Effect.succeed([]),
        documents: () => Effect.succeed({ state: "ok" as const, documents: [] }),
        update: {
          current: () => value.update,
          refresh: async () => value.update,
          automaticPending: () => false,
          timings: async () => null,
          observe: () => () => {},
          stopping: () => {},
          apply: async () => value.update,
        },
      };
    },
  };
});

/**
 * Host boundary: on a no-Revit host, the one capability catalog answers
 * in under 3 s, names the sources that did not answer, and still lists every route row and skill
 * row; route Work, Readings and the thread head answer from the host itself.
 */
test("the host-owned /pe surface answers without Revit", async () => {
  const localAppData = mkdtempSync(join(tmpdir(), "pe-caps-"));
  const previousLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = localAppData;
  vi.stubEnv(productPathNames.productHomeVariable, join(localAppData, "Documents", "Pe.Tools"));
  const appBase = hostOwnership.rootPath;
  const nodeServer = createNodeServer();
  const program = Effect.scoped(
    Effect.gen(function* () {
      const latch = yield* Deferred.make<void>();
      const handle = yield* Deferred.make<ServiceHostHandle>();
      yield* Effect.raceFirst(
        Layer.launch(
          makeHttpLive({
            inputs: testInputContext(),
            capabilities: { revit: false },
            lifecycle: { handle, latch },
            nodeServer,
            port: 0,
            webRoot: null,
          }).pipe(Layer.provide(ActionJournalService.live(null))),
        ),
        Deferred.await(latch),
      );
    }),
  );
  // effect-edge: island, phase 5
  const fiber = Effect.runFork(program);
  try {
    const deadline = Date.now() + 10_000;
    let service = await readServiceFile(appBase, hostOwnership.serviceName);
    while (!service && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      service = await readServiceFile(appBase, hostOwnership.serviceName);
    }
    if (!service) throw new Error("service file did not appear");
    const base = `http://127.0.0.1:${service.port}`;
    const started = Date.now();
    const response = await fetch(
      `${base}/pe/capabilities?doc=${encodeURIComponent("C:\\Models\\A.rvt")}&pin=pe.app-25`,
    );
    const elapsed = Date.now() - started;
    expect(response.status).toBe(200);
    expect(elapsed).toBeLessThan(3_000);
    const catalog = (await response.json()) as {
      sources: CapabilityCatalog["sources"];
      machine: { revit: { sessions: unknown[] } };
      capabilities: { key: string }[];
    };
    expect(catalog.sources["route registry"]).toMatchObject({ state: "ready" });
    expect(catalog.sources.skills).toMatchObject({ state: "ready" });
    expect(catalog.sources.catalog).toMatchObject({ state: "unknown", reason: expect.any(String) });
    // pod.list is host-local: the pods answer with Revit closed.
    expect(catalog.sources.packages).toMatchObject({ state: "ready" });
    expect(catalog.machine.revit.sessions).toEqual([]);
    // Recents read without Revit; whatever they answered in their own budget is named.
    expect(catalog.sources.recents).toHaveProperty("state");
    const keys = catalog.capabilities.map((row) => row.key);
    expect(keys).toContain("op:host.shell.open");
    expect(keys).toContain("op:instances.start");
    // Root ruling: Ops is person-only and exposes no Pea Page lease.
    expect(keys).not.toContain("route:ops.view");
    expect(keys).not.toContain("route:ops.open");
    expect(keys).not.toContain("route:ops.edit");
    // The member Work route is named for the pods its members live in.
    expect(keys).toContain("route:pods.edit");
    expect(keys).not.toContain("route:pods.propose");
    expect(keys).toContain("op:pod.list");
    expect(keys).toContain("route:pods.open");
    expect(keys).toContain("skill:@product/skills/build-pod");
    expect(keys).not.toContain("op:revit.catalog.loaded-families");

    const terminal = readFileSync(
      hostContextTokenPath(hostOwnership.rootPath, hostOwnership.serviceName),
      "utf8",
    );
    const resources = await fetch(
      `${base}/pe/resources?keys=${encodeURIComponent(JSON.stringify([{ kind: "thread-pointers", thread: "t1" }]))}`,
    );
    const reader = resources.body!.getReader();
    const frame = new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    expect(JSON.parse(frame.slice(frame.indexOf("data: ") + 6))).toMatchObject({
      kind: "snapshot",
      value: { threadId: "t1", pointers: [] },
    });
    const routeList = await fetch(`${base}/pe/route-state`);
    expect(routeList.status).toBe(200);
    expect(((await routeList.json()) as unknown[]).length).toBeGreaterThan(0);

    await fetch(`${base}/admin/shutdown`, {
      method: "POST",
      headers: { "x-pe-service-token": reveal(service.token) },
    });
    // effect-edge: island, phase 5
    await Effect.runPromise(Fiber.join(fiber));
  } finally {
    nodeServer.closeAllConnections();
    // effect-edge: island, phase 5
    await Effect.runPromise(Fiber.interrupt(fiber));
    vi.unstubAllEnvs();
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalAppData;
    for (const directory of [localAppData])
      try {
        rmSync(directory, { force: true, recursive: true, maxRetries: 50, retryDelay: 100 });
      } catch {
        // Windows can retain a just-closed LibSQL handle past test teardown.
      }
  }
}, 40_000);

test("one admitted content snapshot publishes exact skill bytes and retains frozen script input", async () => {
  const home = mkdtempSync(join(tmpdir(), "pe-catalog-cut-"));
  const folder = join(home, "Pods", "renamed-folder");
  for (const name of ["Office_Page", "odd--name", "working"]) {
    mkdirSync(join(home, "Pages", name), { recursive: true });
    writeFileSync(join(home, "Pages", name, "index.html"), "<title>Scratch Page</title>");
  }
  let listings = 0;
  const input = {
    "pod.json": JSON.stringify({
      id: "shelf-test",
      name: "Shelf",
      entrypoints: [{ sourcePath: "src/Census.cs" }],
    }),
    "src/Census.cs": "original script\r\n",
    "pages/tour/index.html": '<meta name="pe-needs" content="family"><title>Tour</title>',
    "skills/check/SKILL.md": "---\nname: check\ndescription: Check things.\n---\nexact\r\n",
    "skills/check/support.txt": "support\r\n",
    "settings/checks.json": "{}\r\n",
    "README.md": "guide\r\n",
  };
  for (const [path, text] of Object.entries(input)) {
    mkdirSync(join(folder, path, ".."), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
  const content = createContributionContent({
    worldRoot: stateFixture(home),
    homeRoot: home,
    packages: async () => {
      listings++;
      return listPackages({ podsRoots: join(home, "Pods") });
    },
  });
  try {
    const [first, same] = await Promise.all([content.read(), content.read()]);
    expect(same).toBe(first);
    expect(listings).toBe(1);
    const catalog = {
      at: "now",
      sources: {},
      diagnostics: first.diagnostics,
      machine: machineFixture(),
      capabilities: buildCapabilities({ ops: [], routes: [], ...first }),
    };
    const app = createPeRoutes({
      registrations: [],
      store: {
        getState: async () => null,
        ...memoryLanding(),
        moveState: async () => false,
        setState: async () => {},
      },
      capabilityCatalog: {
        read: async () => catalog,
        search: async () => ({ capabilities: [], sources: {}, diagnostics: [] }),
      },
      contributionRead: content.member,
    });
    const script = catalog.capabilities.find((c) => c.key === "script:@shelf-test/src/Census.cs")!;
    const page = catalog.capabilities.find((c) => c.key === "page:@shelf-test/pages/tour")!;
    expect(catalog.capabilities.filter((row) => row.key === page.key)).toHaveLength(1);
    // The Page's declared need rides its pe_find row (ADR 0062): the plus and Pea read it there.
    expect(page.projection).toEqual({ pane: "page", pageNeeds: "family" });
    expect(catalog.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "page.noncanonical-folder",
          folder: "Office_Page",
          canonicalSlug: "office-page",
        }),
        expect.objectContaining({
          code: "page.noncanonical-folder",
          folder: "odd--name",
          canonicalSlug: "odd-name",
        }),
      ]),
    );
    // A noncanonical but safe folder is a full Page keyed as named; `--` stays the Pod separator.
    expect(catalog.capabilities.some((c) => c.key === "page:@pages/Office_Page")).toBe(true);
    expect(catalog.capabilities.some((c) => c.key.includes("odd--name"))).toBe(false);
    expect(catalog.capabilities.some((c) => c.key === "page:@pages/working")).toBe(true);
    const filtered = await (
      await app.fetch(new Request("http://local/pe/capabilities?query=Shelf&kind=page&limit=3"))
    ).json();
    expect(filtered.capabilities).toEqual(
      findCapabilities(catalog.capabilities, { query: "Shelf", kind: "page", limit: 3 }),
    );
    expect(filtered.diagnostics).toEqual(catalog.diagnostics);
    const exact = await (
      await app.fetch(
        new Request(`http://local/pe/capabilities?key=${encodeURIComponent(page.key)}`),
      )
    ).json();
    expect(exact.capabilities).toEqual([page]);
    expect((await app.fetch(new Request("http://local/pe/capabilities?kind=pod"))).status).toBe(
      400,
    );
    writeFileSync(join(folder, "src/Census.cs"), "changed after admission");
    const answer = await app.fetch(
      new Request(
        `http://local/pe/contributions?key=${encodeURIComponent(script.key)}&sha256=${script.package!.sha256}`,
      ),
    );
    const frozen = await answer.json();
    expect(frozen.content).toBe(input["src/Census.cs"]);
    expect(frozen.folder).toBe("renamed-folder");
    expect(frozen.sourceBundle.files.map((f: { path: string }) => f.path).sort()).toEqual([
      "pod.json",
      "src/Census.cs",
    ]);
    const skill = catalog.capabilities.find((c) => c.key === "skill:@shelf-test/skills/check")!;
    const skillBytes = await content.member(skill.key, skill.package!.sha256);
    expect(skillBytes).toMatchObject({ content: input["skills/check/SKILL.md"] });
    for (const root of [".agents", ".claude"]) {
      expect(
        readFileSync(join(home, root, "skills", "shelf-test--check", "SKILL.md"), "utf8"),
      ).toBe(input["skills/check/SKILL.md"]);
      expect(
        readFileSync(join(home, root, "skills", "shelf-test--check", "support.txt"), "utf8"),
      ).toBe(input["skills/check/support.txt"]);
    }
    expect(
      (
        await app.fetch(
          new Request(
            `http://local/pe/contributions?key=${encodeURIComponent(script.key)}&sha256=${"f".repeat(64)}`,
          ),
        )
      ).status,
    ).toBe(409);
    expect(await content.member("member:@shelf-test/README.md")).toMatchObject({
      content: input["README.md"],
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("HTTP catalog limits never transport canonical per-element holdings", async () => {
  const machine = machineFixture([{ session: "s1", documents: null }]);
  Object.assign(machine.revit.sessions![0]!, {
    holdings: [
      {
        openId: "o1",
        title: "Fixture",
        holdings: {
          elements: Array.from({ length: 53139 }, (_, id) => ({
            id,
            category: "fixture",
            name: "HELD_SENTINEL",
            changedSinceSync: null,
            requesters: [],
          })),
          empty: false,
          savedNotSynced: null,
          unsaved: false,
          worksets: [],
          workshared: true,
        },
      },
    ],
  });
  vi.stubGlobal("fetch", async () => Response.json({ operations: [], result: { recents: [] } }));
  try {
    const source = createCapabilityCatalogSource({
      hostBaseUrl: "http://fixture",
      registrations: [],
      machine: () => machine,
    });
    const routes = createPeRoutes({
      registrations: [],
      store: {
        getState: async () => null,
        ...memoryLanding(),
        moveState: async () => false,
        setState: async () => {},
      },
      capabilityCatalog: source,
    });
    for (const query of ["", "?query=fixture&limit=10"]) {
      const response = await routes.fetch(new Request(`http://fixture/pe/capabilities${query}`));
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text.includes("HELD_SENTINEL")).toBe(false);
      expect(JSON.stringify(JSON.parse(text).machine).length).toBeLessThan(65536);
      expect(JSON.parse(text).machine.revit.sessions[0].holdings[0].holdings.elementCount).toBe(
        53139,
      );
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

test("a held catalog withdraws a deleted Pod while Page publication is pending, then reports unknown and recovers", async () => {
  const home = mkdtempSync(join(tmpdir(), "pe-withdraw-catalog-"));
  const pods = join(home, "Pods");
  const folder = join(pods, "gone");
  mkdirSync(join(folder, "src"), { recursive: true });
  writeFileSync(
    join(folder, "pod.json"),
    JSON.stringify({
      id: "gone",
      entrypoints: [{ sourcePath: "src/Removed.cs" }],
    }),
  );
  writeFileSync(join(folder, "src", "Removed.cs"), "WriteLine(1);");
  const gate = Promise.withResolvers<never>();
  void gate.promise.catch(() => {});
  let pageRead = 0;
  let failCensus = false;
  let unreadable: { folder: string; message: string }[] = [];
  const key = "script:@gone/src/Removed.cs";
  const content = createContributionContent({
    worldRoot: stateFixture(home),
    homeRoot: home,
    packages: async () => {
      if (failCensus) throw Error("Pod census offline");
      return { ...(await listPackages({ podsRoots: pods })), unreadable };
    },
    pages: async () => (++pageRead === 2 ? gate.promise : []),
    changed: () => void catalog.changed({ kind: "content" }),
  });
  vi.stubGlobal("fetch", async () => Response.json({ operations: [], result: { recents: [] } }));
  const catalog = createCapabilityCatalogSource({
    hostBaseUrl: "http://catalog.test",
    registrations: [],
    machine: () => machineFixture(),
    content: content.read,
  });
  const scope = { bridgeSessionId: "fixture", documentKey: fixtureDocumentKey("withdrawal") };
  const events: Promise<CapabilityCatalog>[] = [];
  const stop = catalog.observe(() => events.push(catalog.read(scope)), scope);
  try {
    await content.lifecycle.ready;
    expect((await catalog.read(scope)).capabilities.some((row) => row.key === key)).toBe(true);
    renameSync(folder, join(home, "removed"));
    await content.lifecycle.refresh();
    await vi.waitFor(async () => {
      const published = await Promise.all(events);
      expect(published.some((value) => !value.capabilities.some((row) => row.key === key))).toBe(
        true,
      );
    });
    gate.reject(Error("Page source offline"));
    await content.settled();
    await vi.waitFor(async () =>
      expect((await catalog.read(scope)).sources.pages).toEqual({
        state: "unknown",
        reason: "Page source offline",
      }),
    );
    expect((await catalog.read(scope)).sources.skills?.state).toBe("ready");

    failCensus = true;
    await expect(content.lifecycle.refresh()).rejects.toThrow("Pod census offline");
    await vi.waitFor(async () =>
      expect((await catalog.read(scope)).sources.packages).toMatchObject({
        state: "unknown",
        reason: expect.stringContaining("Pod census offline"),
      }),
    );
    failCensus = false;
    unreadable = [{ folder: "another", message: "Unable to read folder" }];
    await content.lifecycle.refresh();
    await vi.waitFor(async () =>
      expect((await catalog.read(scope)).sources.packages).toEqual({
        state: "unknown",
        reason: "another: Unable to read folder",
      }),
    );
    unreadable = [];
    await content.lifecycle.refresh();
    await vi.waitFor(async () =>
      expect((await catalog.read(scope)).sources.packages).toEqual({ state: "ready" }),
    );
  } finally {
    stop();
    gate.reject(Error("Test completed"));
    await content.close();
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true });
  }
});

test.each([
  ["unreadable folder", null],
  ["failed Pod", null],
  ["unreadable folder", "Projects/Example"],
  ["failed Pod", "Projects/Example"],
] as const)(
  "a Page catalog keeps healthy rows and reports %s in scope %s until recovery",
  async (failure, pointer) => {
    const home = mkdtempSync(join(tmpdir(), "pe-scoped-page-status-"));
    const pods = join(home, "Pods");
    for (const id of ["healthy", "recovering"]) {
      const folder = join(pods, id);
      mkdirSync(join(folder, "pages", "report"), { recursive: true });
      writeFileSync(join(folder, "pod.json"), JSON.stringify({ id }));
      writeFileSync(join(folder, "pages", "report", "index.html"), `<title>${id}</title>`);
    }
    const reason = "Pod manifest access denied";
    const recovery = Promise.withResolvers<void>();
    let failed = true;
    const owner = createContributionContent({
      worldRoot: stateFixture(home),
      homeRoot: home,
      packages: async ({ packageId }: { packageId?: string } = {}) => {
        const listing = await listPackages({ podsRoots: pods, packageId });
        if (!failed) return listing;
        return {
          packages: listing.packages.flatMap((pod) => {
            if (pod.id !== "recovering") return [pod];
            return failure === "failed Pod" ? [{ ...pod, rereadFailure: reason }] : [];
          }),
          unreadable:
            failure === "unreadable folder" ? [{ folder: "recovering", message: reason }] : [],
        };
      },
      pages: async (pods) => {
        if (!failed) await recovery.promise;
        return packagePageDescriptors(pods);
      },
    });
    try {
      await owner.lifecycle.ready;
      // A failed re-read of an admitted Pod keeps its last good Page and reports nothing.
      const kept = failure === "failed Pod";
      const expectPages = async (recover: boolean) => {
        recover ||= kept;
        const result = await owner.pages(pointer);
        expect(result.rows.map(({ key }) => key)).toEqual(
          recover
            ? ["page:@healthy/pages/report", "page:@recovering/pages/report"]
            : ["page:@healthy/pages/report"],
        );
        expect(result.status).toEqual(
          recover
            ? { state: "ready" }
            : { state: "unknown", reason: expect.stringContaining(reason) },
        );
      };
      await expectPages(false);
      failed = false;
      await owner.lifecycle.refresh();
      // Clearing only the retry marker changes no admitted bytes, so nothing rebuilds.
      if (!pointer && !kept) {
        const pending = await owner.pages();
        const status = { state: "unknown", reason: "Checking Pages again." };
        expect(pending.status).toEqual(status);
        expect(pending.rows.map(({ key, availability }) => ({ key, availability }))).toEqual([
          { key: "page:@healthy/pages/report", availability: status },
        ]);
      }
      recovery.resolve();
      await owner.settled();
      await expectPages(true);
    } finally {
      recovery.resolve();
      await owner.close();
    }
  },
);

test("the inventory cadence detects a same-size personal skill edit with its original write time", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const home = mkdtempSync(join(tmpdir(), "pe-personal-catalog-"));
  const directory = join(home, "Skills", "witness");
  const path = join(directory, "SKILL.md");
  mkdirSync(directory, { recursive: true });
  writeFileSync(path, "first");
  const stamp = new Date("2026-11-29T00:00:00Z");
  utimesSync(path, stamp, stamp);
  const saved = statSync(path);
  const inventory = Promise.withResolvers<void>();
  let scans = 0;
  const owner = createContributionContent({
    worldRoot: stateFixture(home),
    homeRoot: home,
    packages: async () => {
      if (++scans === 2) await inventory.promise;
      return { packages: [], unreadable: [] };
    },
  });
  try {
    const skillText = async () =>
      (await owner.read()).skills.find((skill) => skill.name === "witness")?.content;
    expect(await skillText()).toBe("first");
    writeFileSync(path, "other");
    utimesSync(path, saved.atime, saved.mtime);
    vi.advanceTimersByTime(contentRootsRefreshMs * 3);
    await vi.waitFor(() => expect(scans).toBe(2));
    expect(await skillText()).toBe("first");
    inventory.resolve();
    await vi.waitFor(async () => expect(await skillText()).toBe("other"));
  } finally {
    inventory.resolve();
    await owner.close();
    vi.useRealTimers();
    rmSync(home, { recursive: true, force: true });
  }
});

test("a pending global Page rebuild publishes cached rows as unknown until admission lands", async () => {
  const home = mkdtempSync(join(tmpdir(), "pe-global-page-rebuild-"));
  const pods = join(home, "Pods");
  const folder = join(pods, "retained");
  const pageFile = join(folder, "pages", "report", "index.html");
  mkdirSync(join(folder, "pages", "report"), { recursive: true });
  writeFileSync(join(folder, "pod.json"), JSON.stringify({ id: "retained" }));
  writeFileSync(pageFile, "<title>Report</title>");
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let rebuilding = false;
  let publication: Promise<void> | undefined;
  const content = createContributionContent({
    worldRoot: stateFixture(home),
    homeRoot: home,
    packages: () => listPackages({ podsRoots: pods }),
    pages: async (packages) => {
      if (rebuilding) {
        started.resolve();
        await gate.promise;
      }
      return packagePageDescriptors(packages);
    },
    changed: () => {
      publication = catalog.changed({ kind: "content" });
    },
  });
  const catalog = createCapabilityCatalogSource({
    hostBaseUrl: "http://fixture",
    registrations: [],
    machine: () => machineFixture(),
    content: content.read,
  });
  const key = "page:@retained/pages/report";
  vi.stubGlobal("fetch", async () => Response.json({ result: { recents: [] } }));
  try {
    expect((await catalog.read()).capabilities.find((row) => row.key === key)?.title).toBe(
      "Report",
    );
    renameSync(pageFile, join(home, "removed.html"));
    rebuilding = true;
    await content.lifecycle.refresh();
    await started.promise;
    await publication;
    const pending = await catalog.search({}, "actions");
    const status = { state: "unknown", reason: "Checking Pages again." };
    expect.soft((await content.read()).sources?.pages).toEqual(status);
    expect.soft(pending.sources.pages).toEqual(status);
    expect.soft(pending.capabilities.find((row) => row.key === key)?.availability).toEqual(status);
    gate.resolve();
    await content.settled();
    await publication;
    const settled = await catalog.search({}, "actions");
    expect(settled.sources.pages).toEqual({ state: "ready" });
    expect(settled.capabilities.some((row) => row.key === key)).toBe(false);
  } finally {
    gate.resolve();
    await content.close();
    await publication;
    vi.unstubAllGlobals();
  }
});
