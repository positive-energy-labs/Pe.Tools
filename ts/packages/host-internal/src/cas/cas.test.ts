import fs, {
  constants,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import {
  CAS_STALE_TEMP_MAX_AGE_MS,
  CasError,
  canonicalJsonString,
  createCasStore,
  sha256Hex,
  type BranchAnnouncementCasObject,
  type WorkCommitCasObject,
} from "./index.ts";

const makeTempDir = () => mkdtempSync(join(tmpdir(), "pe-cas-test-"));

describe("@pe/host-internal/cas", () => {
  test("stores immutable blobs at blobs/sha256/<aa>/<sha>, deduplicates idempotently, and verifies hashes on read", () => {
    const dir = makeTempDir();
    try {
      const cas = createCasStore(dir);
      const bytes = Buffer.from("immutable-geometry-pack-GPK1", "utf8");
      const expectedSha = sha256Hex(bytes);

      const first = cas.putBytes(bytes);
      expect(first.existed).toBe(false);
      expect(first.sha256).toBe(expectedSha);
      expect(first.sizeBytes).toBe(bytes.byteLength);
      expect(first.path).toBe(join(dir, "blobs", "sha256", expectedSha.slice(0, 2), expectedSha));
      expect(existsSync(first.path)).toBe(true);

      const second = cas.putBytes(bytes);
      expect(second.existed).toBe(true);
      expect(second.sha256).toBe(expectedSha);

      expect(cas.has(expectedSha)).toBe(true);
      expect(cas.getBytes(expectedSha)).toEqual(bytes);
      expect(cas.getBytes("0".repeat(64))).toBeNull();

      // Corrupt on disk -> verified read fails closed with CAS_HASH_MISMATCH.
      writeFileSync(first.path, Buffer.from("tampered-bytes", "utf8"));
      expect(() => cas.getBytes(expectedSha)).toThrow(CasError);
      try {
        cas.getBytes(expectedSha);
      } catch (error) {
        expect(error).toBeInstanceOf(CasError);
        expect((error as CasError).code).toBe("CAS_HASH_MISMATCH");
      }

      // Path traversal / non-hex keys refused.
      expect(() => cas.pathOf("../escape")).toThrow(CasError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("canonical JSON produces identical SHA-256 regardless of key insertion order across portable objects", () => {
    const dir = makeTempDir();
    try {
      const cas = createCasStore(dir);
      const a = cas.putJson({ b: 2, a: { y: 1, x: 0 } });
      const b = cas.putJson({ a: { x: 0, y: 1 }, b: 2 });
      expect(a.sha256).toBe(b.sha256);
      expect(b.existed).toBe(true);
      expect(canonicalJsonString({ z: 1, a: 2 })).toBe('{"a":2,"z":1}');

      const commit: WorkCommitCasObject = {
        kind: "work-commit",
        schemaVersion: 1,
        subject: "fans:project:model.rvt",
        parentSha: null,
        author: "human",
        committedAt: "2026-12-08T00:00:00.000Z",
        payload: { cfm: 1200 },
      };
      const putCommit = cas.putPortable(commit);
      expect(cas.getJson<WorkCommitCasObject>(putCommit.sha256)).toEqual(commit);

      const announcement: BranchAnnouncementCasObject = {
        kind: "branch-announcement",
        schemaVersion: 1,
        lineId: "central-1",
        branchName: "siding/alt-ahu",
        headSha: putCommit.sha256,
        createdAt: "2026-12-08T00:00:00.000Z",
        author: "pea",
      };
      const putAnn = cas.putPortable(announcement);
      expect(cas.getJson<BranchAnnouncementCasObject>(putAnn.sha256)).toEqual(announcement);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("putBytes heals 0-byte/truncated blobs and putBytesAsync also heals same-length corrupt blobs", async () => {
    const dir = makeTempDir();
    try {
      const cas = createCasStore(dir);
      const bytes = Buffer.from("A".repeat(4111), "utf8");
      const first = cas.putBytes(bytes);
      expect(first.existed).toBe(false);
      expect(first.sizeBytes).toBe(4111);

      const syncFaults: readonly { name: string; corrupt: Buffer }[] = [
        { name: "zero-byte", corrupt: Buffer.alloc(0) },
        { name: "truncated", corrupt: bytes.subarray(0, 1024) },
      ];

      for (const fault of syncFaults) {
        writeFileSync(first.path, fault.corrupt);
        expect(() => cas.getBytes(first.sha256, { verify: true })).toThrow(CasError);

        const healedSync = cas.putBytes(bytes);
        expect(healedSync.existed, `putBytes(${fault.name})`).toBe(false);
        expect(healedSync.sizeBytes, `putBytes(${fault.name})`).toBe(4111);
        expect(statSync(first.path).size).toBe(4111);
        expect(cas.getBytes(first.sha256, { verify: true })).toEqual(bytes);
      }

      const asyncFaults: readonly { name: string; corrupt: Buffer }[] = [
        ...syncFaults,
        { name: "same-length-garbage", corrupt: Buffer.from("B".repeat(4111), "utf8") },
      ];

      for (const fault of asyncFaults) {
        writeFileSync(first.path, fault.corrupt);
        expect(() => cas.getBytes(first.sha256, { verify: true })).toThrow(CasError);

        const healedAsync = await cas.putBytesAsync(bytes, { sync: false });
        expect(healedAsync.existed, `putBytesAsync(${fault.name})`).toBe(false);
        expect(healedAsync.sizeBytes, `putBytesAsync(${fault.name})`).toBe(4111);
        expect(statSync(first.path).size).toBe(4111);
        expect(cas.getBytes(first.sha256, { verify: true })).toEqual(bytes);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Q2: mutating the caller buffer after putBytesAsync starts cannot overwrite a concurrent repair with mismatched bytes", async () => {
    const dir = makeTempDir();
    const realRename = fsPromises.rename;
    try {
      const cas = createCasStore(dir);
      const original = Buffer.from("original bytes for concurrent CAS repair", "utf8");
      const first = cas.putBytes(original);
      // Tear the stored blob so putBytesAsync enters the heal write path.
      writeFileSync(first.path, "");

      let concurrentRepairRan = false;
      fsPromises.rename = async (source, target) => {
        // At the publication boundary, another writer completes a valid repair.
        const repaired = cas.putBytes(original);
        expect(repaired.existed).toBe(false);
        expect(cas.getBytes(first.sha256, { verify: true })).toEqual(original);
        concurrentRepairRan = true;
        await realRename(source, target);
      };
      syncBuiltinESMExports();

      const mutable = Buffer.from(original);
      const writing = cas.putBytesAsync(mutable);
      // Mutate caller's buffer after putBytesAsync returns its promise and before it settles.
      mutable.fill(0x61);
      const result = await writing;

      expect(concurrentRepairRan).toBe(true);
      expect(result.sha256).toBe(first.sha256);
      expect(cas.getBytes(first.sha256, { verify: true })).toEqual(original);
    } finally {
      fsPromises.rename = realRename;
      syncBuiltinESMExports();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Q2 sync: putBytes snapshots caller bytes before hashing and writing", () => {
    const dir = makeTempDir();
    const realOpenSync = fs.openSync;
    try {
      const cas = createCasStore(dir);
      const original = Buffer.from("original sync snapshot bytes", "utf8");
      const mutable = Buffer.from(original);
      let mutatedDuringWrite = false;
      fs.openSync = ((path, flags, mode) => {
        if (String(path).endsWith(".tmp")) {
          // Mutate caller's buffer after hashing and before writeSync executes.
          mutable.fill(0x7a);
          mutatedDuringWrite = true;
        }
        return realOpenSync(path, flags, mode);
      }) as typeof fs.openSync;
      syncBuiltinESMExports();

      const result = cas.putBytes(mutable);
      expect(mutatedDuringWrite).toBe(true);
      expect(result.sha256).toBe(sha256Hex(original));
      expect(cas.getBytes(result.sha256, { verify: true })).toEqual(original);
    } finally {
      fs.openSync = realOpenSync;
      syncBuiltinESMExports();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("P43r: sync putBytes heals a same-length zeroed blob while verified read before re-put still refuses", () => {
    const dir = makeTempDir();
    try {
      const cas = createCasStore(dir);
      const realBytes = Buffer.from("B".repeat(4111), "utf8");
      const first = cas.putBytes(realBytes);
      expect(first.existed).toBe(false);

      // Plant a same-length zeroed blob at the address.
      writeFileSync(first.path, Buffer.alloc(realBytes.byteLength, 0));

      // Read-side still refuses with CAS_HASH_MISMATCH before re-put.
      expect(() => cas.getBytes(first.sha256, { verify: true })).toThrow(CasError);
      try {
        cas.getBytes(first.sha256, { verify: true });
      } catch (error) {
        expect(error).toBeInstanceOf(CasError);
        expect((error as CasError).code).toBe("CAS_HASH_MISMATCH");
      }

      // Sync put of the real bytes detects the content mismatch and heals atomically.
      const healed = cas.putBytes(realBytes);
      expect(healed.existed).toBe(false);
      expect(healed.sha256).toBe(first.sha256);
      expect(healed.sizeBytes).toBe(realBytes.byteLength);
      expect(cas.getBytes(first.sha256, { verify: true })).toEqual(realBytes);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parent directory is fsynced after durable writes and quarantine-then-link heals, while first-write sync:false stays unsynced", async () => {
    if (process.platform === "win32") return;

    const dir = makeTempDir();
    const realOpenSync = fs.openSync;
    const realFsyncSync = fs.fsyncSync;
    const realCloseSync = fs.closeSync;
    const realLinkSync = fs.linkSync;
    const realRenameSync = fs.renameSync;
    const realOpenAsync = fsPromises.open;
    const realLinkAsync = fsPromises.link;
    const realRenameAsync = fsPromises.rename;

    const events: string[] = [];
    const trackedDirFds = new Set<number>();
    const trackedTempFds = new Set<number>();
    const dirFlags = constants.O_RDONLY | constants.O_DIRECTORY;

    try {
      fs.openSync = ((path, flags, mode) => {
        const fd = realOpenSync(path, flags, mode);
        if (typeof flags === "number" && (flags & constants.O_DIRECTORY) !== 0) {
          trackedDirFds.add(fd);
          events.push(`sync:openDir:${String(path)}`);
        } else if (String(path).endsWith(".tmp")) {
          trackedTempFds.add(fd);
        }
        return fd;
      }) as typeof fs.openSync;
      fs.fsyncSync = ((fd) => {
        if (trackedDirFds.has(fd)) events.push("sync:fsyncDir");
        else if (trackedTempFds.has(fd)) events.push("sync:fsyncTemp");
        realFsyncSync(fd);
      }) as typeof fs.fsyncSync;
      fs.closeSync = ((fd) => {
        if (trackedDirFds.delete(fd)) events.push("sync:closeDir");
        trackedTempFds.delete(fd);
        realCloseSync(fd);
      }) as typeof fs.closeSync;
      fs.linkSync = ((oldPath, newPath) => {
        events.push(`sync:link:${String(newPath)}`);
        realLinkSync(oldPath, newPath);
      }) as typeof fs.linkSync;
      fs.renameSync = ((oldPath, newPath) => {
        events.push(`sync:rename:${String(oldPath)}->${String(newPath)}`);
        realRenameSync(oldPath, newPath);
      }) as typeof fs.renameSync;

      fsPromises.open = (async (path, flags, mode) => {
        const handle = await realOpenAsync(path, flags, mode);
        if (typeof flags === "number" && (flags & dirFlags) === dirFlags) {
          events.push(`async:openDir:${String(path)}`);
          const realSync = handle.sync.bind(handle);
          const realClose = handle.close.bind(handle);
          handle.sync = async () => {
            events.push("async:fsyncDir");
            await realSync();
          };
          handle.close = async () => {
            events.push("async:closeDir");
            await realClose();
          };
        } else if (String(path).endsWith(".tmp")) {
          const realDatasync = handle.datasync.bind(handle);
          handle.datasync = async () => {
            events.push("async:datasyncTemp");
            await realDatasync();
          };
        }
        return handle;
      }) as typeof fsPromises.open;
      fsPromises.link = (async (oldPath, newPath) => {
        events.push(`async:link:${String(newPath)}`);
        await realLinkAsync(oldPath, newPath);
      }) as typeof fsPromises.link;
      fsPromises.rename = (async (oldPath, newPath) => {
        events.push(`async:rename:${String(oldPath)}->${String(newPath)}`);
        await realRenameAsync(oldPath, newPath);
      }) as typeof fsPromises.rename;
      syncBuiltinESMExports();

      const cas = createCasStore(dir);
      expect(CAS_STALE_TEMP_MAX_AGE_MS).toBeGreaterThanOrEqual(60_000);
      const quarantineDir = join(dir, "quarantine");

      // 1. Sync first write: fsyncTemp -> link -> openDir -> fsyncDir -> closeDir.
      const syncBytes = Buffer.from("sync-durability-blob", "utf8");
      const first = cas.putBytes(syncBytes);
      expect(first.quarantinedPath).toBeUndefined();
      expect(events).toEqual([
        "sync:fsyncTemp",
        `sync:link:${first.path}`,
        `sync:openDir:${dirname(first.path)}`,
        "sync:fsyncDir",
        "sync:closeDir",
      ]);

      // 2. Sync heal (same-length zeroed blob): fsyncTemp -> rename to quarantine -> link -> fsync shard dir -> fsync quarantine dir.
      events.length = 0;
      writeFileSync(first.path, Buffer.alloc(syncBytes.byteLength, 0));
      const healedSync = cas.putBytes(syncBytes);
      expect(healedSync.existed).toBe(false);
      expect(healedSync.quarantinedPath).toBeDefined();
      expect(events).toEqual([
        "sync:fsyncTemp",
        `sync:rename:${first.path}->${healedSync.quarantinedPath}`,
        `sync:link:${first.path}`,
        `sync:openDir:${dirname(first.path)}`,
        "sync:fsyncDir",
        "sync:closeDir",
        `sync:openDir:${quarantineDir}`,
        "sync:fsyncDir",
        "sync:closeDir",
      ]);

      // 3. Async first write with sync:false (History opt-out): link-if-absent, skips parent-dir fsync.
      events.length = 0;
      const unsyncedBytes = Buffer.from("history-unsynced-first-write", "utf8");
      const firstAsync = await cas.putBytesAsync(unsyncedBytes, { sync: false });
      expect(firstAsync.existed).toBe(false);
      expect(events).toEqual([`async:link:${firstAsync.path}`]);

      // 4. Async heal even with sync:false: MUST datasync temp, quarantine corrupt target, link, and fsync dirs.
      events.length = 0;
      writeFileSync(firstAsync.path, Buffer.alloc(0));
      const healedAsync = await cas.putBytesAsync(unsyncedBytes, { sync: false });
      expect(healedAsync.existed).toBe(false);
      expect(healedAsync.quarantinedPath).toBeDefined();
      expect(events).toEqual([
        "async:datasyncTemp",
        `async:rename:${firstAsync.path}->${healedAsync.quarantinedPath}`,
        `async:link:${firstAsync.path}`,
        `async:openDir:${dirname(firstAsync.path)}`,
        "async:fsyncDir",
        "async:closeDir",
        `async:openDir:${quarantineDir}`,
        "async:fsyncDir",
        "async:closeDir",
      ]);

      // 5. Async default (durable) first write: syncs temp file, links, and fsyncs parent dir.
      events.length = 0;
      const durableAsyncBytes = Buffer.from("async-durable-first-write", "utf8");
      const durableAsync = await cas.putBytesAsync(durableAsyncBytes);
      expect(durableAsync.existed).toBe(false);
      expect(events).toEqual([
        "async:datasyncTemp",
        `async:link:${durableAsync.path}`,
        `async:openDir:${dirname(durableAsync.path)}`,
        "async:fsyncDir",
        "async:closeDir",
      ]);
    } finally {
      fs.openSync = realOpenSync;
      fs.fsyncSync = realFsyncSync;
      fs.closeSync = realCloseSync;
      fs.linkSync = realLinkSync;
      fs.renameSync = realRenameSync;
      fsPromises.open = realOpenAsync;
      fsPromises.link = realLinkAsync;
      fsPromises.rename = realRenameAsync;
      syncBuiltinESMExports();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CASQ2(a): delayed sync:false first write cannot overwrite a concurrent durable publish or durable heal", async () => {
    const original = Buffer.from("the durable payload for CASQ2(a)", "utf8");
    const key = sha256Hex(original);
    const realRename = fsPromises.rename;
    const realLink = fsPromises.link;

    for (const mode of ["durable-first", "durable-heal", "history-heal"] as const) {
      const dir = makeTempDir();
      const cas = createCasStore(dir);
      const target = cas.pathOf(key);
      let syncedInode: number | undefined;
      let delayedPublished = false;

      const onFirstWriterPublish = async () => {
        if (delayedPublished) return;
        delayedPublished = true;
        if (mode === "durable-first") {
          const durable = cas.putBytes(original);
          expect(durable.existed).toBe(false);
        } else if (mode === "durable-heal") {
          writeFileSync(target, Buffer.alloc(original.byteLength, 0));
          const durable = cas.putBytes(original);
          expect(durable.existed).toBe(false);
        } else {
          writeFileSync(target, Buffer.alloc(original.byteLength, 0));
          const healed = await cas.putBytesAsync(original, { sync: false });
          expect(healed.existed).toBe(false);
        }
        syncedInode = statSync(target).ino;
      };

      try {
        fsPromises.rename = async (from, to) => {
          if (String(to) === target && !delayedPublished) {
            await onFirstWriterPublish();
          }
          await realRename(from, to);
        };
        fsPromises.link = async (from, to) => {
          if (String(to) === target && !delayedPublished) {
            await onFirstWriterPublish();
          }
          await realLink(from, to);
        };
        syncBuiltinESMExports();

        const late = await cas.putBytesAsync(original, { sync: false });
        expect(delayedPublished, mode).toBe(true);
        expect(syncedInode, mode).toBeDefined();
        expect(late.existed, mode).toBe(true);
        expect(statSync(target).ino, `${mode}: durable inode preserved`).toBe(syncedInode);
        expect(cas.getBytes(key, { verify: true }), mode).toEqual(original);
        expect(readdirSync(dirname(target)), `${mode}: zero leftover temp files`).toEqual([key]);
      } finally {
        fsPromises.rename = realRename;
        fsPromises.link = realLink;
        syncBuiltinESMExports();
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // Escalation case: sync:false first write hits EEXIST on a newly-planted corrupt blob ->
    // MUST datasync temp file, quarantine corrupt blob, link-if-absent, and fsync shard + quarantine dirs.
    if (process.platform !== "win32") {
      const dir = makeTempDir();
      const cas = createCasStore(dir);
      const target = cas.pathOf(key);
      const realOpenAsync = fsPromises.open;
      const dirFlags = constants.O_RDONLY | constants.O_DIRECTORY;
      const ops: string[] = [];
      let planted = false;
      try {
        fsPromises.link = async (from, to) => {
          if (!planted && String(to) === target) {
            planted = true;
            writeFileSync(target, Buffer.alloc(original.byteLength, 0));
          }
          ops.push("link");
          await realLink(from, to);
        };
        fsPromises.open = (async (path, flags, mode) => {
          const handle = await realOpenAsync(path, flags, mode);
          if (typeof flags === "number" && (flags & dirFlags) === dirFlags) {
            const realSync = handle.sync.bind(handle);
            handle.sync = async () => {
              ops.push(String(path).endsWith("quarantine") ? "fsyncQuarantineDir" : "fsyncDir");
              await realSync();
            };
          } else if (String(path).endsWith(".tmp")) {
            const realDatasync = handle.datasync.bind(handle);
            handle.datasync = async () => {
              ops.push("datasyncTemp");
              await realDatasync();
            };
          }
          return handle;
        }) as typeof fsPromises.open;
        fsPromises.rename = async (from, to) => {
          ops.push("quarantineRename");
          await realRename(from, to);
        };
        syncBuiltinESMExports();

        const escalated = await cas.putBytesAsync(original, { sync: false });
        expect(planted).toBe(true);
        expect(escalated.existed).toBe(false);
        expect(escalated.quarantinedPath).toBeDefined();
        expect(ops).toEqual([
          "link",
          "datasyncTemp",
          "quarantineRename",
          "link",
          "fsyncDir",
          "fsyncQuarantineDir",
        ]);
        expect(cas.getBytes(key, { verify: true })).toEqual(original);
        expect(readdirSync(dirname(target))).toEqual([key]);
      } finally {
        fsPromises.link = realLink;
        fsPromises.open = realOpenAsync;
        fsPromises.rename = realRename;
        syncBuiltinESMExports();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("CASQ2(c): retry after parent-dir fsync EIO redoes the directory fsync before succeeding", async () => {
    if (process.platform === "win32") return;

    const dir = makeTempDir();
    const realFsyncSync = fs.fsyncSync;
    const realOpenAsync = fsPromises.open;
    const dirFlags = constants.O_RDONLY | constants.O_DIRECTORY;

    try {
      const cas = createCasStore(dir);

      // 1. Sync putBytes retry after parent-dir fsync EIO.
      const syncBytes = Buffer.from("retry-dir-fsync-sync-payload", "utf8");
      const syncKey = sha256Hex(syncBytes);
      let syncDirFsyncAttempts = 0;
      fs.fsyncSync = ((fd) => {
        if (fs.fstatSync(fd).isDirectory() && ++syncDirFsyncAttempts === 1) {
          throw Object.assign(Error("injected parent fsync EIO"), { code: "EIO" });
        }
        realFsyncSync(fd);
      }) as typeof fs.fsyncSync;
      syncBuiltinESMExports();

      expect(() => cas.putBytes(syncBytes)).toThrow(CasError);
      expect(syncDirFsyncAttempts).toBe(1);

      const retriedSync = cas.putBytes(syncBytes);
      expect(retriedSync.existed).toBe(true);
      expect(syncDirFsyncAttempts).toBe(2);
      expect(readdirSync(dirname(cas.pathOf(syncKey)))).toEqual([syncKey]);

      // Stateless durability (Invariant 5): every durable dedup hit syncs file + parent dir.
      expect(cas.putBytes(syncBytes).existed).toBe(true);
      expect(syncDirFsyncAttempts).toBe(3);

      // 2. Async durable putBytesAsync retry after parent-dir sync EIO.
      const asyncBytes = Buffer.from("retry-dir-fsync-async-payload", "utf8");
      const asyncKey = sha256Hex(asyncBytes);
      let asyncDirSyncAttempts = 0;
      fsPromises.open = (async (path, flags, mode) => {
        const handle = await realOpenAsync(path, flags, mode);
        if (typeof flags === "number" && (flags & dirFlags) === dirFlags) {
          const realSync = handle.sync.bind(handle);
          handle.sync = async () => {
            if (++asyncDirSyncAttempts === 1) {
              throw Object.assign(Error("injected async parent sync EIO"), { code: "EIO" });
            }
            await realSync();
          };
        }
        return handle;
      }) as typeof fsPromises.open;
      syncBuiltinESMExports();

      await expect(cas.putBytesAsync(asyncBytes)).rejects.toThrow(CasError);
      expect(asyncDirSyncAttempts).toBe(1);

      const retriedAsync = await cas.putBytesAsync(asyncBytes);
      expect(retriedAsync.existed).toBe(true);
      expect(asyncDirSyncAttempts).toBe(2);
      expect(readdirSync(dirname(cas.pathOf(asyncKey)))).toEqual([asyncKey]);

      expect((await cas.putBytesAsync(asyncBytes)).existed).toBe(true);
      expect(asyncDirSyncAttempts).toBe(3);
    } finally {
      fs.fsyncSync = realFsyncSync;
      fsPromises.open = realOpenAsync;
      syncBuiltinESMExports();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
