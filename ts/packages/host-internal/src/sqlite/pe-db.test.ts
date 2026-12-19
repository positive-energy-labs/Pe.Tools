import { count, eq } from "drizzle-orm";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
  resetPeDbDiscardFenceOffline,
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
      fingerprint: "4f66df4aed42af8161bc178a77141bcc36ada822ce8d9ea80a284ac297bf0188",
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
    // Rewriting the same outcome (an idempotent upsert) is not a change.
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
    // The guard is the migrator's own: verified even when no migration is pending.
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
    // Dispatched native cancelled without evidence MUST abort on INSERT and UPDATE.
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

    // With evidence, dispatched cancelled succeeds and becomes immutable.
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
    // C1: invalid tier is rejected by home_write_tier CHECK.
    expect(() =>
      db.raw
        .prepare(
          "INSERT INTO home_write (tier, home_id, rel_path, sha256, at_ms, by_json, state) VALUES ('global', 'home_x', 'a.json', NULL, 1, '{}', 'applied')",
        )
        .run(),
    ).toThrow(/CHECK constraint failed: home_write_tier/);
    // C2: undo_of_seq must strictly precede seq (home_write_undo_of CHECK).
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

describe("pe.db discard-epoch fence", () => {
  test("a committed discard retries only its own interrupted fence replacement", () => {
    const path = tempDb();
    const first = open(path);
    const epoch = first.epoch;
    first.raw.exec("UPDATE _pe_schema SET fingerprint = 'retired'");
    first.close();
    const fresh = open(path);
    const cutoff = fresh.discardedAt();
    // Restore the exact durable state between SQLite commit and fence publication.
    fresh.raw
      .prepare("INSERT INTO kv (ns, key, value) VALUES ('meta', 'fence_pending', ?)")
      .run("replace:" + epoch);
    fresh.close();
    writeFileSync(fresh.fencePath, JSON.stringify({ version: 1, epoch: "unrelated" }));
    const blocked = open(path);
    expect(blocked.admission()).toMatchObject({ open: false });
    blocked.close();
    writeFileSync(fresh.fencePath, JSON.stringify({ version: 1, epoch }));
    const recovered = open(path);
    expect(recovered.admission()).toEqual({ open: true });
    expect(recovered.discardedAt()).toBe(cutoff);
    recovered.close();
    expect(open(path).admission()).toEqual({ open: true });
  });

  test("a discarded pe.db keeps command admission closed until an operator resets the fence", () => {
    const path = tempDb();
    const first = open(path);
    expect(first.admission()).toEqual({ open: true });
    expect(dirname(first.fencePath)).toBe(dirname(dirname(path)));
    expect(existsSync(first.fencePath)).toBe(true);
    const epoch = first.epoch;
    first.close();
    rmSync(dirname(path), { recursive: true });

    const fresh = open(path);
    expect(fresh.epoch).not.toBe(epoch);
    expect(fresh.admission()).toMatchObject({ open: false });
    expect(fresh.discardedAt()).toBeNull();
    fresh.close();
    // Reopening does not forget: the fence still names the discarded database.
    const reopened = open(path);
    expect(reopened.admission()).toMatchObject({ open: false });
    reopened.resetDiscardFence();
    expect(reopened.admission()).toEqual({ open: true });
    expect(reopened.discardedAt()).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    reopened.close();
    expect(open(path).admission()).toEqual({ open: true });
  });

  test("an unreadable or lost external fence closes admission until the offline reset door runs", () => {
    const path = tempDb();
    const db = open(path);
    const fence = db.fencePath;
    const epoch = db.epoch;
    db.close();
    writeFileSync(fence, "not json");
    const unreadable = open(path);
    expect(unreadable.admission()).toMatchObject({ open: false });
    unreadable.close();
    rmSync(fence);
    const missing = open(path);
    expect(missing.admission()).toMatchObject({ open: false });
    expect(existsSync(fence)).toBe(true);
    missing.close();

    // Offline reset door reopens admission cleanly.
    const reset = resetPeDbDiscardFenceOffline(path);
    expect(reset.epoch).toBe(epoch);
    expect(reset.discardedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const reopened = open(path);
    expect(reopened.admission()).toEqual({ open: true });
    expect(reopened.discardedAt()).toBe(reset.discardedAt);
    reopened.close();

    // Deleting the whole DB directory stays blocked by the external fence.
    rmSync(dirname(path), { recursive: true, force: true });
    expect(open(path).admission()).toMatchObject({ open: false });
  });

  test("P30: a failed first boot never leaves an orphan fence that locks out the next open", () => {
    // Failure 1: abort on fence_pending delete (after writeFence succeeded).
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

    // Failure 2: abort inside boot before epoch commits — no fence file may be written at all.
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

  // Windows ignores directory modes, and the Windows ACL case is owed on kp-pc (windows-desk).
  test.skipIf(process.platform === "win32")(
    "C8a: unwritable fence fails closed and recovers when writable on first boot",
    () => {
      // Transient unwritable fence directory on first boot: fails closed now, recovers next boot.
      const transientPath = tempDb();
      const baseDir = dirname(dirname(transientPath));
      mkdirSync(dirname(transientPath), { recursive: true });
      chmodSync(baseDir, 0o555);
      let blocked: PeDb | undefined;
      try {
        blocked = openPeDb(transientPath);
        expect(blocked.admission()).toMatchObject({ open: false });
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
    // Normal boot writes a unique temp file with flush:true, renames it, and fsyncs parent dir.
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

  test("P31: offline reset door refuses against a live writer without sweeping dispatched attempts, and resets offline without sweeping", () => {
    const path = tempDb();
    const live = openPeDb(path);
    insertCommand(live, "c-live", "running", 100);
    insertAttempt(live, "c-live", "s-live", { state: "dispatched", dispatched: 100 });

    // 1. Live writer open (same process and child process): reset door MUST refuse and leave dispatched untouched.
    expect(() => resetPeDbDiscardFenceOffline(path)).toThrow(/another process has .* open|locked/i);
    const scriptPath = resolve(
      import.meta.dirname,
      "../../../../apps/host/scripts/pe-db-reset-fence.ts",
    );
    const child = spawnSync(
      process.execPath,
      [
        "--disable-warning=DEP0205",
        "--import",
        "jiti/register",
        scriptPath,
        path,
        "--accept-discard",
      ],
      { encoding: "utf8" },
    );
    expect(child.status).not.toBe(0);
    expect(
      live.db
        .select({ state: opAttempt.state })
        .from(opAttempt)
        .where(eq(opAttempt.id, "s-live"))
        .get(),
    ).toEqual({ state: "dispatched" });

    // 2. Host stops, external fence is lost: offline reset reopens fence WITHOUT sweeping dispatched attempts.
    const fence = live.fencePath;
    live.close();
    rmSync(fence);

    const reset = resetPeDbDiscardFenceOffline(path);
    expect(reset.discardedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // Verify directly via raw SQLite before openPeDb runs its boot sweep: s-live is STILL dispatched!
    const inspect = new DatabaseSync(path);
    expect(inspect.prepare("SELECT state FROM op_attempt WHERE id = 's-live'").get()).toEqual({
      state: "dispatched",
    });
    inspect.close();

    const afterReset = open(path);
    expect(afterReset.admission()).toEqual({ open: true });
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

    // Boot 1: rename succeeds (fence file now exists on disk), but dir fsync fails -> closed, fence_pending='1'.
    const first = openPeDb(path, { fenceFs: faultFs });
    expect(first.admission()).toMatchObject({ open: false });
    expect(existsSync(first.fencePath)).toBe(true);
    expect(
      first.db.select({ value: kv.value }).from(kv).where(eq(kv.key, "fence_pending")).get(),
    ).toEqual({ value: "1" });
    expect(fsyncCalls).toBe(1);
    first.close();

    // Boot 2: dir fsync STILL failing -> must re-run fsyncSync, stay closed, and NOT clear fence_pending!
    const second = openPeDb(path, { fenceFs: faultFs });
    expect(second.admission()).toMatchObject({ open: false });
    expect(fsyncCalls).toBe(2);
    expect(
      second.db.select({ value: kv.value }).from(kv).where(eq(kv.key, "fence_pending")).get(),
    ).toEqual({ value: "1" });
    second.close();

    // Boot 3: dir fsync succeeds -> runs fsyncSync, clears fence_pending, and opens admission!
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
  const seedSubject = (db: PeDb, schemaVersion = 1) =>
    db.db
      .insert(subject)
      .values({
        kind: "fans",
        scopeKey: "fans/document:A",
        revision: 1,
        schemaVersion,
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
      // The retired whole-document envelope shape cannot land.
      { write: { revision: 1, base: 0, by: { kind: "human" }, patches: [] }, after: {} },
    ].entries())
      expect(check(() => insertEdit(db, id, ord + 1, record))).toThrow(/CHECK constraint failed/);
    expect(db.db.select({ n: count() }).from(workEdit).get()).toEqual({ n: 1 });
  });

  test("CHECK: a subject carries its schema stamp, never the retired history flag", () => {
    const db = open(tempDb());
    expect(check(() => seedSubject(db, 0))).toThrow(/CHECK constraint failed/);
    const columns = (db.raw.prepare("PRAGMA table_info(subject)").all() as { name: string }[]).map(
      (column) => column.name,
    );
    expect(columns).toContain("schema_version");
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
});
