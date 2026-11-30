import { capabilitySchema, documentActTargetSchema } from "@pe/agent-contracts";
import type { HostOps } from "@pe/host-contracts/generated";
import { BridgeError } from "@pe/host-internal/bridge";
import { expect, test, vi } from "vite-plus/test";
import {
  createRevitCommandCache,
  getRevitCommandIconPng,
  loadRevitCommandRows,
  postRevitCommand,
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
    expect((await first).status).toBe("ready");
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
    status: "Revit disconnected",
    rows: [],
  });
  expect(await loadRevitCommandRows(cache, target("b"), read)).toMatchObject({ kind: "ready" });
});

const successfulPost = () =>
  vi.fn<Parameters<typeof postRevitCommand>[2]>(async (_op, input) => ({
    commandId: input.commandId,
  }));

test("a cold post dispatches only the native command execution", async () => {
  const post = successfulPost();
  expect(await postRevitCommand(target("a"), "revit:ID_WALL", post)).toEqual({
    kind: "posted",
    commandId: "ID_WALL",
  });
  expect(post).toHaveBeenCalledExactlyOnceWith(
    "revit.apply.command.execute",
    { commandId: "ID_WALL" },
    target("a"),
  );
});

test("unavailable search rows do not veto a post to the same open document", async () => {
  const cache = createRevitCommandCache();
  const read = vi.fn(async () => list({ ...wall, canPost: false }));
  const selected = target("a");
  const search = await loadRevitCommandRows(cache, selected, read);
  expect(search.rows[0]?.availability?.state).toBe("unavailable");

  const post = successfulPost();
  expect(await postRevitCommand(selected, "revit:ID_WALL", post)).toEqual({
    kind: "posted",
    commandId: "ID_WALL",
  });
  expect(post).toHaveBeenCalledExactlyOnceWith(
    "revit.apply.command.execute",
    { commandId: "ID_WALL" },
    selected,
  );
  expect(read).toHaveBeenCalledTimes(1);
});

test.each([
  "The ribbon command is unavailable in the active Revit window.",
  "Only supported built-in ribbon commands can be posted.",
  "This command is held for the person to run in Revit.",
])("returns the live ribbon refusal: %s", async (reason) => {
  const post = successfulPost().mockRejectedValueOnce(
    new BridgeError(reason, 409, {
      dispatched: true,
      issues: [
        {
          instancePath: "$.commandId",
          code: "RibbonCommandUnavailable",
          message: reason,
          schemaPath: null,
          severity: "error",
          suggestion: null,
        },
      ],
    }),
  );
  expect(await postRevitCommand(target("a"), "revit:ID_WALL", post)).toEqual({
    kind: "refused",
    refused: true,
    code: "revit.command.unavailable",
    reason,
  });
});

test("returns a refusal when the selected Revit session is no longer attached", async () => {
  const reason = "document-closed: the named session is no longer attached";
  const post = successfulPost().mockRejectedValueOnce(
    new BridgeError(reason, 409, { notDispatched: true }),
  );
  expect(await postRevitCommand(target("a"), "revit:ID_WALL", post)).toEqual({
    kind: "refused",
    refused: true,
    code: "revit.command.refused",
    reason,
  });
});

test("invalid command keys are refused before dispatch", async () => {
  const post = successfulPost();
  expect(await postRevitCommand(target("a"), "host:open", post)).toEqual({
    kind: "refused",
    refused: true,
    code: "revit.command.invalid",
    reason: "Expected an exact Revit command key.",
  });
  expect(post).not.toHaveBeenCalled();
});

test("unexpected bridge failures and mismatched receipts reject the post", async () => {
  const lost = new BridgeError("Reply lost", 409);
  const post = successfulPost()
    .mockRejectedValueOnce(lost)
    .mockResolvedValueOnce({ commandId: "ID_DOOR" });
  await expect(postRevitCommand(target("a"), "revit:ID_WALL", post)).rejects.toBe(lost);
  await expect(postRevitCommand(target("a"), "revit:ID_WALL", post)).rejects.toThrow(
    "Revit acknowledged a different ribbon command.",
  );
});
