import { ObservationFiles } from "@pe/host-internal/observation-files";
import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { updateFixture } from "./storage.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
/** ADR 0065. Rejected bytes stay on disk, and replay fences stay closed. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import { hostInputs } from "../src/host-program.ts";
import { hostOwnership } from "../src/host-ownership.ts";
import { createDevices, devicesKind } from "../src/remote-device.ts";
import { stateTree } from "@pe/host-contracts/service-identity";
import { fileRouteDocumentStore } from "../src/route-document-store.ts";
import { shareIntentFile, shareKind } from "../src/share.ts";
import { admitBuild } from "../src/receipt-export.ts";
import { createUpdateReader } from "../src/update-reader.ts";
import { settle, journalAt } from "./effect-test.ts";

const CORRUPT = "{ this is not JSON";
/** JSON that no stored kind here accepts: every one is an object or a list of objects. */
const WRONG_SHAPE = JSON.stringify(["wrong shape"]);
const HEX = "a".repeat(64);

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pe-store-policies-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const seed = (path: string, bytes: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return path;
};
const holds = (path: string, bytes: string) =>
  existsSync(path) && readFileSync(path, "utf8") === bytes;
/** A discard-class kind: `read` meets the seeded file the way the host does, and must not throw. */
type Kind = { name: string; place: string; file: () => string; read: (path: string) => unknown };
const kinds: Kind[] = [
  {
    name: "share intent",
    place: "Sharing",
    file: () => shareKind.in(stateTree(root)).path,
    read: () => shareIntentFile(stateTree(root)).load(),
  },
  {
    name: "update admission",
    place: "Update status",
    file: () => join(root, "update.json"),
    read: (path) => updates(path).refresh(false),
  },
  {
    name: "a retained schedule reading",
    place: "Captures",
    file: () => join(root, "captures", "schedules", `${HEX}.json`),
    read: () => captures().scheduleHistory("any-workspace"),
  },
];
const updates = (path: string) =>
  createUpdateReader({
    file: updateFixture(path),
    run: async () => {
      throw Error("no SDK in this test");
    },
    installed: true,
    pid: 1,
  });
const captures = () =>
  new ObservationFiles(
    stateFixture(join(root, "captures")),
    join(root, "aps.json"),
    () => "2026-11-11T00:00:00Z",
  );

describe("corrupt saved files read as empty", () => {
  test.each(kinds)("$name", async ({ place, file, read }) => {
    const path = seed(file(), CORRUPT);
    await read(path);
    expect(holds(path, CORRUPT), "the corrupt bytes stay in place").toBe(true);
    // A second read, and a second start over the same store, post nothing new.
    await read(path);
    await read(path);
    // The same holds for a file that is JSON of the wrong shape: a second, different loss.
    if (place === "Captures") return; // `unknown` accepts any JSON; a stale reading is refused typed.
    seed(path, WRONG_SHAPE);
    await read(path);
    expect(holds(path, WRONG_SHAPE)).toBe(true);
  });

  test("Work listing and its addressed read both skip malformed records", async () => {
    const dir = join(root, "Work");
    const store = fileRouteDocumentStore(stateFixture(dir));
    const filename = (route: string, key: string) =>
      createHash("sha256")
        .update(route + ":" + key)
        .digest("hex") + ".json";
    const addressed = seed(join(dir, filename("duct-systems", "doc-a")), CORRUPT);
    const listed = seed(join(dir, filename("fans", "doc-b")), WRONG_SHAPE);
    expect(await store.getState({ route: "duct-systems", targetKey: "doc-a" })).toBeNull();
    expect(await store.listState!()).toMatchObject({ records: [], unreadable: 0 });
    expect(readFileSync(addressed, "utf8")).toBe(CORRUPT);
    expect(readFileSync(listed, "utf8")).toBe(WRONG_SHAPE);
  });

  test.each([
    ["a header that is not JSON", `${CORRUPT}\n`],
    ["a corrupt line", `{"version":8}\n${CORRUPT}\n{"mapping":["k","${crypto.randomUUID()}"]}\n`],
    ["a line of the wrong shape", `{"version":8}\n${WRONG_SHAPE}\n\n`],
    ["another epoch, which used to be a silent console.warn", `{"version":7}\n{"old":"row"}\n`],
  ])("the action journal with %s retains its replay cutoff and still works", async (_, bytes) => {
    const path = seed(join(root, "journal", "journal.jsonl"), bytes);
    const journal = journalAt(path, Date.now);
    expect(await journal.list()).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(bytes);
    const join_ = await journal.actionJoin("first-action");
    const saved = readFileSync(path, "utf8");
    expect(JSON.parse(saved.split("\n")[0]!)).toMatchObject({ version: 8 });
    if (!bytes.includes('"mapping"'))
      expect(JSON.parse(saved.split("\n")[0]!)).toHaveProperty("discarded", expect.any(String));
    expect(await journalAt(path, Date.now).actionJoin("first-action")).toEqual(join_);
    writeFileSync(path, '{"torn', { flag: "a" });
    expect(await journalAt(path, Date.now).list()).toEqual([]);
    const held = readFileSync(path, "utf8");
    expect(held).toBe(saved + '{"torn');
    expect(JSON.parse(held.split("\n")[0]!)).toMatchObject({ version: 8 });
    expect(await journalAt(path, Date.now).actionJoin("first-action")).toEqual(join_);
  });

  test("captures read by id: a corrupt one reads as missing on each read", async () => {
    const store = captures();
    const family = seed(join(root, "captures", "family", `${HEX}.json`), CORRUPT);
    await expect(store.family(HEX)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(store.family(HEX)).rejects.toMatchObject({ code: "ENOENT" });
    expect(readFileSync(family, "utf8")).toBe(CORRUPT);

    const families = seed(join(root, "captures", "families", `${HEX}.json`), WRONG_SHAPE);
    await expect(store.families(HEX)).rejects.toMatchObject({ code: "ENOENT" });
    expect(readFileSync(families, "utf8")).toBe(WRONG_SHAPE);

    const progress = seed(join(root, "captures", "families", "progress", `${HEX}.json`), CORRUPT);
    await expect(store.families(HEX)).rejects.toMatchObject({ code: "ENOENT" });
    expect(readFileSync(progress, "utf8")).toBe(CORRUPT);
  });
});

test("host start throws 0 times over corrupt devices, a torn journal, a torn update admission and a torn recording", async () => {
  const devices = seed(devicesKind.in(stateTree(root), "devices").path, CORRUPT);
  const journal = seed(join(root, "journal", "journal.jsonl"), CORRUPT);
  const TORN_UPDATE = '{"requestId":"torn-update-admission';
  const update = seed(join(root, "state", "host-update.json"), TORN_UPDATE);
  // The recording bundle lives under the host's own state root: open it once, then tear a line.
  const stamp = admitBuild(
    "host",
    { version: "1.0.0", build: "b".repeat(12), commit: "b".repeat(40) },
    randomUUID(),
    randomUUID(),
  )!;
  const record = () => settle(hostInputs(stamp, { kind: "live", capture: "automatic" }));
  expect((await record()).source).toEqual({ kind: "live", capturing: true });
  const recordings = join(hostOwnership.rootPath, "state", "recordings");
  const bundle = readdirSync(recordings, { recursive: true, withFileTypes: true }).find(
    (entry) => entry.isFile() && entry.name === "manifest.json",
  )!.parentPath;
  writeFileSync(join(bundle, "takings.jsonl"), '{"torn', { flag: "a" });

  let thrown = 0;
  // What `host-program.ts`, `app.ts` and `pe-routes.ts` read while the host starts, in their order.
  let inputs: Awaited<ReturnType<typeof record>> | undefined;
  for (const start of [
    async () => void (inputs = await record()),
    () => journalAt(journal, Date.now).list(),
    // `app.ts` builds the update reader and the machine reading refreshes it.
    () => updates(update).refresh(false),
    () => createDevices(devicesKind.in(stateTree(root), "devices")).list(),
  ])
    try {
      await start();
    } catch {
      thrown++;
    }
  expect(thrown).toBe(0);
  // Pairing credentials remain intact. Unavailable pairings cannot authorize use.
  expect(readFileSync(devices, "utf8")).toBe(CORRUPT);
  expect(readFileSync(journal, "utf8")).toBe(CORRUPT);
  expect(readFileSync(update, "utf8")).toBe(TORN_UPDATE);
  // A second reader derives the same closed replay policy.
  await expect(updates(update).refresh(false)).resolves.toBeDefined();
  expect(inputs!.source).toMatchObject({ kind: "live", capturing: true });
  expect(readFileSync(join(bundle, "takings.jsonl"), "utf8")).toBe('{"torn');
  expect((await record()).source).toMatchObject({ capturing: true });
});

test("a journal owner retries a failed load on the same instance", async () => {
  const path = join(root, "journal", "unavailable.json");
  mkdirSync(path, { recursive: true });
  const journal = journalAt(path, Date.now);
  await expect(journal.list()).rejects.toThrow("Saved state is unavailable");
  rmSync(path, { recursive: true, force: true });
  writeFileSync(path, '{"version":8}\n');
  expect(await journal.list()).toEqual([]);
  expect(await journal.actionJoin("after-read-failure")).toMatchObject({
    requestId: expect.any(String),
  });
});
