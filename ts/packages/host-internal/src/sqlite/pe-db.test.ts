import { count, eq } from "drizzle-orm";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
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
  persistedReceiptSchema,
  scheduleGridDocumentSchema,
  type ActionStep,
} from "@pe/host-contracts/agent";
import {
  PeSqliteError,
  toPeSqliteError,
  PE_DB_MIGRATIONS,
  PE_DB_TRIGGERS,
  applyEmbeddedMigrations,
  decodeSafeInteger,
  moveSubjects,
  MAX_SAVED_BYTES,
  openPeDb,
  peDbFencePath,
  peDbRouteDocumentStore,
  readSubject,
  resetPeDbDiscardFenceOffline,
  peDbSchema,
  type FenceFs,
  type PeDb,
} from "./index.ts";
import { desktopHomeId } from "./pe-db.migrations.ts";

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
    kind?: typeof opAttempt.$inferInsert.kind;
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
      kind: input.kind ?? "native",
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
    // A file step's outcome is the host's own; it is not SDK evidence-bound.
    insertAttempt(db, "c", "f1", { kind: "file", state: "succeeded" });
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
});

describe("pe.db discard-epoch fence", () => {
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

  test("an unreadable or lost external fence closes admission", () => {
    const path = tempDb();
    const db = open(path);
    const fence = db.fencePath;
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
    rmSync(dirname(path), { recursive: true, force: true });
    expect(open(path).admission()).toMatchObject({ open: false });
  });

  test("the previous colocated epoch moves out without reopening a replaced database", () => {
    const path = tempDb();
    const db = open(path);
    db.db.delete(kv).where(eq(kv.key, "fence_external")).run();
    const fence = db.fencePath;
    const epoch = db.epoch;
    db.close();
    renameSync(fence, `${path}.epoch`);
    const upgraded = open(path);
    expect(upgraded.epoch).toBe(epoch);
    expect(upgraded.admission()).toEqual({ open: true });
    expect(existsSync(fence)).toBe(true);
    expect(existsSync(`${path}.epoch`)).toBe(false);
  });
  test("an old mismatching fence still blocks after its whole directory is discarded", () => {
    const path = tempDb();
    const db = open(path);
    db.db.delete(kv).where(eq(kv.key, "fence_external")).run();
    const fence = db.fencePath;
    db.close();
    rmSync(fence);
    writeFileSync(`${path}.epoch`, JSON.stringify({ version: 1, epoch: "previous-db" }));
    const replacement = open(path);
    expect(replacement.admission()).toMatchObject({ open: false });
    expect(existsSync(fence)).toBe(true);
    replacement.close();
    rmSync(dirname(path), { recursive: true });
    expect(open(path).admission()).toMatchObject({ open: false });
  });

  test("P30: a failed first boot never leaves an orphan fence that locks out the next open", () => {
    // Failure 1: abort on fence_external insert (after writeFence in the buggy pre-fix order).
    const pathAfterFence = tempDb();
    mkdirSync(dirname(pathAfterFence), { recursive: true });
    const seedAfter = new DatabaseSync(pathAfterFence);
    applyEmbeddedMigrations(seedAfter, PE_DB_MIGRATIONS, { expectedTriggers: PE_DB_TRIGGERS });
    seedAfter.exec(`
      CREATE TRIGGER fail_boot_fence_external
      BEFORE INSERT ON kv
      WHEN NEW.ns = 'meta' AND NEW.key = 'fence_external'
      BEGIN
        SELECT RAISE(ABORT, 'simulated boot failure after fence write');
      END;
    `);
    seedAfter.close();

    expect(() => openPeDb(pathAfterFence)).toThrow(/simulated boot failure/);

    const cleanAfter = new DatabaseSync(pathAfterFence);
    cleanAfter.exec("DROP TRIGGER fail_boot_fence_external;");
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
});

describe("pe.db pre-slice upgrade (P29(c) / P33)", () => {
  const preSliceDdl = readFileSync(
    new URL("./fixtures/pre-slice-0001.sql", import.meta.url),
    "utf8",
  );
  const uuid = (n: number) => `10000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;

  const receiptJson = (
    commandId: string,
    receiptId: string,
    n: number,
    state: "succeeded" | "running",
    step: Record<string, unknown>,
  ) =>
    JSON.stringify(
      persistedReceiptSchema.parse({
        schema: 1,
        id: receiptId,
        revision: 1,
        at: "2026-12-08T12:00:00Z",
        stamp: null,
        join: { actionId: uuid(n * 10 + 1), requestId: uuid(n * 10 + 2) },
        body: {
          kind: "action",
          value: {
            id: commandId,
            key: String(step.key),
            state,
            ...(state === "succeeded" ? { result: { ok: true } } : {}),
            caller: { kind: "human", via: "local" },
            basis: null,
            effects: [],
            consumes: [],
            claims: [],
            target: { kind: "host" },
            input: {},
            steps: [step],
            prepared: { state: "unprepared" },
            recovery: [],
            retirements: "none",
            startedAt: "2026-12-08T12:00:00Z",
          },
        },
      }),
    );

  test("P33: migrating a pre-slice pe.db preserves bridge and SDK terminal states, opens dispatched attempts, and keeps epoch", () => {
    const path = tempDb();
    mkdirSync(dirname(path), { recursive: true });
    const preEpoch = "pre-slice-epoch-820519553";
    const raw = new DatabaseSync(path);
    raw.exec(`
      CREATE TABLE _pe_migrations (id TEXT PRIMARY KEY, applied_ms INTEGER NOT NULL);
      INSERT INTO _pe_migrations (id, applied_ms) VALUES ('0001_pe_db', 1000);
    `);
    raw.exec(preSliceDdl);
    raw.prepare("INSERT INTO kv (ns, key, value) VALUES ('meta', 'epoch', ?)").run(preEpoch);
    writeFileSync(
      `${path}.epoch`,
      JSON.stringify({ version: 1, epoch: preEpoch, at: "2026-12-08T12:00:00Z" }),
    );

    const bridgeStep: ActionStep = {
      id: "step-bridge-1",
      key: "fans.apply",
      kind: "native",
      input: {},
      transport: "bridge",
      bridgeReply: "touched",
      touched: { kind: "wrote", transactions: ["apply 1"], added: 1, modified: 0, deleted: 0 },
      dispatchedAt: "2026-12-08T12:00:01Z",
      state: "succeeded",
      result: { applied: true },
    };
    const sdkStep = {
      id: "step-sdk-1",
      key: "instances.start",
      kind: "native",
      input: { argv: ["session", "start", "--request-id", "<request-id>", "--json"] },
      transport: "sdk",
      dispatchedAt: "2026-12-08T12:00:02Z",
      state: "succeeded",
      result: { state: "ok", requestId: "step-sdk-1", id: "acc-r1" },
    };
    const dispatchedStep = {
      id: "step-dispatched-1",
      key: "instances.open",
      kind: "native",
      input: { argv: ["doc", "open", "--request-id", "<request-id>", "--json"] },
      transport: "sdk",
      dispatchedAt: "2026-12-08T12:00:03Z",
      state: "running",
    };

    const insertCmd = raw.prepare(`
      INSERT INTO command (id, receipt_id, revision, key, intent_sha, state, dispatched_ms, receipt_json, first_seq, created_ms, updated_ms)
      VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, 1000, 1000)
    `);
    const insertStep = raw.prepare(`
      INSERT INTO op_attempt (command_id, id, ord, kind, op_key, incarnation, state, dispatched_ms, evidence_sha)
      VALUES (?, ?, 0, 'native', ?, 'pre-slice-incarnation', ?, ?, ?)
    `);

    const oldBridgeSha = "1".repeat(64);
    const oldSdkSha = "2".repeat(64);
    const rBridge = uuid(100);
    const rSdk = uuid(200);
    const rDispatched = uuid(300);
    insertCmd.run(
      "cmd-bridge",
      rBridge,
      "fans.apply",
      "a".repeat(64),
      "succeeded",
      1001,
      receiptJson("cmd-bridge", rBridge, 1, "succeeded", bridgeStep),
      1,
    );
    insertStep.run("cmd-bridge", bridgeStep.id, bridgeStep.key, "succeeded", 1001, oldBridgeSha);

    insertCmd.run(
      "cmd-sdk",
      rSdk,
      "instances.start",
      "b".repeat(64),
      "succeeded",
      1002,
      receiptJson("cmd-sdk", rSdk, 2, "succeeded", sdkStep),
      2,
    );
    insertStep.run("cmd-sdk", sdkStep.id, sdkStep.key, "succeeded", 1002, oldSdkSha);

    insertCmd.run(
      "cmd-dispatched",
      rDispatched,
      "instances.open",
      "c".repeat(64),
      "running",
      1003,
      receiptJson("cmd-dispatched", rDispatched, 3, "running", dispatchedStep),
      3,
    );
    insertStep.run(
      "cmd-dispatched",
      dispatchedStep.id,
      dispatchedStep.key,
      "dispatched",
      1003,
      null,
    );

    // Populate pre-slice shadow tables to verify 0002 drops them cleanly.
    raw
      .prepare("INSERT INTO place (document_key, title, updated_ms) VALUES ('doc:1', 'A', 1000)")
      .run();
    raw
      .prepare(
        "INSERT INTO command_claim (command_id, ord, kind, claim_json) VALUES ('cmd-bridge', 0, 'slot', '{}')",
      )
      .run();
    raw.close();

    const migrated = open(path);
    expect(migrated.epoch).toBe(preEpoch);
    expect(migrated.admission()).toEqual({ open: true });
    expect(existsSync(migrated.fencePath)).toBe(true);
    expect(existsSync(`${path}.epoch`)).toBe(false);
    expect(
      migrated.db.select({ value: kv.value }).from(kv).where(eq(kv.key, "epoch")).get(),
    ).toEqual({ value: preEpoch });

    const tables = (
      migrated.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
        name: string;
      }[]
    ).map((row) => row.name);
    for (const dropped of ["command_claim", "command_consumes", "work_edit_path", "place"])
      expect(tables).not.toContain(dropped);

    const commands = new Map(
      migrated.db
        .select({ id: command.id, state: command.state })
        .from(command)
        .all()
        .map((row) => [row.id, row.state]),
    );
    expect(commands.get("cmd-bridge")).toBe("succeeded");
    expect(commands.get("cmd-sdk")).toBe("succeeded");
    expect(commands.get("cmd-dispatched")).toBe("running");

    const attempts = new Map(
      migrated.db
        .select({
          commandId: opAttempt.commandId,
          state: opAttempt.state,
          dispatchedMs: opAttempt.dispatchedMs,
          evidenceSha: opAttempt.evidenceSha,
        })
        .from(opAttempt)
        .all()
        .map((row) => [row.commandId, row]),
    );
    expect(attempts.get("cmd-bridge")).toEqual({
      commandId: "cmd-bridge",
      state: "succeeded",
      dispatchedMs: 1001,
      evidenceSha: oldBridgeSha,
    });
    expect(attempts.get("cmd-sdk")).toEqual({
      commandId: "cmd-sdk",
      state: "succeeded",
      dispatchedMs: 1002,
      evidenceSha: oldSdkSha,
    });
    expect(attempts.get("cmd-dispatched")).toEqual({
      commandId: "cmd-dispatched",
      state: "open",
      dispatchedMs: 1003,
      evidenceSha: null,
    });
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

  test("P30r: an un-migrated pre-slice pe.db missing BOTH fences refuses admission until the offline reset door runs", () => {
    const path = tempDb();
    mkdirSync(dirname(path), { recursive: true });
    const preEpoch = "pre-slice-lost-both-fences";
    const raw = new DatabaseSync(path);
    raw.exec(`
      CREATE TABLE _pe_migrations (id TEXT PRIMARY KEY, applied_ms INTEGER NOT NULL);
      INSERT INTO _pe_migrations (id, applied_ms) VALUES ('0001_pe_db', 1000);
    `);
    raw.exec(preSliceDdl);
    raw.prepare("INSERT INTO kv (ns, key, value) VALUES ('meta', 'epoch', ?)").run(preEpoch);
    raw.close();

    // Neither `${path}.epoch` nor external fence exists.
    expect(existsSync(`${path}.epoch`)).toBe(false);
    expect(existsSync(peDbFencePath(path))).toBe(false);

    const refused = openPeDb(path);
    expect(refused.admission()).toMatchObject({ open: false });
    refused.close();

    // Reopening stays refused until operator runs the offline reset door.
    const stillRefused = openPeDb(path);
    expect(stillRefused.admission()).toMatchObject({ open: false });
    stillRefused.close();

    // Offline reset door reopens admission cleanly.
    const reset = resetPeDbDiscardFenceOffline(path);
    expect(reset.epoch).toBe(preEpoch);
    expect(reset.discardedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const reopened = open(path);
    expect(reopened.epoch).toBe(preEpoch);
    expect(reopened.admission()).toEqual({ open: true });
    expect(reopened.discardedAt()).toBe(reset.discardedAt);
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

  test("0002 triggers: NEW dispatched cancelled rows require evidence, legacy cancelled sibling upsert succeeds, and cancelled rows with evidence are immutable", () => {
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

  test("V3-C: real 0.7.41-shaped 0001_pe_db with populated rows upgrades via one forward migration with all historical rows unchanged byte-for-byte", () => {
    const path = tempDb();
    mkdirSync(dirname(path), { recursive: true });
    const preEpoch = "0.7.41-epoch";
    const oldBridgeSha = "1".repeat(64);
    const oldSdkSha = "2".repeat(64);

    const raw = new DatabaseSync(path);
    raw.exec(`
      CREATE TABLE _pe_migrations (id TEXT PRIMARY KEY, applied_ms INTEGER NOT NULL);
      INSERT INTO _pe_migrations (id, applied_ms) VALUES ('0001_pe_db', 1000);
    `);
    raw.exec(preSliceDdl);
    raw.prepare("INSERT INTO kv (ns, key, value) VALUES ('meta', 'epoch', ?)").run(preEpoch);
    raw.prepare("INSERT INTO kv (ns, key, value) VALUES ('opaque', 'k1', 'v1')").run();
    writeFileSync(`${path}.epoch`, JSON.stringify({ version: 1, epoch: preEpoch }));

    const bridgeStep = {
      id: "hist-bridge-step",
      key: "fans.apply",
      kind: "native",
      transport: "bridge",
      bridgeReply: "touched",
      touched: { kind: "wrote", transactions: ["apply 1"], added: 1, modified: 0, deleted: 0 },
      input: {},
      dispatchedAt: "2026-12-08T12:00:01Z",
      state: "succeeded",
      result: { applied: true },
    };
    const sdkStep = {
      id: "hist-sdk-step",
      key: "instances.start",
      kind: "native",
      transport: "sdk",
      input: { argv: ["session", "start", "--request-id", "<request-id>", "--json"] },
      dispatchedAt: "2026-12-08T12:00:02Z",
      state: "succeeded",
      result: { state: "ok", id: "acc-r1" },
    };
    const cancelStep = {
      id: "hist-cancel-step",
      key: "fans.apply",
      kind: "native",
      transport: "bridge",
      input: {},
      dispatchedAt: "2026-12-08T12:00:03Z",
      state: "cancelled",
      error: "Revit cancelled",
      status: 499,
    };
    const openStep = {
      id: "hist-open-step",
      key: "fans.apply",
      kind: "native",
      transport: "bridge",
      input: {},
      dispatchedAt: "2026-12-08T12:00:04Z",
      state: "unknown",
      error: "host crashed",
      status: 503,
    };

    const insertCmd = raw.prepare(`
      INSERT INTO command (id, receipt_id, revision, key, intent_sha, state, dispatched_ms, receipt_json, first_seq, created_ms, updated_ms)
      VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, 1000, 1000)
    `);
    const insertStep = raw.prepare(`
      INSERT INTO op_attempt (command_id, id, ord, kind, op_key, incarnation, state, dispatched_ms, evidence_sha)
      VALUES (?, ?, 0, 'native', ?, '0.7.41-incarnation', ?, ?, ?)
    `);

    const bridgeJson = receiptJson("hist-bridge", uuid(801), 1, "succeeded", bridgeStep);
    const sdkJson = receiptJson("hist-sdk", uuid(802), 2, "succeeded", sdkStep);
    const cancelJson = JSON.stringify(
      persistedReceiptSchema.parse({
        schema: 1,
        id: uuid(803),
        revision: 1,
        at: "2026-12-08T12:00:03Z",
        stamp: null,
        join: { actionId: uuid(803), requestId: uuid(803) },
        body: {
          kind: "action",
          value: {
            id: "hist-cancel",
            key: "fans.apply",
            state: "cancelled",
            error: "Revit cancelled",
            status: 499,
            caller: { kind: "human", via: "local" },
            basis: null,
            effects: [],
            consumes: [],
            claims: [],
            target: { kind: "host" },
            input: {},
            steps: [cancelStep],
            prepared: { state: "unprepared" },
            recovery: [],
            retirements: "none",
            startedAt: "2026-12-08T12:00:03Z",
          },
        },
      }),
    );
    const openJson = JSON.stringify(
      persistedReceiptSchema.parse({
        schema: 1,
        id: uuid(804),
        revision: 1,
        at: "2026-12-08T12:00:04Z",
        stamp: null,
        join: { actionId: uuid(804), requestId: uuid(804) },
        body: {
          kind: "action",
          value: {
            id: "hist-open",
            key: "fans.apply",
            state: "unknown",
            error: "host crashed",
            status: 503,
            caller: { kind: "human", via: "local" },
            basis: null,
            effects: [],
            consumes: [],
            claims: [],
            target: { kind: "host" },
            input: {},
            steps: [openStep],
            prepared: { state: "unprepared" },
            recovery: [],
            retirements: "none",
            startedAt: "2026-12-08T12:00:04Z",
          },
        },
      }),
    );

    insertCmd.run(
      "hist-bridge",
      uuid(801),
      "fans.apply",
      "a".repeat(64),
      "succeeded",
      1001,
      bridgeJson,
      1,
    );
    insertStep.run("hist-bridge", bridgeStep.id, bridgeStep.key, "succeeded", 1001, oldBridgeSha);
    insertCmd.run(
      "hist-sdk",
      uuid(802),
      "instances.start",
      "b".repeat(64),
      "succeeded",
      1002,
      sdkJson,
      2,
    );
    insertStep.run("hist-sdk", sdkStep.id, sdkStep.key, "succeeded", 1002, oldSdkSha);
    insertCmd.run(
      "hist-cancel",
      uuid(803),
      "fans.apply",
      "c".repeat(64),
      "cancelled",
      1003,
      cancelJson,
      3,
    );
    insertStep.run("hist-cancel", cancelStep.id, cancelStep.key, "cancelled", 1003, null);
    insertCmd.run(
      "hist-open",
      uuid(804),
      "fans.apply",
      "d".repeat(64),
      "unknown",
      1004,
      openJson,
      4,
    );
    insertStep.run("hist-open", openStep.id, openStep.key, "open", 1004, null);
    const openWithDigestSha = "e".repeat(64);
    const openWithDigestStep = {
      id: "hist-open-digest-step",
      key: "fans.apply",
      kind: "native" as const,
      transport: "bridge" as const,
      input: {},
      dispatchedAt: "2026-12-08T12:00:05Z",
      state: "unknown" as const,
      error: "host crashed after partial write",
      status: 503,
    };
    const openWithDigestJson = JSON.stringify(
      persistedReceiptSchema.parse({
        schema: 1,
        id: uuid(805),
        revision: 1,
        at: "2026-12-08T12:00:05Z",
        stamp: null,
        join: { actionId: uuid(805), requestId: uuid(805) },
        body: {
          kind: "action",
          value: {
            id: "hist-open-digest",
            key: "fans.apply",
            state: "unknown",
            error: "host crashed after partial write",
            status: 503,
            caller: { kind: "human", via: "local" },
            basis: null,
            effects: [],
            consumes: [],
            claims: [],
            target: { kind: "host" },
            input: {},
            steps: [openWithDigestStep],
            prepared: { state: "unprepared" },
            recovery: [],
            retirements: "none",
            startedAt: "2026-12-08T12:00:05Z",
          },
        },
      }),
    );
    insertCmd.run(
      "hist-open-digest",
      uuid(805),
      "fans.apply",
      "e".repeat(64),
      "unknown",
      1005,
      openWithDigestJson,
      5,
    );
    insertStep.run(
      "hist-open-digest",
      openWithDigestStep.id,
      openWithDigestStep.key,
      "open",
      1005,
      openWithDigestSha,
    );
    raw
      .prepare(
        "INSERT INTO host_fact (kind, run_ref, subject_id, payload_json, created_ms) VALUES ('receipt', NULL, NULL, ?, 1001)",
      )
      .run(bridgeJson);
    raw
      .prepare("INSERT INTO place (document_key, title, updated_ms) VALUES ('doc:1', 'A', 1000)")
      .run();

    const commandsBefore = raw.prepare("SELECT * FROM command ORDER BY id").all();
    const attemptsBefore = raw.prepare("SELECT * FROM op_attempt ORDER BY command_id, id").all();
    const factsBefore = raw.prepare("SELECT * FROM host_fact ORDER BY seq").all();
    raw.close();

    const upgraded = open(path);
    expect(upgraded.admission()).toEqual({ open: true });
    expect(upgraded.epoch).toBe(preEpoch);

    // The forward migrations after 0001_pe_db.
    const migrationIds = (
      upgraded.raw.prepare("SELECT id FROM _pe_migrations ORDER BY id").all() as { id: string }[]
    ).map((r) => r.id);
    expect(migrationIds).toEqual([
      "0001_pe_db",
      "0002_native_evidence_and_prune",
      "0003_retire_host_and_workspace_work",
      "0004_home_write_logical_paths",
    ]);

    // Every historical row — including a non-terminal open attempt carrying a non-null digest —
    // comes through byte-for-byte unchanged.
    expect(upgraded.raw.prepare("SELECT * FROM command ORDER BY id").all()).toEqual(commandsBefore);
    expect(upgraded.raw.prepare("SELECT * FROM op_attempt ORDER BY command_id, id").all()).toEqual(
      attemptsBefore,
    );
    expect(
      upgraded.raw
        .prepare("SELECT state, evidence_sha FROM op_attempt WHERE id = ?")
        .get(openWithDigestStep.id),
    ).toEqual({ state: "open", evidence_sha: openWithDigestSha });
    expect(upgraded.raw.prepare("SELECT * FROM host_fact ORDER BY seq").all()).toEqual(factsBefore);
  });

  test("V3-C: pe.db carrying any unreleased dev migration ID (0002–0004) fails fast with a plain dev-reset message", () => {
    for (const retiredId of [
      "0002_prune_shadow_tables",
      "0003_native_evidence",
      "0004_native_evidence_triggers",
    ] as const) {
      const path = tempDb();
      mkdirSync(dirname(path), { recursive: true });
      const raw = new DatabaseSync(path);
      raw.exec(`
        CREATE TABLE _pe_migrations (id TEXT PRIMARY KEY, applied_ms INTEGER NOT NULL);
        INSERT INTO _pe_migrations (id, applied_ms) VALUES ('0001_pe_db', 1000);
      `);
      raw.exec(preSliceDdl);
      raw.prepare("INSERT INTO _pe_migrations (id, applied_ms) VALUES (?, 2000)").run(retiredId);
      raw.close();

      let thrown: unknown;
      try {
        openPeDb(path);
      } catch (error) {
        thrown = error;
      }
      expect(thrown, retiredId).toBeInstanceOf(Error);
      const message = (thrown as Error).message;
      expect(message, retiredId).toMatch(/delete|reset/i);
      expect(message, retiredId).toContain(retiredId);
      expect(message, retiredId).toContain(path);
      expect(message, retiredId).toContain(peDbFencePath(path));
    }
  });
  test("0004: legacy OS-path home writes become logical seq-keyed writes; an undo mark becomes its restore write", () => {
    const path = tempDb();
    mkdirSync(dirname(path), { recursive: true });
    const raw = new DatabaseSync(path);
    raw.exec(`
      CREATE TABLE _pe_migrations (id TEXT PRIMARY KEY, applied_ms INTEGER NOT NULL);
      INSERT INTO _pe_migrations (id, applied_ms) VALUES ('0001_pe_db', 1000);
    `);
    raw.exec(preSliceDdl);
    const home = resolve(tmpdir(), "pe-home-user");
    const fans = join(home, "Settings", "fans.json");
    const [a, b, c] = ["a", "b", "c"].map((ch) => ch.repeat(64));
    const by = { kind: "human", via: "local" };
    const pea = { kind: "pea", thread: "t1", turn: "u1" };
    const row = (at: string, sha: string, prior: string | null, file = fans) =>
      JSON.stringify({
        kind: "home-write",
        place: "fans at user",
        path: file,
        sha256: sha,
        priorSha256: prior,
        by,
        at,
        owner: "fans",
        tier: "user",
        home,
      });
    const insert = raw.prepare(
      "INSERT INTO home_write (path, home, owner, sha256, prior_sha256, row_json, undone_at, undone_by_json) VALUES (?, ?, 'fans', ?, ?, ?, ?, ?)",
    );
    // A -> B (undone at t2 by Pea), then A -> C at t3; and one row whose path left its home.
    insert.run(
      fans,
      home,
      b,
      a,
      row("2026-12-01T00:00:01Z", b, a),
      "2026-12-01T00:00:02Z",
      JSON.stringify(pea),
    );
    insert.run(fans, home, c, a, row("2026-12-01T00:00:03Z", c, a), null, null);
    const outside = resolve(tmpdir(), "elsewhere.json");
    insert.run(outside, home, c, null, row("2026-12-01T00:00:04Z", c, null, outside), null, null);
    raw.close();

    const upgraded = open(path);
    const rows = upgraded.raw
      .prepare(
        "SELECT seq, tier, home_id, rel_path, sha256, prior_sha256, at_ms, by_json, state, undo_of_seq, undone_by_seq FROM home_write ORDER BY seq",
      )
      .all();
    const homeId = desktopHomeId("user", home);
    expect(homeId).toMatch(/^home_[0-9a-f]{16}$/);
    const logical = {
      tier: "user",
      home_id: homeId,
      rel_path: "Settings/fans.json",
      state: "applied",
    };
    expect(rows).toEqual([
      {
        seq: 1,
        ...logical,
        sha256: b,
        prior_sha256: a,
        at_ms: Date.parse("2026-12-01T00:00:01Z"),
        by_json: JSON.stringify(by),
        undo_of_seq: null,
        undone_by_seq: 2,
      },
      {
        seq: 2,
        ...logical,
        sha256: a,
        prior_sha256: b,
        at_ms: Date.parse("2026-12-01T00:00:02Z"),
        by_json: JSON.stringify(pea),
        undo_of_seq: 1,
        undone_by_seq: null,
      },
      {
        seq: 3,
        ...logical,
        sha256: c,
        prior_sha256: a,
        at_ms: Date.parse("2026-12-01T00:00:03Z"),
        by_json: JSON.stringify(by),
        undo_of_seq: null,
        undone_by_seq: null,
      },
    ]);
    // Gate 4: the upgraded table refuses every OS-path shape at the database.
    for (const bad of ["C:\\foo", "G:\\bar", "a\\b", "/abs", "../escape", "a/../b"]) {
      expect(() =>
        upgraded.raw
          .prepare(
            "INSERT INTO home_write (tier, home_id, rel_path, sha256, at_ms, by_json, state) VALUES ('user', 'home_x', ?, NULL, 1, '{}', 'applied')",
          )
          .run(bad),
      ).toThrow(/CHECK constraint failed: home_write_rel_path/);
    }
    expect(() =>
      upgraded.raw
        .prepare(
          "INSERT INTO home_write (tier, home_id, rel_path, sha256, at_ms, by_json, state) VALUES ('user', ?, 'a.json', NULL, 1, '{}', 'applied')",
        )
        .run("C:\\Users\\pe"),
    ).toThrow(/CHECK constraint failed: home_write_home_id/);
  });
});

describe("pe.db Work and Save As", () => {
  const envelope = (revision: number, value: unknown) => ({
    revision,
    value,
    history: [
      {
        write: { revision, base: revision - 1, by: { kind: "human" }, patches: [{ path: ["a"] }] },
        after: value,
      },
    ],
  });

  test("0003 deletes retired host and named-workspace Work once and keeps document and file Work", async () => {
    const path = tempDb();
    const db = open(path);
    const store = peDbRouteDocumentStore(() => db);
    const keys = [
      "fans/target:",
      "fans/workspace:w1",
      "fans/document:C:/Models/A.rvt",
      "fans/document:C:/x/workspace:y.rvt",
      "file:user/Settings/fans.json",
    ];
    for (const targetKey of keys)
      await store.setState({ targetKey, route: "fans", value: envelope(1, { a: 1 }) });
    db.raw
      .prepare("DELETE FROM _pe_migrations WHERE id = '0003_retire_host_and_workspace_work'")
      .run();
    db.raw.prepare("UPDATE subject SET sink = 'work'").run();
    db.close();
    const reopened = open(path);
    const rows = reopened.db
      .select({ scopeKey: subject.scopeKey, sink: subject.sink })
      .from(subject)
      .orderBy(subject.id)
      .all();
    expect(rows).toEqual([
      { scopeKey: "fans/document:C:/Models/A.rvt", sink: "work" },
      { scopeKey: "fans/document:C:/x/workspace:y.rvt", sink: "work" },
      { scopeKey: "file:user/Settings/fans.json", sink: "home-file" },
    ]);
    // The retired rows' edits went with them.
    expect(reopened.db.select({ n: count() }).from(workEdit).get()).toEqual({ n: 3 });
  });

  test("a document Work holding every schedule's staged cells fits MAX_SAVED_BYTES with headroom", async () => {
    // Schedules fold into their document's Work, keyed by schedule UniqueId (ADR 0071 Seam 3). A
    // heavy model: 40 schedules, 300 staged cells each, every cell edited and full undo history.
    // This proves the size budget only: no `schedules` route is registered yet, so nothing here
    // drives a Schedules edit through a Work door.
    const schedule = (s: number) =>
      scheduleGridDocumentSchema.parse({
        basis: { captureId: "c".repeat(64) },
        takenAt: "2026-12-11T12:00:00.000Z",
        cells: Object.fromEntries(
          Array.from({ length: 300 }, (_, c) => [
            `row-${String(c).padStart(4, "0")}:${s}-col-${c % 12}`,
            {
              edit: {
                value: `Supply Air Terminal ${s}-${c} (Level 0${c % 9})`,
                by: "human",
                at: "2026-12-11T12:00:00.000Z",
                base: 1,
              },
            },
          ]),
        ),
      });
    const value = {
      revision: 12_000,
      value: {
        schedules: Object.fromEntries(
          Array.from({ length: 40 }, (_, s) => [`0f3c9a7e-${s}-0004d2b1-00${s}`, schedule(s)]),
        ),
      },
      // The retained undo suffix is bounded by DEFAULT_WORK_HISTORY_LIMITS (512 KiB).
      history: Array.from({ length: 256 }, (_, i) => ({
        write: { revision: i + 1, base: i, by: { kind: "human" }, patches: [{ path: ["x"] }] },
        after: "y".repeat(2000),
      })),
    };
    const bytes = Buffer.byteLength(JSON.stringify(value));
    expect(bytes).toBeLessThan(MAX_SAVED_BYTES / 2);
    const db = open(tempDb());
    const store = peDbRouteDocumentStore(() => db);
    await store.setState({
      targetKey: "schedules/document:C:/Models/A.rvt",
      route: "schedules",
      value,
    });
    expect(
      await store.getState({ targetKey: "schedules/document:C:/Models/A.rvt", route: "schedules" }),
    ).toEqual(value);
  });

  test("a Work envelope round-trips with its history held as work_edit rows", async () => {
    const db = open(tempDb());
    const store = peDbRouteDocumentStore(() => db);
    await store.setState({ targetKey: "k1", route: "fans", value: envelope(3, { a: 1 }) });
    expect(await store.getState({ targetKey: "k1", route: "fans" })).toEqual(envelope(3, { a: 1 }));
    expect(
      db.db.select({ revision: subject.revision, history: subject.history }).from(subject).get(),
    ).toEqual({
      revision: 3,
      history: 1,
    });
    await store.setState({ targetKey: "k1", route: "fans", value: null });
    expect(await store.getState({ targetKey: "k1", route: "fans" })).toBeNull();
    expect(db.db.select({ n: count() }).from(workEdit).get()).toEqual({ n: 0 });
  });

  test("Save As rekeys subjects and records document_lineage in one transaction; an abort moves nothing", async () => {
    const db = open(tempDb());
    const store = peDbRouteDocumentStore(() => db);
    const at = (route: string, document: string) => `${route}/document:${document}`;
    for (const route of ["fans", "ducts"])
      await store.setState({ targetKey: at(route, "A"), route, value: envelope(1, { route }) });
    const moves = ["fans", "ducts"].map((route) => ({
      route,
      fromTargetKey: at(route, "A"),
      toTargetKey: at(route, "B"),
      expectedSource: envelope(1, { route }),
    }));

    // A crash between the rekeys and COMMIT: SQLite rolls back the whole Save As.
    expect(() =>
      moveSubjects(db, { lineages: ["L#1"], moves }, 2, () => {
        throw Error("simulated crash before commit");
      }),
    ).toThrow(/simulated crash/);
    expect(
      db.db
        .select({ kind: subject.kind, scopeKey: subject.scopeKey })
        .from(subject)
        .orderBy(subject.kind)
        .all(),
    ).toEqual([
      { kind: "ducts", scopeKey: at("ducts", "A") },
      { kind: "fans", scopeKey: at("fans", "A") },
    ]);
    expect(await store.landedMoves()).toEqual([]);

    // An occupied destination refuses the whole move, nothing half-moved.
    await store.setState({ targetKey: at("ducts", "B"), route: "ducts", value: envelope(1, "x") });
    expect(await store.moveState({ lineages: ["L#1"], moves })).toBe(false);
    expect(readSubject(db.db, "fans", at("fans", "A"))).toEqual(envelope(1, { route: "fans" }));
    await store.setState({ targetKey: at("ducts", "B"), route: "ducts", value: null });

    expect(await store.moveState({ lineages: ["L#1"], moves })).toBe(true);
    expect(
      db.db
        .select({ kind: subject.kind, scopeKey: subject.scopeKey })
        .from(subject)
        .orderBy(subject.kind)
        .all(),
    ).toEqual([
      { kind: "ducts", scopeKey: at("ducts", "B") },
      { kind: "fans", scopeKey: at("fans", "B") },
    ]);
    expect(await store.landedMoves()).toEqual(["L#1"]);
    await store.settleMove("L#1");
    expect(await store.landedMoves()).toEqual([]);
  });

  test("Work writes leave no flat files beside pe.db", async () => {
    const path = tempDb();
    const db = open(path);
    const store = peDbRouteDocumentStore(() => db);
    await store.setState({ targetKey: "from", route: "fans", value: envelope(1, 1) });
    await store.moveState({
      lineages: ["L#1"],
      moves: [
        { route: "fans", fromTargetKey: "from", toTargetKey: "to", expectedSource: envelope(1, 1) },
      ],
    });
    const files = readdirSync(join(path, ".."));
    expect(files.filter((name) => !/^pe\.db(-wal|-shm)?$/.test(name))).toEqual([]);
  });

  test("listState returns persisted Work rows with history", async () => {
    const db = open(tempDb());
    const store = peDbRouteDocumentStore(() => db);
    const first = envelope(1, { a: 1 });
    const second = envelope(2, { b: 2 });
    await store.setState({ targetKey: "k1", route: "fans", value: first });
    await store.setState({ targetKey: "k2", route: "ducts", value: second });

    const listed = await store.listState!();
    expect(listed.truncated).toBe(false);
    expect(listed.records).toEqual([
      { targetKey: "k1", route: "fans", value: first },
      { targetKey: "k2", route: "ducts", value: second },
    ]);
  });

  test("listState truncates when cumulative persisted bytes exceed LIST_BYTES", async () => {
    const db = open(tempDb());
    const store = peDbRouteDocumentStore(() => db);
    const payload = "x".repeat(12 * 1024 * 1024);
    await store.setState({ targetKey: "k1", route: "fans", value: { payload } });
    await store.setState({ targetKey: "k2", route: "fans", value: { payload } });
    await store.setState({ targetKey: "k3", route: "fans", value: { payload } });

    const listed = await store.listState!();
    expect(listed.truncated).toBe(true);
    expect(listed.records.map((record) => record.targetKey)).toEqual(["k1", "k2"]);
  });

  test("listState keeps rows totaling LIST_BYTES exactly and truncates at LIST_BYTES + 1", async () => {
    const LIST_BYTES = 32 * 1024 * 1024;
    const db = open(tempDb());
    const store = peDbRouteDocumentStore(() => db);
    const totalStoredBytes = () =>
      decodeSafeInteger(
        (
          db.raw
            .prepare(
              `SELECT coalesce(sum(
                length(cast(doc_json as blob)) +
                coalesce((SELECT sum(length(cast(record_json as blob))) FROM work_edit WHERE subject_id = subject.id), 0)
              ), 0) AS total FROM subject`,
            )
            .get() as { total: unknown }
        ).total,
      );

    await store.setState({
      targetKey: "k1",
      route: "fans",
      value: envelope(1, { payload: "a".repeat(6 * 1024 * 1024) }),
    });
    await store.setState({
      targetKey: "k2",
      route: "fans",
      value: { payload: "b".repeat(12 * 1024 * 1024) },
    });

    const overhead = Buffer.byteLength(JSON.stringify({ payload: "" }));
    const remaining = LIST_BYTES - totalStoredBytes();
    await store.setState({
      targetKey: "k3",
      route: "fans",
      value: { payload: "c".repeat(remaining - overhead) },
    });
    expect(totalStoredBytes()).toBe(LIST_BYTES);

    const exact = await store.listState!();
    expect(exact.truncated).toBe(false);
    expect(exact.records.map((record) => record.targetKey)).toEqual(["k1", "k2", "k3"]);

    await store.setState({
      targetKey: "k3",
      route: "fans",
      value: { payload: "c".repeat(remaining - overhead + 1) },
    });
    expect(totalStoredBytes()).toBe(LIST_BYTES + 1);

    const over = await store.listState!();
    expect(over.truncated).toBe(true);
    expect(over.records.map((record) => record.targetKey)).toEqual(["k1", "k2"]);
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
