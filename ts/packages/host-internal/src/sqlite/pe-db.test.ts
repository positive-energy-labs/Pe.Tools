import { count, eq } from "drizzle-orm";
import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
  moveSubjects,
  openPeDb,
  peDbRouteDocumentStore,
  readSubject,
  peDbSchema,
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
