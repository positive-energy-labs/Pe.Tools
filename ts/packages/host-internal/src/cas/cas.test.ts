import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { canonicalJsonBytes, createCasStore, sha256Hex, type PortableCasObject } from "./index.ts";

const roots: string[] = [];
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "pe-cas-test-"));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("immutable verified bytes deduplicate by lower-case SHA-256, with explicit invalid, absent and corrupt results", async () => {
  const dir = makeTempDir();
  const cas = createCasStore(dir);
  const bytes = Buffer.from("immutable-geometry-pack-GPK1");
  const sha256 = sha256Hex(bytes);
  const path = join(dir, "blobs", "sha256", sha256.slice(0, 2), sha256);
  const blob = { sha256, sizeBytes: bytes.length, path };
  expect(cas.stat(sha256)).toBeNull();
  expect(cas.getBytes(sha256)).toBeNull();
  expect(cas.getJson(sha256)).toBeNull();
  expect(await cas.putBytesAsync(bytes)).toEqual({ ...blob, existed: false });
  expect(await cas.putBytesAsync(bytes)).toEqual({ ...blob, existed: true });
  expect(cas.has(sha256)).toBe(true);
  expect(cas.stat(sha256)).toEqual(blob);
  expect(cas.getBytes(sha256)).toEqual(bytes);
  expect(() => cas.getJson(sha256)).toThrow(expect.objectContaining({ code: "CAS_JSON_DECODE" }));
  writeFileSync(path, "tampered");
  expect(() => cas.getJson(sha256)).toThrow(expect.objectContaining({ code: "CAS_HASH_MISMATCH" }));
  for (const key of ["../escape", sha256.toUpperCase(), "a".repeat(63)]) {
    expect(() => cas.pathOf(key)).toThrow(expect.objectContaining({ code: "CAS_INVALID_SHA256" }));
    await expect(cas.putBytesAsync(bytes, { sync: false, sha256: key })).rejects.toMatchObject({
      code: "CAS_INVALID_SHA256",
    });
  }
});

test("portable JSON keeps its exact content address and round-trips through the byte publisher", async () => {
  const cas = createCasStore(makeTempDir());
  const a = await cas.putBytesAsync(canonicalJsonBytes({ b: 2, a: { y: 1, x: 0 } }));
  const b = await cas.putBytesAsync(canonicalJsonBytes({ a: { x: 0, y: 1 }, b: 2 }));
  expect(a.sha256).toBe("befc3498e8e8668d0fd6ae00b6a747da1fbcb14c78550b490625c8841dc8a459");
  expect(b).toEqual({ ...a, existed: true });
  const commit: PortableCasObject = {
    kind: "work-commit",
    schemaVersion: 1,
    subject: "fans:project:model.rvt",
    parentSha: null,
    author: "human",
    committedAt: "2026-12-08T00:00:00.000Z",
    payload: { cfm: 1200 },
  };
  const putCommit = await cas.putBytesAsync(canonicalJsonBytes(commit));
  expect(cas.getJson<PortableCasObject>(putCommit.sha256)).toEqual(commit);

  const announcement: PortableCasObject = {
    kind: "branch-announcement",
    schemaVersion: 1,
    lineId: "central-1",
    branchName: "siding/alt-ahu",
    headSha: putCommit.sha256,
    createdAt: "2026-12-08T00:00:00.000Z",
    author: "pea",
  };
  const putAnn = await cas.putBytesAsync(canonicalJsonBytes(announcement));
  expect(cas.getJson<PortableCasObject>(putAnn.sha256)).toEqual(announcement);
});

test("competing writers snapshot shared and sliced inputs before publication and repair", async () => {
  const dir = makeTempDir();
  const cas = createCasStore(dir);
  const original = Buffer.alloc(4111, 0x42);
  const sha256 = sha256Hex(original);
  const path = cas.pathOf(sha256);
  for (const fault of [
    null,
    Buffer.alloc(0),
    original.subarray(0, 1024),
    Buffer.alloc(original.length),
    Buffer.alloc(original.length, 0x41),
  ]) {
    if (fault) {
      writeFileSync(path, fault);
      expect(() => cas.getBytes(sha256)).toThrow(
        expect.objectContaining({ code: "CAS_HASH_MISMATCH" }),
      );
    }
    const writes = Array.from({ length: 8 }, (_, i) => {
      const mutable = new Uint8Array(new SharedArrayBuffer(original.length + 3), 3);
      mutable.set(original);
      const put = createCasStore(dir).putBytesAsync(mutable, i % 2 ? { sync: false, sha256 } : {});
      mutable.fill(0x61);
      return put;
    });
    const results = await Promise.all(writes);
    expect(results.some((result) => !result.existed)).toBe(true);
    for (const result of results)
      expect(result).toMatchObject({ sha256, path, sizeBytes: original.length });
    expect(cas.getBytes(sha256)).toEqual(original);
    expect(readdirSync(dirname(path))).toEqual([sha256]);
  }
});

test("failed publication preserves the obstruction, cleans its temp and retries after a shard disappears", async () => {
  const cas = createCasStore(makeTempDir());
  const bytes = Buffer.from("restore");
  const path = cas.pathOf(sha256Hex(bytes));
  mkdirSync(path, { recursive: true });
  await expect(cas.putBytesAsync(bytes)).rejects.toMatchObject({ code: "CAS_IO_ERROR" });
  expect(existsSync(path)).toBe(true);
  expect(readdirSync(dirname(path))).toEqual([sha256Hex(bytes)]);
  rmSync(dirname(path), { recursive: true });
  expect((await cas.putBytesAsync(bytes)).existed).toBe(false);
  expect(readFileSync(path)).toEqual(bytes);
});

// Node's own file trace observes the real open, fdatasync, rename and directory fsync in order.
test.skipIf(process.platform === "win32")(
  "durable writes, promotions and repairs flush file and parent, first disposable writes do neither",
  () => {
    const root = makeTempDir();
    const trace = join(root, "events.json");
    const moduleUrl = new URL("./index.ts", import.meta.url).href;
    execFileSync(process.execPath, [
      "--trace-event-categories=node.fs.async",
      "--trace-event-file-pattern=" + trace,
      "--input-type=module",
      "--eval",
      `
      import { writeFileSync } from "node:fs";
      import { createCasStore } from ${JSON.stringify(moduleUrl)};
      const cas = createCasStore(process.argv[1]);
      const bytes = Buffer.from("cache");
      const first = await cas.putBytesAsync(bytes, { sync: false });
      writeFileSync(first.path, "");
      await cas.putBytesAsync(bytes, { sync: false });
      const options = { sync: true };
      const writing = cas.putBytesAsync(Buffer.from("authority"), options);
      options.sync = false;
      await writing;
      const promoted = Buffer.from("promoted");
      await cas.putBytesAsync(promoted, { sync: false });
      await cas.putBytesAsync(promoted);
    `,
      root,
    ]);
    const events: { name: string; ph: string; args: { path?: string; new_path?: string } }[] =
      JSON.parse(readFileSync(trace, "utf8")).traceEvents;
    const cas = createCasStore(root);
    const cache = cas.pathOf(sha256Hex("cache"));
    const authority = cas.pathOf(sha256Hex("authority"));
    const promoted = cas.pathOf(sha256Hex("promoted"));
    const sequence = events
      .filter((event) => event.ph === "b")
      .flatMap(({ name, args }) => {
        if (name === "rename") return [args.new_path];
        if (name === "open" && args.path?.startsWith(root) && !args.path.endsWith(".tmp"))
          return [args.path];
        return name === "fdatasync" || name === "fsync" ? [name] : [];
      });
    expect(sequence).toEqual([
      cache,
      "fdatasync",
      cache,
      dirname(cache),
      "fsync",
      "fdatasync",
      authority,
      dirname(authority),
      "fsync",
      promoted,
      promoted,
      "fdatasync",
      dirname(promoted),
      "fsync",
    ]);
  },
);
