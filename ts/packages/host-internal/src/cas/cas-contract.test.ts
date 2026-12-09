import { spawnSync } from "node:child_process";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Effect } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { address, bindWork, documentKeySchema } from "@pe/agent-contracts";
import { stateTree } from "@pe/host-contracts/service-identity";
import { CaptureKinds } from "../kept-captures.ts";
import { CacheReadings } from "../sqlite/cache-readings.ts";
import { runEffect } from "../tests/effect-test.ts";
import { CasError, createCasStore, sha256Hex } from "./index.ts";

const makeTempDir = (prefix = "pe-cas-contract-") => mkdtempSync(join(tmpdir(), prefix));

const casModuleUrl = pathToFileURL(
  resolve(dirname(fileURLToPath(import.meta.url)), "index.ts"),
).href;

const externalPublishChild = (targetPath: string, bytes: Uint8Array | string): void => {
  const script = [
    'const fs = require("node:fs");',
    'const { dirname } = require("node:path");',
    "const [p, b] = process.argv.slice(1);",
    'const t = p + ".external." + process.pid;',
    'fs.writeFileSync(t, Buffer.from(b, "base64"));',
    'const syncPath = (x) => { const fd = fs.openSync(x, "r"); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } };',
    "syncPath(t);",
    "fs.renameSync(t, p);",
    'if (process.platform !== "win32") syncPath(dirname(p));',
  ].join("\n");
  const child = spawnSync(
    process.execPath,
    ["-e", script, targetPath, Buffer.from(bytes).toString("base64")],
    { encoding: "utf8" },
  );
  if (child.status !== 0) {
    throw Error(`externalPublishChild failed (${child.status}): ${child.stderr}`);
  }
};

const runChildCas = (script: string, casRoot: string, payload: Buffer) =>
  spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      [
        'import fs from "node:fs";',
        'import afs from "node:fs/promises";',
        'import { syncBuiltinESMExports } from "node:module";',
        `const { createCasStore, CasError } = await import(${JSON.stringify(casModuleUrl)});`,
        "const casRoot = process.argv[1];",
        'const bytes = Buffer.from(process.argv[2], "base64");',
        "const cas = createCasStore(casRoot);",
        script,
      ].join("\n"),
      casRoot,
      payload.toString("base64"),
    ],
    { encoding: "utf8" },
  );

const quarantineContents = (storeRoot: string): Buffer[] => {
  const qDir = join(storeRoot, "quarantine");
  if (!existsSync(qDir)) return [];
  return readdirSync(qDir).map((name) => readFileSync(join(qDir, name)));
};

const probeSchema = z.object({
  id: z.string().regex(/^[0-9a-f]{64}$/),
  value: z.string(),
});

describe("CAS redraw contract (CAS-CONTRACT.md)", () => {
  test("contract(1): schema-valid conflict published by a second process between final check and publish is preserved", async () => {
    const dir = makeTempDir();
    const storage = stateTree(join(dir, "capture")).directory("captures");
    const cache = new CacheReadings(storage, join(dir, "aps"), () => new Date().toISOString());
    const targetDoc = documentKeySchema.parse("contract-1-doc");
    const collect = Effect.succeed({ capture: { value: "expected" } });
    const captures = new CaptureKinds(storage, cache.db, cache.cas).of("cas-probe", probeSchema);
    const refresh = () => runEffect(captures.refresh(targetDoc, collect, Effect.succeed(true)));

    const realRenameSync = fs.renameSync;
    const realLinkSync = fs.linkSync;
    try {
      const initial = await refresh();
      const expected = Buffer.from(JSON.stringify(initial.capture), "utf8");
      const sha = sha256Hex(expected);
      const target = cache.cas.pathOf(sha);
      const conflict = Buffer.from(
        JSON.stringify(probeSchema.parse({ ...initial.capture, value: "conflict" })),
        "utf8",
      );
      expect(conflict.byteLength).toBe(expected.byteLength);

      // Case A: target holds broken JSON; right before the publish/quarantine rename,
      // a real child process atomically installs the schema-valid conflict at the address.
      writeFileSync(target, "broken JSON", "utf8");
      let childPublished = false;
      fs.renameSync = ((from, to) => {
        if (!childPublished && (String(to) === target || String(from) === target)) {
          childPublished = true;
          externalPublishChild(target, conflict);
        }
        return realRenameSync(from, to);
      }) as typeof fs.renameSync;
      syncBuiltinESMExports();

      try {
        await refresh();
      } catch {
        // Refusal without erasure would also preserve conflict at target; heal must preserve it in quarantine.
      }
      expect(childPublished).toBe(true);

      const atTarget = existsSync(target) ? readFileSync(target) : null;
      const inQuarantine = quarantineContents(cache.cas.rootDir);
      const conflictPreserved =
        (atTarget !== null && atTarget.equals(conflict)) ||
        inQuarantine.some((buf) => buf.equals(conflict));
      expect(conflictPreserved, "conflict bytes must be preserved at target or in quarantine").toBe(
        true,
      );
      expect(cache.cas.getBytes(sha, { verify: true })).toEqual(expected);
    } finally {
      fs.renameSync = realRenameSync;
      fs.linkSync = realLinkSync;
      syncBuiltinESMExports();
      await cache.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("contract(2): two concurrent healers never erase anything and the address ends verified", async () => {
    const dir = makeTempDir();
    const realRename = fsPromises.rename;
    try {
      const cas = createCasStore(dir);
      const expected = Buffer.from("concurrent-healers-verified-payload", "utf8");
      const key = sha256Hex(expected);
      const target = cas.putBytes(expected).path;

      const corruptPayload = Buffer.from("forensic-corrupt-bytes-must-survive", "utf8");
      writeFileSync(target, corruptPayload);

      let release!: () => void;
      let staged!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const ready = new Promise<void>((r) => {
        staged = r;
      });
      let renameCount = 0;
      let renamesOntoTarget = 0;

      fsPromises.rename = (async (from, to) => {
        if (String(to) === target) renamesOntoTarget++;
        if (++renameCount === 2) staged();
        await gate;
        return realRename(from, to);
      }) as typeof fsPromises.rename;
      syncBuiltinESMExports();

      const a = Buffer.from(expected);
      const b = Buffer.from(new SharedArrayBuffer(expected.byteLength));
      expected.copy(b);

      const jobs = [cas.putBytesAsync(a), cas.putBytesAsync(b, { sync: false })];
      // Mutate caller buffers immediately after invoking putBytesAsync.
      a.fill(0x11);
      b.fill(0x22);

      await ready;
      // Before either rename proceeds, verified read still refuses corrupt bytes.
      expect(() => cas.getBytes(key, { verify: true })).toThrow(CasError);
      release();

      await Promise.all(jobs);

      expect(renamesOntoTarget, "no rename may ever target the blob address").toBe(0);
      const quarantined = quarantineContents(cas.rootDir);
      expect(
        quarantined.some((buf) => buf.equals(corruptPayload)),
        "corrupt bytes must be preserved verbatim in quarantine",
      ).toBe(true);
      expect(cas.getBytes(key, { verify: true })).toEqual(expected);
    } finally {
      fsPromises.rename = realRename;
      syncBuiltinESMExports();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("contract(3): a writer that installs the exact expected bytes mid-heal is never refused", async () => {
    const dir = makeTempDir();
    const storage = stateTree(join(dir, "capture")).directory("captures");
    const cache = new CacheReadings(storage, join(dir, "aps"), () => new Date().toISOString());
    const targetDoc = documentKeySchema.parse("contract-3-doc");
    const collect = Effect.succeed({ capture: { value: "expected" } });
    const captures = new CaptureKinds(storage, cache.db, cache.cas).of("cas-probe", probeSchema);
    const refresh = () => runEffect(captures.refresh(targetDoc, collect, Effect.succeed(true)));

    const realStatSync = fs.statSync;
    try {
      const initial = await refresh();
      const expected = Buffer.from(JSON.stringify(initial.capture), "utf8");
      const sha = sha256Hex(expected);
      const target = cache.cas.pathOf(sha);

      // Plant wrong-length corrupt bytes, then atomically install exact expected bytes
      // from a child process right after statSync observes the corrupt size.
      writeFileSync(target, "bad", "utf8");
      let published = false;
      fs.statSync = ((path, options) => {
        const info = realStatSync(path, options as Parameters<typeof realStatSync>[1]);
        if (!published && String(path) === target) {
          published = true;
          externalPublishChild(target, expected);
        }
        return info;
      }) as typeof fs.statSync;
      syncBuiltinESMExports();

      const result = await refresh();
      expect(published).toBe(true);
      expect(result.capture).toEqual(initial.capture);
      expect(cache.cas.getBytes(sha, { verify: true })).toEqual(expected);
    } finally {
      fs.statSync = realStatSync;
      syncBuiltinESMExports();
      await cache.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("contract(4): fresh process doing durable put after dir-sync failure or dead unsynced writer syncs file then dir before existed: true", () => {
    if (process.platform === "win32") return;

    const dir = makeTempDir();
    const payload = Buffer.from("cross-process-durable-dedup-payload", "utf8");
    try {
      for (const mode of ["dir-EIO", "unsynced-sigkill"] as const) {
        const casRoot = join(dir, mode);
        const first = runChildCas(
          mode === "dir-EIO"
            ? [
                "const realFsync = fs.fsyncSync;",
                "fs.fsyncSync = (fd) => {",
                '  if (fs.fstatSync(fd).isDirectory()) throw Object.assign(Error("EIO"), { code: "EIO" });',
                "  return realFsync(fd);",
                "};",
                "syncBuiltinESMExports();",
                "try {",
                "  cas.putBytes(bytes);",
                '  throw Error("expected CAS_IO_ERROR");',
                "} catch (e) {",
                '  if (e.code !== "CAS_IO_ERROR") throw e;',
                "  console.log(e.code);",
                "}",
              ].join("\n")
            : [
                "await cas.putBytesAsync(bytes, { sync: false });",
                'process.kill(process.pid, "SIGKILL");',
              ].join("\n"),
          casRoot,
          payload,
        );
        expect(
          mode === "dir-EIO" ? first.status === 0 : first.signal === "SIGKILL",
          `${mode} first child: status=${first.status} signal=${first.signal} stderr=${first.stderr}`,
        ).toBe(true);

        // Fresh process doing sync durable putBytes must fsync file then dir before existed: true.
        const secondSync = runChildCas(
          [
            "const order = [];",
            "const realFsync = fs.fsyncSync;",
            "fs.fsyncSync = (fd) => {",
            '  order.push(fs.fstatSync(fd).isDirectory() ? "dir" : "file");',
            "  return realFsync(fd);",
            "};",
            "syncBuiltinESMExports();",
            "const result = cas.putBytes(bytes);",
            "console.log(JSON.stringify({ existed: result.existed, order }));",
          ].join("\n"),
          casRoot,
          payload,
        );
        expect(secondSync.status, `${mode} second sync child: ${secondSync.stderr}`).toBe(0);
        const parsedSync = JSON.parse(secondSync.stdout.trim()) as {
          existed: boolean;
          order: string[];
        };
        expect(parsedSync.existed, `${mode} sync existed`).toBe(true);
        expect(parsedSync.order, `${mode} sync fsync order`).toEqual(["file", "dir"]);

        // Fresh process doing async durable putBytesAsync must sync file then dir before existed: true.
        const secondAsync = runChildCas(
          [
            "const order = [];",
            "const realOpen = afs.open;",
            "afs.open = async (p, flags, mode) => {",
            "  const handle = await realOpen(p, flags, mode);",
            "  const isDir = typeof flags === 'number' && (flags & fs.constants.O_DIRECTORY) !== 0;",
            "  const wrap = (fn) => async () => { order.push(isDir ? 'dir' : 'file'); return fn(); };",
            "  handle.sync = wrap(handle.sync.bind(handle));",
            "  handle.datasync = wrap(handle.datasync.bind(handle));",
            "  return handle;",
            "};",
            "syncBuiltinESMExports();",
            "const result = await cas.putBytesAsync(bytes);",
            "console.log(JSON.stringify({ existed: result.existed, order }));",
          ].join("\n"),
          casRoot,
          payload,
        );
        expect(secondAsync.status, `${mode} second async child: ${secondAsync.stderr}`).toBe(0);
        const parsedAsync = JSON.parse(secondAsync.stdout.trim()) as {
          existed: boolean;
          order: string[];
        };
        expect(parsedAsync.existed, `${mode} async existed`).toBe(true);
        expect(parsedAsync.order, `${mode} async fsync order`).toEqual(["file", "dir"]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("contract(5): temp files live under <store>/tmp, stale temps from SIGKILL/ENOSPC are swept on next open, and swept live writer fails closed", async () => {
    const dir = makeTempDir();
    const payload = Buffer.from("temp-hygiene-payload", "utf8");
    const key = sha256Hex(payload);
    const realWriteFile = fsPromises.writeFile;
    const realLinkSync = fs.linkSync;
    const realLink = fsPromises.link;

    try {
      // 1. SIGKILL before and after link: temp file lives in <store>/tmp (never in shard dir),
      // fresh open leaves recent temp alone, and open sweeps temp once stale.
      for (const when of ["before-link", "after-link"] as const) {
        const casRoot = join(dir, when);
        const child = runChildCas(
          [
            "const realLink = fs.linkSync;",
            "fs.linkSync = (from, to) => {",
            when === "after-link" ? "  realLink(from, to);" : "",
            '  process.kill(process.pid, "SIGKILL");',
            "};",
            "syncBuiltinESMExports();",
            "cas.putBytes(bytes);",
          ].join("\n"),
          casRoot,
          payload,
        );
        expect(child.signal, `${when} child stderr=${child.stderr}`).toBe("SIGKILL");

        const shardDir = join(casRoot, "blobs", "sha256", key.slice(0, 2));
        const shardEntries = existsSync(shardDir) ? readdirSync(shardDir) : [];
        expect(
          shardEntries.filter((f) => f.endsWith(".tmp")),
          `${when}: no temp files in shard dir`,
        ).toEqual([]);

        const tmpDir = join(casRoot, "tmp");
        expect(existsSync(tmpDir), `${when}: <store>/tmp exists`).toBe(true);
        const orphanTemps = readdirSync(tmpDir).filter((f) => f.endsWith(".tmp"));
        expect(orphanTemps.length, `${when}: orphaned temp present in <store>/tmp`).toBe(1);

        // Fresh open does NOT sweep a brand-new temp file (exceeds any plausible single write).
        createCasStore(casRoot);
        expect(readdirSync(tmpDir).filter((f) => f.endsWith(".tmp"))).toEqual(orphanTemps);

        // Backdate past stale threshold (24h) -> next open sweeps it.
        const staleDate = new Date(Date.now() - 24 * 60 * 60 * 1000);
        for (const f of orphanTemps) {
          utimesSync(join(tmpDir, f), staleDate, staleDate);
        }
        createCasStore(casRoot);
        expect(
          readdirSync(tmpDir).filter((f) => f.endsWith(".tmp")),
          `${when}: stale temp swept on open`,
        ).toEqual([]);
      }

      // 2. Partial ENOSPC write leaves zero temp files in shard dir and cleans up (and stale partial temps are swept).
      const partialRoot = join(dir, "partial-enospc");
      const partialCas = createCasStore(partialRoot);
      fsPromises.writeFile = (async (p, data, opt) => {
        await realWriteFile(p, (data as Uint8Array).subarray(0, 3), opt);
        throw Object.assign(Error("injected ENOSPC"), { code: "ENOSPC" });
      }) as typeof fsPromises.writeFile;
      syncBuiltinESMExports();

      await expect(partialCas.putBytesAsync(payload, { sync: false })).rejects.toMatchObject({
        code: "CAS_IO_ERROR",
      });
      fsPromises.writeFile = realWriteFile;
      syncBuiltinESMExports();

      const partialShard = dirname(partialCas.pathOf(key));
      expect(existsSync(partialShard) ? readdirSync(partialShard) : []).toEqual([]);
      const partialTmpDir = join(partialRoot, "tmp");
      expect(existsSync(partialTmpDir) ? readdirSync(partialTmpDir) : []).toEqual([]);

      // Also verify a surviving partial temp file in <store>/tmp is swept on next open when stale.
      mkdirSync(partialTmpDir, { recursive: true });
      const survivingPartial = join(partialTmpDir, `${key}.partial.tmp`);
      writeFileSync(survivingPartial, payload.subarray(0, 3));
      const staleDate = new Date(Date.now() - 24 * 60 * 60 * 1000);
      utimesSync(survivingPartial, staleDate, staleDate);
      createCasStore(partialRoot);
      expect(readdirSync(partialTmpDir)).toEqual([]);

      // 3. Live writer whose temp file was swept gets ENOENT on link and MUST fail closed
      // (never report success, even if another writer concurrently installed the blob).
      for (const concurrentInstall of [false, true]) {
        const sweptSyncRoot = join(dir, `swept-sync-${concurrentInstall}`);
        const sweptSync = createCasStore(sweptSyncRoot);
        fs.linkSync = ((from, to) => {
          unlinkSync(from);
          if (concurrentInstall) externalPublishChild(String(to), payload);
          return realLinkSync(from, to);
        }) as typeof fs.linkSync;
        syncBuiltinESMExports();

        expect(() => sweptSync.putBytes(payload)).toThrow(CasError);
        try {
          sweptSync.putBytes(payload);
        } catch (error) {
          expect(error).toBeInstanceOf(CasError);
          expect((error as CasError).code).toBe("CAS_IO_ERROR");
        }
        fs.linkSync = realLinkSync;
        syncBuiltinESMExports();

        const sweptAsyncRoot = join(dir, `swept-async-${concurrentInstall}`);
        const sweptAsync = createCasStore(sweptAsyncRoot);
        fsPromises.link = (async (from, to) => {
          unlinkSync(from);
          if (concurrentInstall) externalPublishChild(String(to), payload);
          return realLink(from, to);
        }) as typeof fsPromises.link;
        syncBuiltinESMExports();

        await expect(sweptAsync.putBytesAsync(payload)).rejects.toMatchObject({
          code: "CAS_IO_ERROR",
        });
        fsPromises.link = realLink;
        syncBuiltinESMExports();
      }
    } finally {
      fsPromises.writeFile = realWriteFile;
      fs.linkSync = realLinkSync;
      fsPromises.link = realLink;
      syncBuiltinESMExports();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("contract(6): no retained per-process state after 1,000 puts followed by 1,000 deletes", async () => {
    const dir = makeTempDir();
    const cas = createCasStore(dir);
    const trackedMaps = new Map<Map<unknown, unknown>, number>();
    const trackedSets = new Map<Set<unknown>, number>();
    const origMapSet = Map.prototype.set;
    const origSetAdd = Set.prototype.add;

    Map.prototype.set = function (k: unknown, v: unknown) {
      if (typeof k === "string" && k.startsWith(cas.rootDir)) {
        if (!trackedMaps.has(this)) origMapSet.call(trackedMaps, this, this.size);
      }
      return origMapSet.call(this, k, v);
    };
    Set.prototype.add = function (v: unknown) {
      if (typeof v === "string" && v.startsWith(cas.rootDir)) {
        if (!trackedSets.has(this)) origMapSet.call(trackedSets, this, this.size);
      }
      return origSetAdd.call(this, v);
    };

    try {
      for (let i = 0; i < 1000; i++) {
        const result = await cas.putBytesAsync(Buffer.from(`distinct-async-${i}`), { sync: false });
        unlinkSync(result.path);
      }
      const retainedMaps = [...trackedMaps].map(([m, before]) => m.size - before);
      const retainedSets = [...trackedSets].map(([s, before]) => s.size - before);
      expect(
        retainedMaps.filter((delta) => delta > 0),
        "no retained Map growth",
      ).toEqual([]);
      expect(
        retainedSets.filter((delta) => delta > 0),
        "no retained Set growth",
      ).toEqual([]);
    } finally {
      Map.prototype.set = origMapSet;
      Set.prototype.add = origSetAdd;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("familiesFile read of an intact materialized blob performs zero putBytes and zero fsyncs, and heals when missing or corrupt", async () => {
    const dir = makeTempDir("pe-cas-families-read-");
    const storage = stateTree(join(dir, "capture")).directory("captures");
    const now = "2026-12-09T16:00:00.000Z";
    const cache = new CacheReadings(storage, join(dir, "aps"), () => now);
    const document = documentKeySchema.parse(address("C:/Models/families-read-only.rvt"));
    const work = bindWork("families", document);
    const value = {
      work,
      document,
      filter: {
        categoryNames: ["Air Terminals"],
        familyNames: [],
        placementScope: "AllLoaded" as const,
      },
      capturedAt: now,
      progress: {
        runId: "r-read-only",
        state: "cancelled" as const,
        phase: "Cancelled",
        completed: 1,
        total: 1,
        workers: 1,
      },
      result: {
        families: [
          {
            familyId: 1,
            familyUniqueId: "u-1",
            familyName: "Supply Diffuser",
            typeNames: ["24x24"],
            parameters: [],
            issues: [],
            isPartial: false,
            placedInstanceCount: 2,
          },
        ],
        issues: [],
        page: null,
      },
    };

    const realFsyncSync = fs.fsyncSync;
    const realLinkSync = fs.linkSync;
    const realRenameSync = fs.renameSync;
    try {
      const stored = await cache.saveFamiliesProgress(value);
      // First read materializes the missing progress artifact on disk.
      const firstBytes = await cache.familiesArtifact(stored.id);
      const sha = sha256Hex(firstBytes);
      const blobPath = cache.cas.pathOf(sha);
      expect(existsSync(blobPath)).toBe(true);

      // Spy on cas.putBytes and fsyncSync/linkSync/renameSync during subsequent intact reads.
      let putCalls = 0;
      let fsyncCalls = 0;
      let linkCalls = 0;
      let renameCalls = 0;
      const origPutBytes = cache.cas.putBytes;
      (cache.cas as { putBytes: typeof origPutBytes }).putBytes = (bytes) => {
        putCalls++;
        return origPutBytes(bytes);
      };
      fs.fsyncSync = ((fd) => {
        fsyncCalls++;
        return realFsyncSync(fd);
      }) as typeof fs.fsyncSync;
      fs.linkSync = ((from, to) => {
        linkCalls++;
        return realLinkSync(from, to);
      }) as typeof fs.linkSync;
      fs.renameSync = ((from, to) => {
        renameCalls++;
        return realRenameSync(from, to);
      }) as typeof fs.renameSync;
      syncBuiltinESMExports();

      const secondBytes = await cache.familiesArtifact(stored.id);
      expect(secondBytes).toEqual(firstBytes);
      const reference = await cache.familiesReference(stored.id);
      expect(reference.artifact.path).toBe(blobPath);
      expect(putCalls, "intact Families read must not call cas.putBytes").toBe(0);
      expect(fsyncCalls, "intact Families read must perform zero fsyncs").toBe(0);
      expect(linkCalls, "intact Families read must perform zero links").toBe(0);
      expect(renameCalls, "intact Families read must perform zero renames").toBe(0);

      // Corrupt the materialized blob on disk -> next read detects mismatch, quarantines, and heals.
      writeFileSync(blobPath, Buffer.alloc(firstBytes.byteLength, 0));
      const healedBytes = await cache.familiesArtifact(stored.id);
      expect(healedBytes).toEqual(firstBytes);
      expect(putCalls, "corrupt blob triggers exactly one healing putBytes").toBe(1);
      expect(cache.cas.getBytes(sha, { verify: true })).toEqual(firstBytes);
      expect(quarantineContents(cache.cas.rootDir).length).toBeGreaterThanOrEqual(1);
    } finally {
      fs.fsyncSync = realFsyncSync;
      fs.linkSync = realLinkSync;
      fs.renameSync = realRenameSync;
      syncBuiltinESMExports();
      await cache.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
