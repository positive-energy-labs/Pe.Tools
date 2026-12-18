// One portable project file: `<name>.peproj.sqlite`. Track 1's winning shape, built for real here:
//   - every record is an object named by the sha256 of its canonical JSON, stored gzip-compressed on its own;
//   - lines (main, forks, private explorations) are the only mutable rows: a name and a head;
//   - the write-ahead log is folded into the main file at every commit, so copying ONLY the .peproj.sqlite file
//     carries every acknowledged commit;
//   - secure_delete=ON, so a discarded private line's bytes leave the file;
//   - sharing is an export file built from published lines only, never a copy of the working store.
// No absolute path, machine name or Autodesk identifier is part of any identity: the project id is minted once.
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { readFileSync, writeFileSync } from "node:fs";
import { canonical, sha256Hex } from "./canonical.ts";

export type Ref = `sha256:${string}`;
const REF = /^sha256:[0-9a-f]{64}$/;
export const isRef = (x: unknown): x is Ref => typeof x === "string" && REF.test(x);

export interface Commit {
  schema: "pe.converged.commit/1";
  parents: Ref[];
  author: string;
  actor: "person" | "agent";
  onBehalfOf?: string;
  at: string;
  act: "baseline" | "explore" | "fork" | "adopt" | "note";
  work: Ref;
  adds: Ref[];
  message: string;
}
export interface LineRow { name: string; head: Ref; visibility: "published" | "private" }
export interface OpenOptions { fold?: boolean; secureDelete?: boolean; readOnly?: boolean }

/** Every ref a record names, at any depth. */
export function refsIn(value: unknown, out: Ref[] = []): Ref[] {
  if (isRef(value)) out.push(value);
  else if (Array.isArray(value)) for (const v of value) refsIn(v, out);
  else if (value && typeof value === "object") for (const v of Object.values(value)) refsIn(v, out);
  return out;
}

export class Project {
  readonly db: DatabaseSync;
  readonly fold: boolean;
  readonly path: string;
  private constructor(path: string, o: OpenOptions) {
    this.path = path;
    this.fold = o.fold ?? true;
    this.db = new DatabaseSync(path, { readOnly: o.readOnly ?? false });
    this.db.exec("PRAGMA busy_timeout=5000");
    if (!o.readOnly) {
      this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
      // Control stores in the proof switch these off to show what each setting buys.
      this.db.exec(`PRAGMA secure_delete=${(o.secureDelete ?? true) ? "ON" : "OFF"}`);
      if (!this.fold) this.db.exec("PRAGMA wal_autocheckpoint=0");
    }
  }

  static create(path: string, project: { id?: string; name: string }, o: OpenOptions = {}) {
    const p = new Project(path, o);
    p.db.exec(`
      CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE object(
        ref TEXT PRIMARY KEY CHECK (ref GLOB 'sha256:*' AND length(ref) = 71),
        kind TEXT NOT NULL,
        codec TEXT NOT NULL CHECK (codec = 'gzip'),
        raw_size INTEGER NOT NULL CHECK (raw_size > 0),
        bytes BLOB NOT NULL) STRICT;
      CREATE TABLE line(
        name TEXT PRIMARY KEY,
        head TEXT NOT NULL REFERENCES object(ref),
        visibility TEXT NOT NULL CHECK (visibility IN ('published','private'))) STRICT;`);
    const id = project.id ?? randomUUID();
    p.tx(() => {
      p.db.prepare("INSERT INTO meta VALUES ('schema','pe.converged.project/1'),('projectId',?),('name',?)").run(id, project.name);
    });
    return p;
  }

  static open(path: string, o: OpenOptions = {}) {
    const p = new Project(path, o);
    p.meta("projectId"); // fail fast on a file that is not a project
    return p;
  }

  meta(key: string): string {
    const row = this.db.prepare("SELECT value FROM meta WHERE key=?").get(key) as { value: string } | undefined;
    if (!row) throw new Error(`${this.path} is not a converged project (no meta.${key})`);
    return row.value;
  }
  get id() { return this.meta("projectId"); }
  get name() { return this.meta("name"); }

  // ---- objects -----------------------------------------------------------------------------------------------
  put(kind: string, value: unknown) {
    const text = canonical(value);
    const ref = `sha256:${sha256Hex(text)}` as Ref;
    const raw = Buffer.from(text, "utf8");
    const bytes = gzipSync(raw, { level: 9 });
    const r = this.db.prepare("INSERT OR IGNORE INTO object(ref,kind,codec,raw_size,bytes) VALUES (?,?,'gzip',?,?)").run(ref, kind, raw.length, bytes);
    return { ref, kind, rawSize: raw.length, storedSize: bytes.length, isNew: r.changes === 1 };
  }
  has(ref: Ref) { return !!this.db.prepare("SELECT 1 FROM object WHERE ref=?").get(ref); }
  get<T = unknown>(ref: Ref): T {
    const row = this.db.prepare("SELECT bytes FROM object WHERE ref=?").get(ref) as { bytes: Uint8Array } | undefined;
    if (!row) throw new Error(`missing object ${ref}`);
    return JSON.parse(gunzipSync(row.bytes).toString("utf8")) as T;
  }
  kindOf(ref: Ref) { return (this.db.prepare("SELECT kind FROM object WHERE ref=?").get(ref) as { kind: string }).kind; }

  // ---- lines and commits -------------------------------------------------------------------------------------
  lines(): LineRow[] { return this.db.prepare("SELECT name, head, visibility FROM line ORDER BY name").all() as unknown as LineRow[]; }
  line(name: string): LineRow {
    const row = this.db.prepare("SELECT name, head, visibility FROM line WHERE name=?").get(name) as LineRow | undefined;
    if (!row) throw new Error(`no line '${name}' in ${this.path}`);
    return row;
  }
  history(name: string): { ref: Ref; commit: Commit }[] {
    const out: { ref: Ref; commit: Commit }[] = [];
    let ref: Ref | undefined = this.line(name).head;
    while (ref) {
      const commit: Commit = this.get<Commit>(ref);
      out.push({ ref, commit });
      ref = commit.parents[0];
    }
    return out;
  }
  /** Commits reachable from the given heads (all parents, not only first). */
  ancestry(heads: Ref[]): Set<Ref> {
    const seen = new Set<Ref>();
    const stack = [...heads];
    while (stack.length) {
      const r = stack.pop()!;
      if (seen.has(r)) continue;
      seen.add(r);
      stack.push(...this.get<Commit>(r).parents);
    }
    return seen;
  }
  private publishedAncestry() { return this.ancestry(this.lines().filter((l) => l.visibility === "published").map((l) => l.head)); }

  /** One commit: records, commit object and line head move in one transaction, then the log is folded. */
  commit(line: string, c: Omit<Commit, "schema" | "parents"> & { parents?: Ref[] }, o: { create?: "published" | "private"; expectHead?: Ref | null } = {}) {
    const out = this.tx(() => {
      const existing = this.db.prepare("SELECT head, visibility FROM line WHERE name=?").get(line) as LineRow | undefined;
      if (!existing && !o.create) throw new Error(`no line '${line}'`);
      if (o.expectHead !== undefined && (existing?.head ?? null) !== o.expectHead)
        throw new Error(`line '${line}' moved: expected ${o.expectHead}, found ${existing?.head ?? null}`);
      const visibility = existing?.visibility ?? o.create!;
      const parents = c.parents ?? (existing ? [existing.head] : []);
      for (const r of [c.work, ...c.adds, ...parents]) if (!this.has(r)) throw new Error(`commit names missing object ${r}`);
      if (visibility === "published") {
        // A published commit names only published ancestors: a private line is never reachable from a share.
        const pub = this.publishedAncestry();
        for (const p of parents) if (!pub.has(p)) throw new Error(`published line '${line}' cannot name unpublished parent ${p}`);
      }
      const commit: Commit = { schema: "pe.converged.commit/1", parents, ...c };
      const { ref } = this.put("commit", commit);
      if (existing) this.db.prepare("UPDATE line SET head=? WHERE name=?").run(ref, line);
      else this.db.prepare("INSERT INTO line(name, head, visibility) VALUES (?,?,?)").run(line, ref, visibility);
      return { ref, commit };
    });
    this.checkpoint();
    return out;
  }

  /** Delete a private line and every object only it reached; secure_delete zeroes the freed bytes. */
  discard(line: string) {
    const before = this.stats();
    const removed = this.tx(() => {
      const l = this.line(line);
      if (l.visibility !== "private") throw new Error(`refusing to discard published line '${line}'`);
      const doomed = this.reach([l.head]);
      this.db.prepare("DELETE FROM line WHERE name=?").run(line);
      const live = this.reach(this.lines().map((x) => x.head));
      const del = this.db.prepare("DELETE FROM object WHERE ref=?");
      let n = 0;
      for (const ref of doomed) if (!live.has(ref)) n += Number(del.run(ref).changes);
      return n;
    });
    this.checkpoint();
    return { line, removedObjects: removed, before, after: this.stats() };
  }
  /** Every object reachable from the given refs through the refs records name. */
  reach(from: Ref[]): Set<Ref> {
    const seen = new Set<Ref>();
    const stack = [...from];
    while (stack.length) {
      const r = stack.pop()!;
      if (seen.has(r)) continue;
      seen.add(r);
      stack.push(...refsIn(this.get(r)));
    }
    return seen;
  }

  // ---- share files -------------------------------------------------------------------------------------------
  /** A share carries published lines and exactly the objects they reach. `includePrivate` exists only for the proof's positive control. */
  exportShare(file: string, by: string, o: { includePrivate?: boolean } = {}) {
    const lines = this.lines().filter((l) => o.includePrivate || l.visibility === "published");
    const reach = this.reach(lines.map((l) => l.head));
    const rows = [...reach].sort().map((ref) => this.db.prepare("SELECT ref, kind, raw_size, bytes FROM object WHERE ref=?").get(ref) as { ref: Ref; kind: string; raw_size: number; bytes: Uint8Array });
    const header = { schema: "pe.converged.share/1", project: { id: this.id, name: this.name }, exportedBy: by, lines: lines.map(({ name, head, visibility }) => ({ name, head, visibility })), objects: rows.length };
    const body = [JSON.stringify(header), ...rows.map((r) => JSON.stringify({ ref: r.ref, kind: r.kind, rawSize: r.raw_size, gzipB64: Buffer.from(r.bytes).toString("base64") }))].join("\n") + "\n";
    const bytes = gzipSync(Buffer.from(body, "utf8"), { level: 9 });
    writeFileSync(file, bytes, { flush: true });
    return { file, bytes: bytes.length, objects: rows.length, lines: header.lines };
  }

  static readShare(file: string) {
    const text = gunzipSync(readFileSync(file)).toString("utf8").trimEnd().split("\n");
    const header = JSON.parse(text[0]!) as { schema: string; project: { id: string; name: string }; exportedBy: string; lines: LineRow[]; objects: number };
    if (header.schema !== "pe.converged.share/1") throw new Error(`not a share: ${header.schema}`);
    const objects = text.slice(1).map((l) => JSON.parse(l) as { ref: Ref; kind: string; rawSize: number; gzipB64: string });
    if (objects.length !== header.objects) throw new Error(`truncated share: header says ${header.objects} objects, file holds ${objects.length}`);
    // Verify every byte before anything changes.
    for (const o of objects) {
      const raw = gunzipSync(Buffer.from(o.gzipB64, "base64"));
      if (`sha256:${sha256Hex(raw)}` !== o.ref) throw new Error(`share object ${o.ref} does not match its name`);
      if (raw.length !== o.rawSize) throw new Error(`share object ${o.ref} size mismatch`);
    }
    return { header, objects };
  }

  /** Import a share: verified whole, applied in one transaction, idempotent on repeat. */
  importShare(file: string) {
    const { header, objects } = Project.readShare(file);
    if (header.project.id !== this.id) throw new Error(`share is for project ${header.project.id}, this file is ${this.id}`);
    const report = this.tx(() => {
      let added = 0;
      const ins = this.db.prepare("INSERT OR IGNORE INTO object(ref,kind,codec,raw_size,bytes) VALUES (?,?,'gzip',?,?)");
      for (const o of objects) added += Number(ins.run(o.ref, o.kind, o.rawSize, Buffer.from(o.gzipB64, "base64")).changes);
      const lines: { name: string; outcome: string }[] = [];
      for (const l of header.lines) {
        const mine = this.db.prepare("SELECT head FROM line WHERE name=?").get(l.name) as { head: Ref } | undefined;
        if (!mine) {
          this.db.prepare("INSERT INTO line(name, head, visibility) VALUES (?,?,'published')").run(l.name, l.head);
          lines.push({ name: l.name, outcome: "created" });
        } else if (mine.head === l.head) lines.push({ name: l.name, outcome: "unchanged" });
        else if (this.ancestry([l.head]).has(mine.head)) {
          this.db.prepare("UPDATE line SET head=? WHERE name=?").run(l.head, l.name);
          lines.push({ name: l.name, outcome: "fast-forwarded" });
        } else if (this.ancestry([mine.head]).has(l.head)) lines.push({ name: l.name, outcome: "already-contains" });
        else {
          const name = `${l.name}@${header.exportedBy}`;
          this.db.prepare("INSERT INTO line(name, head, visibility) VALUES (?,?,'published') ON CONFLICT(name) DO UPDATE SET head=excluded.head").run(name, l.head);
          lines.push({ name, outcome: "diverged: kept beside yours" });
        }
      }
      return { from: header.exportedBy, objectsInShare: objects.length, objectsAdded: added, lines };
    });
    this.checkpoint();
    return report;
  }

  /** Clone a project from a share into a new file (the receiver's first contact). */
  static fromShare(path: string, file: string, o: OpenOptions = {}) {
    const { header } = Project.readShare(file);
    const p = Project.create(path, header.project, o);
    return { project: p, report: p.importShare(file) };
  }

  // ---- integrity and housekeeping ----------------------------------------------------------------------------
  verify() {
    const rows = this.db.prepare("SELECT ref, raw_size, bytes FROM object").all() as { ref: Ref; raw_size: number; bytes: Uint8Array }[];
    const bad = rows.filter((r) => `sha256:${sha256Hex(gunzipSync(r.bytes))}` !== r.ref).map((r) => r.ref);
    const dangling = this.lines().flatMap((l) => [...this.ancestry([l.head])]).flatMap((c) => refsIn(this.get(c))).filter((r) => !this.has(r));
    return { objects: rows.length, bad, dangling: [...new Set(dangling)], ok: bad.length === 0 && dangling.length === 0 };
  }
  stats() {
    const s = this.db.prepare("SELECT count(*) n, coalesce(sum(raw_size),0) raw, coalesce(sum(length(bytes)),0) stored FROM object").get() as { n: number; raw: number; stored: number };
    const commits = (this.db.prepare("SELECT count(*) n FROM object WHERE kind='commit'").get() as { n: number }).n;
    return { objects: s.n, commits, rawBytes: s.raw, storedBytes: s.stored, lines: this.lines().length };
  }
  byKind() {
    return this.db.prepare("SELECT kind, count(*) n, sum(raw_size) raw, sum(length(bytes)) stored FROM object GROUP BY kind ORDER BY kind").all() as { kind: string; n: number; raw: number; stored: number }[];
  }

  /** Fold the write-ahead log into the main file. Fails loudly: a silent partial fold is the bug Track 1 found. */
  checkpoint() {
    if (!this.fold) return;
    for (let i = 0; i < 50; i++) {
      const r = this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number; log: number; checkpointed: number };
      if (r.busy === 0) return;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    throw new Error(`could not fold the write-ahead log into ${this.path}: a reader held it for 500 ms`);
  }

  tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  close() { this.db.close(); }
}
