import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test } from "vite-plus/test";
import {
  PeSqliteError,
  PE_DB_MIGRATIONS,
  PE_DB_TRIGGERS,
  applyEmbeddedMigrations,
  moveSubjects,
  openPeDb,
  peDbRouteDocumentStore,
  readSubject,
  recordPlace,
  type PeDb,
} from "./index.ts";

const dirs: string[] = [];
const opened: PeDb[] = [];
const tempDb = () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-db-"));
  dirs.push(dir);
  return join(dir, "pe.db");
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

const insertCommand = (db: PeDb, id: string, state = "running", dispatched: number | null = null) =>
  db.raw
    .prepare(
      `INSERT INTO command (id, receipt_id, revision, key, intent_sha, state, dispatched_ms, receipt_json, first_seq, created_ms, updated_ms)
       VALUES (?, ?, 1, 'op', ?, ?, ?, '{}', 0, 0, 0)`,
    )
    .run(id, `r-${id}`, "a".repeat(64), state, dispatched);
const insertAttempt = (
  db: PeDb,
  command: string,
  id: string,
  fields: {
    kind?: string;
    state: string;
    dispatched?: number | null;
    evidence?: string | null;
    incarnation?: string;
  },
) =>
  db.raw
    .prepare(
      `INSERT INTO op_attempt (command_id, id, ord, kind, op_key, incarnation, state, dispatched_ms, evidence_sha)
       VALUES (?, ?, 0, ?, 'op', ?, ?, ?, ?)`,
    )
    .run(
      command,
      id,
      fields.kind ?? "native",
      fields.incarnation ?? db.incarnation,
      fields.state,
      fields.dispatched ?? null,
      fields.evidence ?? null,
    );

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
    expect(() => insertCommand(db, "c1", "refused", 1)).toThrow(/CHECK constraint failed/);
    insertCommand(db, "c2", "running", 1);
    expect(() =>
      db.raw.prepare("UPDATE command SET state = 'refused' WHERE id = 'c2'").run(),
    ).toThrow(/CHECK constraint failed/);
    insertCommand(db, "c3");
    expect(() => insertAttempt(db, "c3", "a1", { state: "refused", dispatched: 5 })).toThrow(
      /CHECK constraint failed/,
    );
  });

  test("CHECK: a native succeeded/failed outcome requires evidence; open requires a dispatch", () => {
    const db = open(tempDb());
    insertCommand(db, "c");
    expect(() => insertAttempt(db, "c", "a1", { state: "succeeded", dispatched: 1 })).toThrow(
      /CHECK constraint failed/,
    );
    expect(() => insertAttempt(db, "c", "a2", { state: "failed", dispatched: 1 })).toThrow(
      /CHECK constraint failed/,
    );
    expect(() => insertAttempt(db, "c", "a3", { state: "open" })).toThrow(
      /CHECK constraint failed/,
    );
    // A file step's outcome is the host's own; it is not SDK evidence-bound.
    insertAttempt(db, "c", "f1", { kind: "file", state: "succeeded" });
    insertAttempt(db, "c", "a4", { state: "succeeded", dispatched: 1, evidence: "e".repeat(64) });
  });

  test("triggers: dispatch times stick and a settled native outcome is immutable", () => {
    const db = open(tempDb());
    insertCommand(db, "c", "running", 10);
    expect(() =>
      db.raw.prepare("UPDATE command SET dispatched_ms = NULL WHERE id = 'c'").run(),
    ).toThrow(/command_dispatch_sticky/);
    insertAttempt(db, "c", "d", { state: "dispatched", dispatched: 10 });
    expect(() =>
      db.raw.prepare("UPDATE op_attempt SET dispatched_ms = NULL WHERE id = 'd'").run(),
    ).toThrow(/op_attempt_dispatch_sticky/);
    expect(() =>
      db.raw.prepare("UPDATE op_attempt SET dispatched_ms = 11 WHERE id = 'd'").run(),
    ).toThrow(/op_attempt_dispatch_sticky/);
    db.raw
      .prepare("UPDATE op_attempt SET state = 'succeeded', evidence_sha = ? WHERE id = 'd'")
      .run("e".repeat(64));
    expect(() =>
      db.raw.prepare("UPDATE op_attempt SET state = 'failed' WHERE id = 'd'").run(),
    ).toThrow(/op_attempt_outcome_immutable/);
    expect(() =>
      db.raw.prepare("UPDATE op_attempt SET evidence_sha = ? WHERE id = 'd'").run("f".repeat(64)),
    ).toThrow(/op_attempt_outcome_immutable/);
    // Rewriting the same outcome (an idempotent upsert) is not a change.
    db.raw.prepare("UPDATE op_attempt SET state = 'succeeded' WHERE id = 'd'").run();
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
      second.raw.prepare("SELECT id, state, dispatched_ms FROM op_attempt ORDER BY id").all(),
    ).toEqual([
      { id: "a", state: "open", dispatched_ms: 5 },
      { id: "p", state: "pending", dispatched_ms: null },
    ]);
  });
});

describe("pe.db discard-epoch fence", () => {
  test("a discarded pe.db keeps command admission closed until an operator resets the fence", () => {
    const path = tempDb();
    const first = open(path);
    expect(first.admission()).toEqual({ open: true });
    expect(existsSync(`${path}.epoch`)).toBe(true);
    const epoch = first.epoch;
    first.close();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });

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

  test("an unreadable fence closes admission; a lost fence beside an intact database is rewritten", () => {
    const path = tempDb();
    open(path).close();
    writeFileSync(`${path}.epoch`, "not json");
    expect(open(path).admission()).toMatchObject({ open: false });
    rmSync(`${path}.epoch`);
    const db = open(path);
    expect(db.admission()).toEqual({ open: true });
    expect(existsSync(`${path}.epoch`)).toBe(true);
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
    expect(db.raw.prepare("SELECT revision, history FROM subject").get()).toEqual({
      revision: 3,
      history: 1,
    });
    expect(db.raw.prepare("SELECT path_json FROM work_edit_path").all()).toEqual([
      { path_json: '["a"]' },
    ]);
    await store.setState({ targetKey: "k1", route: "fans", value: null });
    expect(await store.getState({ targetKey: "k1", route: "fans" })).toBeNull();
    expect(db.raw.prepare("SELECT count(*) AS n FROM work_edit").get()).toEqual({ n: 0 });
  });

  test("Save As rekeys subject, place and document_lineage in one transaction; an abort moves nothing", async () => {
    const db = open(tempDb());
    const store = peDbRouteDocumentStore(() => db);
    const at = (route: string, document: string) => `${route}/document:${document}`;
    for (const route of ["fans", "ducts"])
      await store.setState({ targetKey: at(route, "A"), route, value: envelope(1, { route }) });
    recordPlace(db, { documentKey: "A", title: "Model.rvt", path: "C:/Model.rvt" }, 1);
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
    expect(db.raw.prepare("SELECT kind, scope_key FROM subject ORDER BY kind").all()).toEqual([
      { kind: "ducts", scope_key: at("ducts", "A") },
      { kind: "fans", scope_key: at("fans", "A") },
    ]);
    expect(db.raw.prepare("SELECT document_key FROM place").all()).toEqual([{ document_key: "A" }]);
    expect(await store.landedMoves()).toEqual([]);

    // An occupied destination refuses the whole move, nothing half-moved.
    await store.setState({ targetKey: at("ducts", "B"), route: "ducts", value: envelope(1, "x") });
    expect(await store.moveState({ lineages: ["L#1"], moves })).toBe(false);
    expect(readSubject(db.raw, "fans", at("fans", "A"))).toEqual(envelope(1, { route: "fans" }));
    await store.setState({ targetKey: at("ducts", "B"), route: "ducts", value: null });

    expect(await store.moveState({ lineages: ["L#1"], moves })).toBe(true);
    expect(db.raw.prepare("SELECT kind, scope_key FROM subject ORDER BY kind").all()).toEqual([
      { kind: "ducts", scope_key: at("ducts", "B") },
      { kind: "fans", scope_key: at("fans", "B") },
    ]);
    expect(db.raw.prepare("SELECT document_key, title FROM place").all()).toEqual([
      { document_key: "B", title: "Model.rvt" },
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
    expect(files.filter((name) => !/^pe\.db(-wal|-shm|\.epoch)?$/.test(name))).toEqual([]);
  });
});
