/**
 * Kill a `pe.db` writer mid-transaction, over and over, and prove every reopen holds the contract
 * (ADR 0067 Contract 1). Run it on the Windows desk, where a kill is TerminateProcess:
 *
 *   node apps/host/scripts/pe-db-crash-loop.ts <kills> <dir>
 *
 * The writer is a child process that loops the three write shapes the host makes: a command and
 * its op attempt through pending -> dispatched -> succeeded (one transaction each, as the journal
 * commits them), a Save As that rekeys two routes' Work together, and a publication (`host_fact`).
 * The parent kills it at a random moment, reopens the database, and checks:
 *
 * - the file opens: migrations apply and every expected trigger is present;
 * - `PRAGMA integrity_check` is ok;
 * - no attempt is still `dispatched`: boot marked the dead incarnation's sends `open`;
 * - no Save As is half moved: both routes' Work sits at the same key;
 * - publication order never goes backwards;
 * - the discard fence still admits commands (the database it names is this one).
 *
 * `dir` is a scratch folder the run owns (not product data). Exit 0 after `kills` clean reopens;
 * exit 1 on the first violation, leaving the database in `dir` for inspection.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  moveSubjects,
  openPeDb,
  readSubject,
  writeSubject,
  type PeDb,
} from "@pe/host-internal/sqlite";

const ROUTES = ["crash-r1", "crash-r2"] as const;
const KEYS = ["crash/document:a", "crash/document:b"] as const;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

/** The child: write until killed. Prints `ready` once its first write committed. */
function writer(path: string): never {
  const db = openPeDb(path);
  const now = () => Date.now();
  const at = (scope: string) =>
    (
      db.raw.prepare("SELECT scope_key FROM subject WHERE kind = ?").get(scope) as
        | { scope_key: string }
        | undefined
    )?.scope_key;
  if (!at(ROUTES[0]))
    db.transaction("seed", (raw) => {
      for (const route of ROUTES)
        writeSubject(raw, {
          kind: route,
          scopeKey: KEYS[0],
          value: { version: 1, schemaVersion: 1, revision: 1, doc: { route } },
          now: now(),
        });
    });
  let told = false;
  for (let turn = 0; ; turn++) {
    const id = randomUUID();
    const started = now();
    db.transaction("command.admit", (raw) => {
      const seq = (
        raw
          .prepare(
            "INSERT INTO host_fact (kind, payload_json, created_ms) VALUES ('receipt', ?, ?) RETURNING seq",
          )
          .get(JSON.stringify({ body: { kind: "action", value: { id } } }), started) as {
          seq: number;
        }
      ).seq;
      raw
        .prepare(
          `INSERT INTO command (id, receipt_id, revision, key, intent_sha, run_ref, state, dispatched_ms,
             receipt_json, first_seq, created_ms, updated_ms)
           VALUES (?, ?, 1, 'crash.write', ?, NULL, 'running', NULL, ?, ?, ?, ?)`,
        )
        .run(id, randomUUID(), sha(id), JSON.stringify({ id }), seq, started, started);
      raw
        .prepare(
          `INSERT INTO op_attempt (command_id, id, ord, kind, op_key, incarnation, open_fence, state,
             dispatched_ms, evidence_sha)
           VALUES (?, ?, 0, 'native', 'crash.write', ?, NULL, 'pending', NULL, NULL)`,
        )
        .run(id, id, db.incarnation);
    });
    db.transaction("command.dispatch", (raw) => {
      raw
        .prepare(
          "UPDATE op_attempt SET state = 'dispatched', dispatched_ms = ? WHERE command_id = ?",
        )
        .run(now(), id);
      raw.prepare("UPDATE command SET dispatched_ms = ? WHERE id = ?").run(now(), id);
    });
    db.transaction("command.settle", (raw) => {
      raw
        .prepare("UPDATE op_attempt SET state = 'succeeded', evidence_sha = ? WHERE command_id = ?")
        .run(sha(`answer:${id}`), id);
      raw
        .prepare("UPDATE command SET state = 'succeeded', updated_ms = ? WHERE id = ?")
        .run(now(), id);
    });
    if (turn % 3 === 0) {
      // Save As: both routes move together, each compared against the source the move read.
      const from = at(ROUTES[0])!;
      const to = from === KEYS[0] ? KEYS[1] : KEYS[0];
      const moves = ROUTES.map((route) => ({
        route,
        fromTargetKey: from,
        toTargetKey: to,
        expectedSource: readSubject(db.raw, route, from),
      }));
      moveSubjects(db, { lineages: [randomUUID()], moves }, now());
    }
    if (!told) {
      told = true;
      process.stdout.write("ready\n");
    }
  }
}

/** The parent: one reopen's checks. Returns the violation, or the publication high-water mark. */
function check(path: string, floor: number): { error: string } | { seq: number } {
  let db: PeDb;
  try {
    db = openPeDb(path);
  } catch (error) {
    return { error: `reopen failed: ${String(error)}` };
  }
  try {
    const integrity = db.raw.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
    if (integrity.integrity_check !== "ok")
      return { error: `integrity_check: ${integrity.integrity_check}` };
    const dispatched = (
      db.raw.prepare("SELECT count(*) AS n FROM op_attempt WHERE state = 'dispatched'").get() as {
        n: number;
      }
    ).n;
    if (dispatched) return { error: `${dispatched} attempts still dispatched after boot` };
    const keys = db.raw
      .prepare(
        `SELECT DISTINCT scope_key FROM subject WHERE kind IN (${ROUTES.map(() => "?").join(", ")})`,
      )
      .all(...ROUTES) as { scope_key: string }[];
    if (keys.length > 1)
      return { error: `Save As split: ${keys.map((k) => k.scope_key).join(", ")}` };
    const seq = (
      db.raw.prepare("SELECT coalesce(max(seq), 0) AS seq FROM host_fact").get() as { seq: number }
    ).seq;
    if (seq < floor) return { error: `publication order went back: ${seq} < ${floor}` };
    const admission = db.admission();
    if (!admission.open) return { error: `fence closed: ${admission.reason}` };
    return { seq };
  } finally {
    db.close();
  }
}

async function crashOnce(path: string): Promise<void> {
  // The writer runs under the same node flags as this loop (type stripping, loaders, inspector).
  const child = spawn(
    process.execPath,
    [...process.execArgv, import.meta.filename, "--writer", path],
    {
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  let kill: NodeJS.Timeout | undefined;
  await new Promise<void>((resolve, reject) => {
    // An early exit or spawn error settles the loop: its pending kill must not fire later.
    const fail = (error: Error) => {
      clearTimeout(kill);
      reject(error);
    };
    child.once("error", fail);
    child.once("exit", (code) => fail(Error(`writer exited (${code}) before it was killed`)));
    child.stdout.once("data", () => {
      // Kill somewhere inside the write loop: a few milliseconds is many transactions.
      kill = setTimeout(
        () => {
          child.removeAllListeners("exit");
          child.once("exit", () => resolve());
          child.kill("SIGKILL");
        },
        Math.floor(Math.random() * 40),
      );
    });
  });
}

async function main() {
  if (process.argv[2] === "--writer") writer(process.argv[3]!);
  const [kills, dir] = [Number(process.argv[2]), process.argv[3]];
  if (!(kills > 0) || !dir) throw Error("Usage: pe-db-crash-loop.ts <kills> <scratch dir>");
  const path = join(dir, "pe.db");
  let floor = 0;
  for (let kill = 1; kill <= kills; kill++) {
    await crashOnce(path);
    const verdict = check(path, floor);
    if ("error" in verdict) {
      console.error(`kill ${kill}: ${verdict.error}\nDatabase kept at ${path}`);
      process.exit(1);
    }
    floor = verdict.seq;
    if (kill % 100 === 0) console.log(`${kill} kills, ${floor} publications, every reopen clean`);
  }
  console.log(`PASS: ${kills} kills, ${floor} publications. Database at ${path}`);
}

await main();
