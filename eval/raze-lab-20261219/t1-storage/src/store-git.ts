/**
 * Challenger C: a bare Git repository (`project.git`) driven only through git's own plumbing,
 * plus a thin, rebuildable domain index.
 *
 * One domain commit is one git commit. Its tree is the whole set of objects that commit can
 * reach, laid out so an engineer with nothing but `git` can read it:
 *
 *   commits/<sha256>.json          every domain commit record in this history
 *   records/<kind>/<sha256>.json   every other record
 *   objects/<aa>/<sha256>          payload bytes
 *   work/<route>/<scope>.json      the current Work, pretty-printed, so `git diff a b -- work/`
 *                                  is a side-by-side comparison
 *
 * Writes go through one `git fast-import` (one pack, fsynced) and one `git update-ref --stdin`
 * transaction. Reads go through a long-lived `git cat-file --batch`. A share is a `git bundle`.
 * `pe-index.jsonl` maps a sha256 to its git object; it is rebuilt from git whenever it is
 * missing, torn or behind.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Obj, sha256 } from "./canon.ts";
import { type DiskStats, type ImportResult, type RefUpdate, type ShareStats, type Store, diskOf, refsOf } from "./model.ts";

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", TZ: "UTC", LC_ALL: "C" };
const ZERO = "0".repeat(40);

const gitBlobOid = (bytes: Uint8Array) => createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");

const pathOf = (kind: string, id: string) =>
  kind === "blob" ? `objects/${id.slice(0, 2)}/${id}` : kind === "commit" ? `commits/${id}.json` : `records/${kind}/${id}.json`;

const ofPath = (p: string): { id: string; kind: string } | null => {
  const m = /^(?:objects\/[0-9a-f]{2}\/([0-9a-f]{64})|commits\/([0-9a-f]{64})\.json|records\/([a-z]+)\/([0-9a-f]{64})\.json)$/.exec(p);
  if (!m) return null;
  return m[1] ? { id: m[1], kind: "blob" } : m[2] ? { id: m[2], kind: "commit" } : { id: m[4]!, kind: m[3]! };
};

const gitRef = (name: string) => (name.startsWith("local/") ? `refs/${name}` : `refs/heads/${name}`);
const domainRef = (ref: string) => (ref.startsWith("refs/heads/") ? ref.slice(11) : ref.slice(5));

function run(gitDir: string, args: string[], input?: Uint8Array | string): Promise<{ code: number; out: Buffer; err: string }> {
  return new Promise((resolve, reject) => {
    const c = spawn("git", ["--git-dir", gitDir, ...args], { env: ENV });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    c.stdout.on("data", (d) => out.push(d));
    c.stderr.on("data", (d) => err.push(d));
    c.on("error", reject);
    c.on("close", (code) => resolve({ code: code ?? -1, out: Buffer.concat(out), err: Buffer.concat(err).toString() }));
    c.stdin.on("error", () => {});
    c.stdin.end(input ?? "");
  });
}

async function ok(gitDir: string, args: string[], input?: Uint8Array | string): Promise<string> {
  const r = await run(gitDir, args, input);
  if (r.code !== 0) throw new Error(`git ${args.slice(0, 3).join(" ")} failed (${r.code}): ${r.err.trim().slice(0, 400)}`);
  return r.out.toString();
}

/** One long-lived `git cat-file --batch[-check]`, so a read is a pipe round trip, not a spawn. */
class CatFile {
  private child: ChildProcessWithoutNullStreams;
  private acc: Buffer = Buffer.alloc(0);
  private wake: (() => void) | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private dead = false;
  private readonly contents: boolean;

  constructor(gitDir: string, contents: boolean) {
    this.contents = contents;
    this.child = spawn("git", ["--git-dir", gitDir, "cat-file", contents ? "--batch" : "--batch-check"], { env: ENV });
    this.child.stdout.on("data", (d: Buffer) => {
      this.acc = this.acc.length ? Buffer.concat([this.acc, d]) : d;
      this.wake?.();
    });
    this.child.on("close", () => {
      this.dead = true;
      this.wake?.();
    });
    this.child.stdin.on("error", () => {});
  }

  private async more() {
    if (this.dead) throw new Error("git cat-file exited");
    await new Promise<void>((r) => (this.wake = r));
    this.wake = null;
  }
  private async line(): Promise<string> {
    let at: number;
    while ((at = this.acc.indexOf(10)) < 0) await this.more();
    const l = this.acc.subarray(0, at).toString();
    this.acc = this.acc.subarray(at + 1);
    return l;
  }
  private async take(n: number): Promise<Buffer> {
    while (this.acc.length < n + 1) await this.more();
    const b = Buffer.from(this.acc.subarray(0, n));
    this.acc = this.acc.subarray(n + 1);
    return b;
  }

  /** Null where git has no such object. */
  ask(names: string[]): Promise<({ size: number; data: Buffer | null } | null)[]> {
    const next = this.chain.then(async () => {
      if (names.length === 0) return [];
      this.child.stdin.write(`${names.join("\n")}\n`);
      const out: ({ size: number; data: Buffer | null } | null)[] = [];
      for (let i = 0; i < names.length; i++) {
        const head = await this.line();
        if (head.endsWith(" missing")) {
          out.push(null);
          continue;
        }
        const size = Number(head.split(" ")[2]);
        out.push({ size, data: this.contents ? await this.take(size) : null });
      }
      return out;
    });
    this.chain = next.catch(() => {});
    return next;
  }
  close() {
    this.child.stdin.end();
  }
}

export class GitStore implements Store {
  readonly backend = "git" as const;
  readonly dir: string;
  private git: string;
  /** domain id -> kind and git blob oid. */
  private index = new Map<string, { kind: string; oid: string }>();
  /** domain commit id <-> git commit oid. */
  private commits = new Map<string, string>();
  private byOid = new Map<string, string>();
  private reader!: CatFile;
  private checker!: CatFile;
  private edgeCache = new Map<string, string[]>();
  private damaged = false;
  readonly recovered: string[] = [];

  private constructor(dir: string) {
    this.dir = dir;
    this.git = path.join(dir, "project.git");
  }

  static async init(dir: string): Promise<GitStore> {
    fs.mkdirSync(dir, { recursive: true });
    const s = new GitStore(dir);
    await new Promise<void>((resolve, reject) =>
      spawn("git", ["init", "-q", "--bare", "--initial-branch=main", s.git], { env: ENV }).on("close", (c) => (c === 0 ? resolve() : reject(new Error("git init failed")))),
    );
    for (const [k, v] of [
      ["core.fsync", "all"], // git's default leaves loose objects and refs unsynced
      ["core.fsyncMethod", "fsync"],
      ["gc.auto", "0"],
      ["core.logAllRefUpdates", "always"], // the reflog is git's own journal of ref moves
      ["fastimport.unpackLimit", "1"],
      ["transfer.unpackLimit", "1"],
      ["transfer.fsckObjects", "true"],
      ["core.bigFileThreshold", "512m"],
    ] as const)
      await ok(s.git, ["config", k, v]);
    fs.writeFileSync(path.join(s.git, "pe-index.jsonl"), "");
    return GitStore.open(dir);
  }

  static async open(dir: string): Promise<GitStore> {
    const s = new GitStore(dir);
    if (!fs.existsSync(s.git)) throw new Error(`no project.git in ${dir}`);
    s.recovered.push(...(await s.sweep()));
    s.reader = new CatFile(s.git, true);
    s.checker = new CatFile(s.git, false);
    if (!s.loadIndex() || !(await s.indexCoversRefs())) {
      await s.rebuildIndex();
      s.recovered.push("rebuilt the domain index from git");
    }
    return s;
  }

  private loadIndex(): boolean {
    const file = path.join(this.git, "pe-index.jsonl");
    if (!fs.existsSync(file)) return false;
    this.index.clear();
    this.commits.clear();
    this.byOid.clear();
    const text = fs.readFileSync(file, "utf8");
    if (text.length && !text.endsWith("\n")) return false;
    try {
      for (const l of text.split("\n")) {
        if (!l) continue;
        const [t, a, b, c] = JSON.parse(l) as [string, string, string, string];
        if (t === "o") this.index.set(a, { kind: b, oid: c });
        else {
          this.commits.set(a, b);
          this.byOid.set(b, a);
        }
      }
    } catch {
      return false;
    }
    return true;
  }

  private async tips(): Promise<[string, string][]> {
    const out = await ok(this.git, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/local"]);
    return out.split("\n").filter(Boolean).map((l) => l.split(" ") as [string, string]);
  }
  private async indexCoversRefs() {
    return (await this.tips()).every(([, oid]) => this.byOid.has(oid));
  }

  /** Everything the index knows can be re-derived from git alone. */
  async rebuildIndex() {
    this.index.clear();
    this.commits.clear();
    this.byOid.clear();
    const lines: string[] = [];
    for (const l of (await ok(this.git, ["rev-list", "--all", "--objects"])).split("\n")) {
      const sp = l.indexOf(" ");
      if (sp < 0) continue;
      const hit = ofPath(l.slice(sp + 1));
      if (hit && !this.index.has(hit.id)) {
        this.index.set(hit.id, { kind: hit.kind, oid: l.slice(0, sp) });
        lines.push(JSON.stringify(["o", hit.id, hit.kind, l.slice(0, sp)]));
      }
    }
    for (const l of (await ok(this.git, ["log", "--all", "--format=%H %(trailers:key=Pe-Commit,valueonly,separator=)"])).split("\n")) {
      const [oid, id] = l.trim().split(" ");
      if (oid && id) {
        this.commits.set(id, oid);
        this.byOid.set(oid, id);
        lines.push(JSON.stringify(["c", id, oid]));
      }
    }
    const file = path.join(this.git, "pe-index.jsonl");
    fs.writeFileSync(`${file}.tmp`, lines.length ? `${lines.join("\n")}\n` : "");
    fs.renameSync(`${file}.tmp`, file);
  }

  private appendIndex(lines: string[]) {
    if (lines.length) fs.appendFileSync(path.join(this.git, "pe-index.jsonl"), `${lines.join("\n")}\n`);
  }

  async write(objs: Obj[], refs: RefUpdate[], note: string): Promise<void> {
    const commit = objs.filter((o) => o.kind === "commit");
    if (commit.length > 1 || (objs.length > 0 && commit.length === 0)) throw new Error("a git write carries exactly one commit");
    const indexLines: string[] = [];
    let txRef: string | null = null;
    if (commit.length === 1) {
      const c = JSON.parse(Buffer.from(commit[0]!.bytes).toString());
      const parents = (c.parents as string[]).map((p) => {
        const oid = this.commits.get(p);
        if (!oid) throw new Error(`parent commit ${p} is not in this store`);
        return oid;
      });
      const first = parents[0] ?? null;
      const inTx = new Map(objs.map((o) => [o.id, o]));
      // `feature done`: a stream cut off by a dying writer is rejected, never half-applied.
      const chunks: (Buffer | string)[] = ["feature done\n"];
      const files: string[] = [];
      let mark = 0;
      for (const o of objs) {
        const known = this.index.get(o.id);
        if (known) files.push(`M 100644 ${known.oid} ${pathOf(o.kind, o.id)}\n`);
        else {
          mark++;
          chunks.push(`blob\nmark :${mark}\ndata ${o.bytes.byteLength}\n`, Buffer.from(o.bytes), "\n");
          files.push(`M 100644 :${mark} ${pathOf(o.kind, o.id)}\n`);
          indexLines.push(JSON.stringify(["o", o.id, o.kind, gitBlobOid(o.bytes)]));
        }
      }
      // Anything this commit reaches that its first parent's tree lacks (another parent's
      // history, evidence received from a peer) is carried into this tree by reference.
      const carried = new Set<string>();
      let frontier = [...new Set(objs.flatMap((o) => refsOf(o)))].filter((id) => !inTx.has(id));
      while (frontier.length) {
        const known = frontier.filter((id) => !carried.has(id));
        for (const id of known) if (!this.index.has(id)) throw new Error(`commit would reach ${id}, which this store does not hold`);
        const present = first ? await this.checker.ask(known.map((id) => `${first}:${pathOf(this.index.get(id)!.kind, id)}`)) : known.map(() => null);
        const missing = known.filter((_, i) => !present[i]);
        frontier = [];
        const got = await this.getMany(missing);
        missing.forEach((id, i) => {
          carried.add(id);
          const e = this.index.get(id)!;
          files.push(`M 100644 ${e.oid} ${pathOf(e.kind, id)}\n`);
          frontier.push(...refsOf(got[i]!));
        });
        frontier = [...new Set(frontier)].filter((id) => !inTx.has(id) && !carried.has(id));
      }
      // The readable Work view: only keys whose record changed against the first parent.
      const before: Record<string, string> = first ? JSON.parse(Buffer.from((await this.get(c.parents[0]))!.bytes).toString()).work : {};
      for (const [key, workId] of Object.entries<string>(c.work)) {
        if (before[key] === workId) continue;
        const w = inTx.get(workId) ?? (await this.get(workId));
        const pretty = `${JSON.stringify(JSON.parse(Buffer.from(w!.bytes).toString()).doc, null, 2)}\n`;
        chunks.push(`blob\nmark :${++mark}\ndata ${Buffer.byteLength(pretty)}\n`, pretty, "\n");
        files.push(`M 100644 :${mark} work/${key.replace(/[^A-Za-z0-9._/-]/g, "_")}.json\n`);
      }
      for (const key of Object.keys(before)) if (!(key in c.work)) files.push(`D work/${key.replace(/[^A-Za-z0-9._/-]/g, "_")}.json\n`);
      const who = `${c.author.name} <${c.author.id}@pe.invalid> ${Math.floor(Date.parse(c.at) / 1000)} +0000`;
      const msg = `${c.message}\n\nPe-Commit: ${commit[0]!.id}\nPe-Act: ${c.act}\nPe-Author-Kind: ${c.author.kind}\n`;
      txRef = `refs/pe/tx-${process.pid}-${Math.random().toString(36).slice(2)}`;
      chunks.push(`commit ${txRef}\nmark :${++mark}\nauthor ${who}\ncommitter ${who}\ndata ${Buffer.byteLength(msg)}\n${msg}\n`);
      if (first) chunks.push(`from ${first}\n`);
      for (const p of parents.slice(1)) chunks.push(`merge ${p}\n`);
      chunks.push(files.join(""), "\ndone\n");
      const marks = path.join(this.git, `pe-marks-${process.pid}`);
      await ok(this.git, ["fast-import", "--quiet", "--date-format=raw", `--export-marks=${marks}`], Buffer.concat(chunks.map((x) => (typeof x === "string" ? Buffer.from(x) : x))));
      const oid = new RegExp(`^:${mark} ([0-9a-f]{40})$`, "m").exec(fs.readFileSync(marks, "utf8"))?.[1];
      fs.rmSync(marks, { force: true });
      if (!oid) throw new Error("fast-import did not report the commit");
      this.commits.set(commit[0]!.id, oid);
      this.byOid.set(oid, commit[0]!.id);
      indexLines.push(JSON.stringify(["c", commit[0]!.id, oid]));
      for (const l of indexLines) {
        const [t, a, b, cc] = JSON.parse(l);
        if (t === "o") this.index.set(a, { kind: b, oid: cc });
      }
    }
    const cmds: string[] = [];
    for (const r of refs) {
      const to = r.to === null ? null : this.commits.get(r.to);
      if (r.to !== null && !to) throw new Error(`ref ${r.name} would name a missing commit ${r.to}`);
      const old = r.expect === undefined ? "" : r.expect === null ? ZERO : this.commits.get(r.expect) ?? "1".repeat(40);
      if (to === null) cmds.push(`delete ${gitRef(r.name)}${old && old !== ZERO ? ` ${old}` : ""}`);
      else cmds.push(`update ${gitRef(r.name)} ${to}${old ? ` ${old}` : ""}`);
    }
    if (txRef) cmds.push(`delete ${txRef}`);
    if (cmds.length) {
      const r = await run(this.git, ["update-ref", "-m", note, "--stdin"], `${cmds.join("\n")}\n`);
      if (r.code !== 0) throw new Error(`ref update refused: ${r.err.trim().slice(0, 300)}`);
    }
    this.appendIndex(indexLines);
  }

  async has(id: string) {
    return this.index.has(id);
  }
  async get(id: string) {
    return (await this.getMany([id]))[0]!;
  }
  async getMany(ids: string[]): Promise<(Obj | null)[]> {
    const known = ids.map((id) => this.index.get(id));
    const got = await this.reader.ask(known.filter(Boolean).map((k) => k!.oid));
    let i = 0;
    return ids.map((id, n) => {
      const k = known[n];
      if (!k) return null;
      const g = got[i++];
      return g ? { id, kind: k.kind, bytes: g.data! } : null;
    });
  }

  async refs(prefix = "") {
    const out: Record<string, string> = {};
    for (const [ref, oid] of await this.tips()) {
      const name = domainRef(ref);
      const id = this.byOid.get(oid);
      if (id && name.startsWith(prefix)) out[name] = id;
    }
    return out;
  }

  async listKind(kind: string) {
    return [...this.index].filter(([, v]) => v.kind === kind).map(([id]) => id).sort();
  }

  private oidOf(commit: string) {
    const oid = this.commits.get(commit);
    if (!oid) throw new Error(`${commit} is not a commit in this store`);
    return oid;
  }

  private async revObjects(revs: string[]): Promise<{ id: string; kind: string; oid: string }[]> {
    const out: { id: string; kind: string; oid: string }[] = [];
    const seen = new Set<string>();
    for (const l of (await ok(this.git, ["rev-list", "--objects", "--stdin"], `${revs.join("\n")}\n`)).split("\n")) {
      const sp = l.indexOf(" ");
      if (sp < 0) continue;
      const hit = ofPath(l.slice(sp + 1));
      if (hit && !seen.has(hit.id)) {
        seen.add(hit.id);
        out.push({ ...hit, oid: l.slice(0, sp) });
      }
    }
    return out;
  }

  async closure(heads: string[], haves: string[]) {
    if (heads.length === 0) return [];
    return (await this.revObjects([...heads.map((h) => this.oidOf(h)), ...haves.map((h) => `^${this.oidOf(h)}`)])).map((o) => o.id);
  }

  async ancestors(commit: string) {
    return (await ok(this.git, ["rev-list", this.oidOf(commit)])).split("\n").filter(Boolean).map((o) => this.byOid.get(o)!);
  }

  async mergeBase(a: string, b: string) {
    const r = await run(this.git, ["merge-base", "--all", this.oidOf(a), this.oidOf(b)]);
    if (r.code !== 0) return null;
    return r.out.toString().split("\n").filter(Boolean).map((o) => this.byOid.get(o)!).sort()[0] ?? null;
  }

  async referrers(id: string, kind: string) {
    const ids = await this.listKind(kind);
    const cold = ids.filter((i) => !this.edgeCache.has(i));
    (await this.getMany(cold)).forEach((o, i) => this.edgeCache.set(cold[i]!, refsOf(o!)));
    return ids.filter((i) => this.edgeCache.get(i)!.includes(id));
  }

  async exportShare(file: string, heads: Record<string, string>, haves: string[]): Promise<ShareStats> {
    const current = await this.refs();
    const args: string[] = [];
    for (const [name, id] of Object.entries(heads)) {
      if (current[name] !== id) throw new Error(`share head ${name} is not where the ref is`);
      args.push(gitRef(name));
    }
    for (const h of haves) args.push(`^${this.oidOf(h)}`);
    await ok(this.git, ["bundle", "create", "-q", file, ...args]);
    return { file, bytes: fs.statSync(file).size, objects: (await this.closure(Object.values(heads), haves)).length, heads };
  }

  async importShare(file: string): Promise<ImportResult> {
    const fail = (problem: string): ImportResult => ({ ok: false, problem, heads: {}, newObjects: 0, knownObjects: 0, newBytes: 0 });
    const v = await run(this.git, ["bundle", "verify", file]);
    if (v.code !== 0) return fail(`git bundle verify: ${v.err.trim().split("\n").slice(0, 3).join(" | ").slice(0, 300)}`);
    const dropIncoming = async () => {
      const inc = (await ok(this.git, ["for-each-ref", "--format=delete %(refname)", "refs/incoming"])).trim();
      if (inc) await ok(this.git, ["update-ref", "--stdin"], `${inc}\n`);
    };
    await dropIncoming();
    // git trusts its refs: a fetch skips objects the refs claim it has, even after it lost
    // them. Once a pack has been set aside, the bundle's pack is indexed unconditionally.
    if (this.damaged) {
      const u = await run(this.git, ["bundle", "unbundle", file]);
      if (u.code !== 0) return fail(`git bundle unbundle: ${u.err.trim().slice(0, 300)}`);
      this.restartReaders();
      this.damaged = false;
    }
    // Only tips git can still read bound the walk: a store that lost objects takes them back.
    const tips = (await this.tips()).map(([, oid]) => oid);
    const readable = await this.checker.ask(tips.map((o) => `${o}^{tree}`)).catch(() => tips.map(() => null));
    const before = tips.filter((_, i) => readable[i]).map((oid) => `^${oid}`);
    const f = await run(this.git, ["fetch", "-q", "--no-tags", "--no-write-fetch-head", file, "+refs/heads/*:refs/incoming/*"]);
    if (f.code !== 0) return fail(`git fetch from bundle: ${f.err.trim().slice(0, 300)}`);
    const incoming = (await ok(this.git, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/incoming"]))
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split(" ") as [string, string]);
    const fresh = await this.revObjects([...incoming.map(([, oid]) => oid), ...before]);
    // git proved its own SHA-1 names. The domain names are checked here, against the bytes.
    const got = await this.reader.ask(fresh.map((o) => o.oid));
    const objs: Obj[] = [];
    for (let i = 0; i < fresh.length; i++) {
      const o = fresh[i]!;
      const bytes = got[i]?.data;
      if (!bytes || sha256(bytes) !== o.id) {
        await dropIncoming();
        return fail(`object at ${pathOf(o.kind, o.id)} does not hash to its name`);
      }
      objs.push({ id: o.id, kind: o.kind, bytes });
    }
    const freshIds = new Set(objs.map((o) => o.id));
    for (const o of objs)
      for (const d of refsOf(o))
        if (!freshIds.has(d) && !this.index.has(d)) {
          await dropIncoming();
          return fail(`missing prerequisite ${d} (needed by ${o.kind} ${o.id})`);
        }
    const lines = objs.map((o, i) => JSON.stringify(["o", o.id, o.kind, fresh[i]!.oid]));
    for (const l of (await ok(this.git, ["log", "--format=%H %(trailers:key=Pe-Commit,valueonly,separator=)", "--stdin"], `${[...incoming.map(([, oid]) => oid), ...before].join("\n")}\n`)).split("\n")) {
      const [oid, id] = l.trim().split(" ");
      if (!oid || !id) continue;
      if (!freshIds.has(id) && !this.index.has(id)) {
        await dropIncoming();
        return fail(`git commit ${oid} claims domain commit ${id}, which the share does not carry`);
      }
      lines.push(JSON.stringify(["c", id, oid]));
      this.commits.set(id, oid);
      this.byOid.set(oid, id);
    }
    objs.forEach((o, i) => this.index.set(o.id, { kind: o.kind, oid: fresh[i]!.oid }));
    this.appendIndex(lines);
    const heads: Record<string, string> = {};
    for (const [ref, oid] of incoming) {
      const id = this.byOid.get(oid);
      if (!id) {
        await dropIncoming();
        return fail(`share head ${ref} is not a domain commit`);
      }
      heads[ref.slice("refs/incoming/".length)] = id;
    }
    // Like the other two stores, an import moves no ref: the caller decides what the heads mean.
    await dropIncoming();
    const total = (await this.revObjects([...incoming.map(([, oid]) => oid)])).length;
    return { ok: true, heads, newObjects: objs.length, knownObjects: total - objs.length, newBytes: objs.reduce((n, o) => n + o.bytes.byteLength, 0) };
  }

  async verify() {
    const problems: string[] = [];
    const f = await run(this.git, ["fsck", "--full", "--strict", "--no-dangling", "--no-progress"]);
    if (f.code !== 0) problems.push(...(f.err + f.out.toString()).split("\n").filter(Boolean).slice(0, 20).map((l) => `git fsck: ${l}`));
    let objects = 0;
    let bytes = 0;
    try {
      const ids = [...this.index.keys()];
      const got = await this.getMany(ids);
      got.forEach((o, i) => {
        if (!o) return problems.push(`indexed object ${ids[i]} is not readable from git`);
        objects++;
        bytes += o.bytes.byteLength;
        if (sha256(o.bytes) !== o.id) problems.push(`object ${o.id} does not hash to its name`);
      });
    } catch (e) {
      problems.push(`read failed: ${(e as Error).message}`);
    }
    for (const [ref, oid] of await this.tips()) if (!this.byOid.has(oid)) problems.push(`ref ${ref} names a commit the index cannot resolve`);
    return { objects, bytes, problems };
  }

  /** Clears what a killed git process leaves behind; git itself never reads these. */
  private async sweep() {
    const actions: string[] = [];
    const rm = (p: string, what: string) => {
      fs.rmSync(p, { force: true });
      actions.push(what);
    };
    const pack = path.join(this.git, "objects", "pack");
    if (fs.existsSync(pack)) for (const f of fs.readdirSync(pack)) if (f.startsWith("tmp_") || f.endsWith(".lock") || f.endsWith(".keep")) rm(path.join(pack, f), `removed in-flight pack file ${f}`);
    for (const f of fs.readdirSync(this.git)) if (f.endsWith(".lock") || f.startsWith("pe-marks-") || f === "pe-index.jsonl.tmp") rm(path.join(this.git, f), `removed leftover ${f}`);
    const locks = (d: string) => {
      if (!fs.existsSync(d)) return;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) locks(path.join(d, e.name));
        else if (e.name.endsWith(".lock")) rm(path.join(d, e.name), `removed stale ref lock ${e.name}`);
      }
    };
    locks(path.join(this.git, "refs"));
    // A ref whose file is torn is rewritten from git's own reflog.
    const fix = (d: string, rel: string) => {
      if (!fs.existsSync(d)) return;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        const name = `${rel}/${e.name}`;
        if (e.isDirectory()) fix(p, name);
        else if (!/^[0-9a-f]{40}\n$/.test(fs.readFileSync(p, "utf8"))) {
          const log = path.join(this.git, "logs", name);
          const last = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").pop()?.split(" ")[1] : undefined;
          if (last && /^[0-9a-f]{40}$/.test(last) && last !== ZERO) {
            fs.writeFileSync(p, `${last}\n`);
            actions.push(`restored torn ref ${name} from its reflog`);
          } else rm(p, `dropped unreadable ref ${name}`);
        }
      }
    };
    fix(path.join(this.git, "refs", "heads"), "refs/heads");
    fix(path.join(this.git, "refs", "local"), "refs/local");
    const stray = (await run(this.git, ["for-each-ref", "--format=delete %(refname)", "refs/pe", "refs/incoming"])).out.toString().trim();
    if (stray) {
      await run(this.git, ["update-ref", "--stdin"], `${stray}\n`);
      actions.push("deleted leftover transaction refs");
    }
    return actions;
  }

  async recover() {
    const actions = await this.sweep();
    // A pack git cannot verify is set aside so a peer's share can supply its objects again.
    const pack = path.join(this.git, "objects", "pack");
    for (const f of fs.existsSync(pack) ? fs.readdirSync(pack) : []) {
      if (!f.endsWith(".idx")) continue;
      const r = await run(this.git, ["verify-pack", path.join(pack, f)]);
      if (r.code !== 0) {
        const q = path.join(this.git, "quarantine");
        fs.mkdirSync(q, { recursive: true });
        for (const ext of [".idx", ".pack", ".rev"]) {
          const p = path.join(pack, f.replace(/\.idx$/, ext));
          if (fs.existsSync(p)) fs.renameSync(p, path.join(q, path.basename(p)));
        }
        actions.push(`quarantined unreadable pack ${f.replace(/\.idx$/, "")}`);
        this.damaged = true;
      }
    }
    this.restartReaders();
    return actions;
  }

  private restartReaders() {
    this.reader.close();
    this.checker.close();
    this.reader = new CatFile(this.git, true);
    this.checker = new CatFile(this.git, false);
  }

  async gc() {
    const before = this.index.size;
    await ok(this.git, ["reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all"]);
    await ok(this.git, ["gc", "-q", "--prune=now"]);
    this.restartReaders();
    await this.rebuildIndex();
    return { removed: before - this.index.size };
  }

  async compact() {
    await ok(this.git, ["repack", "-adq"]);
    await ok(this.git, ["pack-refs", "--all"]);
    this.restartReaders();
    // `repack -ad` drops what no ref reaches, so the index is re-derived to match.
    await this.rebuildIndex();
  }

  disk(): DiskStats {
    return diskOf(this.dir, fs, path);
  }

  async close() {
    this.reader.close();
    this.checker.close();
  }
}
