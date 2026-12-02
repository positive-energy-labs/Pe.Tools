import { createCapabilityCatalogSource } from "@pe/mcps";
import type { Capability } from "@pe/agent-contracts";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { fixtureDocumentKey } from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { machineFixture } from "../../../packages/agent-contracts/tests/machine-fixture.ts";

afterEach(() => vi.unstubAllGlobals());

test.each(["during read", "synchronously on publication", "after publication"] as const)(
  "an invalidation %s has settled before its caller resumes",
  async (when) => {
    vi.stubGlobal("fetch", async () => Response.json({ result: { recents: [] } }));
    let generation = 0;
    let sampled = false;
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let latest: Promise<void> | undefined;
    const content = vi.fn(async () => {
      const sample = generation;
      if (sample === 1) {
        sampled = true;
        started.resolve();
        if (when === "during read") await gate.promise;
      }
      return {
        packages: [],
        skills: [],
        diagnostics: [],
        sources: { pages: { state: "ready" as const, reason: String(sample) } },
      };
    });
    const catalog = createCapabilityCatalogSource({
      hostBaseUrl: "http://fixture",
      registrations: [],
      heldMachine: () => {
        throw Error("No held census in this fixture");
      },
      machine: async () => machineFixture(),
      content,
    });
    await catalog.read();
    const invalidateAgain = () => {
      if (generation !== 1) return;
      generation = 2;
      latest = catalog.changed({ kind: "content" });
    };
    const stop = catalog.observe(() => {
      if (!sampled) return;
      if (when === "synchronously on publication") invalidateAgain();
      if (when === "after publication") queueMicrotask(invalidateAgain);
    });
    try {
      generation = 1;
      const first = catalog.changed({ kind: "content" });
      await started.promise;
      if (when === "during read") {
        invalidateAgain();
        gate.resolve();
      }
      await first;
      expect(latest).toBeDefined();
      await latest;
      expect((await catalog.search({}, "actions")).sources.pages?.reason).toBe("2");
      expect(content).toHaveBeenCalledTimes(3);
    } finally {
      gate.resolve();
      stop();
    }
  },
);

test("a cold project catalog withholds global Pages until the exact project admits them", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ operations: [], result: { recents: [] } }));
  const settled = Promise.withResolvers<{
    rows: Capability[];
    status: { state: "unknown"; reason: string };
  }>();
  const started = Promise.withResolvers<void>();
  const global: Capability = {
    key: "page:@shared/pages/report",
    kind: "page",
    title: "Shared Report",
    description: "A Page from the firm home",
    needs: "nothing",
    effect: "query",
    mutates: false,
    principal: ["page"],
    input: {},
    source: "pod.json",
    icon: { glyph: "file" },
    rank: 1,
  };
  const scope = { bridgeSessionId: "project", documentKey: fixtureDocumentKey("project") };
  const pages = vi.fn(async () => {
    started.resolve();
    return settled.promise;
  });
  const catalog = createCapabilityCatalogSource({
    hostBaseUrl: "http://fixture",
    registrations: [],
    heldMachine: () => {
      throw Error("No held census in this fixture");
    },
    machine: async () => machineFixture(),
    content: async () => ({ packages: [], skills: [], diagnostics: [], pages: [global] }),
    pageScope: async () => ({ pointer: "project", bridgeSessionId: "project" }),
    pages,
  });
  expect((await catalog.read()).capabilities.some(({ key }) => key === global.key)).toBe(true);
  const search = () => catalog.search(scope, "actions");
  await search();
  await started.promise;
  const pending = await search();
  expect(pending.sources.pages).toEqual({
    state: "unknown",
    reason: "Reading Pages for this project.",
  });
  expect(pending.capabilities.some(({ key }) => key === global.key)).toBe(false);
  expect(pending.capabilities.some(({ key }) => key === "op:host.shell.open")).toBe(true);
  const reason = "The project and personal homes both claim shared.";
  settled.resolve({ rows: [], status: { state: "unknown", reason } });
  await vi.waitFor(async () =>
    expect((await search()).sources.pages).toEqual({ state: "unknown", reason }),
  );
  expect((await search()).capabilities.some(({ key }) => key === global.key)).toBe(false);
  expect(pages).toHaveBeenCalledTimes(1);
});

test("held polls publish only when Page or ribbon answers change", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async () => Response.json({ operations: [], result: { recents: [] } }));
  const scope = { bridgeSessionId: "session", documentKey: fixtureDocumentKey("project") };
  let pageReason: string | undefined;
  let ribbonReason: string | undefined;
  const pages = vi.fn(async () => ({
    rows: [],
    status: pageReason
      ? { state: "unknown" as const, reason: pageReason }
      : { state: "ready" as const },
  }));
  const revitCommands = vi.fn(async () => ({
    rows: [],
    status: ribbonReason
      ? { state: "unknown" as const, reason: ribbonReason }
      : { state: "ready" as const },
  }));
  const catalog = createCapabilityCatalogSource({
    hostBaseUrl: "http://fixture",
    registrations: [],
    heldMachine: () => {
      throw Error("No held census in this fixture");
    },
    machine: async () => machineFixture(),
    pageScope: async () => ({ ...scope, pointer: "project" }),
    pages,
    revitCommands,
  });
  await catalog.read(scope);
  const notify = vi.fn();
  const stop = catalog.observe(notify, scope);
  try {
    const poll = () => vi.advanceTimersByTimeAsync(5_000);
    await poll();
    expect(pages).toHaveBeenCalledTimes(2);
    expect(revitCommands).toHaveBeenCalledTimes(2);
    expect(notify).not.toHaveBeenCalled();

    pageReason = "Project home unavailable";
    ribbonReason = "Ribbon unavailable";
    await poll();
    expect(notify).toHaveBeenCalledTimes(2);
    expect((await catalog.read(scope)).sources).toMatchObject({
      pages: { state: "unknown", reason: pageReason },
      "Revit commands": { state: "unknown", reason: ribbonReason },
    });
    await poll();
    expect(notify).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    vi.useRealTimers();
  }
});
