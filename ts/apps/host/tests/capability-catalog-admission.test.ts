import type { Capability } from "@pe/agent-contracts";
import { HOST_RPC_DOCUMENT_KEY_HEADER } from "@pe/host-contracts/operation-types";
import { createCapabilityCatalogSource } from "@pe/mcps";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { fixtureDocumentKey } from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { machineFixture } from "../../../packages/agent-contracts/tests/machine-fixture.ts";
import { projectRevitCommandRows } from "../src/revit-command-rows.ts";

const scope = (id: string) => ({ bridgeSessionId: id, documentKey: fixtureDocumentKey(id) });
const sdkScope = (id: string) => ({
  session: { id: "sdk-A" },
  documentKey: fixtureDocumentKey(id),
});
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const ready = { state: "ready" as const };
const unknown = (reason: string) => ({ state: "unknown" as const, reason });
const page: Capability = {
  key: "page:@shared/pages/report",
  kind: "page",
  title: "Shared Report",
  description: "",
  needs: "nothing",
  effect: "query",
  mutates: false,
  principal: ["page"],
  input: {},
  source: "pod.json",
  icon: { glyph: "file" },
  rank: 1,
};
const ribbon = (session: string, title = "Wall") =>
  projectRevitCommandRows(
    {
      rows: [
        {
          id: "ID_WALL",
          title,
          canPost: true,
          iconPngBase64:
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPacAAAAASUVORK5CYII=",
        },
      ],
      page: { totalCount: 1, returnedCount: 1, isTruncated: false },
    },
    session,
  );
const icon = (session: string) => [...ribbon(session).icons.keys()][0]!;
const owner = (options: Partial<Parameters<typeof createCapabilityCatalogSource>[0]> = {}) =>
  createCapabilityCatalogSource({
    hostBaseUrl: "http://fixture",
    registrations: [],
    machine: async () => machineFixture(),
    ...options,
  });
const operation = { key: "revit.context.summary" };
beforeEach(() => {
  vi.stubGlobal("fetch", async (url: string) =>
    Response.json(
      url.endsWith("/ops")
        ? { operations: [operation], bridgeSessionId: "A" }
        : { result: { recents: [] } },
    ),
  );
});
afterEach(() => vi.unstubAllGlobals());

test("withdrawal updates every entry before callbacks and can release a pin without duplicating an ops read", async () => {
  const gate = Promise.withResolvers<void>();
  const idle = sdkScope("idle-0");
  const held = scope("A");
  const other = sdkScope("was-held");
  let gated = false;
  let inFlight = 0;
  let concurrent = 0;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (!url.endsWith("/ops")) return Response.json({ result: { recents: [] } });
    const target = new Headers(init?.headers).get(HOST_RPC_DOCUMENT_KEY_HEADER);
    if (gated && target === encodeURIComponent(idle.documentKey)) {
      concurrent = Math.max(++inFlight, concurrent);
      await gate.promise;
      inFlight--;
    }
    return Response.json({ operations: [operation], bridgeSessionId: "A" });
  });
  const catalog = owner({
    revitCommands: async ({ documentKey }) =>
      documentKey === other.documentKey
        ? { ...ribbon("other icon seed"), bridgeSessionId: "A" }
        : ribbon("A"),
  });
  // The same attachment supplies both held samples. Give them distinct icons to inspect the
  // second sample synchronously in the first sample's withdrawal listener.
  const anotherIcon = icon("other icon seed");
  await catalog.read(held);
  const unpinOther = catalog.observe(() => {}, other);
  let withdraws = 0;
  let otherIconDuringWithdrawal: Buffer | null | undefined;
  const unpin = catalog.observe(() => {
    if (++withdraws !== 1) return;
    otherIconDuringWithdrawal = catalog.revitCommandIcon(anotherIcon);
    unpinOther();
  }, held);
  try {
    for (let i = 0; i < 8; i++) await catalog.read(sdkScope(`idle-${i}`));
    await catalog.read(other);
    gated = true;
    const invalidating = catalog.invalidate(undefined, "A");
    const duringPass = withdraws;
    const next = catalog.read(idle);
    await turn();
    expect.soft(concurrent).toBe(1);
    expect.soft(duringPass).toBe(1);
    expect.soft(otherIconDuringWithdrawal).toBeNull();
    gate.resolve();
    await Promise.all([invalidating, next]);
  } finally {
    gate.resolve();
    unpin();
    unpinOther();
  }
});

test("a warm Page stays visible and unknown while its own admission is checked", async () => {
  const gate = Promise.withResolvers<{ rows: Capability[]; status: ReturnType<typeof unknown> }>();
  const globalGate = Promise.withResolvers<void>();
  let checking = false;
  const a = scope("A");
  const b = scope("B");
  const catalog = owner({
    content: async () => {
      if (checking) await globalGate.promise;
      return { packages: [], skills: [], pages: [page], diagnostics: [] };
    },
    pageScope: async (current) => current.bridgeSessionId,
    pages: async (_, pointer) =>
      checking && pointer === "A" ? gate.promise : { rows: [page], status: ready },
  });
  await catalog.read(a);
  await catalog.read(b);
  await catalog.read();
  const changes = vi.fn();
  const release = catalog.observe(changes, a);
  try {
    checking = true;
    const refreshing = catalog.invalidate("content");
    await turn();
    const pending = await catalog.search(a, "actions");
    const global = await catalog.search({}, "actions");
    const status = unknown("Checking this Page again.");
    expect.soft(pending.sources.pages).toEqual(status);
    expect
      .soft(pending.capabilities.find(({ key }) => key === page.key)?.availability)
      .toEqual(status);
    expect.soft(global.sources.pages).toEqual(status);
    expect
      .soft(global.capabilities.find(({ key }) => key === page.key)?.availability)
      .toEqual(status);
    expect((await catalog.search(b, "actions")).sources.pages).toEqual(ready);
    expect(pending.capabilities.some(({ key }) => key === `op:${operation.key}`)).toBe(true);
    const refusal = unknown("Duplicate Pod rejected");
    gate.resolve({ rows: [], status: refusal });
    globalGate.resolve();
    await refreshing;
    const settled = await catalog.search(a, "actions");
    expect(settled.sources.pages).toEqual(refusal);
    expect(settled.capabilities.some(({ key }) => key === page.key)).toBe(false);
    expect(
      (await catalog.search({}, "actions")).capabilities.find(({ key }) => key === page.key)
        ?.availability,
    ).toBeUndefined();
  } finally {
    gate.resolve({ rows: [], status: unknown("Test finished") });
    globalGate.resolve();
    release();
  }
});

test("unrelated events keep a resolved SDK ribbon sample and supersede an unresolved flight", async () => {
  const first = Promise.withResolvers<void>();
  const replacement = Promise.withResolvers<void>();
  const a = sdkScope("A");
  const unsettled = sdkScope("unsettled");
  let flights = 0;
  const read = vi.fn(async ({ documentKey }: { documentKey?: string }) => {
    if (documentKey === a.documentKey) return ribbon("A");
    if (++flights === 1) {
      await first.promise;
      return ribbon("B", "Outdated opening");
    }
    await replacement.promise;
    return ribbon("A", "Current opening");
  });
  const catalog = owner({ revitCommands: read });
  try {
    const cached = await catalog.search(a, "revit", true);
    const pending = catalog.search(unsettled, "revit", true);
    await turn();
    const refreshing = catalog.invalidate("revit", "B");
    expect.soft(await catalog.search(a, "revit")).toEqual(cached);
    first.resolve();
    await turn();
    expect(read.mock.calls.filter(([s]) => s.documentKey === a.documentKey)).toHaveLength(1);
    expect(flights).toBe(2);
    expect((await catalog.search(unsettled, "revit")).capabilities).toEqual([]);
    replacement.resolve();
    await refreshing;
    expect((await pending).capabilities[0]?.title).toBe("Current opening");
    await catalog.invalidate("revit", "A");
    expect(read.mock.calls.filter(([s]) => s.documentKey === a.documentKey)).toHaveLength(2);
  } finally {
    first.resolve();
    replacement.resolve();
  }
});

test("overlapping explicit ribbon refreshes join one source read and one publication", async () => {
  const gate = Promise.withResolvers<void>();
  const a = scope("A");
  const read = vi.fn(async () => {
    await gate.promise;
    return ribbon("A");
  });
  const catalog = owner({ revitCommands: read });
  const first = catalog.search(a, "revit", true);
  const notices = vi.fn();
  const unpin = catalog.observe(notices, a);
  try {
    await turn();
    const second = catalog.search(a, "revit", true);
    gate.resolve();
    const [one, two] = await Promise.all([first, second]);
    expect(one).toEqual(two);
    expect(one.sources["Revit commands"]).toEqual(ready);
    expect(read).toHaveBeenCalledTimes(1);
    expect(notices).toHaveBeenCalledTimes(1);
  } finally {
    gate.resolve();
    unpin();
  }
});

test("attachment arrival immediately recovers an unresolved SDK scope and preserves other valid samples", async () => {
  const a = sdkScope("A");
  const b = scope("B");
  const matching = scope("A");
  const gate = Promise.withResolvers<void>();
  let connected = true;
  let arriving = false;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (!url.endsWith("/ops")) return Response.json({ result: { recents: [] } });
    const target = new Headers(init?.headers).get(HOST_RPC_DOCUMENT_KEY_HEADER);
    const session = target === encodeURIComponent(b.documentKey) ? "B" : "A";
    if (session === "A" && !connected)
      return Response.json({ bridgeCatalogError: "No session matched" });
    if (session === "A" && arriving) await gate.promise;
    return Response.json({ operations: [operation], bridgeSessionId: session });
  });
  const read = vi.fn(async ({ bridgeSessionId }: { bridgeSessionId?: string }) => {
    if (bridgeSessionId === "B") return ribbon("B");
    if (!connected) throw Error("No active Revit document is available.");
    if (arriving) await gate.promise;
    return ribbon("A");
  });
  const catalog = owner({ revitCommands: read });
  await catalog.read(a);
  await catalog.read(b);
  connected = false;
  await Promise.all([catalog.invalidate("revit", "A"), catalog.invalidate("native", "A")]);
  expect((await catalog.search(a, "revit")).capabilities).toEqual([]);
  connected = true;
  await catalog.read(matching);
  arriving = true;
  try {
    const refreshed = catalog.attachmentArrived("A");
    expect.soft((await catalog.search(matching, "revit")).capabilities[0]?.title).toBe("Wall");
    expect.soft((await catalog.search(b, "revit")).capabilities[0]?.title).toBe("Wall");
    gate.resolve();
    await refreshed;
    const reconnected = await catalog.search(a, "actions");
    expect.soft(reconnected.sources["Revit commands"]).toEqual(ready);
    expect.soft(reconnected.sources.catalog).toEqual(ready);
    expect.soft(reconnected.capabilities.some(({ key }) => key === "revit:ID_WALL")).toBe(true);
    expect(read.mock.calls.filter(([current]) => current.bridgeSessionId === "B")).toHaveLength(1);
  } finally {
    gate.resolve();
  }
});
