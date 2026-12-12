import { and, eq } from "drizzle-orm";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { describe, expect } from "vite-plus/test";
import { effectTest } from "../tests/effect-test.ts";
import { kv as cacheKv } from "./cache-db.schema.ts";
import { openCacheDbSync, reading, readingElement } from "./index.ts";

const makeTempDir = () => mkdtempSync(join(tmpdir(), "pe-cache-db-test-"));

describe("cache.db", () => {
  effectTest(
    "openCacheDbSync applies migrations and enforces reading_element cascade on reading delete",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.acquireRelease(Effect.sync(makeTempDir), (d) =>
          Effect.sync(() => rmSync(d, { recursive: true, force: true })),
        );
        const db = yield* Effect.acquireRelease(
          Effect.sync(() => openCacheDbSync(join(dir, "cache.db"))),
          (handle) => Effect.sync(() => handle.close()),
        );
        const now = new Date().toISOString();
        db.db
          .insert(reading)
          .values({
            id: "hrc:probe:k1",
            kind: "hrc:probe",
            scopeKey: "doc:a1b2c3d4e5f60718",
            capturedAt: now,
            completedAt: now,
            metadataJson: JSON.stringify({ ok: true }),
          })
          .run();
        db.db
          .insert(readingElement)
          .values([
            { readingId: "hrc:probe:k1", uniqueId: "uid-duct-42" },
            { readingId: "hrc:probe:k1", uniqueId: "uid-fan-7" },
          ])
          .run();

        const before = db.db
          .select()
          .from(readingElement)
          .where(eq(readingElement.readingId, "hrc:probe:k1"))
          .all();
        expect(before).toHaveLength(2);

        db.db.delete(reading).where(eq(reading.id, "hrc:probe:k1")).run();

        const after = db.db
          .select()
          .from(readingElement)
          .where(eq(readingElement.readingId, "hrc:probe:k1"))
          .all();
        expect(after).toEqual([]);

        // Rebuildable kv table (e.g. Family Foundry read timings) lives in cache.db (NORMAL sync).
        db.db
          .insert(cacheKv)
          .values({ ns: "families", key: "read-costs", value: JSON.stringify({ startupMs: 5000 }) })
          .onConflictDoUpdate({
            target: [cacheKv.ns, cacheKv.key],
            set: { value: JSON.stringify({ startupMs: 5000 }) },
          })
          .run();
        expect(
          db.db
            .select({ value: cacheKv.value })
            .from(cacheKv)
            .where(and(eq(cacheKv.ns, "families"), eq(cacheKv.key, "read-costs")))
            .get(),
        ).toEqual({ value: JSON.stringify({ startupMs: 5000 }) });
      }),
  );

  effectTest(
    "P-091: openCacheDbSync recreates stale cache.db lacking kv and preserves current cache.db on reopen",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.acquireRelease(Effect.sync(makeTempDir), (d) =>
          Effect.sync(() => rmSync(d, { recursive: true, force: true })),
        );

        // Case 1: Pre-existing cache.db with old 0001+0002+0003 migrations and NO `kv` table.
        const stalePath = join(dir, "stale-migrations.db");
        const seed = new DatabaseSync(stalePath);
        seed.exec(`
          CREATE TABLE _pe_migrations (id TEXT PRIMARY KEY, applied_ms INTEGER NOT NULL);
          INSERT INTO _pe_migrations (id, applied_ms) VALUES
            ('0001_cache_db_initial', 1000),
            ('0002_prune_unwired_tables', 1001),
            ('0003_reading_kind_slot', 1002);
          CREATE TABLE reading (id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope_key TEXT NOT NULL);
          CREATE TABLE blob (sha256 TEXT PRIMARY KEY, kind TEXT NOT NULL, size_bytes INTEGER NOT NULL, created_ms INTEGER NOT NULL, last_seen_ms INTEGER NOT NULL);
        `);
        seed.close();

        const recreated = openCacheDbSync(stalePath);
        try {
          const payload = JSON.stringify({
            startupMs: 4200,
            families: { "uid-1:4": { ms: 120, types: 4 } },
          });
          recreated.db
            .insert(cacheKv)
            .values({ ns: "families", key: "read-costs", value: payload })
            .onConflictDoUpdate({ target: [cacheKv.ns, cacheKv.key], set: { value: payload } })
            .run();
          expect(
            recreated.db
              .select({ value: cacheKv.value })
              .from(cacheKv)
              .where(and(eq(cacheKv.ns, "families"), eq(cacheKv.key, "read-costs")))
              .get(),
          ).toEqual({ value: payload });
        } finally {
          recreated.close();
        }

        // Reopening the now-current cache.db preserves the stored read-costs row without wiping.
        const reopened = openCacheDbSync(stalePath);
        try {
          expect(
            reopened.db
              .select({ value: cacheKv.value })
              .from(cacheKv)
              .where(and(eq(cacheKv.ns, "families"), eq(cacheKv.key, "read-costs")))
              .get(),
          ).toEqual({
            value: JSON.stringify({
              startupMs: 4200,
              families: { "uid-1:4": { ms: 120, types: 4 } },
            }),
          });
        } finally {
          reopened.close();
        }

        // Case 2: Pre-existing cache.db with only `0001_cache_db_initial` recorded (old SQL, no `kv`).
        const reusedIdPath = join(dir, "stale-reused-id.db");
        const seedReused = new DatabaseSync(reusedIdPath);
        seedReused.exec(`
          CREATE TABLE _pe_migrations (id TEXT PRIMARY KEY, applied_ms INTEGER NOT NULL);
          INSERT INTO _pe_migrations (id, applied_ms) VALUES ('0001_cache_db_initial', 1000);
          CREATE TABLE reading (id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope_key TEXT NOT NULL);
        `);
        seedReused.close();

        const recreatedReused = openCacheDbSync(reusedIdPath);
        try {
          recreatedReused.db
            .insert(cacheKv)
            .values({
              ns: "families",
              key: "read-costs",
              value: JSON.stringify({ startupMs: 3000 }),
            })
            .run();
          expect(
            recreatedReused.db
              .select({ value: cacheKv.value })
              .from(cacheKv)
              .where(and(eq(cacheKv.ns, "families"), eq(cacheKv.key, "read-costs")))
              .get(),
          ).toEqual({ value: JSON.stringify({ startupMs: 3000 }) });
        } finally {
          recreatedReused.close();
        }
      }),
  );
});
