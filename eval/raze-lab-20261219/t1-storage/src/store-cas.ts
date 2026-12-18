/**
 * Challenger A: a folder, content-addressed files and an append-only journal. No process runs
 * when the app is closed and nothing here needs one to read it:
 *
 *   objects/<aa>/<sha256>          opaque payload bytes (`sha256sum` verifies them)
 *   records/<kind>/<sha256>.json   canonical JSON records (`jq` reads them)
 *   refs/<name>                    one line: the commit id a line points at
 *   journal.jsonl                  append-only log of every ref move (rebuilds refs)
 *   tmp/                           in-flight writes; anything here is garbage after a crash
 *
 * Write order is bytes, then refs, then journal, each made durable before the next, so a crash
 * can leave unreferenced bytes but never a ref that names something missing.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Obj, sha256 } from "./canon.ts";
import { type DiskStats, type ImportResult, type RefUpdate, type ShareStats, type Store, RECORD_KINDS, diskOf, refsOf } from "./model.ts";
import { TarWriter, readTar } from "./tar.ts";

/**
 * How writes are made durable.
 *  "each"   fsync every file and its directory (portable; the default and the one every claim
 *           in the report is made under).
 *  "syncfs" write everything, then one `sync -f` of the filesystem per step (Linux coreutils;
 *           the same idea as git's batch mode). Measured as an alternative, not relied on.
 *  "none"   no flushing at all, only to price the other two.
 */
export const casSettings: { fsync: "each" | "syncfs" | "none" } = { fsync: (process.env.PE_CAS_FSYNC as any) ?? "each" };

function fsyncDir(dir: string) {
  if (casSettings.fsync !== "each") return;
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function syncFs(dir: string) {
  if (casSettings.fsync === "syncfs") spawnSync("sync", ["-f", dir]);
}

function writeDurable(file: string, tmpDir: string, bytes: Uint8Array | string) {
  const tmp = path.join(tmpDir, `${process.pid}-${Math.random().toString(36).slice(2)}`);
  const fd = fs.openSync(tmp, "wx");
  try {
    fs.writeSync(fd, bytes as any);
    if (casSettings.fsync === "each") fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

export class CasStore implements Store {
  readonly backend = "cas" as const;
  readonly dir: string;
  /** record id -> kind, read from the directory listing at open. */
  private kinds = new Map<string, string>();
  private refCache = new Map<string, string[]>();
  readonly recovered: string[] = [];

  private constructor(dir: string) {
    this.dir = dir;
  }

  static async init(dir: string): Promise<CasStore> {
    fs.mkdirSync(path.join(dir, "objects"), { recursive: true });
    for (const k of RECORD_KINDS) fs.mkdirSync(path.join(dir, "records", k), { recursive: true });
    fs.mkdirSync(path.join(dir, "refs"), { recursive: true });
    fs.mkdirSync(path.join(dir, "tmp"), { recursive: true });
    fs.writeFileSync(path.join(dir, "journal.jsonl"), "");
    fs.writeFileSync(path.join(dir, "FORMAT"), "pe.project.cas/lab1\n");
    return CasStore.open(dir);
  }

  static async open(dir: string): Promise<CasStore> {
    const s = new CasStore(dir);
    s.lock();
    s.recovered.push(...(await s.recover()));
    for (const k of RECORD_KINDS)
      for (const f of fs.readdirSync(path.join(dir, "records", k)))
        if (f.endsWith(".json")) s.kinds.set(f.slice(0, -5), k);
    return s;
  }

  private lock() {
    const lock = path.join(this.dir, "LOCK");
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.writeFileSync(lock, String(process.pid), { flag: "wx" });
        return;
      } catch {
        const pid = Number(fs.readFileSync(lock, "utf8"));
        let alive = false;
        try {
          process.kill(pid, 0);
          alive = pid !== process.pid;
        } catch {
          alive = false;
        }
        if (alive) throw new Error(`store is locked by live process ${pid}`);
        fs.rmSync(lock);
        this.recovered.push(`removed stale lock of dead process ${pid}`);
      }
    }
  }

  private pathOf(kind: string, id: string) {
    return kind === "blob"
      ? path.join(this.dir, "objects", id.slice(0, 2), id)
      : path.join(this.dir, "records", kind, `${id}.json`);
  }

  async write(objs: Obj[], refs: RefUpdate[], note: string): Promise<void> {
    const tmp = path.join(this.dir, "tmp");
    const dirs = new Set<string>();
    for (const o of objs) {
      const p = this.pathOf(o.kind, o.id);
      if (fs.existsSync(p)) continue;
      const d = path.dirname(p);
      if (!fs.existsSync(d)) {
        fs.mkdirSync(d, { recursive: true });
        dirs.add(path.dirname(d));
      }
      writeDurable(p, tmp, o.bytes);
      dirs.add(d);
      if (o.kind !== "blob") this.kinds.set(o.id, o.kind);
    }
    for (const d of dirs) fsyncDir(d);
    syncFs(this.dir);
    if (refs.length === 0) return;
    const current = await this.refs();
    for (const r of refs) {
      if (r.expect !== undefined && (current[r.name] ?? null) !== r.expect)
        throw new Error(`ref ${r.name} moved: expected ${r.expect}, found ${current[r.name] ?? null}`);
      if (r.to !== null && !(await this.has(r.to))) throw new Error(`ref ${r.name} would name a missing object ${r.to}`);
    }
    const moved: { name: string; from: string | null; to: string | null }[] = [];
    for (const r of refs) {
      const p = path.join(this.dir, "refs", r.name);
      if (r.to === null) fs.rmSync(p, { force: true });
      else {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        writeDurable(p, tmp, `${r.to}\n`);
      }
      fsyncDir(path.dirname(p));
      moved.push({ name: r.name, from: current[r.name] ?? null, to: r.to });
    }
    syncFs(this.dir);
    const fd = fs.openSync(path.join(this.dir, "journal.jsonl"), "a");
    try {
      fs.writeSync(fd, `${JSON.stringify({ note, refs: moved })}\n`);
      if (casSettings.fsync !== "none") fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  async has(id: string) {
    return this.kinds.has(id) || fs.existsSync(this.pathOf("blob", id));
  }

  async get(id: string): Promise<Obj | null> {
    const kind = this.kinds.get(id) ?? "blob";
    try {
      return { id, kind, bytes: fs.readFileSync(this.pathOf(kind, id)) };
    } catch {
      return null;
    }
  }
  async getMany(ids: string[]) {
    return Promise.all(ids.map((i) => this.get(i)));
  }

  async refs(prefix = ""): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const root = path.join(this.dir, "refs");
    const walk = (d: string, rel: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const name = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(path.join(d, e.name), name);
        else if (name.startsWith(prefix)) out[name] = fs.readFileSync(path.join(d, e.name), "utf8").trim();
      }
    };
    walk(root, "");
    return out;
  }

  async listKind(kind: string) {
    return [...this.kinds].filter(([, k]) => k === kind).map(([id]) => id).sort();
  }

  private async edges(id: string): Promise<string[]> {
    let e = this.refCache.get(id);
    if (e) return e;
    if (!this.kinds.has(id)) return [];
    const o = await this.get(id);
    if (!o) throw new Error(`missing object ${id}`);
    e = refsOf(o);
    this.refCache.set(id, e);
    return e;
  }

  private async walk(heads: string[], stop: Set<string>): Promise<Set<string>> {
    const seen = new Set<string>();
    const queue = heads.filter((h) => !stop.has(h));
    while (queue.length) {
      const id = queue.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      for (const d of await this.edges(id)) if (!seen.has(d) && !stop.has(d)) queue.push(d);
    }
    return seen;
  }

  async closure(heads: string[], haves: string[]) {
    const stop = haves.length ? await this.walk(haves, new Set()) : new Set<string>();
    return [...(await this.walk(heads, stop))];
  }

  private async parents(id: string): Promise<string[]> {
    const o = await this.get(id);
    if (!o) throw new Error(`missing commit ${id}`);
    return JSON.parse(Buffer.from(o.bytes).toString()).parents;
  }

  async ancestors(commit: string) {
    const seen = new Set<string>();
    const order: string[] = [];
    const queue = [commit];
    while (queue.length) {
      const id = queue.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      order.push(id);
      queue.push(...(await this.parents(id)));
    }
    return order;
  }

  async mergeBase(a: string, b: string) {
    const inB = new Set(await this.ancestors(b));
    const common = (await this.ancestors(a)).filter((c) => inB.has(c));
    const dominated = new Set<string>();
    for (const c of common) for (const anc of (await this.ancestors(c)).slice(1)) dominated.add(anc);
    return common.filter((c) => !dominated.has(c)).sort()[0] ?? null;
  }

  async referrers(id: string, kind: string) {
    const out: string[] = [];
    for (const r of await this.listKind(kind)) if ((await this.edges(r)).includes(id)) out.push(r);
    return out;
  }

  async exportShare(file: string, heads: Record<string, string>, haves: string[]): Promise<ShareStats> {
    const ids = (await this.closure(Object.values(heads), haves)).sort();
    const tar = new TarWriter(file);
    tar.add("share.json", Buffer.from(JSON.stringify({ format: "pe.share.cas/lab1", heads, haves, objects: ids.length }, null, 1)));
    for (const id of ids) {
      const o = (await this.get(id))!;
      tar.add(o.kind === "blob" ? `objects/${id.slice(0, 2)}/${id}` : `records/${o.kind}/${id}.json`, o.bytes);
    }
    tar.close();
    return { file, bytes: fs.statSync(file).size, objects: ids.length, heads };
  }

  async importShare(file: string): Promise<ImportResult> {
    const fail = (problem: string): ImportResult => ({ ok: false, problem, heads: {}, newObjects: 0, knownObjects: 0, newBytes: 0 });
    let entries: { name: string; data: Buffer }[];
    try {
      entries = readTar(file);
    } catch (e) {
      return fail(`unreadable share: ${(e as Error).message}`);
    }
    const meta = entries.find((e) => e.name === "share.json");
    if (!meta) return fail("share has no share.json");
    const heads = JSON.parse(meta.data.toString()).heads as Record<string, string>;
    const incoming = new Map<string, Obj>();
    for (const e of entries) {
      if (e.name === "share.json") continue;
      const m = /^(?:objects\/[0-9a-f]{2}\/([0-9a-f]{64})|records\/([a-z]+)\/([0-9a-f]{64})\.json)$/.exec(e.name);
      if (!m) return fail(`unexpected entry ${e.name}`);
      const id = m[1] ?? m[3]!;
      const kind = m[1] ? "blob" : m[2]!;
      if (sha256(e.data) !== id) return fail(`entry ${e.name} does not hash to its name`);
      if (kind !== "blob" && JSON.parse(e.data.toString()).kind !== kind) return fail(`entry ${e.name} is not a ${kind}`);
      incoming.set(id, { id, kind, bytes: e.data });
    }
    for (const o of incoming.values())
      for (const d of refsOf(o))
        if (!incoming.has(d) && !(await this.has(d))) return fail(`missing prerequisite ${d} (needed by ${o.kind} ${o.id})`);
    for (const h of Object.values(heads)) if (!incoming.has(h) && !(await this.has(h))) return fail(`share head ${h} is not in the share`);
    const fresh: Obj[] = [];
    let known = 0;
    for (const o of incoming.values()) {
      // A copy we already hold but that no longer hashes is replaced: a share heals bit rot.
      const mine = await this.get(o.id);
      if (mine && sha256(mine.bytes) === o.id) known++;
      else {
        if (mine) fs.rmSync(this.pathOf(o.kind, o.id));
        fresh.push(o);
      }
    }
    await this.write(fresh, [], "import");
    return { ok: true, heads, newObjects: fresh.length, knownObjects: known, newBytes: fresh.reduce((n, o) => n + o.bytes.byteLength, 0) };
  }

  async verify() {
    const problems: string[] = [];
    let objects = 0;
    let bytes = 0;
    const check = (file: string, id: string) => {
      const b = fs.readFileSync(file);
      objects++;
      bytes += b.byteLength;
      if (sha256(b) !== id) problems.push(`${path.relative(this.dir, file)} does not hash to its name`);
    };
    for (const aa of fs.readdirSync(path.join(this.dir, "objects")))
      for (const f of fs.readdirSync(path.join(this.dir, "objects", aa))) check(path.join(this.dir, "objects", aa, f), f);
    for (const [id, kind] of this.kinds) check(this.pathOf(kind, id), id);
    for (const [name, id] of Object.entries(await this.refs())) {
      if (!(await this.has(id))) {
        problems.push(`ref ${name} names missing object ${id}`);
        continue;
      }
      for (const dep of await this.closure([id], [])) if (!(await this.has(dep))) problems.push(`ref ${name} reaches missing object ${dep}`);
    }
    return { objects, bytes, problems };
  }

  async recover() {
    const actions: string[] = [];
    const tmp = path.join(this.dir, "tmp");
    for (const f of fs.readdirSync(tmp)) {
      fs.rmSync(path.join(tmp, f));
      actions.push(`removed in-flight temp file tmp/${f}`);
    }
    const journal = path.join(this.dir, "journal.jsonl");
    const text = fs.readFileSync(journal, "utf8");
    const lines = text.split("\n");
    const tail = lines.pop()!;
    const good: any[] = [];
    let torn = tail.length > 0;
    for (const l of lines) {
      try {
        good.push(JSON.parse(l));
      } catch {
        torn = true;
        break;
      }
    }
    if (torn) {
      fs.writeFileSync(journal, good.map((g) => `${JSON.stringify(g)}\n`).join(""));
      actions.push("truncated a torn journal tail");
    }
    // A ref that is unreadable or names a missing object falls back to its last journalled value.
    const refs = await this.refs();
    for (const [name, id] of Object.entries(refs)) {
      const present = /^[0-9a-f]{64}$/.test(id) && (fs.existsSync(this.pathOf("commit", id)) || fs.existsSync(this.pathOf("blob", id)));
      if (present) continue;
      const last = [...good].reverse().flatMap((g) => g.refs as { name: string; to: string | null }[]).find((r) => r.name === name && r.to && fs.existsSync(this.pathOf("commit", r.to)));
      const p = path.join(this.dir, "refs", name);
      if (last?.to) {
        writeDurable(p, tmp, `${last.to}\n`);
        actions.push(`restored ref ${name} from the journal`);
      } else {
        fs.rmSync(p);
        actions.push(`dropped unreadable ref ${name}`);
      }
    }
    return actions;
  }

  async gc() {
    const keep = new Set(await this.closure(Object.values(await this.refs()), []));
    let removed = 0;
    for (const aa of fs.readdirSync(path.join(this.dir, "objects")))
      for (const f of fs.readdirSync(path.join(this.dir, "objects", aa)))
        if (!keep.has(f)) {
          fs.rmSync(path.join(this.dir, "objects", aa, f));
          removed++;
        }
    for (const [id, kind] of [...this.kinds])
      if (!keep.has(id)) {
        fs.rmSync(this.pathOf(kind, id));
        this.kinds.delete(id);
        removed++;
      }
    return { removed };
  }

  async compact() {}

  disk(): DiskStats {
    return diskOf(this.dir, fs, path);
  }

  async close() {
    fs.rmSync(path.join(this.dir, "LOCK"), { force: true });
  }
}
