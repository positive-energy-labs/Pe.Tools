import { CacheReadings } from "@pe/host-internal/sqlite";
import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { updateFixture } from "./storage.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
/** ADR 0065. Rejected bytes stay on disk, and replay fences stay closed. */
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import { hostInputs } from "../src/host-program.ts";
import { hostOwnership } from "../src/host-ownership.ts";
import { admitBuild } from "../src/receipt-export.ts";
import { createUpdateReader } from "../src/update-reader.ts";
import { settle, journalAt } from "./effect-test.ts";

const CORRUPT = "{ this is not JSON";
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
  new CacheReadings(
    stateFixture(join(root, "captures")),
    join(root, "aps.json"),
    () => "2026-11-11T00:00:00Z",
  );

describe("corrupt saved files read as empty", () => {
  test("a pe.db that is not a database stays as it is, refuses the journal, and starts nothing", async () => {
    const path = seed(join(root, "journal", "pe.db"), CORRUPT);
    const journal = journalAt(path, Date.now);
    await expect(journal.list()).rejects.toMatchObject({ _tag: "PeSqliteError" });
    await expect(journal.actionJoin("first-action")).rejects.toMatchObject({
      _tag: "PeSqliteError",
    });
    expect(readFileSync(path, "utf8")).toBe(CORRUPT);
  });

  test("captures read by id: a missing or corrupt CAS blob reads as missing on each read", async () => {
    const store = captures();
    await expect(store.family(HEX)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(store.families(HEX)).rejects.toMatchObject({ code: "ENOENT" });
    const corruptBlob = seed(
      join(root, "captures", "blobs", "sha256", HEX.slice(0, 2), HEX),
      CORRUPT,
    );
    store.db.raw
      .prepare(
        `INSERT INTO reading (id, kind, scope_key, blob_sha, state, captured_at, completed_at, metadata_json)
         VALUES (?, 'family', 'scope', ?, 'ready', '2026-11-11T00:00:00Z', '2026-11-11T00:00:00Z', '{}')`,
      )
      .run(HEX, HEX);
    await expect(store.family(HEX)).rejects.toMatchObject({ code: "ENOENT" });
    expect(readFileSync(corruptBlob, "utf8")).toBe(CORRUPT);
    await store.close();
  });
});

test("host start throws 0 times over a torn journal, a torn update admission and a torn recording", async () => {
  const journal = seed(join(root, "journal", "pe.db"), CORRUPT);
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
    (entry) => entry.isFile() && entry.name === "cache.db",
  )!.parentPath;
  writeFileSync(join(bundle, "cache.db"), CORRUPT);

  let thrown = 0;
  // What `host-program.ts`, `app.ts` and `pe-routes.ts` read while the host starts, in their order.
  let inputs: Awaited<ReturnType<typeof record>> | undefined;
  for (const start of [
    async () => void (inputs = await record()),
    // The journal opens pe.db on first use, so a database that will not open never stops a start.
    async () => void journalAt(journal, Date.now),
    // `app.ts` builds the update reader and the machine reading refreshes it.
    () => updates(update).refresh(false),
  ])
    try {
      await start();
    } catch {
      thrown++;
    }
  expect(thrown).toBe(0);
  expect(readFileSync(journal, "utf8")).toBe(CORRUPT);
  expect(readFileSync(update, "utf8")).toBe(TORN_UPDATE);
  // A second reader derives the same closed replay policy.
  await expect(updates(update).refresh(false)).resolves.toBeDefined();
  expect(inputs!.source).toMatchObject({ kind: "live", capturing: true });
  expect((await record()).source).toMatchObject({ capturing: true });
});

test("a journal owner retries a failed load on the same instance", async () => {
  const path = join(root, "journal", "pe.db");
  mkdirSync(path, { recursive: true });
  const journal = journalAt(path, Date.now);
  await expect(journal.list()).rejects.toMatchObject({ _tag: "PeSqliteError" });
  rmSync(path, { recursive: true, force: true });
  expect(await journal.list()).toEqual([]);
  expect(await journal.actionJoin("after-read-failure")).toMatchObject({
    requestId: expect.any(String),
  });
});
