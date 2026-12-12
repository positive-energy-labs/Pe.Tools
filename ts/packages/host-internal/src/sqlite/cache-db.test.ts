import { and, eq } from "drizzle-orm";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
});
