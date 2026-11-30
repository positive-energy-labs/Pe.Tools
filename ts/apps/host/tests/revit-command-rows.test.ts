import { capabilitySchema, documentActTargetSchema } from "@pe/agent-contracts";
import type { HostOps } from "@pe/host-contracts/generated";
import { expect, test, vi } from "vite-plus/test";
import {
  createRevitCommandCache,
  getRevitCommandIconPng,
  loadRevitCommandRows,
} from "../src/revit-command-rows.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPacAAAAASUVORK5CYII=",
  "base64",
);
const target = (session: string, openId = "open-1") => ({
  session,
  ...documentActTargetSchema.parse({
    key: "fixture-document",
    fence: { incarnationId: session, openId, keyEpoch: 0 },
  }),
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

test("shares one read per live target, expires it, and refreshes after reopening", async () => {
  vi.useFakeTimers();
  try {
    const cache = createRevitCommandCache();
    const read = vi.fn(async () => list(wall));
    const first = loadRevitCommandRows(cache, target("a"), read);
    expect(loadRevitCommandRows(cache, target("a"), read)).toBe(first);
    expect((await first).status).toEqual({ state: "ready" });
    expect(read).toHaveBeenCalledExactlyOnceWith("revit.read.commands.list", {}, target("a"));
    await loadRevitCommandRows(cache, target("a", "open-2"), read);
    vi.advanceTimersByTime(5_001);
    await loadRevitCommandRows(cache, target("a", "open-2"), read);
    cache.invalidate("a");
    await loadRevitCommandRows(cache, target("a", "open-2"), read);
    expect(read).toHaveBeenCalledTimes(4);
  } finally {
    vi.useRealTimers();
  }
});

test("eight other attachments cannot evict a cold ribbon read", async () => {
  const cache = createRevitCommandCache();
  const gate = Promise.withResolvers<ListData>();
  const read = vi.fn(() => gate.promise);
  const held = target("held");
  const first = loadRevitCommandRows(cache, held, read);
  await Promise.resolve();
  expect(read).toHaveBeenCalledTimes(1);
  const others = Array.from({ length: 8 }, (_, index) =>
    loadRevitCommandRows(cache, target(String(index)), read),
  );
  await Promise.resolve();
  expect(read).toHaveBeenCalledTimes(9);
  const repeated = loadRevitCommandRows(cache, held, read);
  gate.resolve(list(wall));
  const [result] = await Promise.all([first, repeated, ...others]);
  expect(result.status).toEqual({ state: "ready" });
  expect(repeated).toBe(first);
  expect(read).toHaveBeenCalledTimes(9);
});

test("projects a searchable ribbon row and serves only the matching bounded icon", async () => {
  const cache = createRevitCommandCache();
  const read = async () =>
    list(wall, { ...wall, id: "ID_DISABLED", canPost: false, iconPngBase64: "bad" }, wall);
  const first = await loadRevitCommandRows(cache, target("a"), read);
  const other = await loadRevitCommandRows(cache, target("b"), read);
  expect(first.rows).toHaveLength(2);
  const row = capabilitySchema.parse(first.rows[0]);
  expect(row).toMatchObject({
    key: "revit:ID_WALL",
    title: "Wall",
    description: "Architecture > Build",
    finds: ["Architecture > Build", "WA"],
    availability: { state: "available" },
  });
  expect(first.rows[1]?.icon).toEqual({ glyph: "Command" });
  expect(row.icon).not.toEqual(other.rows[0]?.icon);
  const hash =
    "image" in row.icon
      ? row.icon.image.match(/^\/pe\/revit-command-icons\/([0-9a-f]{64})\.png$/)?.[1]
      : undefined;
  expect(hash).toBeDefined();
  expect(getRevitCommandIconPng(cache, hash!)).toEqual(png);
  cache.invalidate("a");
  expect(getRevitCommandIconPng(cache, hash!)).toBeNull();
});

test("an invalidated read or disconnected source cannot publish rows or poison another session", async () => {
  const cache = createRevitCommandCache();
  const read = vi.fn(async () => list(wall));
  const stale = loadRevitCommandRows(cache, target("a"), read);
  await Promise.resolve();
  expect(read).toHaveBeenCalledTimes(1);
  cache.invalidate("a");
  expect(await stale).toMatchObject({ kind: "unavailable", rows: [] });
  const disconnected = vi.fn(async () => {
    throw new Error("Revit disconnected");
  });
  expect(await loadRevitCommandRows(cache, target("a"), disconnected)).toEqual({
    kind: "unavailable",
    status: { state: "unknown", reason: "Revit disconnected" },
    rows: [],
  });
  expect(await loadRevitCommandRows(cache, target("b"), read)).toMatchObject({ kind: "ready" });
});

test("a same-opening refresh supersedes an unfinished command read", async () => {
  const cache = createRevitCommandCache();
  const opening = target("a");
  const old = Promise.withResolvers<ListData>();
  const first = loadRevitCommandRows(cache, opening, () => old.promise);
  await Promise.resolve();
  const refresh = loadRevitCommandRows(cache, opening, async () => list(wall), true);
  expect(refresh).not.toBe(first);
  expect((await refresh).rows[0]?.availability).toEqual({ state: "available" });
  old.resolve(list({ ...wall, canPost: false }));
  expect(await first).toMatchObject({ kind: "unavailable", rows: [] });
  expect(loadRevitCommandRows(cache, opening, () => old.promise)).toBe(refresh);
});

test("an expired list for the same opening answers at once while one refresh runs (P057)", async () => {
  vi.useFakeTimers();
  try {
    const cache = createRevitCommandCache();
    const next = Promise.withResolvers<ListData>();
    const read = vi
      .fn<() => Promise<ListData>>()
      .mockResolvedValueOnce(list(wall))
      .mockReturnValueOnce(next.promise);
    const first = await loadRevitCommandRows(cache, target("a"), read);
    vi.advanceTimersByTime(5_001);
    expect(await loadRevitCommandRows(cache, target("a"), read)).toBe(first);
    expect(await loadRevitCommandRows(cache, target("a"), read)).toBe(first);
    expect(read).toHaveBeenCalledTimes(2);
    next.resolve(list({ ...wall, canPost: false }));
    await cache.flights.get("a")!.catalog;
    const refreshed = await loadRevitCommandRows(cache, target("a"), read);
    expect(refreshed.rows[0]?.availability).not.toEqual({ state: "available" });
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

test("a failed warm command refresh notifies the observer and serves unknown until the next retry lands", async () => {
  vi.useFakeTimers();
  try {
    const changed = vi.fn();
    const cache = createRevitCommandCache(changed);
    const gate = Promise.withResolvers<ListData>();
    const read = vi
      .fn<() => Promise<ListData>>()
      .mockResolvedValueOnce(list(wall))
      .mockReturnValueOnce(gate.promise)
      .mockResolvedValueOnce(list({ ...wall, title: "Updated wall" }));
    const opening = target("a");
    const first = await loadRevitCommandRows(cache, opening, read);
    expect(changed).toHaveBeenCalledExactlyOnceWith("a");
    changed.mockClear();
    vi.advanceTimersByTime(5001);
    expect(await loadRevitCommandRows(cache, opening, read)).toBe(first);
    gate.reject(Error("Command source unreachable"));
    await cache.flights.get("a")!.catalog;
    expect(changed).toHaveBeenCalledExactlyOnceWith("a");
    expect(await loadRevitCommandRows(cache, opening, read)).toMatchObject({
      status: { state: "unknown", reason: "Command source unreachable" },
      rows: [],
    });
    expect(read).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(5001);
    await loadRevitCommandRows(cache, opening, read);
    await cache.flights.get("a")!.catalog;
    expect(changed).toHaveBeenCalledTimes(2);
    expect((await loadRevitCommandRows(cache, opening, read)).rows[0]?.title).toBe("Updated wall");
  } finally {
    vi.useRealTimers();
  }
});

test("a cold ribbon search reports pending, shares its read and signals the first landed answer", async () => {
  const gate = Promise.withResolvers<ListData>();
  const changed = vi.fn();
  const cache = createRevitCommandCache(changed);
  const read = vi.fn(() => gate.promise);
  const opening = target("a");
  const pending = loadRevitCommandRows(cache, opening, read, false, false);
  expect(loadRevitCommandRows(cache, opening, read, false, false)).toBe(pending);
  expect(await pending).toMatchObject({
    rows: [],
    status: { state: "unknown", reason: "Reading Revit commands." },
  });
  expect(read).toHaveBeenCalledTimes(1);
  expect(changed).not.toHaveBeenCalled();
  gate.resolve(list(wall));
  const live = await loadRevitCommandRows(cache, opening, read, false, true);
  expect(live.rows[0]?.title).toBe("Wall");
  expect(changed).toHaveBeenCalledExactlyOnceWith("a");
});
