import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { describe, expect, test } from "vite-plus/test";
import {
  PeSqliteError,
  applyEmbeddedMigrations,
  createAsyncWalCheckpointer,
  openPeDb,
  toPeSqliteError,
  openSqliteDatabase,
  type SqliteMigration,
} from "./index.ts";

const makeTempDir = (): string => mkdtempSync(join(tmpdir(), "pe-sqlite-core-"));

const commandsTable = sqliteTable("commands", {
  id: text("id").primaryKey(),
  status: text("status").notNull(),
  seq: integer("seq").notNull(),
});

describe("@pe/host-internal/sqlite", () => {
  test("configures WAL, synchronous=FULL/NORMAL, foreign_keys=ON, busy_timeout=5000, and handles :memory:", () => {
    const dir = makeTempDir();
    try {
      const fullPath = join(dir, "pe.db");
      const fullDb = openSqliteDatabase({
        path: fullPath,
        synchronous: "FULL",
        busyTimeoutMs: 5000,
        foreignKeys: true,
      });
      try {
        expect(fullDb.raw.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
        expect(fullDb.raw.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: 2 });
        expect(fullDb.raw.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
        expect(fullDb.raw.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
      } finally {
        fullDb.close();
      }

      const normalPath = join(dir, "cache.db");
      const normalDb = openSqliteDatabase({
        path: normalPath,
        synchronous: "NORMAL",
      });
      try {
        expect(normalDb.raw.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
        expect(normalDb.raw.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: 1 });
        expect(normalDb.raw.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
        expect(normalDb.raw.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
      } finally {
        normalDb.close();
      }

      const memDb = openSqliteDatabase({ path: ":memory:" });
      try {
        expect(memDb.raw.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "memory" });
        expect(memDb.raw.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
        expect(memDb.raw.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
      } finally {
        memDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("embedded migrations apply once and are idempotent on reopen", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "migrations.db");
    const migrations: readonly SqliteMigration[] = [
      {
        id: "0001_init",
        sql: `CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT NOT NULL);`,
      },
      {
        id: "0002_seed",
        sql: `INSERT INTO items (id, name) VALUES ('a', 'alpha');`,
      },
    ];

    try {
      const first = openSqliteDatabase({ path: dbPath });
      try {
        const res1 = applyEmbeddedMigrations(first.raw, migrations);
        expect(res1.applied).toEqual(["0001_init", "0002_seed"]);
        expect(res1.skipped).toEqual([]);
      } finally {
        first.close();
      }

      const second = openSqliteDatabase({ path: dbPath });
      try {
        const res2 = applyEmbeddedMigrations(second.raw, migrations);
        expect(res2.applied).toEqual([]);
        expect(res2.skipped).toEqual(["0001_init", "0002_seed"]);

        const rows = second.raw.prepare("SELECT id, name FROM items").all();
        expect(rows).toEqual([{ id: "a", name: "alpha" }]);
      } finally {
        second.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("trigger guard passes when expected triggers exist and fails with PeSqliteError when a table rebuild drops one", () => {
    const db = openSqliteDatabase({ path: ":memory:" });
    try {
      const initial: readonly SqliteMigration[] = [
        {
          id: "0001_table_and_trigger",
          sql: `
            CREATE TABLE docs (id TEXT PRIMARY KEY, title TEXT NOT NULL);
            CREATE TABLE audit_log (doc_id TEXT NOT NULL);
            CREATE TRIGGER trg_docs_after_insert
            AFTER INSERT ON docs
            BEGIN
              INSERT INTO audit_log (doc_id) VALUES (NEW.id);
            END;
          `,
        },
      ];

      const ok = applyEmbeddedMigrations(db.raw, initial, {
        expectedTriggers: ["trg_docs_after_insert"],
      });
      expect(ok.applied).toEqual(["0001_table_and_trigger"]);

      // Simulate a drizzle-kit style table rebuild that drops trg_docs_after_insert.
      const rebuildDroppingTrigger: readonly SqliteMigration[] = [
        ...initial,
        {
          id: "0002_rebuild_docs",
          sql: `
            CREATE TABLE docs_new (id TEXT PRIMARY KEY, title TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 0);
            INSERT INTO docs_new (id, title) SELECT id, title FROM docs;
            DROP TABLE docs;
            ALTER TABLE docs_new RENAME TO docs;
          `,
        },
      ];

      let caught: unknown;
      try {
        applyEmbeddedMigrations(db.raw, rebuildDroppingTrigger, {
          expectedTriggers: ["trg_docs_after_insert"],
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(PeSqliteError);
      const sqliteErr = caught as PeSqliteError;
      expect(sqliteErr._tag).toBe("PeSqliteError");
      expect(sqliteErr.code).toBe("SQLITE_TRIGGER_MISSING");
      expect(sqliteErr.message).toContain("trg_docs_after_insert");
    } finally {
      db.close();
    }
  });

  test("classifies a real Drizzle CHECK failure with its constraint name", () => {
    const db = openSqliteDatabase({ path: ":memory:" });
    try {
      db.raw
        .exec(`CREATE TABLE commands (id TEXT PRIMARY KEY, status TEXT NOT NULL, seq INTEGER NOT NULL,
        CONSTRAINT chk_commands_status CHECK (status IN ('pending', 'applied', 'failed')))`);
      db.db.insert(commandsTable).values({ id: "cmd-1", status: "pending", seq: 1 }).run();
      expect(db.db.select().from(commandsTable).where(eq(commandsTable.id, "cmd-1")).all()).toEqual(
        [{ id: "cmd-1", status: "pending", seq: 1 }],
      );
      const insert = () => {
        try {
          db.db.insert(commandsTable).values({ id: "cmd-2", status: "bogus", seq: 2 }).run();
        } catch (error) {
          throw toPeSqliteError("insert-invalid-status", error);
        }
      };
      expect(insert).toThrowError(
        expect.objectContaining({
          _tag: "PeSqliteError",
          operation: "insert-invalid-status",
          code: "SQLITE_CONSTRAINT_CHECK",
          constraint: "chk_commands_status",
        }),
      );
    } finally {
      db.close();
    }
  });

  test("supports 3D R-Tree and FTS5 on the production SQLite connection", () => {
    const db = openSqliteDatabase({ path: ":memory:" });
    try {
      db.raw.exec(`              CREATE VIRTUAL TABLE elements_rtree USING rtree(
                id,
                min_x, max_x,
                min_y, max_y,
                min_z, max_z
              );
              CREATE VIRTUAL TABLE elements_fts USING fts5(
                element_id UNINDEXED,
                family,
                notes
              );
`);
      db.db.transaction((tx) => {
        tx.run(
          sql`INSERT INTO elements_rtree (id, min_x, max_x, min_y, max_y, min_z, max_z) VALUES (1, 0, 10, 0, 10, 0, 3)`,
        );
        tx.run(
          sql`INSERT INTO elements_rtree (id, min_x, max_x, min_y, max_y, min_z, max_z) VALUES (2, 50, 60, 50, 60, 0, 3)`,
        );
        tx.run(
          sql`INSERT INTO elements_fts (element_id, family, notes) VALUES ('el-1', 'Supply Diffuser', 'Level 1 conference room'), ('el-2', 'Exhaust Fan', 'Roof mechanical penthouse')`,
        );
      });
      const hits = db.raw
        .prepare(`SELECT id FROM elements_rtree
        WHERE max_x >= ? AND min_x <= ? AND max_y >= ? AND min_y <= ?
          AND max_z >= ? AND min_z <= ?`)
        .all(5, 15, 5, 15, 1, 2);
      expect(hits).toEqual([{ id: 1 }]);
      expect(
        db.raw
          .prepare("SELECT element_id, family FROM elements_fts WHERE elements_fts MATCH ?")
          .all("diffuser"),
      ).toEqual([{ element_id: "el-1", family: "Supply Diffuser" }]);
    } finally {
      db.close();
    }
  });

  test("authority writes yield between commits and the passive worker checkpoints real WAL frames", async () => {
    const dir = makeTempDir();
    const path = join(dir, "pe.db");
    const db = openPeDb(path);
    const worker = createAsyncWalCheckpointer(path);
    const events: string[] = [];
    try {
      setImmediate(() => events.push("immediate"));
      await db.write("first", () => events.push("first"));
      await db.write("second", () => events.push("second"));
      expect(events).toEqual(["first", "immediate", "second"]);
      expect(db.raw.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      const checkpoint = await worker.checkpoint();
      expect(checkpoint.busy).toBe(0);
      expect(checkpoint.checkpointed).toBeGreaterThan(0);
    } finally {
      await worker.close();
      db.close();
      rmSync(dir, { recursive: true, force: false });
    }
    expect(existsSync(dir)).toBe(false);
  });
});
