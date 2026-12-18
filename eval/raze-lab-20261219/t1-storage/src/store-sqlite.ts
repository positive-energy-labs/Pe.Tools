/**
 * Challenger B: one portable SQLite file (`project.pe.sqlite`), WAL while open, checkpointed
 * and truncated on close so the project is a single file whenever the app is not running.
 *
 *   obj(id, kind, size, body)   every immutable object; records are TEXT (so `json_extract`
 *                               works in the sqlite3 shell), payloads are BLOB
 *   edge(src, dst)              reachability, derived from the bytes on insert, never trusted
 *                               from a share
 *   commit_parent / commit_meta the ancestry and timeline, indexed
 *   ref(name, id)               the mutable heads
 *   journal                     every ref move
 *
 * A share is a second, self-contained SQLite file built by INSERT ... SELECT of exactly the
 * reachable rows into a fresh database, so no freed page of the source can ride along.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type Obj, sha256 } from "./canon.ts";
import { type DiskStats, type ImportResult, type RefUpdate, type ShareStats, type Store, diskOf, refsOf } from "./model.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS obj(id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, size INTEGER NOT NULL, body NOT NULL,
  CHECK(length(id) = 64), CHECK(kind <> ''));
CREATE INDEX IF NOT EXISTS obj_kind ON obj(kind, id);
CREATE TABLE IF NOT EXISTS edge(src TEXT NOT NULL, dst TEXT NOT NULL, PRIMARY KEY(src, dst)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS edge_dst ON edge(dst, src);
CREATE TABLE IF NOT EXISTS commit_parent(child TEXT NOT NULL, parent TEXT NOT NULL, PRIMARY KEY(child, parent)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS commit_meta(id TEXT PRIMARY KEY, at TEXT NOT NULL, author TEXT NOT NULL, author_kind TEXT NOT NULL,
  act TEXT NOT NULL, message TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS ref(name TEXT PRIMARY KEY, id TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS journal(seq INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT NOT NULL, refs TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
`;

const FILE = "project.pe.sqlite";

/**
 * `checkpointEachWrite` folds the write-ahead log back into the main file after every write that
 * moves a line, so the one `.sqlite` file is complete at every acknowledged commit and a copy
 * taken without its `-wal` neighbour is not behind. Off by default: the harness prices it.
 */
export const sqliteSettings = { checkpointEachWrite: false };

const bytesOf = (body: unknown): Uint8Array => (typeof body === "string" ? Buffer.from(body, "utf8") : (body as Uint8Array));

export class SqliteStore implements Store {
  readonly backend: "sqlite" | "hybrid";
  readonly dir: string;
  private db: DatabaseSync;
  /**
   * Variant D, the shape Living Project has today: records and refs in SQLite, payload bytes as
   * files under `blobs/sha256/<aa>/<sha256>`, written and flushed before any row names them.
   */
  private external: boolean;

  private constructor(dir: string, external: boolean) {
    this.dir = dir;
    this.external = external;
    this.backend = external ? "hybrid" : "sqlite";
    if (external) fs.mkdirSync(path.join(dir, "blobs", "tmp"), { recursive: true });
    this.db = new DatabaseSync(path.join(dir, FILE));
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; PRAGMA foreign_keys=ON;");
    this.db.exec(SCHEMA);
  }

  static async init(dir: string, external = false) {
    fs.mkdirSync(dir, { recursive: true });
    const s = new SqliteStore(dir, external);
    s.db.prepare("INSERT OR IGNORE INTO meta VALUES('format',?)").run(external ? "pe.project.hybrid/lab1" : "pe.project.sqlite/lab1");
    return s;
  }
  static async open(dir: string, external = false) {
    if (!fs.existsSync(path.join(dir, FILE))) throw new Error(`no ${FILE} in ${dir}`);
    const s = new SqliteStore(dir, external);
    if (external) for (const f of fs.readdirSync(path.join(dir, "blobs", "tmp"))) fs.rmSync(path.join(dir, "blobs", "tmp", f));
    return s;
  }
  private blobPath(id: string) {
    return path.join(this.dir, "blobs", "sha256", id.slice(0, 2), id);
  }
  /** Bytes land, flushed, before the row that names them. A crash can leave a file, never a row without one. */
  private putBlobFile(o: Obj) {
    const p = this.blobPath(o.id);
    if (fs.existsSync(p)) return;
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = path.join(this.dir, "blobs", "tmp", `${process.pid}-${Math.random().toString(36).slice(2)}`);
    const fd = fs.openSync(tmp, "wx");
    fs.writeSync(fd, o.bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fs.renameSync(tmp, p);
    const d = fs.openSync(path.dirname(p), "r");
    fs.fsyncSync(d);
    fs.closeSync(d);
  }
  get file() {
    return path.join(this.dir, FILE);
  }

  private stmts = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  private q(sql: string) {
    let s = this.stmts.get(sql);
    if (!s) this.stmts.set(sql, (s = this.db.prepare(sql)));
    return s;
  }

  private insert(db: DatabaseSync, o: Obj): boolean {
    const outside = this.external && o.kind === "blob";
    if (outside) this.putBlobFile(o);
    const body = outside ? new Uint8Array(0) : o.kind === "blob" ? o.bytes : Buffer.from(o.bytes).toString("utf8");
    const r = this.q("INSERT OR IGNORE INTO obj(id, kind, size, body) VALUES(?,?,?,?)").run(o.id, o.kind, o.bytes.byteLength, body as any);
    if (r.changes === 0) return false;
    const edge = this.q("INSERT OR IGNORE INTO edge VALUES(?,?)");
    for (const d of new Set(refsOf(o))) edge.run(o.id, d);
    if (o.kind === "commit") {
      const c = JSON.parse(Buffer.from(o.bytes).toString());
      for (const p of c.parents) db.prepare("INSERT OR IGNORE INTO commit_parent VALUES(?,?)").run(o.id, p);
      db.prepare("INSERT OR IGNORE INTO commit_meta VALUES(?,?,?,?,?,?)").run(o.id, c.at, c.author.id, c.author.kind, c.act, c.message);
    }
    return true;
  }

  async write(objs: Obj[], refs: RefUpdate[], note: string): Promise<void> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const o of objs) this.insert(this.db, o);
      const moved: unknown[] = [];
      for (const r of refs) {
        const cur = (this.db.prepare("SELECT id FROM ref WHERE name=?").get(r.name) as { id: string } | undefined)?.id ?? null;
        if (r.expect !== undefined && cur !== r.expect) throw new Error(`ref ${r.name} moved: expected ${r.expect}, found ${cur}`);
        if (r.to === null) this.db.prepare("DELETE FROM ref WHERE name=?").run(r.name);
        else {
          if (!this.db.prepare("SELECT 1 FROM obj WHERE id=?").get(r.to)) throw new Error(`ref ${r.name} would name a missing object ${r.to}`);
          this.db.prepare("INSERT INTO ref VALUES(?,?) ON CONFLICT(name) DO UPDATE SET id=excluded.id").run(r.name, r.to);
        }
        moved.push({ name: r.name, from: cur, to: r.to });
      }
      if (moved.length) this.db.prepare("INSERT INTO journal(note, refs) VALUES(?,?)").run(note, JSON.stringify(moved));
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    if (sqliteSettings.checkpointEachWrite && refs.length) this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  async has(id: string) {
    return !!this.q("SELECT 1 FROM obj WHERE id=?").get(id);
  }
  async get(id: string): Promise<Obj | null> {
    const r = this.q("SELECT kind, body FROM obj WHERE id=?").get(id) as { kind: string; body: unknown } | undefined;
    if (!r) return null;
    if (this.external && r.kind === "blob") {
      try {
        return { id, kind: r.kind, bytes: fs.readFileSync(this.blobPath(id)) };
      } catch {
        return null;
      }
    }
    return { id, kind: r.kind, bytes: bytesOf(r.body) };
  }
  async getMany(ids: string[]) {
    return Promise.all(ids.map((i) => this.get(i)));
  }
  async refs(prefix = "") {
    const out: Record<string, string> = {};
    for (const r of this.db.prepare("SELECT name, id FROM ref ORDER BY name").all() as { name: string; id: string }[])
      if (r.name.startsWith(prefix)) out[r.name] = r.id;
    return out;
  }
  async listKind(kind: string) {
    return (this.db.prepare("SELECT id FROM obj WHERE kind=? ORDER BY id").all(kind) as { id: string }[]).map((r) => r.id);
  }

  private closureSql(db: DatabaseSync, heads: string[], haves: string[]): string[] {
    return (
      db
        .prepare(
          `WITH RECURSIVE have(id) AS (
             SELECT value FROM json_each(?2)
             UNION SELECT e.dst FROM edge e JOIN have h ON e.src = h.id),
           reach(id) AS (
             SELECT value FROM json_each(?1) WHERE value NOT IN (SELECT id FROM have)
             UNION SELECT e.dst FROM edge e JOIN reach r ON e.src = r.id WHERE e.dst NOT IN (SELECT id FROM have))
           SELECT id FROM reach`,
        )
        .all(JSON.stringify(heads), JSON.stringify(haves)) as { id: string }[]
    ).map((r) => r.id);
  }
  async closure(heads: string[], haves: string[]) {
    return this.closureSql(this.db, heads, haves);
  }

  async ancestors(commit: string) {
    return (
      this.db
        .prepare(
          // A recursive CTE yields rows in queue order, so the commit itself is first.
          `WITH RECURSIVE a(id) AS (SELECT ?1 UNION SELECT p.parent FROM commit_parent p JOIN a ON p.child = a.id) SELECT id FROM a`,
        )
        .all(commit) as { id: string }[]
    ).map((r) => r.id);
  }

  async mergeBase(a: string, b: string) {
    const r = this.db
      .prepare(
        `WITH RECURSIVE aa(id) AS (SELECT ?1 UNION SELECT p.parent FROM commit_parent p JOIN aa ON p.child = aa.id),
                        bb(id) AS (SELECT ?2 UNION SELECT p.parent FROM commit_parent p JOIN bb ON p.child = bb.id),
                        common(id) AS (SELECT id FROM aa INTERSECT SELECT id FROM bb),
                        below(id) AS (SELECT p.parent FROM commit_parent p JOIN common c ON p.child = c.id
                                      UNION SELECT p.parent FROM commit_parent p JOIN below d ON p.child = d.id)
         SELECT id FROM common WHERE id NOT IN (SELECT id FROM below) ORDER BY id LIMIT 1`,
      )
      .get(a, b) as { id: string } | undefined;
    return r?.id ?? null;
  }

  async referrers(id: string, kind: string) {
    return (
      this.db.prepare("SELECT e.src id FROM edge e JOIN obj o ON o.id = e.src WHERE e.dst=? AND o.kind=? ORDER BY e.src").all(id, kind) as { id: string }[]
    ).map((r) => r.id);
  }

  async exportShare(file: string, heads: Record<string, string>, haves: string[]): Promise<ShareStats> {
    // A fresh file, filled by INSERT ... SELECT: only reachable rows are ever written to it.
    const out = new DatabaseSync(file);
    out.exec("PRAGMA journal_mode=DELETE;");
    out.exec(SCHEMA);
    out.close();
    this.db.prepare("ATTACH DATABASE ? AS share").run(file);
    // The share is built without per-statement flushes and made durable once, below.
    this.db.exec("PRAGMA share.synchronous=OFF; PRAGMA share.journal_mode=OFF;");
    let objects = 0;
    try {
      this.db.exec("BEGIN");
      this.db.exec("CREATE TEMP TABLE IF NOT EXISTS pick(id TEXT PRIMARY KEY) WITHOUT ROWID; DELETE FROM pick;");
      const pick = this.db.prepare("INSERT OR IGNORE INTO pick VALUES(?)");
      for (const id of this.closureSql(this.db, Object.values(heads), haves)) pick.run(id);
      this.db.exec(`
        INSERT INTO share.obj SELECT o.id, o.kind, o.size, o.body FROM obj o JOIN pick p ON p.id = o.id ORDER BY o.id;
        INSERT INTO share.edge SELECT e.src, e.dst FROM edge e JOIN pick p ON p.id = e.src;
        INSERT INTO share.commit_parent SELECT c.child, c.parent FROM commit_parent c JOIN pick p ON p.id = c.child;
        INSERT INTO share.commit_meta SELECT m.* FROM commit_meta m JOIN pick p ON p.id = m.id;`);
      if (this.external) {
        // A share is one file either way: payload bytes are read back in from the blob folder.
        const fill = this.db.prepare("UPDATE share.obj SET body=? WHERE id=?");
        for (const r of this.db.prepare("SELECT id FROM share.obj WHERE kind='blob'").all() as { id: string }[]) fill.run(fs.readFileSync(this.blobPath(r.id)), r.id);
      }
      const meta = this.db.prepare("INSERT INTO share.meta VALUES(?,?)");
      meta.run("format", "pe.share.sqlite/lab1");
      meta.run("heads", JSON.stringify(heads));
      meta.run("haves", JSON.stringify(haves));
      objects = (this.db.prepare("SELECT count(*) n FROM pick").get() as { n: number }).n;
      this.db.exec("COMMIT");
    } finally {
      this.db.exec("DETACH DATABASE share");
    }
    const fd = fs.openSync(file, "r+");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    return { file, bytes: fs.statSync(file).size, objects, heads };
  }

  async importShare(file: string): Promise<ImportResult> {
    const fail = (problem: string): ImportResult => ({ ok: false, problem, heads: {}, newObjects: 0, knownObjects: 0, newBytes: 0 });
    let share: DatabaseSync;
    let rows: { id: string; kind: string; body: unknown }[];
    let heads: Record<string, string>;
    try {
      share = new DatabaseSync(file, { readOnly: true });
      if ((share.prepare("PRAGMA integrity_check").get() as any).integrity_check !== "ok") return fail("share fails SQLite integrity_check");
      heads = JSON.parse((share.prepare("SELECT v FROM meta WHERE k='heads'").get() as { v: string }).v);
      rows = share.prepare("SELECT id, kind, body FROM obj").all() as any;
      share.close();
    } catch (e) {
      return fail(`unreadable share: ${(e as Error).message}`);
    }
    // Only the object bytes are read from a share; edges and indexes are re-derived here.
    const incoming = new Map<string, Obj>();
    for (const r of rows) {
      const bytes = bytesOf(r.body);
      if (sha256(bytes) !== r.id) return fail(`object ${r.id} does not hash to its id`);
      if (r.kind !== "blob" && JSON.parse(Buffer.from(bytes).toString()).kind !== r.kind) return fail(`object ${r.id} is not a ${r.kind}`);
      incoming.set(r.id, { id: r.id, kind: r.kind, bytes });
    }
    for (const o of incoming.values())
      for (const d of refsOf(o)) if (!incoming.has(d) && !(await this.has(d))) return fail(`missing prerequisite ${d} (needed by ${o.kind} ${o.id})`);
    for (const h of Object.values(heads)) if (!incoming.has(h) && !(await this.has(h))) return fail(`share head ${h} is not in the share`);
    let fresh = 0;
    let known = 0;
    let newBytes = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const o of incoming.values()) {
        const mine = await this.get(o.id);
        const rowButNoBytes = !mine && this.external && o.kind === "blob" && (await this.has(o.id));
        if ((mine && sha256(mine.bytes) !== o.id) || rowButNoBytes) {
          this.db.prepare("DELETE FROM obj WHERE id=?").run(o.id); // heal bit rot
          if (this.external && o.kind === "blob") fs.rmSync(this.blobPath(o.id), { force: true });
        }
        if (this.insert(this.db, o)) {
          fresh++;
          newBytes += o.bytes.byteLength;
        } else known++;
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return { ok: true, heads, newObjects: fresh, knownObjects: known, newBytes };
  }

  async verify() {
    const problems: string[] = [];
    let objects = 0;
    let bytes = 0;
    const ic = this.db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
    if (ic[0]?.integrity_check !== "ok") problems.push(`integrity_check: ${ic.map((r) => r.integrity_check).join("; ").slice(0, 300)}`);
    try {
      for (const r of this.db.prepare("SELECT id, kind, body FROM obj").iterate() as Iterable<{ id: string; kind: string; body: unknown }>) {
        let b = bytesOf(r.body);
        if (this.external && r.kind === "blob") {
          if (!fs.existsSync(this.blobPath(r.id))) {
            problems.push(`payload file for ${r.id} is missing`);
            continue;
          }
          b = fs.readFileSync(this.blobPath(r.id));
        }
        objects++;
        bytes += b.byteLength;
        if (sha256(b) !== r.id) problems.push(`object ${r.id} does not hash to its id`);
      }
      for (const r of this.db.prepare("SELECT e.src, e.dst FROM edge e LEFT JOIN obj o ON o.id = e.dst WHERE o.id IS NULL").all() as any[])
        problems.push(`object ${r.src} references missing ${r.dst}`);
      for (const r of this.db.prepare("SELECT r.name, r.id FROM ref r LEFT JOIN obj o ON o.id = r.id WHERE o.id IS NULL").all() as any[])
        problems.push(`ref ${r.name} names missing object ${r.id}`);
    } catch (e) {
      problems.push(`read failed: ${(e as Error).message}`);
    }
    return { objects, bytes, problems };
  }

  async recover() {
    // SQLite replays or discards the WAL when the file is opened; there is nothing to do by hand.
    return [];
  }

  async gc() {
    const keep = JSON.stringify(Object.values(await this.refs()));
    this.db.exec("BEGIN IMMEDIATE");
    this.db.exec("CREATE TEMP TABLE IF NOT EXISTS live(id TEXT PRIMARY KEY) WITHOUT ROWID; DELETE FROM live;");
    const ins = this.db.prepare("INSERT OR IGNORE INTO live VALUES(?)");
    for (const id of this.closureSql(this.db, JSON.parse(keep), [])) ins.run(id);
    let removed = 0;
    if (this.external) {
      // Rows first decide what is live; then every payload file no live row names is unlinked.
      const root = path.join(this.dir, "blobs", "sha256");
      for (const aa of fs.existsSync(root) ? fs.readdirSync(root) : [])
        for (const f of fs.readdirSync(path.join(root, aa)))
          if (!this.db.prepare("SELECT 1 FROM live WHERE id=?").get(f)) {
            fs.rmSync(path.join(root, aa, f));
            if (!this.db.prepare("SELECT 1 FROM obj WHERE id=?").get(f)) removed++;
          }
    }
    removed += Number(this.db.prepare("DELETE FROM obj WHERE id NOT IN (SELECT id FROM live)").run().changes);
    this.db.exec(`DELETE FROM edge WHERE src NOT IN (SELECT id FROM live);
      DELETE FROM commit_parent WHERE child NOT IN (SELECT id FROM live);
      DELETE FROM commit_meta WHERE id NOT IN (SELECT id FROM live);`);
    this.db.exec("COMMIT");
    this.db.exec("VACUUM");
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    return { removed };
  }

  async compact() {
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  /** A WAL-safe single-file copy taken while the database is open. */
  snapshotTo(file: string) {
    this.db.prepare("VACUUM INTO ?").run(file);
  }

  disk(): DiskStats {
    return diskOf(this.dir, fs, path);
  }

  async close() {
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {}
    this.db.close();
  }
}
