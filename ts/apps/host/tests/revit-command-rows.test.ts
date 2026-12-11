import { capabilitySchema } from "@pe/host-contracts/agent";
import type { HostOps } from "@pe/host-contracts/generated";
import { createCapabilityCatalogSource } from "@pe/mcps";
import { expect, test, vi } from "vite-plus/test";
import { fixtureDocumentKey } from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { projectRevitCommandRows } from "../src/revit-command-rows.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPacAAAAASUVORK5CYII=",
  "base64",
);
const scope = (bridgeSessionId: string) => ({
  bridgeSessionId,
  documentKey: fixtureDocumentKey("fixture-document"),
});
type ListData = HostOps["revit.read.commands.list"]["response"];
const wall = {
  id: "ID_WALL",
  title: "Wall",
  path: "Architecture > Build",
  shortcut: "WA",
  canPost: true,
  iconPngBase64: png.toString("base64"),
};
const list = (...rows: ListData["rows"]): ListData => ({
  rows,
  page: { totalCount: rows.length, returnedCount: rows.length, isTruncated: false },
});
const owner = (read: (session: string) => Promise<ListData>) =>
  createCapabilityCatalogSource({
    hostBaseUrl: "http://fixture",
    registrations: [],
    machine: () => {
      throw Error("Ribbon search does not read the machine.");
    },
    revitCommands: async ({ bridgeSessionId }) =>
      projectRevitCommandRows(await read(bridgeSessionId!), bridgeSessionId!),
  });
const iconHash = (row: ReturnType<typeof capabilitySchema.parse>) =>
  "image" in row.icon ? row.icon.image.split("/").at(-1)!.split(".")[0]! : "";

test("projects a searchable ribbon row and serves only the matching bounded icon", async () => {
  const catalog = owner(async () =>
    list(wall, { ...wall, id: "ID_DISABLED", canPost: false, iconPngBase64: "bad" }, wall),
  );
  const first = await catalog.search(scope("a"), "revit", true);
  const other = await catalog.search(scope("b"), "revit", true);
  expect(first.capabilities).toHaveLength(2);
  const row = capabilitySchema.parse(first.capabilities[0]);
  expect(row).toMatchObject({
    key: "revit:ID_WALL",
    title: "Wall",
    description: "Architecture > Build",
    finds: ["Architecture > Build", "WA"],
    availability: { state: "available" },
  });
  expect(first.capabilities[1]?.icon).toEqual({ glyph: "Command" });
  expect(row.icon).not.toEqual(other.capabilities[0]?.icon);
  expect(catalog.revitCommandIcon(iconHash(row))).toEqual(png);
});

test("overlapping cold ribbon requests share one flight even after eight other attachments start", async () => {
  const gate = Promise.withResolvers<ListData>();
  const read = vi.fn(() => gate.promise);
  const catalog = owner(read);
  const held = scope("held");
  const first = catalog.search(held, "revit", true);
  await Promise.resolve();
  const others = Array.from({ length: 8 }, (_, index) =>
    catalog.search(scope(String(index)), "revit", true),
  );
  await Promise.resolve();
  expect(read).toHaveBeenCalledTimes(9);
  const repeated = await catalog.search(held, "revit");
  expect(repeated.sources["Revit commands"]).toEqual({
    state: "unknown",
    reason: "Reading Revit commands.",
  });
  gate.resolve(list(wall));
  const [result] = await Promise.all([first, ...others]);
  expect(result.sources["Revit commands"]).toEqual({ state: "ready" });
  expect(read).toHaveBeenCalledTimes(9);
});

test("a subscribed ribbon list and icon survive pressure until the last subscriber releases", async () => {
  const read = vi.fn(async (_session: string) => list(wall));
  const catalog = owner(read);
  const selected = scope("held");
  const changed = vi.fn();
  const releaseFirst = catalog.observe(changed, selected);
  const releaseLast = catalog.observe(changed, selected);
  try {
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
    const ready = await catalog.search(selected, "revit");
    const hash = iconHash(ready.capabilities[0]!);
    expect(catalog.revitCommandIcon(hash)).toEqual(png);
    releaseFirst();
    releaseFirst();
    for (let i = 0; i < 8; i++) await catalog.search(scope(String(i)), "revit", true);
    expect(catalog.revitCommandIcon(hash)).toEqual(png);
    expect(await catalog.search(selected, "revit")).toEqual(ready);
    expect(read.mock.calls.filter(([id]) => id === "held")).toHaveLength(1);
    releaseLast();
    for (let i = 8; i < 16; i++) await catalog.search(scope(String(i)), "revit", true);
    expect(catalog.revitCommandIcon(hash)).toBeNull();
    expect((await catalog.search(selected, "revit")).sources["Revit commands"]?.state).toBe(
      "unknown",
    );
    expect(read.mock.calls.filter(([id]) => id === "held")).toHaveLength(2);
    expect(changed).toHaveBeenCalledTimes(2);
  } finally {
    releaseFirst();
    releaseLast();
  }
});

test("an opening invalidation withdraws the icon and discards an old flight before reading again", async () => {
  const old = Promise.withResolvers<ListData>();
  const next = Promise.withResolvers<ListData>();
  const native = Promise.withResolvers<void>();
  vi.stubGlobal("fetch", async () => {
    await native.promise;
    return Response.json({ operations: [], bridgeSessionId: "a" });
  });
  const read = vi
    .fn<(_: string) => Promise<ListData>>()
    .mockResolvedValueOnce(list(wall))
    .mockReturnValueOnce(old.promise)
    .mockReturnValueOnce(next.promise);
  const catalog = owner(read);
  const selected = scope("a");
  const changed = vi.fn();
  const release = catalog.observe(changed, selected);
  try {
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    const hash = iconHash((await catalog.search(selected, "revit")).capabilities[0]!);
    const first = catalog.search(selected, "revit", true);
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(2);
    const replacement = catalog.changed({ kind: "documents", sessionId: "a" });
    expect(changed).toHaveBeenCalledTimes(2);
    expect(catalog.revitCommandIcon(hash)).toBeNull();
    expect((await catalog.search(selected, "revit")).capabilities).toEqual([]);
    old.resolve(list({ ...wall, title: "Old opening" }));
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    expect(changed).toHaveBeenCalledTimes(2);
    next.resolve(list({ ...wall, title: "New opening" }));
    native.resolve();
    await replacement;
    expect((await first).capabilities[0]?.title).toBe("New opening");
    expect(changed).toHaveBeenCalledTimes(4);
  } finally {
    old.resolve(list());
    next.resolve(list());
    native.resolve();
    release();
    vi.unstubAllGlobals();
  }
});

test("a warm ribbon refresh serves its sample, reports failure and recovers through the held cadence", async () => {
  vi.useFakeTimers();
  const gate = Promise.withResolvers<ListData>();
  const read = vi
    .fn<(_: string) => Promise<ListData>>()
    .mockResolvedValueOnce(list(wall))
    .mockReturnValueOnce(gate.promise)
    .mockResolvedValueOnce(list({ ...wall, title: "Updated wall" }));
  const catalog = owner(read);
  const selected = scope("a");
  const changed = vi.fn();
  const release = catalog.observe(changed, selected);
  try {
    const warm = () => catalog.search(selected, "revit");
    await vi.advanceTimersByTimeAsync(0);
    expect((await warm()).capabilities[0]?.title).toBe("Wall");
    expect(changed).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15_001);
    expect((await warm()).capabilities[0]?.title).toBe("Wall");
    expect(read).toHaveBeenCalledTimes(2);
    gate.reject(Error("Command source unreachable"));
    await vi.advanceTimersByTimeAsync(0);
    expect(await warm()).toMatchObject({
      capabilities: [],
      sources: { "Revit commands": { state: "unknown", reason: "Command source unreachable" } },
    });
    expect(changed).toHaveBeenCalledTimes(2);
    // The interval may tick before the failed sample is fifteen seconds old.
    await vi.advanceTimersByTimeAsync(20_000);
    expect((await warm()).capabilities[0]?.title).toBe("Updated wall");
    expect(read).toHaveBeenCalledTimes(3);
    expect(changed).toHaveBeenCalledTimes(3);
  } finally {
    gate.resolve(list());
    release();
    vi.useRealTimers();
  }
});

// Review 4787434b: one failed read must not grey working buttons for the whole 15 s cadence.
test("a failed command-list read retries at the usual cadence, not the slow one", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async () => Response.json({ operations: [], bridgeSessionId: "a" }));
  const read = vi
    .fn<(_: string) => Promise<ListData>>()
    .mockRejectedValueOnce(Error("Revit is busy"))
    .mockResolvedValue(list(wall));
  const catalog = owner(read);
  const selected = scope("a");
  const release = catalog.observe(vi.fn(), selected);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect((await catalog.search(selected, "revit")).capabilities).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5_000);
    await catalog.search(selected, "revit");
    expect(read).toHaveBeenCalledTimes(2);
    expect((await catalog.search(selected, "revit")).capabilities[0]).toMatchObject({
      availability: { state: "available" },
    });
  } finally {
    release();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

// Review 706593a1 #4: a read that lands after an edit made while it was out did not see that edit.
test("an edit made while the command list is being read gets its own read", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async () => Response.json({ operations: [], bridgeSessionId: "a" }));
  const slow = Promise.withResolvers<ListData>();
  const read = vi
    .fn<(_: string) => Promise<ListData>>()
    .mockResolvedValueOnce(list(wall))
    .mockReturnValueOnce(slow.promise)
    .mockResolvedValue(list({ ...wall, canPost: false }));
  const catalog = owner(read);
  const selected = scope("a");
  const release = catalog.observe(vi.fn(), selected);
  try {
    await vi.advanceTimersByTimeAsync(0);
    await catalog.search(selected, "revit");
    void catalog.changed({ kind: "edits", sessionId: "a" });
    await vi.advanceTimersByTimeAsync(1_500);
    await catalog.search(selected, "revit");
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(100);
    void catalog.changed({ kind: "edits", sessionId: "a" }); // while the second read is out
    slow.resolve(list(wall));
    await vi.advanceTimersByTimeAsync(1_500);
    await catalog.search(selected, "revit");
    expect(read).toHaveBeenCalledTimes(3);
    expect((await catalog.search(selected, "revit")).capabilities[0]?.availability?.state).not.toBe(
      "available",
    );
  } finally {
    release();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

test("model edits keep the ribbon rows on screen and cost one read at the next poll", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async () => Response.json({ operations: [], bridgeSessionId: "a" }));
  const read = vi
    .fn<(_: string) => Promise<ListData>>()
    .mockResolvedValueOnce(list(wall))
    .mockResolvedValue(list({ ...wall, canPost: false }));
  const catalog = owner(read);
  const selected = scope("a");
  const release = catalog.observe(vi.fn(), selected);
  try {
    await vi.advanceTimersByTimeAsync(0);
    const hash = iconHash((await catalog.search(selected, "revit")).capabilities[0]!);
    // Each edit is followed by the Page's own search, as a catalog change prompts it to.
    for (let i = 0; i < 10; i++) {
      void catalog.changed({ kind: "edits", sessionId: "a" });
      await catalog.search(selected, "revit");
      await vi.advanceTimersByTimeAsync(100);
    }
    // No read on Revit's UI thread per edit, and the row and its icon stay while the list is due.
    expect(read).toHaveBeenCalledTimes(1);
    expect((await catalog.search(selected, "revit")).capabilities[0]).toMatchObject({
      availability: { state: "available" },
    });
    expect(catalog.revitCommandIcon(hash)).toEqual(png);
    await vi.advanceTimersByTimeAsync(1_500);
    await catalog.search(selected, "revit");
    expect(read).toHaveBeenCalledTimes(2);
    expect((await catalog.search(selected, "revit")).capabilities[0]?.availability?.state).not.toBe(
      "available",
    );
  } finally {
    release();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
