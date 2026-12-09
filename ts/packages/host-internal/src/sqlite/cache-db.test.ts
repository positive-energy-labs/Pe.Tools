import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { Effect } from "effect";
import { describe, expect } from "vite-plus/test";
import { z } from "zod";
import { documentKeySchema } from "@pe/agent-contracts";
import { contract } from "@pe/agent-contracts/handle";
import { product } from "@pe/agent-contracts/product";
import { sha256Hex } from "../cas/index.ts";
import { effectTest } from "../tests/effect-test.ts";
import {
  CACHE_DB_EXPECTED_TRIGGERS,
  RetainedReadings,
  declareRetained,
  deleteSpatialRowSync,
  makeCacheDb,
  openCacheDbSync,
  type ElementDigestRow,
  type ElementVersionDigestInput,
} from "./index.ts";

const makeTempDir = () => mkdtempSync(join(tmpdir(), "pe-cache-db-test-"));

const row = (
  elementId: number,
  uid: string,
  versionChar: string,
  box: {
    minX: number;
    minY: number;
    minZ: number;
    maxX: number;
    maxY: number;
    maxZ: number;
  } | null,
  categoryId = -2008000,
): ElementDigestRow => ({
  elementId,
  uniqueId: uid,
  versionGuid: `${versionChar.repeat(8)}-0000-0000-0000-000000000000`,
  categoryId,
  box,
});

const writeSpoolDigest = (spoolDir: string, digest: ElementVersionDigestInput): string => {
  mkdirSync(spoolDir, { recursive: true });
  const gz = gzipSync(Buffer.from(JSON.stringify(digest), "utf8"));
  const hash = sha256Hex(gz);
  const path = join(spoolDir, `${hash}.json.gz`);
  writeFileSync(path, gz);
  return path;
};

describe("@pe/host-internal/sqlite cache.db (Revit-closed falsifiers)", () => {
  effectTest(
    "ingests immutable C# spool files idempotently, diffs element_span in O(delta), and serves 3D R-Tree + FTS5 queries with Revit closed",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.acquireRelease(Effect.sync(makeTempDir), (d) =>
          Effect.sync(() => rmSync(d, { recursive: true, force: true })),
        );
        const cache = yield* makeCacheDb({
          dbPath: join(dir, "cache.db"),
          casRootDir: dir,
        });

        // Verify PRAGMA synchronous=NORMAL (1), WAL, foreign_keys=ON, and expected triggers.
        expect(cache.sqlite.raw.prepare("PRAGMA journal_mode").get()).toEqual({
          journal_mode: "wal",
        });
        expect(cache.sqlite.raw.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: 1 });
        expect(cache.sqlite.raw.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
        const triggers = (
          cache.sqlite.raw
            .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
            .all() as { readonly name: string }[]
        ).map((t) => t.name);
        for (const expected of CACHE_DB_EXPECTED_TRIGGERS) {
          expect(triggers).toContain(expected);
        }

        const spoolDir = join(dir, "spool", "source-a");
        const source = "project:central:C:/Models/Hospital-MEP.rvt";
        const filler = Array.from({ length: 100 }, (_, i) =>
          row(1000 + i, `uid-filler-${i}`, "f", {
            minX: 100 + i,
            minY: 0,
            minZ: 0,
            maxX: 101 + i,
            maxY: 1,
            maxZ: 1,
          }),
        );

        const v1: ElementVersionDigestInput = {
          documentKey: "project:local:v1",
          title: "Hospital-MEP",
          path: "C:/Models/Hospital-MEP.rvt",
          documentVersionGuid: "11111111-1111-1111-1111-111111111111",
          numberOfSaves: 1,
          hasUnsavedChanges: false,
          source,
          rows: [
            row(1, "uid-duct-1", "a", { minX: 0, minY: 0, minZ: 10, maxX: 10, maxY: 2, maxZ: 12 }),
            row(2, "uid-duct-2", "a", { minX: 20, minY: 0, minZ: 10, maxX: 30, maxY: 2, maxZ: 12 }),
            row(3, "uid-vav-1", "a", { minX: 5, minY: 5, minZ: 9, maxX: 7, maxY: 7, maxZ: 11 }),
            ...filler,
          ],
        };
        const v2: ElementVersionDigestInput = {
          ...v1,
          documentVersionGuid: "22222222-2222-2222-2222-222222222222",
          numberOfSaves: 2,
          rows: [
            // duct-1 modified and moved slightly
            row(1, "uid-duct-1", "b", { minX: 0, minY: 0, minZ: 10, maxX: 15, maxY: 2, maxZ: 12 }),
            // duct-2 deleted
            // vav-1 unchanged
            row(3, "uid-vav-1", "a", { minX: 5, minY: 5, minZ: 9, maxX: 7, maxY: 7, maxZ: 11 }),
            // transient element created in v2, deleted in v3
            row(4, "uid-temp", "a", { minX: 50, minY: 50, minZ: 0, maxX: 52, maxY: 52, maxZ: 2 }),
            ...filler,
          ],
        };
        const v3: ElementVersionDigestInput = {
          ...v1,
          documentVersionGuid: "33333333-3333-3333-3333-333333333333",
          numberOfSaves: 3,
          rows: [
            // duct-1 modified again
            row(1, "uid-duct-1", "c", { minX: 1, minY: 0, minZ: 10, maxX: 16, maxY: 2, maxZ: 12 }),
            // vav-1 renumbered elementId only (same VersionGuid -> unchanged in version diff)
            row(33, "uid-vav-1", "a", { minX: 5, minY: 5, minZ: 9, maxX: 7, maxY: 7, maxZ: 11 }),
            // new fan created in v3
            row(5, "uid-fan-1", "a", { minX: 2, minY: 2, minZ: 10, maxX: 4, maxY: 4, maxZ: 12 }),
            ...filler,
          ],
        };

        writeSpoolDigest(spoolDir, v3); // intentionally written out of order on disk
        writeSpoolDigest(spoolDir, v1);
        writeSpoolDigest(spoolDir, v2);

        const ingested = yield* cache.ingestSpoolDir(join(dir, "spool"));
        expect(ingested).toHaveLength(3);
        expect(ingested.map((r) => r.deduplicated)).toEqual([false, false, false]);
        // Only changed rows opened new spans in v2/v3 (100 filler rows untouched!).
        expect(ingested[0]!.openedSpans).toBe(103);
        expect(ingested[1]!.openedSpans).toBe(2); // duct-1 + uid-temp
        expect(ingested[1]!.closedSpans).toBe(2); // duct-1 + duct-2
        expect(ingested[2]!.openedSpans).toBe(3); // duct-1 + vav-1 renumber + fan-1
        expect(ingested[2]!.closedSpans).toBe(3); // duct-1 + vav-1 + uid-temp

        // Re-ingesting the same spool directory is 100% idempotent.
        const secondPass = yield* cache.ingestSpoolDir(join(dir, "spool"));
        expect(secondPass.every((r) => r.deduplicated)).toBe(true);

        // Verify raw spool blobs landed in CAS.
        for (const r of ingested) {
          expect(cache.cas.has(r.digestSha)).toBe(true);
        }

        // O(delta) multi-hop diff v1 -> v3: skips transient uid-temp, sees exact created/deleted/changed.
        const diff13 = yield* cache.diffVersions(
          source,
          ingested[0]!.versionId,
          ingested[2]!.versionId,
        );
        expect(diff13.created.map((r) => r.uniqueId)).toEqual(["uid-fan-1"]);
        expect(diff13.deleted.map((r) => r.uniqueId)).toEqual(["uid-duct-2"]);
        expect(
          diff13.changed.map((c) => ({ uid: c.after.uniqueId, boxChanged: c.boxChanged })),
        ).toEqual([{ uid: "uid-duct-1", boxChanged: true }]);
        expect(diff13.unchangedCount).toBe(101); // 100 filler + vav-1 (same VersionGuid)

        // 3D R-Tree spatial bbox query on latest model-line snapshot (Revit closed!).
        const snapshotId = `line:${source}`;
        const hitsNearOrigin = yield* cache.querySpatialBbox(snapshotId, {
          minX: 0,
          minY: 0,
          minZ: 8,
          maxX: 8,
          maxY: 8,
          maxZ: 13,
        });
        expect(hitsNearOrigin.map((h) => h.uniqueId).sort()).toEqual([
          "uid-duct-1",
          "uid-fan-1",
          "uid-vav-1",
        ]);

        // Deleted element (uid-duct-2 at X=20..30) is gone from spatial_rtree via trigger!
        const hitsAtDeleted = yield* cache.querySpatialBbox(snapshotId, {
          minX: 19,
          minY: -1,
          minZ: 9,
          maxX: 31,
          maxY: 3,
          maxZ: 13,
        });
        expect(hitsAtDeleted).toEqual([]);

        // Delete trigger cleans spatial_rtree automatically when spatial_row is deleted.
        deleteSpatialRowSync(cache.sqlite.raw, snapshotId, "uid-fan-1");
        const hitsAfterDelete = yield* cache.querySpatialBbox(snapshotId, {
          minX: 0,
          minY: 0,
          minZ: 8,
          maxX: 8,
          maxY: 8,
          maxZ: 13,
        });
        expect(hitsAfterDelete.map((h) => h.uniqueId).sort()).toEqual(["uid-duct-1", "uid-vav-1"]);

        // FTS5 search works cleanly with Revit closed.
        yield* cache.indexElementsFts(snapshotId, [
          {
            uniqueId: "uid-fan-1",
            snapshotId,
            title: "EF-1 Exhaust Fan Rooftop",
            category: "Mechanical Equipment",
            detail: "2400 CFM 1.5 in.wg",
          },
          {
            uniqueId: "uid-duct-1",
            snapshotId,
            title: "Supply Main Trunk 24x12",
            category: "Ducts",
            detail: "Galvanized sheet metal",
          },
        ]);
        const ftsHits = yield* cache.searchElementsFts("Exhaust Fan", { snapshotId });
        expect(ftsHits.map((h) => h.uniqueId)).toEqual(["uid-fan-1"]);
      }),
  );

  effectTest(
    "RetainedReadings indexes reading_element rows in cache.db and invalidates granularly by UniqueId",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.acquireRelease(Effect.sync(makeTempDir), (d) =>
          Effect.sync(() => rmSync(d, { recursive: true, force: true })),
        );
        const db = yield* Effect.acquireRelease(
          Effect.sync(() => openCacheDbSync(join(dir, "cache.db"))),
          (handle) => Effect.sync(() => handle.close()),
        );
        const key = "revit.context.summary";
        declareRetained(
          product({
            id: "cache-retained-el-test",
            says: "Element invalidation probe",
            homes: {},
            cells: {},
            routes: {},
            commands: {},
            preflights: [],
            readings: {
              probe: {
                handle: contract("cache.retained.probe", {
                  input: z.object({ kind: z.literal("cache-el-probe"), target: documentKeySchema }),
                  data: z.object({}),
                  uses: [key],
                }),
                sources: [],
                load: { resource: true, scope: "document", calls: { [key]: {} } },
              },
            },
          }),
        );
        const docKey = documentKeySchema.parse("project:file:C:/Models/test.rvt");
        const readings = new RetainedReadings(undefined, db);
        const req = { kind: "cache-el-probe", target: docKey } as const;
        const first = yield* readings.read(
          req,
          Effect.succeed({
            value: { ok: true },
            nativeRequestId: "r-1",
            target: {
              session: "s1",
              document: "C:/Models/test.rvt",
              documentKey: docKey,
              ranOn: {
                key: docKey,
                fence: { incarnationId: "inc-1", openId: "open-1", keyEpoch: 1 },
              },
            },
            elementUniqueIds: ["uid-duct-42", "uid-fan-7"],
          }),
        );
        expect(first.reused).toBe(false);

        // Unrelated element does not invalidate.
        expect(readings.invalidateByUniqueIds(["uid-unrelated"])).toBe(0);

        // Touched element invalidates via reading_element lookup!
        expect(readings.invalidateByUniqueIds(["uid-duct-42"])).toBe(1);
      }),
  );
});
