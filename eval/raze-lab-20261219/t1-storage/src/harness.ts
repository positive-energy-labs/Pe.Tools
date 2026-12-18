/**
 * Track 1 harness: three storage challengers, one scenario, one set of measurements.
 *
 *   node eval/raze-lab-20261219/t1-storage/src/harness.ts --out <dir> [--elements 800] [--trials 12]
 *
 * Real disk, real SQLite, real git, real SIGKILL. No server, no mocks, no network.
 * Writes `benchmarks.json`, `RESULTS.md` and `receipts/` under --out.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { BACKENDS, type Backend, LABEL, SHARE_EXT, initStore, openStore } from "./backends.ts";
import { blob, record, sha256 } from "./canon.ts";
import { Project } from "./domain.ts";
import { crashTrials, sqliteDeletedBytes, tornCases } from "./faults.ts";
import type { ContentRecord } from "./model.ts";
import { meshSettings, repoRoot, restamp } from "./payload.ts";
import { casSettings } from "./store-cas.ts";
import { sqliteSettings } from "./store-sqlite.ts";
import { ALICE, CANARY, MODEL_ID, PROJECT_ID, type WeekResult, buildInputs, runWeek } from "./week.ts";

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1]! : fallback;
};
const ROOT = repoRoot();
const OUT = path.resolve(arg("out", path.join(ROOT, ".artifacts", "runs", "raze-lab-20261219", "t1-storage")));
const WORK = path.resolve(arg("work", path.join(ROOT, ".artifacts", "raze-lab-t1", "work")));
const ELEMENTS = Number(arg("elements", "800"));
const TRIALS = Number(arg("trials", "12"));
const ONLY = arg("only", "").split(",").filter(Boolean) as Backend[];
const RUN = ONLY.length ? ONLY : [...BACKENDS];

fs.mkdirSync(path.join(OUT, "receipts"), { recursive: true });
fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(WORK, { recursive: true });
const logLines: string[] = [];
const log = (s: string) => {
  console.log(s);
  logLines.push(s);
};
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const r1 = (n: number) => Math.round(n * 10) / 10;
const mb = (n: number) => `${(n / 1e6).toFixed(2)} MB`;
const sh = (cmd: string, cwd: string) => {
  const r = spawnSync("bash", ["-c", cmd], { cwd, encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C", TZ: "UTC" } });
  return `${r.stdout}${r.stderr ? `\n[stderr] ${r.stderr}` : ""}`;
};

/** A fresh store handle each time, in a warm process with a warm OS cache. */
async function readBench(backend: Backend, dir: string, week: WeekResult) {
  const t: Record<string, number[]> = {};
  const add = (k: string, v: number) => (t[k] ??= []).push(v);
  let loaded = 0;
  for (let i = 0; i < 5; i++) {
    let t0 = performance.now();
    const s = await openStore(backend, dir);
    const p = new Project(s, PROJECT_ID);
    const head = (await p.head("carol/main"))!;
    add("openMs", performance.now() - t0);
    t0 = performance.now();
    await p.timeline(head);
    await p.workAt(head);
    add("timelineAndWorkMs", performance.now() - t0);
    t0 = performance.now();
    const c = await p.read<ContentRecord>(week.ids.sharedContent!);
    const got = await s.getMany(c.chunks.map((x) => x.sha256));
    loaded = 0;
    for (let k = 0; k < got.length; k++) {
      if (sha256(got[k]!.bytes) !== c.chunks[k]!.sha256) throw new Error("chunk does not verify");
      loaded += got[k]!.bytes.byteLength;
    }
    add("loadObservationMs", performance.now() - t0);
    const [hA, hB] = [(await p.head("alice/main"))!, (await p.head("bob/main"))!];
    t0 = performance.now();
    await p.explain(hA);
    await p.explain(hB);
    add("whyBothMs", performance.now() - t0);
    t0 = performance.now();
    await p.compare(hA, hB);
    add("compareMs", performance.now() - t0);
    t0 = performance.now();
    await s.verify();
    add("verifyAllMs", performance.now() - t0);
    await s.close();
  }
  // The same first question from a brand-new process, against an empty node process as baseline.
  const child = path.join(path.dirname(new URL(import.meta.url).pathname), "read-child.ts");
  for (let i = 0; i < 5; i++) {
    let t0 = performance.now();
    spawnSync(process.execPath, ["-e", ""]);
    add("emptyProcessMs", performance.now() - t0);
    t0 = performance.now();
    const r = spawnSync(process.execPath, [child, backend, dir, PROJECT_ID], { encoding: "utf8" });
    add("newProcessFirstAnswerMs", performance.now() - t0);
    add("newProcessStoreWorkMs", JSON.parse(r.stdout).ms);
  }
  const out: Record<string, number> = Object.fromEntries(Object.entries(t).map(([k, v]) => [k, r1(median(v))]));
  out.observationBytes = loaded;
  out.loadObservationMBps = r1(loaded / 1e6 / (out.loadObservationMs! / 1000));
  return out;
}

/** The app is gone. Only `ls`, `cat`, `jq`, `sha256sum`, `sqlite3` and `git` are used below. */
function ordinaryTools(backend: Backend, dir: string, mail: string) {
  const duct = "c3e4a173-1e66-446c-a6f7-716d658aab43-0067ede7";
  const shareFile = path.join(mail, `thu-alice-to-carol-full.${SHARE_EXT[backend]}`);
  const scripts: Record<string, [string, string][]> = {
    cas: [
      ["who has which line", `for f in $(find refs -type f | grep -v '^refs/local' | sort); do echo "$f $(cut -c1-12 $f)"; done`],
      ["the shared timeline, people and agent", `cat records/commit/*.json | jq -r '[.at, .author.id, .author.kind, .act, .message] | @tsv' | sort -u`],
      ["the duct size on each line", `for l in alice bob carol; do c=$(cat refs/$l/main); w=$(jq -r '.work["parameter-values/model"]' records/commit/$c.json); jq -r --arg l $l '.doc.targets["${duct}#Size"] | "\\($l) \\(.value)"' records/work/$w.json; done`],
      ["which rule produced which verdict", `for d in records/derivation/*.json; do r=$(jq -r .rules $d); echo "$(jq -r '.result.issues[0].verdict' $d) under rules v$(jq -r .version records/rules/$r.json) autoJoinGapIn=$(jq -r .values.autoJoinGapIn records/rules/$r.json)"; done | sort | uniq -c`],
      ["who saw the shared observation", `cat records/sighting/*.json | jq -r '[.observedAt, .by, .opening.openId, .documentKey, (.content|.[0:12])] | @tsv' | sort`],
      ["every byte still matches its name", `(cd objects && find . -type f | sed 's|^\\./||' | awk -F/ '{print $2"  "$0}' | sha256sum -c --quiet && echo "payloads ok: $(find . -type f | wc -l)"); (cd records && find . -name '*.json' | sed 's|^\\./||' | awk -F/ '{n=$2; sub(/\\.json$/,"",n); print n"  "$0}' | sha256sum -c --quiet && echo "records ok: $(find . -name '*.json' | wc -l)")`],
      ["read a share file someone mailed", `tar -tf "${shareFile}" | awk -F/ '{print $1"/"$2}' | sort | uniq -c; tar -xOf "${shareFile}" share.json | jq -c .heads`],
      ["a geometry chunk is readable", `for f in $(find objects -type f -size +20k | sort | head -60); do if [ "$(head -c 4 $f)" = PESG ]; then echo "PESG $(stat -c %s $f) bytes $f"; break; fi; done`],
    ],
    sqlite: [
      ["who has which line", `sqlite3 project.pe.sqlite "SELECT name, substr(id,1,12) FROM ref WHERE name NOT LIKE 'local/%' ORDER BY name"`],
      ["the shared timeline, people and agent", `sqlite3 -separator '	' project.pe.sqlite "SELECT at, author, author_kind, act, message FROM commit_meta ORDER BY at, id"`],
      ["the duct size on each line", `sqlite3 project.pe.sqlite "SELECT substr(r.name,1,instr(r.name,'/')-1), json_extract(w.body, '$.doc.targets.\\"${duct}#Size\\".value') FROM ref r JOIN obj c ON c.id = r.id JOIN obj w ON w.id = json_extract(c.body, '$.work.\\"parameter-values/model\\"') WHERE r.name NOT LIKE 'local/%' ORDER BY 1"`],
      ["which rule produced which verdict", `sqlite3 project.pe.sqlite "SELECT count(*), json_extract(d.body,'$.result.issues[0].verdict'), 'under rules v'||json_extract(r.body,'$.version'), 'autoJoinGapIn='||json_extract(r.body,'$.values.autoJoinGapIn') FROM obj d JOIN obj r ON r.id = json_extract(d.body,'$.rules') WHERE d.kind='derivation' GROUP BY 2,3,4"`],
      ["who saw the shared observation", `sqlite3 -separator '	' project.pe.sqlite "SELECT json_extract(body,'$.observedAt'), json_extract(body,'$.by'), json_extract(body,'$.opening.openId'), json_extract(body,'$.documentKey'), substr(json_extract(body,'$.content'),1,12) FROM obj WHERE kind='sighting' ORDER BY 1"`],
      ["every byte still matches its name", `sqlite3 project.pe.sqlite "PRAGMA integrity_check"; rm -rf /tmp/pe-t1-dump && mkdir -p /tmp/pe-t1-dump && sqlite3 project.pe.sqlite "SELECT count(writefile('/tmp/pe-t1-dump/'||id, body)) FROM obj" && (cd /tmp/pe-t1-dump && ls | awk '{print $1"  "$1}' | sha256sum -c --quiet && echo "objects ok: $(ls | wc -l)"); rm -rf /tmp/pe-t1-dump`],
      ["read a share file someone mailed", `sqlite3 "${shareFile}" "SELECT kind, count(*) FROM obj GROUP BY kind; SELECT v FROM meta WHERE k='heads'"`],
      ["a geometry chunk is readable", `sqlite3 project.pe.sqlite "SELECT CAST(substr(body,1,4) AS TEXT), size||' bytes', substr(id,1,12) FROM obj WHERE kind='blob' AND hex(substr(body,1,4))='50455347' ORDER BY id LIMIT 1"`],
    ],
    git: [
      ["who has which line", `git --git-dir project.git for-each-ref --format='%(refname:short) %(objectname:short=12)' refs/heads`],
      ["the shared timeline, people and agent", `git --git-dir project.git log --all --date=iso-strict --format='%ad%x09%an%x09%(trailers:key=Pe-Author-Kind,valueonly,separator=)%x09%(trailers:key=Pe-Act,valueonly,separator=)%x09%s' | sort -u`],
      ["the duct size on each line", `for l in alice bob carol; do git --git-dir project.git show $l/main:work/parameter-values/model.json | jq -r --arg l $l '.targets["${duct}#Size"] | "\\($l) \\(.value)"'; done`],
      ["which rule produced which verdict", `g="git --git-dir project.git"; for p in $($g ls-tree -r --name-only carol/main records/derivation/); do r=$($g show carol/main:$p | jq -r .rules); echo "$($g show carol/main:$p | jq -r '.result.issues[0].verdict') under rules v$($g show carol/main:records/rules/$r.json | jq -r .version) autoJoinGapIn=$($g show carol/main:records/rules/$r.json | jq -r .values.autoJoinGapIn)"; done | sort | uniq -c`],
      ["who saw the shared observation", `g="git --git-dir project.git"; for p in $($g ls-tree -r --name-only carol/main records/sighting/); do $g show carol/main:$p | jq -r '[.observedAt, .by, .opening.openId, .documentKey, (.content|.[0:12])] | @tsv'; done | sort`],
      ["every byte still matches its name", `g="git --git-dir project.git"; $g fsck --full --strict --no-dangling --no-progress && echo "git fsck ok"; n=0; bad=0; while read mode type oid p; do n=$((n+1)); b=$(basename $p .json); [ "$($g cat-file blob $oid | sha256sum | cut -d' ' -f1)" = "$b" ] || bad=$((bad+1)); done < <($g ls-tree -r carol/main objects/ records/ commits/); echo "sha256 names checked: $n, mismatches: $bad"`],
      ["read a share file someone mailed", `git --git-dir project.git bundle verify "${shareFile}" 2>&1 | tail -2; git --git-dir project.git bundle list-heads "${shareFile}"`],
      ["a geometry chunk is readable", `g="git --git-dir project.git"; while read mode type oid size p; do if [ "$($g cat-file blob $oid | head -c 4)" = PESG ]; then echo "PESG $size bytes $p"; break; fi; done < <($g ls-tree -r -l carol/main objects/ | awk '$4 > 20000' | head -60)`],
      ["side by side, with git alone", `git --git-dir project.git diff --no-color alice/main bob/main -- work/ | grep -E '^[-+] ' | head -30`],
    ],
  };
  scripts.hybrid = scripts.sqlite.map(([title, cmd]) =>
    title === "every byte still matches its name"
      ? [title, `sqlite3 project.pe.sqlite "PRAGMA integrity_check"; rm -rf /tmp/pe-t1-dump && mkdir -p /tmp/pe-t1-dump && sqlite3 project.pe.sqlite "SELECT count(writefile('/tmp/pe-t1-dump/'||id, body)) FROM obj WHERE kind <> 'blob'" && (cd /tmp/pe-t1-dump && ls | awk '{print $1"  "$1}' | sha256sum -c --quiet && echo "records ok: $(ls | wc -l)"); rm -rf /tmp/pe-t1-dump; (cd blobs/sha256 && find . -type f | sed 's|^\\./||' | awk -F/ '{print $2"  "$0}' | sha256sum -c --quiet && echo "payload files ok: $(find . -type f | wc -l)"); echo "rows naming a payload: $(sqlite3 project.pe.sqlite "SELECT count(*) FROM obj WHERE kind='blob'")"`]
      : title === "a geometry chunk is readable"
        ? [title, `for f in $(find blobs/sha256 -type f -size +20k | sort | head -60); do if [ "$(head -c 4 $f)" = PESG ]; then echo "PESG $(stat -c %s $f) bytes $f"; break; fi; done`]
        : [title, cmd],
  ) as [string, string][];
  let out = `# ${LABEL[backend]}: the app is gone, only ordinary tools\n# cwd: ${dir}\n# top level: ${fs.readdirSync(dir).join("  ")}\n`;
  let chars = 0;
  for (const [title, cmd] of scripts[backend]!) {
    chars += cmd.length;
    out += `\n## ${title}\n$ ${cmd}\n${sh(cmd, dir)}`;
  }
  fs.writeFileSync(path.join(OUT, "receipts", `ordinary-tools-${backend}.txt`), out);
  const expect = ['alice 20"x18"', 'bob 24"x20"', 'carol 24"x20"', "auto-join under rules v4-bob autoJoinGapIn=4", "open-end under rules v3 autoJoinGapIn=3", "agent", "adopt", "PESG", "rvt:cloud:US", "alice/main"];
  const loose = out.replace(/[|\t]/g, " ");
  return { questionsAsked: scripts[backend]!.length, commandCharacters: chars, answered: expect.filter((e) => loose.includes(e)).length, of: expect.length, missing: expect.filter((e) => !loose.includes(e)), integrityConfirmed: /mismatches: 0|records ok|objects ok/.test(out) && !/FAILED|WARNING/.test(out) };
}

/** Raw captures stamp the read time into the bytes. What does each store do with five of them? */
async function sessionStampExperiment(backend: Backend, inp: ReturnType<typeof buildInputs>) {
  const out: Record<string, number> = {};
  for (const mode of ["raw", "lifted"] as const) {
    const dir = path.join(WORK, backend, `stamp-${mode}`);
    const s = await initStore(backend, dir);
    const p = await Project.create(s, { projectId: PROJECT_ID, modelId: MODEL_ID, name: "stamp", line: "alice/main", author: ALICE, at: "2026-12-14T09:00:00.000Z" });
    const empty = s.disk().allocatedBytes;
    let offered = 0;
    for (let n = 1; n <= 5; n++) {
      const blobs = inp.snaps.map((x) => blob(mode === "raw" ? restamp(x.raw, n) : x.content));
      offered += blobs.reduce((a, b) => a + b.bytes.byteLength, 0);
      const note = record({ kind: "note", text: `opening ${n}`, attachments: blobs.map((b) => ({ sha256: b.id, sizeBytes: b.bytes.byteLength })) });
      await p.commit("alice/main", { author: ALICE, at: `2026-12-1${n}T09:00:00.000Z`, act: "observe", message: `opening ${n}`, adds: { top: [note.id], objs: [...blobs, note] } });
    }
    out[`${mode}.offeredBytes`] = offered;
    out[`${mode}.diskBytes`] = s.disk().allocatedBytes - empty;
    await s.compact();
    out[`${mode}.diskBytesAfterHousekeeping`] = s.disk().allocatedBytes - empty;
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return out;
}

async function main() {
  let extraFailures = 0;
  const started = new Date().toISOString();
  const env = {
    node: process.version,
    sqlite: "",
    git: sh("git --version", ROOT).trim(),
    sqlite3Cli: sh("sqlite3 --version", ROOT).trim().split(" ")[0],
    jq: sh("jq --version", ROOT).trim(),
    os: `${os.type()} ${os.release()}`,
    cpu: `${os.cpus()[0]?.model} x${os.cpus().length}`,
    filesystem: sh(`df -T "${WORK}" | tail -1 | awk '{print $2" on "$1}'`, ROOT).trim(),
    repoCommit: sh("git rev-parse HEAD", ROOT).trim(),
    uncommittedSourceChanges: sh("git status --porcelain -- eval/raze-lab-20261219", ROOT).trim().length > 0,
    elements: ELEMENTS,
    crashTrialsPerStore: TRIALS,
  };
  {
    const { DatabaseSync } = await import("node:sqlite");
    env.sqlite = (new DatabaseSync(":memory:").prepare("select sqlite_version() v").get() as any).v;
  }
  const profiles: Record<string, any> = {};
  for (const style of ["soup", "noise"] as const) {
    meshSettings.style = style;
    const inp = buildInputs(ELEMENTS);
    const geometryBytes = (c: typeof inp.capA1) => c.chunks.reduce((n, x) => n + x.sizeBytes, 0);
    const sample = Buffer.concat(inp.capA1.chunks.slice(0, 60).map((c) => c.bytes));
    const payload = {
      meshStyle: style,
      zlibRatioOfGeometry: Math.round((sample.length / zlib.deflateSync(sample).length) * 100) / 100,
      o1: { elements: inp.capA1.chunks.length, geometryBytes: geometryBytes(inp.capA1), triangles: Math.round((geometryBytes(inp.capA1) - inp.capA1.chunks.length * 140) / 36) },
      o2: { elements: inp.capB1.chunks.length, geometryBytes: geometryBytes(inp.capB1), sharedElementsWithO1: inp.capB1.chunks.filter((c) => inp.capA1.chunks.some((a) => a.sha256 === c.sha256)).length },
      o1v2: { elements: inp.capA2.chunks.length, geometryBytes: geometryBytes(inp.capA2), unchangedElements: inp.capA2.chunks.filter((c) => inp.capA1.chunks.some((a) => a.sha256 === c.sha256)).length },
      ductSnapshots: inp.snaps.map((s) => ({ role: s.role, rawBytes: s.raw.length, contentBytes: s.content.length, sessionFactsLifted: s.session })),
    };
    log(`\n════════ payload profile "${style}": O1 ${payload.o1.elements} elements / ${mb(payload.o1.geometryBytes)} / ~${payload.o1.triangles} triangles; zlib ratio ${payload.zlibRatioOfGeometry}x ════════`);
    const weeks: Record<string, WeekResult> = {};
    const stores: Record<string, any> = {};
    for (const backend of RUN) {
      log(`\n──── ${LABEL[backend]} ────`);
      const t0 = performance.now();
      const week = await runWeek(backend, path.join(WORK, style), inp, log);
      weeks[backend] = week;
      const s: any = { weekWallMs: Math.round(performance.now() - t0), checks: week.checks, ingest: week.ingest, shares: week.shares, timings: week.timings, leak: week.leak, ids: week.ids, final: week.final };
      stores[backend] = s;
      if (style === "soup") {
        fs.writeFileSync(path.join(OUT, "receipts", `offline-why-compare-adopt-${backend}.json`), JSON.stringify(week.receipts, null, 1));
        s.read = await readBench(backend, week.dirs.frozen, week);
        s.ordinaryTools = ordinaryTools(backend, week.dirs.frozen, week.dirs.mail);
        log(`  ordinary tools answered ${s.ordinaryTools.answered}/${s.ordinaryTools.of}${s.ordinaryTools.missing.length ? ` (missing: ${s.ordinaryTools.missing.join("; ")})` : ""}`);
        s.sessionStamp = await sessionStampExperiment(backend, inp);
        log(`  crash trials (${TRIALS} SIGKILLs)…`);
        s.crash = await crashTrials(backend, WORK, TRIALS);
        log(`  crash: ${s.crash.killedMidRun} killed mid-run, acknowledged commits lost ${s.crash.acknowledgedCommitsLost}, failed verify ${s.crash.storesThatFailedVerify}, not writable ${s.crash.storesNotWritableAfter}`);
        s.torn = await tornCases(backend, WORK);
        const verdicts: [string, boolean, string][] = [
          [`crash: no acknowledged commit lost in ${s.crash.trials} SIGKILLs`, s.crash.acknowledgedCommitsLost === 0, `${s.crash.killedMidRun} killed mid-run`],
          [`crash: every killed store reopens, verifies and takes new writes`, s.crash.storesThatFailedVerify === 0 && s.crash.storesNotWritableAfter === 0, `${s.crash.storesThatFailedVerify} failed verify, ${s.crash.storesNotWritableAfter} not writable`],
          [`torn files: every case ends writable with all 3 commits, by itself or from the peer's share`, s.torn.every((t: any) => t.writableAfter && (t.rebuilt?.commitsKeptOf3 ?? t.inPlace?.commitsKeptOf3 ?? t.commitsKeptOf3) === 3), ""],
        ];
        for (const [name, ok, detail] of verdicts) {
          week.checks.push({ name, ok, detail });
          log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
        }
        for (const tc of s.torn) log(`  torn: ${tc.case}: kept ${tc.commitsKeptOf3}/3, noticed=${tc.noticedByStore ? "yes" : "no"}, healed=${tc.rebuilt ? "rebuilt" : tc.inPlace ? "in place" : "n/a"}, writable=${tc.writableAfter}`);
        if (backend === "git") {
          const g = path.join(week.dirs.frozen, "project.git");
          fs.rmSync(path.join(g, "pe-index.jsonl"));
          const t1 = performance.now();
          const st = await openStore("git", week.dirs.frozen);
          s.indexRebuildMs = r1(performance.now() - t1);
          await st.close();
        }
        if (backend === "sqlite") {
          // SQLite's one silent failure is a copy of the main file taken without its log. Price the
          // cure: fold the log into the main file at every commit, then copy the main file alone
          // while the store is still open and count what the copy holds.
          s.checkpointEachCommit = {};
          for (const on of [false, true]) {
            sqliteSettings.checkpointEachWrite = on;
            const dir = path.join(WORK, `sqlite-checkpoint-${on}`);
            const st = await initStore("sqlite", dir);
            const p = await Project.create(st, { projectId: PROJECT_ID, modelId: MODEL_ID, name: "x", line: "alice/main", author: ALICE, at: "2026-12-14T09:00:00.000Z" });
            const o = await p.observe("alice/main", { author: ALICE, at: "2026-12-14T09:30:00.000Z", modelId: MODEL_ID, capture: inp.capA1, snapshots: inp.snaps.map((x) => ({ role: x.role, bytes: x.content })), captureRules: { ruleVersion: "x", detail: "mesh", categories: [], tolerances: {} }, opening: { incarnationId: "x", openId: "x", keyEpoch: 1 }, documentKey: "x", revision: 1, session: {} });
            const t1 = performance.now();
            for (let i = 0; i < 20; i++) await p.setParams("alice/main", { author: ALICE, at: `2026-12-14T10:${String(i).padStart(2, "0")}:00.000Z`, scope: "ducts", message: "x", values: [{ uniqueId: "x", parameter: "Size", value: `${i}"x20"` }] });
            const smallCommitMs = (performance.now() - t1) / 20;
            const have = (await st.ancestors((await p.head("alice/main"))!)).length;
            const copy = path.join(WORK, `sqlite-checkpoint-${on}-copy`);
            fs.mkdirSync(copy, { recursive: true });
            fs.copyFileSync(path.join(dir, "project.pe.sqlite"), path.join(copy, "project.pe.sqlite"));
            const walBytes = fs.existsSync(path.join(dir, "project.pe.sqlite-wal")) ? fs.statSync(path.join(dir, "project.pe.sqlite-wal")).size : 0;
            await st.close();
            let inCopy = 0;
            try {
              const c = await openStore("sqlite", copy);
              const h = (await c.refs())["alice/main"];
              inCopy = h ? (await c.ancestors(h)).length : 0;
              await c.close();
            } catch {
              inCopy = 0;
            }
            s.checkpointEachCommit[on ? "on" : "off"] = { ingestO1Ms: r1(o.writeMs), smallCommitMs: r1(smallCommitMs), commitsInStore: have, commitsInCopyOfMainFileAlone: inCopy, logBytesLeftBehindByTheCopy: walBytes };
          }
          sqliteSettings.checkpointEachWrite = false;
          const cc = s.checkpointEachCommit;
          const ok = cc.on.commitsInCopyOfMainFileAlone === cc.on.commitsInStore;
          if (!ok) extraFailures++;
          log(`  ${ok ? "PASS" : "FAIL"}  with a checkpoint at every commit, a copy of the main file alone holds every commit  (${cc.on.commitsInCopyOfMainFileAlone}/${cc.on.commitsInStore}; without it ${cc.off.commitsInCopyOfMainFileAlone}/${cc.off.commitsInStore}; O1 ${cc.off.ingestO1Ms} -> ${cc.on.ingestO1Ms} ms, small commit ${cc.off.smallCommitMs} -> ${cc.on.smallCommitMs} ms)`);
        }
        if (backend === "cas") {
          // Price the folder store's durability: the same first read under the other two modes.
          for (const mode of ["none", "syncfs"] as const) {
            casSettings.fsync = mode;
            const dir = path.join(WORK, `cas-${mode}`);
            const st = await initStore("cas", dir);
            const p = await Project.create(st, { projectId: PROJECT_ID, modelId: MODEL_ID, name: "x", line: "alice/main", author: ALICE, at: "2026-12-14T09:00:00.000Z" });
            const o = await p.observe("alice/main", { author: ALICE, at: "2026-12-14T09:30:00.000Z", modelId: MODEL_ID, capture: inp.capA1, snapshots: inp.snaps.map((x) => ({ role: x.role, bytes: x.content })), captureRules: { ruleVersion: "x", detail: "mesh", categories: [], tolerances: {} }, opening: { incarnationId: "x", openId: "x", keyEpoch: 1 }, documentKey: "x", revision: 1, session: {} });
            s[mode === "none" ? "ingestWithoutFsyncMs" : "ingestWithOneFilesystemSyncMs"] = r1(o.writeMs);
            await st.close();
          }
          casSettings.fsync = "each";
        }
      }
    }
    // What per-object zlib would save a store that does not compress (computed, not a store run).
    let projected: { uniqueBytes: number; zlibBytes: number } | null = null;
    {
      const s0 = await openStore(RUN[0]!, weeks[RUN[0]!]!.dirs.alice);
      const refs = Object.values(await s0.refs());
      const got = await s0.getMany(await s0.closure(refs, []));
      projected = { uniqueBytes: 0, zlibBytes: 0 };
      for (const o of got) {
        projected.uniqueBytes += o!.bytes.byteLength;
        projected.zlibBytes += zlib.deflateSync(o!.bytes, { level: 6 }).length;
      }
      await s0.close();
    }
    const digests = new Set(RUN.map((b) => weeks[b]!.ids.stateDigest));
    const sameIds = digests.size === 1 && new Set(RUN.map((b) => JSON.stringify(weeks[b]!.ids))).size === 1;
    log(`\n  ${sameIds ? "PASS" : "FAIL"}  all ${RUN.length} stores end the week with identical ids for every head, record and object set`);
    profiles[style] = { payload, crossStoreIdentical: sameIds, stateDigest: [...digests], perObjectZlibProjection: projected, stores };
  }
  const sqliteHazard = sqliteDeletedBytes(WORK, CANARY);
  const allChecks = Object.values(profiles).flatMap((p: any) => Object.values(p.stores).flatMap((s: any) => s.checks as { ok: boolean }[]));
  const failed = allChecks.filter((c) => !c.ok).length + Object.values(profiles).filter((p: any) => !p.crossStoreIdentical).length + extraFailures;
  const bench = { lab: "raze-lab-20261219", track: "t1-storage", started, finished: new Date().toISOString(), env, summary: { checksRun: allChecks.length + Object.keys(profiles).length, checksFailed: failed }, sqliteDeletedRowBytesRemain: sqliteHazard, profiles };
  fs.writeFileSync(path.join(OUT, "benchmarks.json"), JSON.stringify(bench, null, 1));
  fs.writeFileSync(path.join(OUT, "receipts", "harness-log.txt"), logLines.join("\n"));
  fs.writeFileSync(path.join(OUT, "RESULTS.md"), tables(bench));
  fs.rmSync(WORK, { recursive: true, force: true });
  log(`\n${failed === 0 ? "ALL" : "NOT ALL"} checks passed: ${allChecks.length + Object.keys(profiles).length - failed}/${allChecks.length + Object.keys(profiles).length}. Wrote ${OUT}`);
  process.exitCode = failed === 0 ? 0 : 1;
  // A store left open would keep the process alive forever; that is a harness defect, so fail loudly instead of hanging.
  setTimeout(() => {
    console.error("FAIL: the harness finished but something is still holding the process open (an unclosed store).");
    process.exit(2);
  }, 5000).unref();
}

function tables(b: any): string {
  const P = b.profiles.soup;
  const N = b.profiles.noise;
  const bs = Object.keys(P.stores) as Backend[];
  const head = (first: string) => `| ${first} | ${bs.map((x) => LABEL[x]).join(" | ")} |\n|---|${bs.map(() => "---:").join("|")}|\n`;
  const row = (name: string, f: (s: any, n: any) => unknown) => `| ${name} | ${bs.map((x) => f(P.stores[x], N.stores[x])).join(" | ")} |\n`;
  const share = (s: any, label: string) => s.shares.find((x: any) => x.label === label);
  let o = `# Track 1 storage: measured results\n\nGenerated by the harness at ${b.finished}. Commit ${b.env.repoCommit.slice(0, 9)}, ${b.env.node}, SQLite ${b.env.sqlite}, ${b.env.git}, ${b.env.filesystem}, ${b.env.cpu}.\n\n`;
  o += `Checks: ${b.summary.checksRun - b.summary.checksFailed} of ${b.summary.checksRun} passed. All stores ended with identical ids: ${P.crossStoreIdentical && N.crossStoreIdentical ? "yes" : "NO"}.\n\n`;
  o += `## Payload\n\n| | compressible meshes ("soup") | incompressible meshes ("noise") |\n|---|---:|---:|\n`;
  o += `| O1 mechanical room | ${P.payload.o1.elements} elements, ${mb(P.payload.o1.geometryBytes)}, ~${P.payload.o1.triangles} triangles | same counts |\n`;
  o += `| O2 corridor (overlaps O1) | ${P.payload.o2.elements} elements, ${mb(P.payload.o2.geometryBytes)}, ${P.payload.o2.sharedElementsWithO1} shared with O1 | same |\n`;
  o += `| O1 on model v2 | ${P.payload.o1v2.elements} elements, ${P.payload.o1v2.unchangedElements} unchanged | same |\n`;
  o += `| zlib ratio of the geometry | ${P.payload.zlibRatioOfGeometry}x | ${N.payload.zlibRatioOfGeometry}x |\n`;
  o += `| real duct snapshots | ${P.payload.ductSnapshots.map((s: any) => `${s.role} ${(s.rawBytes / 1e3).toFixed(0)} KB`).join(", ")} | same |\n\n`;
  o += `## Bytes (Alice's replica at the end of the week)\n\n${head("")}`;
  const offered = (s: any) => s.ingest.reduce((n: number, i: any) => n + i.offeredBytes, 0);
  o += row("bytes offered by all five readings, no dedup", (s) => mb(offered(s)));
  o += row("unique object bytes held (deduplicated)", (s) => mb(s.final.alice.uniqueBytes));
  o += row("on disk, soup meshes", (s) => mb(s.final.alice.disk.allocatedBytes));
  o += row("on disk after housekeeping, soup", (s) => mb(s.final.alice.diskAfterHousekeeping.allocatedBytes));
  o += row("on disk after housekeeping, noise", (_s, n) => mb(n.final.alice.diskAfterHousekeeping.allocatedBytes));
  o += `| if every object were zlib-compressed on its own (computed, not run) | ${bs.map((x) => (x === "git" ? "(git compresses already)" : `${mb(P.perObjectZlibProjection.zlibBytes)} soup / ${mb(N.perObjectZlibProjection.zlibBytes)} noise`)).join(" | ")} |\n`;
  o += row("files on disk after housekeeping", (s) => s.final.alice.diskAfterHousekeeping.files);
  o += row("full share file (Thu, Alice to Carol), soup", (s) => mb(share(s, "thu-alice-to-carol-full").bytes));
  o += row("same, gzip -6", (s) => mb(share(s, "thu-alice-to-carol-full").gzipBytes));
  o += row("same, noise meshes", (_s, n) => mb(share(n, "thu-alice-to-carol-full").bytes));
  o += row("incremental share (Thu, Alice to Bob)", (s) => `${(share(s, "thu-alice-to-bob-incremental").bytes / 1e3).toFixed(1)} KB`);
  o += row("incremental share (Sat, Alice to Bob, model v2)", (s) => mb(share(s, "sat-alice-to-bob-incremental").bytes));
  o += `\n## Duplicate rate (same in every store: it is decided by the records, not the engine)\n\n| reading | elements | bytes offered | new bytes | duplicate rate |\n|---|---:|---:|---:|---:|\n`;
  for (const i of P.stores[bs[0]!].ingest) o += `| ${i.who}: ${i.what} | ${i.elements} | ${mb(i.offeredBytes)} | ${mb(i.newBytes)} | ${(i.duplicateByteRate * 100).toFixed(2)}% |\n`;
  o += `\nSession-stamped duct captures, five openings of one model (the raw files differ only in \`readAt\` and \`elapsedMs\`):\n\n${head("bytes added on disk")}`;
  o += row("raw captures as written today", (s) => mb(s.sessionStamp["raw.diskBytes"]));
  o += row("raw, after housekeeping", (s) => mb(s.sessionStamp["raw.diskBytesAfterHousekeeping"]));
  o += row("session facts lifted into the sighting", (s) => mb(s.sessionStamp["lifted.diskBytes"]));
  o += `| (offered) | ${bs.map((x) => mb(P.stores[x].sessionStamp["raw.offeredBytes"])).join(" | ")} |\n`;
  o += `\n## Latency (ms, soup meshes; one fresh store handle per repetition, warm OS cache)\n\n${head("")}`;
  o += row("ingest O1, first read", (s) => s.ingest[0].writeMs);
  o += row("ingest O1 again (all duplicate)", (s) => s.ingest[1].writeMs);
  o += row("ingest O2 (overlapping)", (s) => s.ingest[3].writeMs);
  o += row("open + resolve head", (s) => s.read.openMs);
  o += row("timeline + Work at head", (s) => s.read.timelineAndWorkMs);
  o += row("same question from a brand-new process (store work only)", (s) => s.read.newProcessStoreWorkMs);
  o += row("same, whole process wall clock (an empty node process takes " + P.stores[bs[0]!].read.emptyProcessMs + ")", (s) => s.read.newProcessFirstAnswerMs);
  o += row("load one observation, every chunk re-hashed", (s) => `${s.read.loadObservationMs} (${s.read.loadObservationMBps} MB/s)`);
  o += row("why, both alternatives", (s) => s.read.whyBothMs);
  o += row("compare side by side", (s) => s.read.compareMs);
  o += row("adopt (one commit)", (s) => s.timings.adoptMs);
  o += row("verify every byte", (s) => s.read.verifyAllMs);
  o += row("reopen after move to a new path", (s) => s.timings.moveReopenMs);
  o += row("verify after move", (s) => s.timings.moveVerifyMs);
  o += row("export full share", (s) => share(s, "thu-alice-to-carol-full").exportMs);
  o += row("import full share", (s) => share(s, "thu-alice-to-carol-full").importMs);
  o += row("export incremental share (Sat)", (s) => share(s, "sat-alice-to-bob-incremental").exportMs);
  o += row("import incremental share (Sat)", (s) => share(s, "sat-alice-to-bob-incremental").importMs);
  o += row("import the same share again", (s) => s.timings.repeatImportMs);
  o += row("discard + gc of the private line", (s) => s.timings.gcMs);
  o += row("end-of-week housekeeping", (s) => s.final.alice.housekeepingMs);
  o += row("whole week, wall clock", (s) => s.weekWallMs);
  o += `\n## Privacy: private discarded ancestor\n\n${head("")}`;
  o += row("scanner control: hits in Alice's own store", (s) => `${s.leak.positiveControl.rawHits} raw + ${s.leak.positiveControl.inflatedHits} in streams`);
  o += row("hits in the incremental share to Bob", (s) => Object.keys({ ...s.leak.shares[0].rawHits, ...s.leak.shares[0].inflatedHits }).length);
  o += row("hits in the full share to Carol", (s) => Object.keys({ ...s.leak.shares[1].rawHits, ...s.leak.shares[1].inflatedHits }).length);
  o += row("compressed streams opened in that share", (s) => s.leak.shares[1].compressedStreamsOpened);
  o += row("hits anywhere in Bob's store after import", (s) => Object.keys({ ...s.leak.receiverStore.rawHits, ...s.leak.receiverStore.inflatedHits }).length + s.leak.receiverStore.nativeEnumerationHits);
  o += row("canary bytes on Alice's disk after discard + gc", (s) => s.leak.afterDiscard.canaryHits);
  if (P.stores.git?.leak.gitPackLayout) o += `| public objects Alice's pack stores as a delta OF a private object | ${bs.map((x) => (x === "git" ? `${P.stores.git.leak.gitPackLayout.publicStoredAsDeltaOfPrivate} (of ${P.stores.git.leak.gitPackLayout.deltasInPack} deltas)` : "n/a")).join(" | ")} |\n`;
  o += row("names of discarded objects left in local logs", (s) => Object.values(s.leak.afterDiscard.leftoverNamesOnly).reduce((a: number, v: any) => a + v, 0));
  o += `\nSQLite alone: after a plain \`DELETE\`, the deleted row's bytes are still in the file with \`secure_delete=OFF\` (${b.sqliteDeletedRowBytesRemain["secure_delete=OFF"] ? "found" : "not found"}) and gone with \`secure_delete=ON\` (${b.sqliteDeletedRowBytesRemain["secure_delete=ON"] ? "found" : "not found"}).\n`;
  o += `\n## Crash: SIGKILL at an arbitrary moment while ingesting (${b.env.crashTrialsPerStore} trials per store)\n\n${head("")}`;
  o += row("killed mid-run", (s) => `${s.crash.killedMidRun} of ${s.crash.trials}`);
  o += row("acknowledged commits lost", (s) => s.crash.acknowledgedCommitsLost);
  o += row("stores that failed to verify after reopen", (s) => s.crash.storesThatFailedVerify);
  o += row("stores not writable after reopen", (s) => s.crash.storesNotWritableAfter);
  o += row("unreferenced objects the kills left behind (swept by gc)", (s) => s.crash.orphanObjectsSwept);
  o += row("first read of O1 with no flushing at all, for scale (ms)", (s) => s.ingestWithoutFsyncMs ?? "n/a");
  o += row("first read of O1 with one filesystem sync per step (ms)", (s) => s.ingestWithOneFilesystemSyncMs ?? "n/a");
  const cc = P.stores.sqlite?.checkpointEachCommit;
  if (cc) {
    o += `\nSQLite alone: the main \`.sqlite\` file copied by itself while the store is open (no \`-wal\` file).\n\n| | copy holds | first read of O1 (ms) | one small edit (ms) | log bytes the copy left behind |\n|---|---:|---:|---:|---:|\n`;
    for (const k of ["off", "on"]) o += `| ${k === "off" ? "as benchmarked (log folded in now and then)" : "log folded into the main file at every commit"} | ${cc[k].commitsInCopyOfMainFileAlone} of ${cc[k].commitsInStore} commits | ${cc[k].ingestO1Ms} | ${cc[k].smallCommitMs} | ${cc[k].logBytesLeftBehindByTheCopy} |\n`;
  }
  o += `\n## Torn files\n\n`;
  for (const x of bs) {
    o += `**${LABEL[x]}**\n\n| damage | opens | commits kept (of 3) | noticed | after the peer's share | writable after |\n|---|---|---:|---|---|---|\n`;
    for (const t of P.stores[x].torn) {
      const tidy = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").replace(/\|/g, "/").replace(/\/\S*\/(project\.git|torn)\//g, "").slice(0, 150);
      const noticed = t.noticedByStore ? `yes: ${tidy(t.noticedByStore)}` : t.commitsKeptOf3 < 3 ? "NO, silently behind" : `nothing lost${t.automaticRepair?.length ? `; repaired itself: ${tidy(t.automaticRepair.join("; "))}` : ""}`;
      const heal = t.rebuilt ? `not in place (${tidy(t.inPlace?.problem ?? `${t.inPlace?.verifyProblems} problems remain`)}); rebuilt into a new store: ${t.rebuilt.commitsKeptOf3}/3, ${t.rebuilt.verifyProblems} problems` : t.inPlace ? `healed in place: ${t.inPlace.commitsKeptOf3}/3, ${t.inPlace.verifyProblems} problems` : "not needed";
      o += `| ${t.case} (${tidy(t.damage)}) | ${t.opened ? "yes" : "no"} | ${t.commitsKeptOf3 ?? "-"} | ${noticed} | ${heal} | ${t.writableAfter ? "yes" : "no"} |\n`;
    }
    o += "\n";
  }
  o += `## Ordinary tools only (the app is gone)\n\n${head("")}`;
  o += row("questions answered correctly", (s) => `${s.ordinaryTools.answered} of ${s.ordinaryTools.of}`);
  o += row("characters of shell needed for all of them", (s) => s.ordinaryTools.commandCharacters);
  o += row("every byte re-verified with ordinary tools", (s) => (s.ordinaryTools.integrityConfirmed ? "yes" : "no"));
  if (P.stores.git?.indexRebuildMs !== undefined) o += `\nGit's domain index deleted, then the store reopened: rebuilt from git in ${P.stores.git.indexRebuildMs} ms.\n`;
  o += `\n## Every check\n\n| check | ${bs.map((x) => x).join(" | ")} |\n|---|${bs.map(() => ":-:").join("|")}|\n`;
  P.stores[bs[0]!].checks.forEach((c: any, i: number) => (o += `| ${c.name} | ${bs.map((x) => (P.stores[x].checks[i]?.ok ? "pass" : "FAIL")).join(" | ")} |\n`));
  return o;
}

await main();

