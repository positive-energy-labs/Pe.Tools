/**
 * Requirement 7: a writer killed mid-write, and files torn the way a power cut tears them.
 *
 * Two different things are tested and reported separately:
 *
 *  - `crashTrials`: a real child process is SIGKILLed at an arbitrary moment while ingesting.
 *    The store must reopen, keep every commit it acknowledged, verify, and accept new writes.
 *  - `tornCases`: bytes are damaged on purpose in the places a lost page-cache write would hit
 *    (an in-flight temp file, the tail of the log, the head pointer, the newest payload). Some
 *    of these destroy acknowledged data by construction; the question there is whether the
 *    store notices, and whether a peer's share file puts it back.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type Backend, SHARE_EXT, initStore, openStore } from "./backends.ts";
import { prng } from "./canon.ts";
import { Project } from "./domain.ts";
import type { Store } from "./model.ts";
import { buildModel, capture } from "./payload.ts";
import { ALICE, PROJECT_ID } from "./week.ts";

const sleep = (n: number) => new Promise((r) => setTimeout(r, n));
const CHILD = path.join(path.dirname(new URL(import.meta.url).pathname), "crash-child.ts");

async function seed(backend: Backend, dir: string): Promise<{ store: Store; project: Project }> {
  fs.rmSync(dir, { recursive: true, force: true });
  const store = await initStore(backend, dir);
  const project = await Project.create(store, { projectId: PROJECT_ID, modelId: "crash-model", name: "crash", line: "alice/main", author: ALICE, at: "2026-12-18T09:00:00.000Z" });
  return { store, project };
}

async function observeOne(project: Project, i: number, tag: string) {
  const cap = capture(buildModel(`${tag}-${i}`, 45), [0, 0, -100, 1000, 1000, 100], { modelVersion: `${tag}-${i}` });
  return project.observe("alice/main", {
    author: ALICE,
    at: `2026-12-18T${String(12 + Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`,
    modelId: "crash-model",
    capture: cap,
    snapshots: [],
    captureRules: { ruleVersion: "lab", detail: "mesh", categories: [], tolerances: {} },
    opening: { incarnationId: tag, openId: `open-${i}`, keyEpoch: 1 },
    documentKey: "rvt:file:crash",
    revision: i,
    session: {},
  });
}

export async function crashTrials(backend: Backend, work: string, trials: number) {
  const rows = [];
  const rand = prng(`crash-timing-${backend}`);
  // Calibrate: how long does an unkilled run take on this machine?
  let fullMs = 0;
  for (let i = 0; i < trials + 1; i++) {
    const dir = path.join(work, backend, "crash", String(i));
    const { store } = await seed(backend, dir);
    await store.close();
    const acks: string[] = [];
    let done = false;
    const t0 = performance.now();
    const child = spawn(process.execPath, [CHILD, backend, dir, PROJECT_ID, "10"], { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    child.stdout.on("data", (d: Buffer) => {
      for (const l of d.toString().split("\n")) {
        if (l.startsWith("ACK ")) acks.push(l.slice(4));
        if (l === "DONE") done = true;
      }
    });
    const exited = new Promise<void>((r) => child.on("close", () => r()));
    let killedAt: number | null = null;
    if (i === 0) await exited;
    else {
      const delay = 40 + rand() * fullMs * 0.95;
      await Promise.race([exited, sleep(delay)]);
      if (!done) {
        child.kill("SIGKILL");
        killedAt = performance.now() - t0;
      }
      await exited;
      await sleep(150); // let any orphaned git helper notice its pipe closed
    }
    if (i === 0) {
      fullMs = performance.now() - t0;
      if (!done) throw new Error(`crash child cannot complete an unkilled run on ${backend}: ${err.slice(0, 400)}`);
      continue;
    }
    const row: Record<string, unknown> = { trial: i, killedAfterMs: killedAt === null ? null : Math.round(killedAt), acknowledged: acks.length };
    let s: Awaited<ReturnType<typeof openStore>> | undefined;
    try {
      const t1 = performance.now();
      s = await openStore(backend, dir);
      row.reopenMs = Math.round((performance.now() - t1) * 10) / 10;
      row.recovered = (s as any).recovered ?? [];
      const p = new Project(s, PROJECT_ID);
      const head = await p.head("alice/main");
      const anc = head ? await s.ancestors(head) : [];
      row.commitsPresent = anc.length - 1;
      row.acknowledgedLost = acks.filter((a) => !anc.includes(a)).length;
      const v = await s.verify();
      row.verifyProblems = v.problems.length;
      row.firstProblem = v.problems[0] ?? null;
      const g = await s.gc();
      row.orphanObjectsSwept = g.removed;
      await observeOne(p, 50 + i, "after-crash");
      const v2 = await s.verify();
      row.writableAfter = v2.problems.length === 0 && (await s.ancestors((await p.head("alice/main"))!)).length === anc.length + 1;
    } catch (e) {
      row.error = (e as Error).message.slice(0, 300);
    } finally {
      // A store left open keeps Git's reader processes alive and the harness never exits.
      await s?.close().catch(() => {});
    }
    rows.push(row);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const killed = rows.filter((r) => r.killedAfterMs !== null);
  return {
    unkilledRunMs: Math.round(fullMs),
    trials: rows.length,
    killedMidRun: killed.length,
    acknowledgedCommitsLost: rows.reduce((n, r) => n + ((r.acknowledgedLost as number) ?? 0), 0),
    storesThatFailedVerify: rows.filter((r) => (r.verifyProblems as number) > 0 || r.error).length,
    storesNotWritableAfter: rows.filter((r) => !r.writableAfter).length,
    orphanObjectsSwept: rows.reduce((n, r) => n + ((r.orphanObjectsSwept as number) ?? 0), 0),
    rows,
  };
}

function newestFile(dir: string, filter: (p: string) => boolean): string {
  let best = "";
  let size = -1;
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (filter(p) && fs.statSync(p).size > size) {
        best = p;
        size = fs.statSync(p).size;
      }
    }
  };
  walk(dir);
  return best;
}

/** Each case damages a fresh copy of the same three-commit store. */
export async function tornCases(backend: Backend, work: string) {
  const base = path.join(work, backend, "torn", "base");
  const hot = path.join(work, backend, "torn", "hot");
  const share = path.join(work, backend, "torn", `peer.${SHARE_EXT[backend]}`);
  const { store, project } = await seed(backend, base);
  const commits: string[] = [];
  for (let i = 0; i < 3; i++) {
    commits.push((await observeOne(project, i, "torn")).commit);
    // Housekeeping after the second commit, so the third is the only thing in the newest log.
    if (i === 1) await store.compact();
  }
  fs.rmSync(share, { force: true });
  await project.share(share, { lines: ["alice/main"], peer: "peer" });
  // A copy taken while the writer still has the store open (what a file sync tool sees).
  fs.rmSync(hot, { recursive: true, force: true });
  fs.cpSync(base, hot, { recursive: true });
  fs.rmSync(path.join(hot, "LOCK"), { force: true });
  await store.close();

  const cases: { name: string; from: string; damage: (dir: string) => string }[] = [];
  const half = (p: string, frac = 0.5) => fs.truncateSync(p, Math.floor(fs.statSync(p).size * frac));
  if (backend === "cas") {
    cases.push(
      { name: "in-flight temp file left behind", from: base, damage: (d) => (fs.writeFileSync(path.join(d, "tmp", "4242-torn"), Buffer.alloc(70_000, 7)), "tmp/4242-torn, 70 KB") },
      { name: "log tail torn mid-line", from: base, damage: (d) => (fs.appendFileSync(path.join(d, "journal.jsonl"), '{"note":"observe: half a li'), "journal.jsonl ends in half a record") },
      { name: "head pointer torn to zero bytes", from: base, damage: (d) => (fs.truncateSync(path.join(d, "refs", "alice", "main"), 0), "refs/alice/main is empty") },
      { name: "largest payload torn to half", from: base, damage: (d) => { const p = newestFile(path.join(d, "objects"), () => true); half(p); return `${path.relative(d, p)} cut to half`; } },
    );
  } else if (backend === "sqlite" || backend === "hybrid") {
    if (backend === "hybrid")
      cases.push({ name: "largest payload file torn to half", from: base, damage: (d) => { const p = newestFile(path.join(d, "blobs", "sha256"), () => true); half(p); return `${path.relative(d, p)} cut to half`; } });
    cases.push(
      { name: "log tail torn mid-frame", from: hot, damage: (d) => { const w = path.join(d, "project.pe.sqlite-wal"); if (!fs.existsSync(w) || fs.statSync(w).size === 0) return "no WAL to tear (already checkpointed)"; half(w, 0.6); return "WAL cut to 60%"; } },
      { name: "log lost entirely (only the .sqlite was copied while open)", from: hot, damage: (d) => { const w = path.join(d, "project.pe.sqlite-wal"); const had = fs.existsSync(w) ? fs.statSync(w).size : 0; fs.rmSync(w, { force: true }); fs.rmSync(path.join(d, "project.pe.sqlite-shm"), { force: true }); return `WAL of ${had} bytes removed`; } },
      { name: "main file tail torn (last 8 pages)", from: base, damage: (d) => { const p = path.join(d, "project.pe.sqlite"); fs.truncateSync(p, fs.statSync(p).size - 8 * 4096); return "main file is 8 pages short"; } },
      { name: "one page inside the largest payload zeroed", from: base, damage: (d) => { const p = path.join(d, "project.pe.sqlite"); const fd = fs.openSync(p, "r+"); fs.writeSync(fd, Buffer.alloc(4096), 0, 4096, Math.floor((fs.statSync(p).size * 0.6) / 4096) * 4096); fs.closeSync(fd); return "one 4 KB page at 60% of the file zeroed"; } },
    );
  } else {
    const g = (d: string) => path.join(d, "project.git");
    cases.push(
      { name: "in-flight temp file left behind", from: base, damage: (d) => (fs.writeFileSync(path.join(g(d), "objects", "pack", "tmp_pack_Torn42"), Buffer.alloc(70_000, 7)), "objects/pack/tmp_pack_Torn42, 70 KB") },
      { name: "log tail torn mid-line", from: base, damage: (d) => (fs.appendFileSync(path.join(g(d), "pe-index.jsonl"), '["o","deadbeef'), "pe-index.jsonl ends in half a record") },
      { name: "head pointer torn to zero bytes", from: base, damage: (d) => (fs.truncateSync(path.join(g(d), "refs", "heads", "alice", "main"), 0), "refs/heads/alice/main is empty") },
      { name: "largest payload torn to half", from: base, damage: (d) => { const p = newestFile(path.join(g(d), "objects", "pack"), (f) => f.endsWith(".pack")); fs.chmodSync(p, 0o644); half(p); return `${path.relative(d, p)} cut to half`; } },
    );
  }

  const rows = [];
  for (const c of cases) {
    const dir = path.join(work, backend, "torn", "case");
    fs.rmSync(dir, { recursive: true, force: true });
    fs.cpSync(c.from, dir, { recursive: true });
    fs.rmSync(path.join(dir, "LOCK"), { force: true });
    const row: Record<string, any> = { case: c.name, damage: c.damage(dir) };
    /** What the store itself can tell: where its head is and whether it verifies. */
    const state = async (s: Store) => {
      const head = await new Project(s, PROJECT_ID).head("alice/main");
      const v = await s.verify();
      return { commitsKeptOf3: head ? commits.indexOf(head) + 1 : 0, verifyProblems: v.problems.length, first: v.problems[0] ?? null };
    };
    let s: Store | null = null;
    try {
      s = await openStore(backend, dir);
      row.opened = true;
      row.automaticRepair = (s as any).recovered ?? [];
      const a = await state(s);
      row.commitsKeptOf3 = a.commitsKeptOf3;
      row.noticedByStore = a.first;
    } catch (e) {
      row.opened = row.opened ?? false;
      row.commitsKeptOf3 = row.commitsKeptOf3 ?? 0;
      row.noticedByStore = `cannot read: ${(e as Error).message}`;
    }
    if (row.noticedByStore || row.commitsKeptOf3 < 3) {
      // First in place: set aside what cannot be read, take the peer's share again.
      try {
        if (!s) throw new Error("the store does not open");
        const repair = await s.recover();
        const imp = await s.importShare(share);
        if (!imp.ok) throw new Error(imp.problem);
        await s.write([], [{ name: "alice/main", to: imp.heads["alice/main"]! }], "heal from peer share");
        row.inPlace = { repair, ...(await state(s)) };
      } catch (e) {
        row.inPlace = { problem: (e as Error).message, commitsKeptOf3: 0, verifyProblems: 1 };
      }
      if (row.inPlace.verifyProblems > 0 || row.inPlace.commitsKeptOf3 < 3) {
        // Otherwise a new store from the peer's share alone.
        await s?.close().catch(() => {});
        const fresh = path.join(work, backend, "torn", "rebuilt");
        fs.rmSync(fresh, { recursive: true, force: true });
        s = await initStore(backend, fresh);
        const imp = await s.importShare(share);
        if (imp.ok) await s.write([], [{ name: "alice/main", to: imp.heads["alice/main"]! }], "rebuild from peer share");
        row.rebuilt = await state(s);
      }
    }
    try {
      const p = new Project(s!, PROJECT_ID);
      const before = (await s!.ancestors((await p.head("alice/main"))!)).length;
      await observeOne(p, 40, "after-torn");
      row.writableAfter = (await s!.ancestors((await p.head("alice/main"))!)).length === before + 1 && (await s!.verify()).problems.length === 0;
    } catch (e) {
      row.writableAfter = false;
      row.writeError = (e as Error).message.slice(0, 200);
    }
    await s?.close().catch(() => {});
    rows.push(row);
  }
  fs.rmSync(path.join(work, backend, "torn"), { recursive: true, force: true });
  return rows;
}

/** SQLite only: does a deleted row's content survive in the file? */
export function sqliteDeletedBytes(work: string, needle: string) {
  const out: Record<string, number> = {};
  for (const secure of ["OFF", "ON"]) {
    const file = path.join(work, `deleted-${secure}.sqlite`);
    fs.rmSync(file, { force: true });
    const db = new DatabaseSync(file);
    db.exec(`PRAGMA journal_mode=DELETE; PRAGMA secure_delete=${secure}; CREATE TABLE obj(id TEXT PRIMARY KEY, body);`);
    const ins = db.prepare("INSERT INTO obj VALUES(?,?)");
    for (let i = 0; i < 50; i++) ins.run(`public-${i}`, `x`.repeat(3000));
    ins.run("private", `${"pad".repeat(500)}${needle}${"pad".repeat(500)}`);
    db.prepare("DELETE FROM obj WHERE id='private'").run();
    db.close();
    out[`secure_delete=${secure}`] = fs.readFileSync(file).indexOf(needle) >= 0 ? 1 : 0;
    fs.rmSync(file, { force: true });
  }
  return out;
}
