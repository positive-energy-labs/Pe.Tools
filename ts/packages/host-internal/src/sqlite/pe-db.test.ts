import { count, eq } from "drizzle-orm";
import {
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test } from "vite-plus/test";
import {
  PeSqliteError,
  toPeSqliteError,
  PE_DB_MIGRATIONS,
  PE_DB_TRIGGERS,
  applyEmbeddedMigrations,
  decodeSafeInteger,
  openPeDb,
  peDbSchema,
  type FenceFs,
  type PeDb,
} from "./index.ts";

const dirs: string[] = [];
const opened: PeDb[] = [];
const tempDb = () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-db-"));
  dirs.push(dir);
  return join(dir, "database", "pe.db");
};
const open = (path: string) => {
  const db = openPeDb(path);
  opened.push(db);
  return db;
};
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const { command, kv, opAttempt, subject, workEdit } = peDbSchema;
const insertCommand = (
  db: PeDb,
  id: string,
  state: typeof command.$inferInsert.state = "running",
  dispatchedMs: number | null = null,
) =>
  db.db
    .insert(command)
    .values({
      id,
      receiptId: `r-${id}`,
      revision: 1,
      key: "op",
      intentSha: "a".repeat(64),
      state,
      dispatchedMs,
      receiptJson: "{}",
      firstSeq: 0,
      createdMs: 0,
      updatedMs: 0,
    })
    .run();
const insertAttempt = (
  db: PeDb,
  commandId: string,
  id: string,
  input: {
    state: typeof opAttempt.$inferInsert.state;
    dispatched?: number;
    evidence?: string;
  },
) =>
  db.db
    .insert(opAttempt)
    .values({
      commandId,
      id,
      ord: 0,
      kind: "native",
      opKey: "op",
      incarnation: db.incarnation,
      state: input.state,
      dispatchedMs: input.dispatched ?? null,
      evidenceSha: input.evidence ?? null,
    })
    .run();

const check = (operation: () => unknown) => () => {
  try {
    operation();
  } catch (error) {
    throw toPeSqliteError("test", error);
  }
};

describe("pe.db open-outcome physics (ADR 0050)", () => {
  test("P-119: pe.db pins the schema fingerprint including pending and retained geometry", () => {
    const db = open(tempDb());
    expect(db.raw.prepare("SELECT fingerprint FROM _pe_schema WHERE id = 1").get()).toEqual({
      fingerprint: "97ad3a4e8e462ec4c293ded525cd4991207446528745925a3e1c2296b90f4994",
    });
  });

  test("opens WAL, synchronous=FULL, foreign_keys=ON, busy_timeout=5000 with every trigger present", () => {
    const db = open(tempDb());
    expect(db.raw.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(db.raw.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: 2 });
    expect(db.raw.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    expect(db.raw.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
    const triggers = (
      db.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as {
        name: string;
      }[]
    ).map((row) => row.name);
    expect(triggers.sort()).toEqual([...PE_DB_TRIGGERS].sort());
  });

  test("CHECK: a refused command or attempt can never carry a dispatch time", () => {
    const db = open(tempDb());
    expect(check(() => insertCommand(db, "c1", "refused", 1))).toThrow(/CHECK constraint failed/);
    insertCommand(db, "c2", "running", 1);
    expect(
      check(() =>
        db.db.update(command).set({ state: "refused" }).where(eq(command.id, "c2")).run(),
      ),
    ).toThrow(/CHECK constraint failed/);
    insertCommand(db, "c3");
    expect(check(() => insertAttempt(db, "c3", "a1", { state: "refused", dispatched: 5 }))).toThrow(
      /CHECK constraint failed/,
    );
  });

  test("CHECK: a native succeeded/failed outcome requires evidence; open requires a dispatch", () => {
    const db = open(tempDb());
    insertCommand(db, "c");
    for (const state of ["succeeded", "failed"] as const) {
      expect(() =>
        db.transaction("missing-native-evidence", () =>
          insertAttempt(db, "c", state, { state, dispatched: 1 }),
        ),
      ).toThrow(/CHECK constraint failed: op_attempt_native_evidence/);
    }
    expect(check(() => insertAttempt(db, "c", "a3", { state: "open" }))).toThrow(
      /CHECK constraint failed/,
    );
    insertAttempt(db, "c", "a4", { state: "succeeded", dispatched: 1, evidence: "e".repeat(64) });
  });

  test("triggers: dispatch times stick and a settled native outcome is immutable", () => {
    const db = open(tempDb());
    insertCommand(db, "c", "running", 10);
    expect(
      check(() =>
        db.db.update(command).set({ dispatchedMs: null }).where(eq(command.id, "c")).run(),
      ),
    ).toThrow(/command_dispatch_sticky/);
    insertAttempt(db, "c", "d", { state: "dispatched", dispatched: 10 });
    expect(
      check(() =>
        db.db.update(opAttempt).set({ dispatchedMs: null }).where(eq(opAttempt.id, "d")).run(),
      ),
    ).toThrow(/op_attempt_dispatch_sticky/);
    expect(
      check(() =>
        db.db.update(opAttempt).set({ dispatchedMs: 11 }).where(eq(opAttempt.id, "d")).run(),
      ),
    ).toThrow(/op_attempt_dispatch_sticky/);
    db.db
      .update(opAttempt)
      .set({ state: "succeeded", evidenceSha: "e".repeat(64) })
      .where(eq(opAttempt.id, "d"))
      .run();
    expect(
      check(() =>
        db.db.update(opAttempt).set({ state: "failed" }).where(eq(opAttempt.id, "d")).run(),
      ),
    ).toThrow(/op_attempt_outcome_immutable/);
    expect(
      check(() =>
        db.db
          .update(opAttempt)
          .set({ evidenceSha: "f".repeat(64) })
          .where(eq(opAttempt.id, "d"))
          .run(),
      ),
    ).toThrow(/op_attempt_outcome_immutable/);
    db.db.update(opAttempt).set({ state: "succeeded" }).where(eq(opAttempt.id, "d")).run();
  });

  test("expectedTriggers: a database that lost a trigger refuses to open", () => {
    const path = tempDb();
    open(path).close();
    const raw = new DatabaseSync(path);
    raw.exec("DROP TRIGGER op_attempt_outcome_immutable");
    raw.close();
    expect(() => openPeDb(path)).toThrow(PeSqliteError);
    try {
      openPeDb(path);
    } catch (error) {
      expect((error as PeSqliteError).code).toBe("SQLITE_TRIGGER_MISSING");
      expect((error as PeSqliteError).message).toContain("op_attempt_outcome_immutable");
    }
    const again = new DatabaseSync(path);
    expect(() =>
      applyEmbeddedMigrations(again, PE_DB_MIGRATIONS, { expectedTriggers: PE_DB_TRIGGERS }),
    ).toThrow(/Missing expected SQLite trigger/);
    again.close();
  });

  test("boot marks a previous incarnation's dispatched attempts open and redelivers nothing", () => {
    const path = tempDb();
    const first = open(path);
    insertCommand(first, "c", "running", 5);
    insertAttempt(first, "c", "a", { state: "dispatched", dispatched: 5 });
    insertAttempt(first, "c", "p", { state: "pending" });
    first.close();
    const second = open(path);
    expect(second.incarnation).not.toBe(first.incarnation);
    expect(
      second.db
        .select({ id: opAttempt.id, state: opAttempt.state, dispatchedMs: opAttempt.dispatchedMs })
        .from(opAttempt)
        .orderBy(opAttempt.id)
        .all(),
    ).toEqual([
      { id: "a", state: "open", dispatchedMs: 5 },
      { id: "p", state: "pending", dispatchedMs: null },
    ]);
  });

  test("triggers: dispatched native cancelled rows require evidence and are immutable", () => {
    const db = open(tempDb());
    insertCommand(db, "c-can", "cancelled", 10);
    expect(() =>
      db.transaction("cancelled-no-evidence", () =>
        insertAttempt(db, "c-can", "a-can", { state: "cancelled", dispatched: 10 }),
      ),
    ).toThrow(/op_attempt_native_cancelled_evidence/);

    insertAttempt(db, "c-can", "a-disp", { state: "dispatched", dispatched: 10 });
    expect(() =>
      db.transaction("cancelled-update-no-evidence", () =>
        db.db
          .update(opAttempt)
          .set({ state: "cancelled", evidenceSha: null })
          .where(eq(opAttempt.id, "a-disp"))
          .run(),
      ),
    ).toThrow(/op_attempt_native_cancelled_evidence/);

    db.db
      .update(opAttempt)
      .set({ state: "cancelled", evidenceSha: "c".repeat(64) })
      .where(eq(opAttempt.id, "a-disp"))
      .run();
    expect(() =>
      db.transaction("cancelled-immutable-state", () =>
        db.db.update(opAttempt).set({ state: "failed" }).where(eq(opAttempt.id, "a-disp")).run(),
      ),
    ).toThrow(/op_attempt_outcome_immutable/);
    expect(() =>
      db.transaction("cancelled-immutable-sha", () =>
        db.db
          .update(opAttempt)
          .set({ evidenceSha: "d".repeat(64) })
          .where(eq(opAttempt.id, "a-disp"))
          .run(),
      ),
    ).toThrow(/op_attempt_outcome_immutable/);
  });

  test("CHECK: home_write enforces logical paths, tier, and undo_of invariants (Gate 4)", () => {
    const db = open(tempDb());
    for (const bad of ["C:foo", "C:\\foo", "G:\\bar", "a\\b", "/abs", "../escape", "a/../b"]) {
      expect(() =>
        db.raw
          .prepare(
            "INSERT INTO home_write (tier, home_id, rel_path, sha256, at_ms, by_json, state) VALUES ('user', 'home_x', ?, NULL, 1, '{}', 'applied')",
          )
          .run(bad),
      ).toThrow(/CHECK constraint failed: home_write_rel_path/);
    }
    expect(() =>
      db.raw
        .prepare(
          "INSERT INTO home_write (tier, home_id, rel_path, sha256, at_ms, by_json, state) VALUES ('user', ?, 'a.json', NULL, 1, '{}', 'applied')",
        )
        .run("C:\\Users\\pe"),
    ).toThrow(/CHECK constraint failed: home_write_home_id/);
    const projectWrite = db.raw.prepare(
      "INSERT INTO home_write (tier, home_id, public_home_id, rel_path, at_ms, by_json, state) VALUES (?, 'home_x', ?, 'a.json', 1, '{}', 'applied')",
    );
    for (const bad of [null, "", "home_x", "C:\\path", "a/b", "a".repeat(64) + "\0tail"])
      expect(() => projectWrite.run("project", bad)).toThrow(/home_write_public_id/);
    expect(() => projectWrite.run("user", "a".repeat(64))).toThrow(/home_write_public_id/);
    expect(() =>
      db.raw
        .prepare(
          "INSERT INTO home_write (tier, home_id, rel_path, sha256, at_ms, by_json, state) VALUES ('global', 'home_x', 'a.json', NULL, 1, '{}', 'applied')",
        )
        .run(),
    ).toThrow(/CHECK constraint failed: home_write_tier/);
    expect(() =>
      db.raw
        .prepare(
          "INSERT INTO home_write (seq, tier, home_id, rel_path, sha256, at_ms, by_json, state, undo_of_seq) VALUES (1, 'user', 'home_x', 'a.json', NULL, 1, '{}', 'applied', 1)",
        )
        .run(),
    ).toThrow(/CHECK constraint failed: home_write_undo_of/);
  });

  test.each([
    "INSERT INTO _pe_migrations VALUES ('retired', 2000)",
    "UPDATE _pe_schema SET fingerprint = 'stale'",
  ])("discard is exclusive, durable and fences pre-reset commands (%s)", (sql) => {
    const path = tempDb();
    const first = open(path);
    first.raw.exec("CREATE TABLE obsolete (id INTEGER);" + sql);
    expect(() => openPeDb(path)).toThrow(/locked|busy/i);
    first.raw.prepare("SELECT * FROM obsolete").all();
    first.close();
    const before = Date.now();
    const fresh = open(path);
    expect(fresh.epoch).not.toBe(first.epoch);
    expect(fresh.admission()).toEqual({ open: true });
    expect(() => fresh.raw.prepare("SELECT * FROM obsolete")).toThrow();
    const cutoff = fresh.discardedAt();
    expect(Date.parse(cutoff ?? "")).toBeGreaterThanOrEqual(before);
    fresh.close();
    const reopened = open(path);
    expect(reopened.epoch).toBe(fresh.epoch);
    expect(reopened.discardedAt()).toBe(cutoff);
    expect(reopened.admission()).toEqual({ open: true });
  });
});

describe("pe.db reset record", () => {
  test("a schema change stores when, why and which version reset it, and later opens keep it", () => {
    const path = tempDb();
    const first = open(path);
    expect(first.reset()).toBeNull();
    insertCommand(first, "before", "succeeded");
    first.raw.exec("UPDATE _pe_schema SET fingerprint = 'older'");
    first.close();
    const fresh = openPeDb(path, { version: () => "0.7.55" });
    opened.push(fresh);
    const reset = fresh.reset();
    expect(reset).toEqual({ atUtc: fresh.discardedAt(), why: "schema", version: "0.7.55" });
    expect(fresh.db.select({ n: count() }).from(command).get()).toEqual({ n: 0 });
    fresh.close();
    const later = openPeDb(path, { version: () => "0.7.56" });
    opened.push(later);
    expect(later.reset()).toEqual(reset);
  });
});

describe("pe.db discard-epoch fence", () => {
  test("a discard interrupted before its fence was written keeps its own reason and time", () => {
    const path = tempDb();
    const first = open(path);
    const before = readFileSync(first.fencePath, "utf8");
    first.raw.exec("UPDATE _pe_schema SET fingerprint = 'retired'");
    first.close();
    const fresh = open(path);
    const reset = fresh.reset();
    expect(reset).toMatchObject({ why: "schema" });
    fresh.raw.exec("INSERT INTO kv (ns, key, value) VALUES ('meta', 'fence_pending', '1')");
    fresh.close();
    writeFileSync(fresh.fencePath, before);
    const recovered = open(path);
    expect(recovered.admission()).toEqual({ open: true });
    expect(recovered.reset()).toEqual(reset);
    recovered.close();
    expect(open(path).reset()).toEqual(reset);
  });

  test("a first boot records no reset", () => {
    const db = open(tempDb());
    expect(db.admission()).toEqual({ open: true });
    expect(db.reset()).toBeNull();
    expect(db.discardedAt()).toBeNull();
  });

  const lost: Record<string, (path: string, fence: string) => void> = {
    "its folder was deleted": (path) => rmSync(dirname(path), { recursive: true }),
    "its fence was deleted": (_, fence) => rmSync(fence),
    "its fence is unreadable": (_, fence) => writeFileSync(fence, "not json"),
    "its fence is an old block record": (_, fence) =>
      writeFileSync(
        fence,
        JSON.stringify({ version: 1, blocked: "The discard fence was missing." }),
      ),
    "an older database was put back": (path) => {
      const copy = `${dirname(path)}-copy`;
      cpSync(dirname(path), copy, { recursive: true });
      rmSync(dirname(path), { recursive: true });
      open(path).close();
      rmSync(dirname(path), { recursive: true });
      renameSync(copy, dirname(path));
    },
  };
  for (const [state, lose] of Object.entries(lost))
    test(`the next open recovers when ${state}`, () => {
      const path = tempDb();
      const first = open(path);
      insertCommand(first, "c-kept", "succeeded", 100);
      first.close();
      lose(path, first.fencePath);

      const since = Date.now();
      const recovered = open(path);
      const reset = recovered.reset();
      expect(recovered.admission()).toEqual({ open: true });
      expect(reset).toMatchObject({ why: "fence" });
      expect(Date.parse(reset!.atUtc)).toBeGreaterThanOrEqual(since);
      expect(recovered.db.select({ id: command.id }).from(command).all()).toEqual(
        state === "its folder was deleted" ? [] : [{ id: "c-kept" }],
      );
      recovered.close();

      const settled = open(path);
      expect(settled.admission()).toEqual({ open: true });
      expect(settled.reset()).toEqual(reset);
    });

  test("a database an earlier version started beside another database's fence records the reset", () => {
    const path = tempDb();
    const first = open(path);
    const lostFence = readFileSync(first.fencePath, "utf8");
    first.close();
    rmSync(dirname(path), { recursive: true });
    const lockedOut = open(path);
    lockedOut.raw.exec(
      "DELETE FROM kv WHERE ns = 'meta' AND key LIKE 'discarded_%'; INSERT INTO kv (ns, key, value) VALUES ('meta', 'fence_pending', '1')",
    );
    lockedOut.close();
    writeFileSync(lockedOut.fencePath, lostFence);

    const since = Date.now();
    const recovered = open(path);
    const reset = recovered.reset();
    expect(recovered.admission()).toEqual({ open: true });
    expect(reset).toMatchObject({ why: "fence" });
    expect(Date.parse(reset!.atUtc)).toBeGreaterThanOrEqual(since);
    recovered.close();
    expect(open(path).reset()).toEqual(reset);
  });

  test("P30: a failed first boot never leaves an orphan fence that locks out the next open", () => {
    const pathAfterFence = tempDb();
    mkdirSync(dirname(pathAfterFence), { recursive: true });
    const seedAfter = new DatabaseSync(pathAfterFence);
    applyEmbeddedMigrations(seedAfter, PE_DB_MIGRATIONS, { expectedTriggers: PE_DB_TRIGGERS });
    seedAfter.exec(`
      CREATE TRIGGER fail_boot_fence_pending
      BEFORE DELETE ON kv
      WHEN OLD.ns = 'meta' AND OLD.key = 'fence_pending'
      BEGIN
        SELECT RAISE(ABORT, 'simulated boot failure after fence write');
      END;
    `);
    seedAfter.close();

    expect(() => openPeDb(pathAfterFence)).toThrow(/simulated boot failure/);

    const cleanAfter = new DatabaseSync(pathAfterFence);
    cleanAfter.exec("DROP TRIGGER fail_boot_fence_pending;");
    cleanAfter.close();

    const recoveredAfter = open(pathAfterFence);
    expect(recoveredAfter.admission()).toEqual({ open: true });

    const pathBeforeEpoch = tempDb();
    mkdirSync(dirname(pathBeforeEpoch), { recursive: true });
    const seedBefore = new DatabaseSync(pathBeforeEpoch);
    applyEmbeddedMigrations(seedBefore, PE_DB_MIGRATIONS, { expectedTriggers: PE_DB_TRIGGERS });
    seedBefore.exec(`
      CREATE TRIGGER fail_boot_epoch
      BEFORE INSERT ON kv
      WHEN NEW.ns = 'meta' AND NEW.key = 'epoch'
      BEGIN
        SELECT RAISE(ABORT, 'simulated boot failure before epoch commit');
      END;
    `);
    seedBefore.close();

    expect(() => openPeDb(pathBeforeEpoch)).toThrow(/simulated boot failure/);
    const expectedFence = join(dirname(dirname(pathBeforeEpoch)), "database.pe.db.epoch");
    expect(existsSync(expectedFence)).toBe(false);

    const cleanBefore = new DatabaseSync(pathBeforeEpoch);
    cleanBefore.exec("DROP TRIGGER fail_boot_epoch;");
    cleanBefore.close();

    const recoveredBefore = open(pathBeforeEpoch);
    expect(recoveredBefore.admission()).toEqual({ open: true });
  });

  test.skipIf(process.platform === "win32")(
    "C8a: unwritable fence fails closed and recovers when writable on first boot",
    () => {
      const transientPath = tempDb();
      const baseDir = dirname(dirname(transientPath));
      mkdirSync(dirname(transientPath), { recursive: true });
      chmodSync(baseDir, 0o555);
      let blocked: PeDb | undefined;
      try {
        blocked = openPeDb(transientPath);
        expect(blocked.admission()).toEqual({
          open: false,
          reason: `Pe.Tools cannot save its safety record at ${blocked.fencePath}. The disk may be full or the folder may be read-only. Fix that, then choose Quit host in the tray and open Pe.Tools Tray again.`,
        });
        expect(existsSync(blocked.fencePath)).toBe(false);
      } finally {
        blocked?.close();
        chmodSync(baseDir, 0o755);
      }
      const recovered = open(transientPath);
      expect(recovered.admission()).toEqual({ open: true });
      expect(existsSync(recovered.fencePath)).toBe(true);
    },
  );

  test("C8b: normal boot flushes + renames + fsyncs parent dir", () => {
    const normalPath = tempDb();
    const ops: string[] = [];
    let tempWritten: string | undefined;
    let dirFdOpened: number | undefined;
    const recordingFs: FenceFs = {
      writeFileSync(file, data, options) {
        tempWritten = String(file);
        const flag = typeof options === "object" && options ? options.flag : undefined;
        const flush = typeof options === "object" && options ? options.flush : undefined;
        ops.push(`write:${flag}:${String(flush)}`);
        writeFileSync(file, data, options);
      },
      renameSync(oldPath, newPath) {
        ops.push(`rename:${String(oldPath) === tempWritten}:${String(newPath)}`);
        renameSync(oldPath, newPath);
      },
      rmSync(target, options) {
        rmSync(target, options);
      },
      openSync(target, flags) {
        const fd = openSync(target, flags);
        dirFdOpened = fd;
        ops.push(`openDir:${String(target)}`);
        return fd;
      },
      fsyncSync(fd) {
        ops.push(`fsyncDir:${fd === dirFdOpened}`);
        fsyncSync(fd);
      },
      closeSync(fd) {
        ops.push(`closeDir:${fd === dirFdOpened}`);
        closeSync(fd);
      },
    };
    const db = openPeDb(normalPath, { fenceFs: recordingFs });
    opened.push(db);
    expect(db.admission()).toEqual({ open: true });
    expect(tempWritten).toBeDefined();
    expect(tempWritten).not.toBe(db.fencePath);
    expect(tempWritten).toMatch(/\.epoch\.\d+\.[0-9a-f-]+\.tmp$/);
    if (process.platform !== "win32") {
      expect(ops).toEqual([
        "write:wx:true",
        `rename:true:${db.fencePath}`,
        `openDir:${dirname(db.fencePath)}`,
        "fsyncDir:true",
        "closeDir:true",
      ]);
    } else {
      expect(ops).toEqual(["write:wx:true", `rename:true:${db.fencePath}`]);
    }
  });

  test("Q4: post-rename parent-dir fsync failure keeps fence_pending until a later open succeeds fsyncSync", () => {
    if (process.platform === "win32") return;
    const path = tempDb();
    let failFsync = true;
    let fsyncCalls = 0;
    const faultFs: FenceFs = {
      writeFileSync,
      renameSync,
      rmSync,
      openSync,
      fsyncSync(fd) {
        fsyncCalls++;
        if (failFsync)
          throw Object.assign(new Error("EIO: simulated dir fsync failure"), { code: "EIO" });
        fsyncSync(fd);
      },
      closeSync,
    };

    const first = openPeDb(path, { fenceFs: faultFs });
    expect(first.admission()).toMatchObject({ open: false });
    expect(existsSync(first.fencePath)).toBe(true);
    expect(
      first.db.select({ value: kv.value }).from(kv).where(eq(kv.key, "fence_pending")).get(),
    ).toEqual({ value: "1" });
    expect(fsyncCalls).toBe(1);
    first.close();

    const second = openPeDb(path, { fenceFs: faultFs });
    expect(second.admission()).toMatchObject({ open: false });
    expect(fsyncCalls).toBe(2);
    expect(
      second.db.select({ value: kv.value }).from(kv).where(eq(kv.key, "fence_pending")).get(),
    ).toEqual({ value: "1" });
    second.close();

    failFsync = false;
    const third = openPeDb(path, { fenceFs: faultFs });
    opened.push(third);
    expect(third.admission()).toEqual({ open: true });
    expect(fsyncCalls).toBe(3);
    expect(
      third.db.select({ value: kv.value }).from(kv).where(eq(kv.key, "fence_pending")).get(),
    ).toBeUndefined();
  });
});

describe("pe.db Work rows (Gate 4)", () => {
  const seedSubject = (db: PeDb) =>
    db.db
      .insert(subject)
      .values({
        kind: "fans",
        scopeKey: "fans/document:A",
        revision: 1,
        sink: "work",
        docJson: JSON.stringify({ ratedEsp: {} }),
        updatedMs: 1,
      })
      .returning({ id: subject.id })
      .get().id;
  const insertEdit = (db: PeDb, subjectId: number, ord: number, record: unknown) =>
    db.db
      .insert(workEdit)
      .values({
        subjectId,
        ord,
        revision: 1,
        base: 0,
        by: "human",
        recordJson: JSON.stringify(record),
      })
      .run();
  const edit = { kind: "apply", actor: { kind: "human", via: "local" }, at: 1, changes: [] };

  test("CHECK: a work_edit record must carry a changes array and an integer at (P-111)", () => {
    const db = open(tempDb());
    const id = seedSubject(db);
    insertEdit(db, id, 0, edit);
    const { changes: _, ...missingChanges } = edit;
    for (const [ord, record] of [
      missingChanges,
      { ...edit, changes: { path: ["a"] } },
      { ...edit, changes: "[]" },
      { ...edit, at: 1.5 },
      { ...edit, at: "2026-12-12T00:00:00.000Z" },
      (({ at: _at, ...rest }) => rest)(edit),
      { write: { revision: 1, base: 0, by: { kind: "human" }, patches: [] }, after: {} },
    ].entries())
      expect(check(() => insertEdit(db, id, ord + 1, record))).toThrow(/CHECK constraint failed/);
    expect(db.db.select({ n: count() }).from(workEdit).get()).toEqual({ n: 1 });
  });

  test("CHECK: a subject carries no schema stamp and no retired history flag", () => {
    const db = open(tempDb());
    const columns = (db.raw.prepare("PRAGMA table_info(subject)").all() as { name: string }[]).map(
      (column) => column.name,
    );
    expect(columns).not.toContain("schema_version");
    expect(columns).not.toContain("history");
  });

  test("decodeSafeInteger converts safe bigint/number and rejects unsafe values loudly", () => {
    expect(decodeSafeInteger(0n)).toBe(0);
    expect(decodeSafeInteger(42n)).toBe(42);
    expect(decodeSafeInteger(BigInt(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
    expect(decodeSafeInteger(BigInt(Number.MIN_SAFE_INTEGER))).toBe(Number.MIN_SAFE_INTEGER);
    expect(decodeSafeInteger(123)).toBe(123);
    expect(() => decodeSafeInteger(BigInt(Number.MAX_SAFE_INTEGER) + 1n)).toThrow(RangeError);
    expect(() => decodeSafeInteger(BigInt(Number.MIN_SAFE_INTEGER) - 1n)).toThrow(RangeError);
    expect(() => decodeSafeInteger(1.5)).toThrow(RangeError);
    expect(() => decodeSafeInteger("42")).toThrow(TypeError);
  });

  test("evidence table enforces CHECK invariants and upgrades cleanly from 0002_runs", () => {
    const path = tempDb();
    mkdirSync(dirname(path), { recursive: true });
    const seed = new DatabaseSync(path);
    applyEmbeddedMigrations(seed, PE_DB_MIGRATIONS.slice(0, 2), {
      expectedTriggers: PE_DB_TRIGGERS,
    });
    seed
      .prepare(
        "INSERT INTO run (id, created_ms, status, receipt_json) VALUES ('run-1', 1000, 'succeeded', '{}')",
      )
      .run();
    seed.close();

    const upgraded = open(path);
    expect(upgraded.reset()).toBeNull();
    expect(upgraded.raw.prepare("SELECT id FROM run").all()).toEqual([{ id: "run-1" }]);

    upgraded.db
      .insert(peDbSchema.evidence)
      .values({
        id: "ev-1",
        sha256: "b".repeat(64),
        kind: "model",
        access: "shared",
        mimeType: "image/png",
        bytes: 128,
        width: 800,
        height: 600,
        modelBoundsJson: JSON.stringify({ minX: 0, minY: 0, maxX: 100, maxY: 80, units: "ft" }),
        documentKey: "doc:1",
        revision: "rev-1",
        sourceLabel: "Level 1 Mechanical",
        annotationsJson: null,
        createdAt: "2026-12-30T00:00:00.000Z",
        runId: "run-1",
      })
      .run();

    expect(() =>
      upgraded.raw
        .prepare(
          "INSERT INTO evidence (id, sha256, kind, access, mime_type, bytes, source_label, created_at) VALUES ('ev-bad-kind', ?, 'other', 'shared', 'image/png', 10, 'x', '2026-12-30T00:00:00.000Z')",
        )
        .run("b".repeat(64)),
    ).toThrow(/CHECK constraint failed: evidence_kind/);
    expect(() =>
      upgraded.raw
        .prepare(
          "INSERT INTO evidence (id, sha256, kind, access, mime_type, bytes, source_label, created_at) VALUES ('ev-bad-access', ?, 'pixels', 'public', 'image/png', 10, 'x', '2026-12-30T00:00:00.000Z')",
        )
        .run("b".repeat(64)),
    ).toThrow(/CHECK constraint failed: evidence_access/);
    expect(() =>
      upgraded.raw
        .prepare(
          "INSERT INTO evidence (id, sha256, kind, access, mime_type, bytes, source_label, created_at) VALUES ('ev-bad-sha', 'short', 'pixels', 'owner-local', 'image/png', 10, 'x', '2026-12-30T00:00:00.000Z')",
        )
        .run(),
    ).toThrow(/CHECK constraint failed: evidence_sha256/);
  });

  test("0003_evidence upgrades non-destructively to 0004_seven_nouns and document_lineage survives >50k host_fact pruning", () => {
    const path = tempDb();
    mkdirSync(dirname(path), { recursive: true });
    const seed = new DatabaseSync(path);
    applyEmbeddedMigrations(seed, PE_DB_MIGRATIONS.slice(0, 3), {
      expectedTriggers: PE_DB_TRIGGERS,
    });
    seed
      .prepare(
        "INSERT INTO document_lineage (lineage_id, landed_ms, settled_ms) VALUES ('work-lineage-1', 1000, NULL)",
      )
      .run();
    seed
      .prepare(
        "INSERT INTO evidence (id, sha256, kind, access, mime_type, bytes, source_label, created_at) VALUES ('ev-keep', ?, 'pixels', 'shared', 'image/png', 42, 'kept', '2026-12-30T00:00:00.000Z')",
      )
      .run("c".repeat(64));
    seed.close();

    const upgraded = open(path);
    expect(upgraded.reset()).toBeNull();
    expect(upgraded.raw.prepare("SELECT id FROM evidence").all()).toEqual([{ id: "ev-keep" }]);
    expect(
      upgraded.raw
        .prepare("SELECT lineage_id FROM document_lineage WHERE settled_ms IS NULL")
        .all(),
    ).toEqual([{ lineage_id: "work-lineage-1" }]);

    upgraded.db
      .insert(peDbSchema.documentLineage)
      .values({
        lineageId: 'lifetime:["inc-1","1"]',
        landedMs: 2000,
        settledMs: 2000,
        kind: "lifetime",
        documentKey: "doc:survives-prune",
        payloadJson: JSON.stringify({ kind: "document-lifecycle", next: "doc:survives-prune" }),
      })
      .run();

    upgraded.transaction("bulk-host-fact-prune", () => {
      const insertFact = upgraded.raw.prepare(
        "INSERT INTO host_fact (kind, payload_json, created_ms) VALUES ('reading', '{}', ?)",
      );
      for (let i = 0; i < 50_050; i++) insertFact.run(i);
      upgraded.raw
        .prepare("DELETE FROM host_fact WHERE seq <= (SELECT MAX(seq) - 50000 FROM host_fact)")
        .run();
    });

    expect(upgraded.raw.prepare("SELECT COUNT(*) AS n FROM host_fact").get()).toEqual({
      n: 50_000,
    });
    expect(
      upgraded.db
        .select({ documentKey: peDbSchema.documentLineage.documentKey })
        .from(peDbSchema.documentLineage)
        .where(eq(peDbSchema.documentLineage.lineageId, 'lifetime:["inc-1","1"]'))
        .get(),
    ).toEqual({ documentKey: "doc:survives-prune" });

    for (const [table, sqlText] of [
      ["place", "INSERT INTO place (id, ord, payload_json) VALUES ('p1', 0, '{')"],
      [
        "pointer",
        "INSERT INTO pointer (id, thread_id, ord, payload_json) VALUES ('pt1', 't1', 0, '{')",
      ],
      ["notice", "INSERT INTO notice (id, revision) VALUES ('n1', -1)"],
      [
        "activity",
        "INSERT INTO activity (source, entry_key, at_ms, payload_json) VALUES ('tray', 'k1', 1, '{')",
      ],
      [
        "machine",
        "INSERT INTO machine (kind, key, value_json, updated_ms) VALUES ('k', 'v', '{', 1)",
      ],
    ] as const) {
      expect(() => upgraded.raw.prepare(sqlText).run(), table).toThrow(/CHECK constraint failed/);
    }
  });
});
