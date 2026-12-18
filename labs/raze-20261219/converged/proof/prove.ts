// One continuous proof of the converged vertical on real disk, real SQLite, real processes and real headless
// Chromium. No mocks. Every check is recorded; the run exits 1 if any check fails.
//   node labs/raze-20261219/converged/proof/prove.ts <out-dir>
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createConnection } from "node:net";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { scanFiles } from "./scan.ts";
import { Project } from "../src/store.ts";
import { canonical, hashOf } from "../src/canonical.ts";
import { evaluateLine } from "../src/evaluate.ts";
import { guard, pristine, HELD_ACT_KINDS } from "../src/handoff.ts";
import { run as engineRun } from "../../fans-pod/engine/engine.mjs";

const LAB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = resolve(LAB, "../../..");
const POD = resolve(LAB, "../fans-pod");
const OUT = resolve(process.argv[2] ?? join(LAB, ".out"));
const WORK = join(OUT, "work");
const CANARY = "CANARY-PRIVATE-RAZE-20261219";
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });

const checks: { name: string; pass: boolean; detail?: unknown }[] = [];
const check = (name: string, pass: boolean, detail?: unknown) => {
  checks.push({ name, pass, ...(detail !== undefined ? { detail } : {}) });
  console.log(`${pass ? "PASS" : "FAIL"} ${name}${pass || detail === undefined ? "" : ` :: ${JSON.stringify(detail).slice(0, 300)}`}`);
};
const metrics: Record<string, unknown> = {};
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const p50 = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor((s.length - 1) / 2)]!; };
const r1 = (x: number) => Math.round(x * 10) / 10;

/** Run the real CLI as its own process. */
function pe(args: string[], o: { stdin?: unknown; env?: NodeJS.ProcessEnv; prefix?: string[] } = {}) {
  const cmd = [...(o.prefix ?? []), process.execPath, join(LAB, "bin/pe.ts"), ...args];
  const t = performance.now();
  const r = spawnSync(cmd[0]!, cmd.slice(1), { input: o.stdin === undefined ? undefined : JSON.stringify(o.stdin), encoding: "utf8", env: { ...process.env, ...o.env }, maxBuffer: 64 << 20 });
  const ms = performance.now() - t;
  if (r.status !== 0) throw new Error(`pe ${args.join(" ")} exited ${r.status}\n${r.stderr}`);
  return { json: r.stdout.trim() ? JSON.parse(r.stdout) : null, ms, stdout: r.stdout };
}
const commitCount = (path: string) => { const d = new DatabaseSync(path, { readOnly: true }); const n = (d.prepare("SELECT count(*) n FROM object WHERE kind='commit'").get() as { n: number }).n; d.close(); return n; };

// ============ 1. Portable single-file project ===================================================================
const dirs = { bob: join(WORK, "bob-pc/projects"), alice: join(WORK, "alice-pc/projects"), moved: join(WORK, "bob-new-pc/D/renamed folder/chadds"), shares: join(WORK, "mail"), controls: join(WORK, "controls") };
for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
const bob = join(dirs.bob, "chadds.peproj.sqlite");
const alice = join(dirs.alice, "chadds.peproj.sqlite");
const bobMoved = join(dirs.moved, "chadds.peproj.sqlite");
const capFile = join(POD, "captures/chadds-fc4-extension.capture.json");
const upstreamCriteria = join(LAB, "inputs/firm.upstream.json");
const forkCriteria = join(POD, "criteria/firm.fork.json");
const proposalFile = join(POD, "proposals/fc4-return.json");

console.log("\n== 1. Storage: Bob's baseline");
const init = pe(["init", bob, "--name", "Chadds FC-4 return inlet"]);
const rec = pe(["record", bob, "--capture", capFile, "--as", "bob", "--opening", "r25-standalone-2026-10-27"]).json;
metrics.capture = {
  legacyBytes: statSync(capFile).size,
  contentObject: { rawBytes: rec.content.rawSize, gzipBytes: rec.content.storedSize, ratio: r1(rec.content.rawSize / rec.content.storedSize) },
  sightingObject: { rawBytes: rec.sighting.rawSize, gzipBytes: rec.sighting.storedSize },
  policyFlagsDroppedPorts: rec.policyFlagsDropped,
};
check("capture content compressed on its own (gzip per object)", rec.content.storedSize < rec.content.rawSize, metrics.capture);
const bobContent = Project.open(bob, { readOnly: true });
const content = bobContent.get<{ capture: { document: Record<string, unknown>; issues: { elementId: number; connector: number; near?: { ports: Record<string, unknown>[] } }[] } }>(rec.content.ref);
const sighting = bobContent.get<Record<string, unknown>>(rec.sighting.ref);
bobContent.close();
const fr1 = content.capture.issues.find((i) => i.elementId === 6034271 && i.connector === 3)!.near!.ports.find((p) => p.elementId === 6404729 && p.connector === 4)!;
check("session facts live in the sighting, not in model content", !("readAt" in content.capture.document) && !("elapsedMs" in content.capture.document) && sighting.readAt === "2026-10-27T14:36:28.828346-05:00", { document: content.capture.document, sighting });
check("raw near port carries signed axial -3.000 in and lateral 2.575 in, no baked autoJoin/opposed/aligned", fr1.axialIn === -3 && Math.abs((fr1.lateralIn as number) - 2.575) < 0.001 && !("autoJoin" in fr1) && !("opposed" in fr1) && !("aligned" in fr1), fr1);
metrics.fr1RawPort = fr1;

const base = pe(["commit", bob, "main", "--as", "bob", "--act", "baseline", "--criteria", upstreamCriteria, "--proposal", proposalFile, "--capture-ref", rec.content.ref, "--sighting", rec.sighting.ref, "--message", "Baseline: firm 3 in auto-join"]);
metrics.commitMs = { baseline: r1(base.ms) };
const bobShare = join(dirs.shares, "bob-baseline.peshare");
pe(["export", bob, bobShare, "--as", "bob"]);

console.log("\n== 1b. Alice: clone, private exploration with canary, discard, clean fork");
const cloned = pe(["clone", bobShare, alice]).json;
check("Alice's clone carries Bob's project id", cloned.project === init.json.project, { alice: cloned.project, bob: init.json.project });
// A second sighting of the same bytes (a synthetic re-read: no new Revit read happened). Model content dedups.
const rec2 = pe(["record", alice, "--capture", capFile, "--as", "alice", "--opening", "alice-r25-opening", "--read-at", "2026-12-18T09:00:00.000-05:00", "--elapsed-ms", "5120"]).json;
check("same model state read again: content record already present (dedup), new sighting only", rec2.content.ref === rec.content.ref && rec2.content.isNew === false && rec2.sighting.isNew === true, { content: rec2.content, sighting: rec2.sighting.ref });

const privProposal = JSON.parse(readFileSync(proposalFile, "utf8"));
privProposal.alternatives.push({ id: "swap-ahu", label: `${CANARY}: swap FC-4 for a 2-ton AHU (private what-if)`, edits: [], note: `${CANARY} not for sharing` });
privProposal.selected = "swap-ahu";
const privFile = join(WORK, "alice-pc/private-proposal.json");
writeFileSync(privFile, JSON.stringify(privProposal, null, 2));
pe(["commit", alice, "alice/explore-ahu", "--from", "main", "--private", "--as", "alice", "--act", "explore", "--proposal", privFile, "--note", `${CANARY} budget says no`, "--message", `${CANARY}: private AHU swap exploration`]);
pe(["commit", alice, "alice/explore-ahu", "--as", "alice", "--act", "explore", "--note", `${CANARY} second thought`, "--message", `${CANARY}: refine`]);
const scanPre = scanFiles([alice], CANARY);
// Ground truth for the scanner's sensitivity: how many stored objects hold the canary, read through SQL.
const truthPre = (() => { const d = new DatabaseSync(alice, { readOnly: true }); const rows = d.prepare("SELECT bytes FROM object").all() as { bytes: Uint8Array }[]; d.close(); return rows.filter((r) => gunzipSync(r.bytes).toString("utf8").includes(CANARY)).length; })();
const leakyShare = join(dirs.controls, "alice-including-private.peshare");
pe(["export", alice, leakyShare, "--as", "alice", "--include-private"]);
const scanLeaky = scanFiles([leakyShare], CANARY);
check("scanner sensitivity: raw-byte scan of Alice's file finds the canary in at least every object SQL says holds it", truthPre > 0 && scanPre.streamsWithHit >= truthPre, { objectsHoldingCanary: truthPre, streamsWithHit: scanPre.streamsWithHit, hits: scanPre.totalHits });
check("positive control: scanner finds the canary through share gzip > base64 > gzip layers", scanLeaky.totalHits > 0, { hits: scanLeaky.totalHits });
// Control: the same discard with secure_delete OFF, on a byte copy of Alice's store.
const offCopy = join(dirs.controls, "alice-secure-delete-off.peproj.sqlite");
copyFileSync(alice, offCopy);
{ const p = Project.open(offCopy, { secureDelete: false }); p.discard("alice/explore-ahu"); p.close(); }
const scanOff = scanFiles([offCopy], CANARY);

const discard = pe(["discard", alice, "alice/explore-ahu"]).json;
const scanPost = scanFiles([alice], CANARY);
check("after discard (secure_delete=ON + fold): 0 canary hits in Alice's store files", scanPost.totalHits === 0, scanPost);
metrics.privacy = { canary: CANARY, objectsHoldingCanaryBeforeDiscard: truthPre, aliceBeforeDiscard: { hits: scanPre.totalHits, streamsWithHit: scanPre.streamsWithHit }, privateInclusiveShareControl: scanLeaky.totalHits, discard, aliceAfterDiscard: scanPost.totalHits, secureDeleteOffControlAfterDiscard: { hits: scanOff.totalHits, streamsWithHit: scanOff.streamsWithHit } };

const fork = pe(["commit", alice, "alice/fork-4in", "--from", "main", "--as", "alice", "--act", "fork", "--criteria", forkCriteria, "--adds", rec2.sighting.ref, "--message", "Fork: firm auto-join gap 4 in"]);
const forkView = pe(["show", alice, "alice/fork-4in"]).json;
check("fork prices FC-4 to FR-1 as joined at 4 in", forkView.criterion.autoJoinGapIn === 4 && forkView.decision.joinsInCalc === true, forkView.decision);
check("fork carries the explicit overlap warning (axial -3.000 in < 0)", forkView.decision.warnings.some((w: { kind: string; text: string }) => w.kind === "overlap" && w.text.includes("-3.000")), forkView.decision.warnings);
{
  // Track 4 ran the same engine on the same files and got d1191e8d…. Re-run it here on the author-ordered files and
  // on the store's canonical (key-sorted) objects: the only difference allowed is the first-party calc's `basis`,
  // which hashes JSON.stringify (key-order sensitive) plus the read time (ts/products/ducts/domain/src/fans/calc/build.ts:134).
  const json = (f: string) => JSON.parse(readFileSync(f, "utf8"));
  const files = { capture: json(capFile), criteria: json(forkCriteria), proposal: json(proposalFile) };
  const a = engineRun(files) as Record<string, unknown>;
  const b = engineRun({ capture: files.capture, criteria: JSON.parse(canonical(files.criteria)), proposal: JSON.parse(canonical(files.proposal)) }) as Record<string, unknown>;
  const strip = (x: unknown): unknown => Array.isArray(x) ? x.map(strip) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).filter(([k]) => k !== "basis" && k !== "resultHash").map(([k, v]) => [k, strip(v)])) : x;
  metrics.basisKeyOrderFinding = { authorOrderedResultHash: a.resultHash, canonicalOrderedResultHash: b.resultHash, storeResultHash: forkView.engine.resultHash, identicalExceptBasis: hashOf(strip(a)) === hashOf(strip(b)), cause: "ts/products/ducts/domain/src/fans/calc/build.ts:134 basisOf = fnv(JSON.stringify([title, readAt, version, rest]))" };
  check("fork from the store = Track 4's run in every field except the calc's key-order-sensitive basis (author files d1191e8d…, store ac718e61…)", a.resultHash === "d1191e8d477cbad30cf04c367dc5b8c26229808091d0470bb7937cccdff25b52" && b.resultHash === forkView.engine.resultHash && hashOf(strip(a)) === hashOf(strip(b)), metrics.basisKeyOrderFinding);
}
check("fork engine sees the exact original capture bytes (hash 942d3092…) rebuilt from content + sighting", forkView.engine.inputs.capture.startsWith("942d3092"), forkView.engine.inputs);
const aliceShare = join(dirs.shares, "alice-fork.peshare");
const exp = pe(["export", alice, aliceShare, "--as", "alice"]);
const scanShare = scanFiles([aliceShare], CANARY);
check("Alice's .peshare: 0 canary hits (raw, utf16, hex, base64, inside every gzip stream)", scanShare.totalHits === 0, scanShare);
metrics.share = { aliceShareBytes: exp.json.bytes, objects: exp.json.objects, lines: exp.json.lines, exportMs: r1(exp.ms), scan: { hits: scanShare.totalHits, streamsOpened: scanShare.files[0]?.streamsOpened, base64Runs: scanShare.files[0]?.base64Runs } };

console.log("\n== 1c. Bob keeps working, then the file alone moves to a new PC path");
// Bob's app holds the file open (as a UI or a long session would). With a connection open, SQLite does NOT
// checkpoint on writer close, so only the per-commit fold puts the commit in the main file.
const bobHolder = new DatabaseSync(bob);
bobHolder.prepare("SELECT count(*) FROM line").get();
pe(["commit", bob, "main", "--as", "bob", "--act", "note", "--note", "FR-1 filter drop asked of the vendor", "--message", "Note: FR-1 drop pending vendor data"]);
const walBytes = existsSync(`${bob}-wal`) ? statSync(`${bob}-wal`).size : 0;
copyFileSync(bob, bobMoved); // ONLY the .peproj.sqlite file
bobHolder.close();
const commitsOrig = commitCount(bob), commitsMoved = commitCount(bobMoved);
check("copying ONLY the .peproj.sqlite while open keeps 100% of commits (WAL folded at every commit)", commitsMoved === commitsOrig && commitsOrig === 2, { commitsOrig, commitsMoved, walBytesAtCopy: walBytes });
// Control: the same with the fold off.
const ctl = join(dirs.controls, "nofold.peproj.sqlite");
{
  const p = Project.create(ctl, { name: "control" }, { fold: false });
  p.db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); // schema in the main file, so the copy opens; commits are what is at stake
  const holder = new DatabaseSync(ctl);
  const w = p.put("work", { schema: "pe.converged.work/1", note: "control" }).ref;
  for (let i = 0; i < 5; i++) p.commit("main", { author: "ctl", actor: "person", at: `2026-12-18T00:00:0${i}Z`, act: "note", work: w, adds: [], message: `c${i}` }, i === 0 ? { create: "published" } : {});
  copyFileSync(ctl, `${ctl}.copied`);
  holder.close();
  p.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const n = (() => { try { return commitCount(`${ctl}.copied`); } catch (e) { return `unreadable: ${e}`; } })();
  metrics.walFold = { foldOn: { commitsInOriginal: commitsOrig, commitsInFileOnlyCopy: commitsMoved }, foldOffControl: { commitsAcknowledged: 5, commitsInFileOnlyCopy: n } };
  p.close();
  check("control: with the fold off, a file-only copy silently misses acknowledged commits", n !== 5, metrics.walFold);
}
const movedVerify = pe(["verify", bobMoved]).json;
check("moved file verifies every object hash at its new path", movedVerify.ok === true, movedVerify);
const pathScan = scanFiles([bobMoved], dirs.bob);
check("no absolute path is stored in the project file", pathScan.totalHits === 0, { searchedFor: dirs.bob, hits: pathScan.totalHits });

console.log("\n== 1d. Bob imports Alice's share at the new path and compares offline");
const imp = pe(["import", bobMoved, aliceShare]);
const imp2 = pe(["import", bobMoved, aliceShare]).json;
check("import verified and applied; repeat import adds nothing", imp.json.objectsAdded > 0 && imp2.objectsAdded === 0 && imp2.lines.every((l: { outcome: string }) => l.outcome !== "created"), { first: imp.json, repeat: imp2 });
const scanBob = scanFiles([bobMoved], CANARY);
check("Bob's store after import: 0 canary hits", scanBob.totalHits === 0, scanBob);
const cmp = pe(["compare", bobMoved, "main", "alice/fork-4in"]);
check("offline compare: 3 in baseline vs 4 in fork differ on criterion, join, warning, blocker and result", ["criterionIn", "pairJoinsInCalc", "warnings", "endBlocker", "resultHash"].every((k) => cmp.json.differs.includes(k)) && cmp.json.a.criterionIn === 3 && cmp.json.b.criterionIn === 4, cmp.json);
check("both alternatives stay honest: fan pressure incomplete, requiredEspInWg null", cmp.json.a.fanPressure === "incomplete" && cmp.json.b.fanPressure === "incomplete" && cmp.json.a.requiredEspInWg === null && cmp.json.b.requiredEspInWg === null, cmp.json);
metrics.storage = { importMs: r1(imp.ms), compareMs: r1(cmp.ms), compare: cmp.json, bobMovedFileBytes: statSync(bobMoved).size, byKind: pe(["stats", bobMoved]).json.byKind };

// ============ 2. Ephemeral hostless browser UI + direct-disk agent ==============================================
console.log("\n== 2. Ephemeral UI server + Chromium + direct-disk agent");
const { chromium } = createRequire(join(REPO, "ts/packages/browser/package.json"))("playwright-core");
function startServer(): Promise<{ child: ChildProcess; first: Record<string, unknown>; wallMs: number }> {
  const t = performance.now();
  const child = spawn(process.execPath, [join(LAB, "bin/pe.ts"), "serve", bobMoved], { stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((res, rej) => {
    let buf = "";
    child.stdout!.on("data", (d) => { buf += d; const nl = buf.indexOf("\n"); if (nl >= 0 && !(child as { _resolved?: boolean })._resolved) { (child as { _resolved?: boolean })._resolved = true; res({ child, first: JSON.parse(buf.slice(0, nl)), wallMs: performance.now() - t }); } });
    child.stderr!.on("data", (d) => process.stderr.write(`[server] ${d}`));
    child.on("exit", (c) => { if (!(child as { _resolved?: boolean })._resolved) rej(new Error(`server exited ${c} before ready`)); });
  });
}
const exitOf = (child: ChildProcess) => new Promise<{ code: number | null; at: number; stdout: string }>((res) => { let out = ""; child.stdout!.on("data", (d) => (out += d)); child.on("exit", (code) => res({ code, at: performance.now(), stdout: out })); });
const srv = await startServer();
const srvExit = exitOf(srv.child);
const url = srv.first.url as string;
check("UI server elected itself on 127.0.0.1 with an OS-assigned port", srv.first.elected === true && /^http:\/\/127\.0\.0\.1:\d+\//.test(url), srv.first);
const second = spawnSync(process.execPath, [join(LAB, "bin/pe.ts"), "serve", bobMoved], { encoding: "utf8" });
const secondOut = JSON.parse(second.stdout.trim().split("\n")[0]!);
check("a second launch joins the elected server and exits 0 (lockfile election)", second.status === 0 && secondOut.elected === false && secondOut.joined === url, secondOut);

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1360, height: 1100 }, deviceScaleFactor: 1 });
const page = await context.newPage();
const consoleErrors: string[] = [];
page.on("console", (m: { type(): string; text(): string }) => m.type() === "error" && consoleErrors.push(m.text()));
page.on("pageerror", (e: Error) => consoleErrors.push(String(e)));
const tNav = performance.now();
await page.goto(url);
await page.waitForSelector('[data-testid="line-alice/fork-4in"]');
const firstPaintMs = performance.now() - tNav;
const rssOf = (pid: number) => { const s = readFileSync(`/proc/${pid}/status`, "utf8"); const kb = (k: string) => Number(s.match(new RegExp(`${k}:\\s+(\\d+)`))![1]); return { vmRssMb: r1(kb("VmRSS") / 1024), vmHwmMb: r1(kb("VmHWM") / 1024) }; };
const rssOpen = rssOf(srv.child.pid!);
const cardText = async (line: string, testid: string) => (await page.locator(`[data-testid="line-${line}"] [data-testid="${testid}"]`).first().textContent())?.trim() ?? null;
const before = {
  mainCriterion: await cardText("main", "criterion"),
  mainPair: await cardText("main", "pair"),
  forkCriterion: await cardText("alice/fork-4in", "criterion"),
  forkPair: await cardText("alice/fork-4in", "pair"),
  forkOverlap: await cardText("alice/fork-4in", "warning-overlap"),
  mainBadge: await cardText("main", "pressure-badge"),
  forkBadge: await cardText("alice/fork-4in", "pressure-badge"),
  mainEsp: await cardText("main", "required-esp"),
  forkEsp: await cardText("alice/fork-4in", "required-esp"),
  comparison: (await page.locator('[data-testid="comparison"]').count()) === 1,
};
check("Chromium renders both alternatives: 3\" baseline blocked, 4\" fork joined", before.mainCriterion === '3"' && before.mainPair === "blocked" && before.forkCriterion === '4"' && before.forkPair === "treated as joined", before);
check("Chromium renders the honest incomplete badge and requiredEspInWg null on both", before.mainBadge === "incomplete" && before.forkBadge === "incomplete" && before.mainEsp?.includes("null") === true && before.forkEsp?.includes("null") === true, before);
check("Chromium renders the -3.000 in overlap warning on the fork", before.forkOverlap?.includes("-3.000") === true, before.forkOverlap);
const shotBefore = join(OUT, "chromium-before-agent.png");
await page.screenshot({ path: shotBefore, fullPage: true });

/** Wait until the page paints a state where `pred` holds; return the paint's epoch ms. */
async function paintedWhen(pred: string, sinceIdx: number) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const hit = await page.evaluate(([p, i]: [string, number]) => {
      const s = (window as unknown as { __pe: { state: { lines: { line: { name: string }; commit: { act: string; message: string } }[] }; paints: { at: number }[] } }).__pe;
      return new Function("s", `return ${p}`)(s.state) && s.paints.length > i ? s.paints[s.paints.length - 1]!.at : null;
    }, [pred, sinceIdx] as [string, number]);
    if (hit) return hit as number;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`page never painted: ${pred}`);
}
const paintCount = () => page.evaluate(() => (window as unknown as { __pe: { paints: unknown[] } }).__pe.paints.length) as Promise<number>;

// Latency trials: the agent writes a note on main directly on disk; Chromium paints it over SSE.
const trials: { spawnToPaintMs: number; commitToPaintMs: number; agentWallMs: number }[] = [];
for (let i = 1; i <= 5; i++) {
  const idx = await paintCount();
  const t0 = Date.now();
  const r = pe(["agent", bobMoved], { stdin: { action: "note", line: "main", as: "agent", for: "bob", note: `latency probe ${i}` } });
  const at = await paintedWhen(`s.lines.find(l => l.line.name === "main").commit.message === "latency probe ${i}"`, idx);
  trials.push({ spawnToPaintMs: r1(at - t0), commitToPaintMs: r1(at - r.json.committedAt), agentWallMs: r1(r.ms) });
}
// The headline act: the agent adopts Alice's fork into main for Bob, under strace to prove it opened no network socket.
const straceFile = join(OUT, "agent-adopt.strace.txt");
const idxAdopt = await paintCount();
const tAdopt = Date.now();
const adoptRun = pe(["agent", bobMoved], { stdin: { action: "adopt", from: "alice/fork-4in", into: "main", as: "agent", for: "bob" }, prefix: ["strace", "-f", "-qq", "-e", "trace=socket,connect,openat", "-o", straceFile] });
const adoptPaint = await paintedWhen(`s.lines.find(l => l.line.name === "main").commit.act === "adopt"`, idxAdopt);
const strace = readFileSync(straceFile, "utf8");
const straceLines = strace.split("\n").filter(Boolean);
const inetSockets = straceLines.filter((l) => /AF_INET6?\b/.test(l));
const anySockets = straceLines.filter((l) => /\b(socket|connect)\(/.test(l));
const openedProject = straceLines.filter((l) => l.includes("openat(") && l.includes(bobMoved) && !l.includes("ENOENT"));
metrics.agentStrace = { file: straceFile, tracedSyscalls: straceLines.length, inetSockets: inetSockets.length, anySocketOrConnect: anySockets, openedProjectFile: openedProject.length };
check("agent adopt ran direct-on-disk: strace saw it open the .peproj.sqlite and make ZERO AF_INET/AF_INET6 sockets", inetSockets.length === 0 && openedProject.length > 0, metrics.agentStrace);
const after = {
  mainCriterion: await cardText("main", "criterion"),
  mainPair: await cardText("main", "pair"),
  mainAdopted: await cardText("main", "adopted"),
  mainOverlap: await cardText("main", "warning-overlap"),
  mainBadge: await cardText("main", "pressure-badge"),
  mainEsp: await cardText("main", "required-esp"),
};
check("Chromium painted the agent's adoption live over SSE (main now 4\", adopted, overlap warning)", after.mainCriterion === '4"' && after.mainPair === "treated as joined" && after.mainAdopted?.includes("adopted") === true && after.mainOverlap?.includes("-3.000") === true && after.mainBadge === "incomplete", after);
const shotAfter = join(OUT, "chromium-after-agent.png");
await page.screenshot({ path: shotAfter, fullPage: true });
metrics.ui = {
  server: { spawnToReadyWallMs: r1(srv.wallMs), internalBootMs: srv.first.bootMs, rssWithTabOpen: rssOf(srv.child.pid!), rssAtFirstPaint: rssOpen, election: secondOut },
  chromium: { navToBothCardsMs: r1(firstPaintMs), consoleErrors },
  sse: {
    adoptUnderStrace: { spawnToPaintMs: r1(adoptPaint - tAdopt), commitToPaintMs: r1(adoptPaint - adoptRun.json.committedAt), agentWallMs: r1(adoptRun.ms) },
    noteTrials: trials,
    noteSpawnToPaintP50Ms: p50(trials.map((t) => t.spawnToPaintMs)),
    noteCommitToPaintP50Ms: p50(trials.map((t) => t.commitToPaintMs)),
  },
  screenshots: [shotBefore, shotAfter],
};

// ============ 3. Byte-identical CLI + browser API + agent shell =================================================
console.log("\n== 3. One result across CLI, browser API and agent shell");
const identical: Record<string, unknown> = {};
for (const line of ["main", "alice/fork-4in"]) {
  const cli = pe(["show", bobMoved, line]).json;
  const api = await page.evaluate(async (l: string) => { const t = new URLSearchParams(location.search).get("t"); return (await fetch(`/api/line?name=${encodeURIComponent(l)}&t=${t}`)).json(); }, line);
  const agent = pe(["agent", bobMoved], { stdin: { action: "show", line } }).json.reply;
  const dom = await page.locator(`[data-testid="line-${line}"]`).getAttribute("data-result-hash");
  const h = { cli: hashOf(cli), browserApi: hashOf(api), agent: hashOf(agent) };
  identical[line] = { resultHash: { cli: cli.engine.resultHash, browserApi: api.engine.resultHash, agent: agent.engine.resultHash, browserDom: dom }, wholeViewSha256: h, viewHash: cli.viewHash };
  check(`${line}: CLI, browser API and agent shell return byte-identical views and one result hash`, h.cli === h.browserApi && h.cli === h.agent && cli.engine.resultHash === api.engine.resultHash && api.engine.resultHash === agent.engine.resultHash && dom === cli.engine.resultHash, identical[line]);
}
metrics.identical = identical;

console.log("\n== 2b. Close the tab: the server must exit on its own");
const tClose = performance.now();
await page.close();
const ex = await Promise.race([srvExit, new Promise<null>((r) => setTimeout(() => r(null), 5000))]);
await context.close();
await browser.close();
const lockGone = !existsSync(`${bobMoved}.ui.json`);
const port = Number(new URL(url).port);
const refused = await new Promise<boolean>((r) => { const s = createConnection({ host: "127.0.0.1", port }); s.on("connect", () => { s.destroy(); r(false); }); s.on("error", () => r(true)); });
const lingering = spawnSync("pgrep", ["-af", bobMoved], { encoding: "utf8" }).stdout.trim();
check("closing the tab: server exits 0 by itself, lockfile removed, port closed, no lingering process", ex?.code === 0 && lockGone && refused && lingering === "", { exit: ex && { code: ex.code, msAfterTabClose: r1(ex.at - tClose), stdout: ex.stdout.trim() }, lockGone, portRefused: refused, lingering });
(metrics.ui as Record<string, unknown>).autoExit = { code: ex?.code ?? null, msAfterTabClose: ex ? r1(ex.at - tClose) : null, lockfileRemoved: lockGone, portRefused: refused, lingeringProcesses: lingering === "" ? 0 : lingering.split("\n").length };

// ============ 3b. Capability descriptor: optional native sidecar beside pure-TS Pods ===========================
console.log("\n== 3b. Capabilities: Pe.Space.Runner as an optional sidecar");
const caps = pe(["capabilities"]).json;
const capsAbsent = pe(["capabilities"], { env: { PE_SPACE_RUNNER: "/nonexistent/Pe.Space.Runner.dll" } }).json;
const showAbsent = pe(["show", bobMoved, "main"], { env: { PE_SPACE_RUNNER: "/nonexistent/Pe.Space.Runner.dll" } }).json;
const showPresent = pe(["show", bobMoved, "main"]).json;
check("descriptor: Fans engine is portable TS; Space runner is an optional .NET sidecar that cannot run in Chromium", caps.engines[0].kind === "ts-module" && caps.engines[1].kind === "native-sidecar" && caps.engines[1].optional === true && caps.engines[1].cannotRunIn.some((x: string) => x.startsWith("chromium")), caps.engines.map((e: { id: string; kind: string; availability: unknown }) => ({ id: e.id, kind: e.kind, availability: e.availability })));
check("sidecar absent: store opens and the Fans result is unchanged", capsAbsent.engines[1].availability.available === false && hashOf(showAbsent) === hashOf(showPresent), { absent: capsAbsent.engines[1].availability });
let spaceProbe: Record<string, unknown> = { ran: false };
if (caps.engines[1].availability.available) {
  const probeOut = join(WORK, "space-probe.json");
  const t = performance.now();
  const r = spawnSync(process.execPath, ["--import", join(REPO, "ts/node_modules/jiti/lib/jiti-register.mjs"), join(LAB, "../cross-domain/space-probe.ts"), probeOut], { encoding: "utf8", env: { ...process.env, USERPROFILE: process.env.HOME } });
  const ms = performance.now() - t;
  if (r.status === 0 && existsSync(probeOut)) {
    const probe = JSON.parse(readFileSync(probeOut, "utf8"));
    // Record the sidecar's answer as a derivation on its own line of a COPY of Bob's project, then show the
    // Fans lines are untouched and the store still verifies.
    const sideCopy = join(dirs.controls, "bob-with-space.peproj.sqlite");
    copyFileSync(bobMoved, sideCopy);
    const p = Project.open(sideCopy);
    const mainHead = p.line("main").head;
    const mainCommit = p.get<{ work: `sha256:${string}` }>(mainHead);
    const before = hashOf(evaluateLine(p, "main"));
    const deriv = p.put("derivation", { schema: "pe.converged.derivation/1", tool: { id: "pe-space-runner", runtime: ".NET 8", protocol: "PESR v1" }, inputs: { probe: "labs/raze-20261219/cross-domain/space-probe.ts" }, resultDigest: sha(canonical(probe)), result: probe }).ref;
    p.commit("space/route-probe", { author: "agent", actor: "agent", onBehalfOf: "bob", at: "2026-12-18T00:00:00Z", act: "note", work: mainCommit.work, adds: [deriv], message: "Space sidecar: route probe" }, { create: "published", expectHead: null });
    const v = p.verify();
    const afterHash = hashOf(evaluateLine(p, "main"));
    p.close();
    spaceProbe = { ran: true, wallMs: r1(ms), resultDigest: sha(canonical(probe)).slice(0, 16), storedAs: deriv, storeVerifies: v.ok, fansMainUnchanged: before === afterHash };
    check("real Pe.Space.Runner answer stored as a derivation beside the Fans lines: store verifies, Fans result unchanged", v.ok && before === afterHash, spaceProbe);
  } else {
    spaceProbe = { ran: false, exit: r.status, stderr: r.stderr.slice(-800) };
    check("real Pe.Space.Runner probe ran", false, spaceProbe);
  }
}
metrics.capabilities = { descriptor: caps, sidecarAbsent: capsAbsent.engines[1].availability, spaceProbe };

// ============ 4. Hostless-safe native handoff ==================================================================
console.log("\n== 4. Native handoff + guard");
const handoffPath = join(OUT, "native-handoff.json");
pe(["handoff", bobMoved, "main", "--out", handoffPath]);
const h = JSON.parse(readFileSync(handoffPath, "utf8"));
const t4 = JSON.parse(readFileSync(join(POD, "handoff/native-handoff.json"), "utf8"));
check("handoff keeps Track 4's schema (pe.fans-pod.native-handoff/1)", h.schema === "pe.fans-pod.native-handoff/1");
check("per-element pre-state fingerprints recompute independently and match", h.converged.preState.length === 5 && h.converged.preState.every((t: { matches: boolean }) => t.matches), h.converged.preState);
check("targets, executable steps, tolerance and capture pin are identical to Track 4's handoff", hashOf(h.targets) === hashOf(t4.targets) && hashOf(h.steps.filter((s: { authority: string }) => s.authority === "pod-script")) === hashOf(t4.steps.filter((s: { authority: string }) => s.authority === "pod-script")) && hashOf(h.tolerance) === hashOf(t4.tolerance) && h.for.captureSha256 === t4.for.captureSha256, { converged: hashOf(h.targets), t4: hashOf(t4.targets) });
check("ADR 0038/0052 holds: exactly synchronize + overwrite/discard, as person-only steps", canonical(HELD_ACT_KINDS) === canonical(["synchronize-with-central", "overwrite-or-discard"]) && h.steps.filter((s: { held?: boolean; authority: string }) => s.held && s.authority === "person").length === 2 && h.personOnly.includes("hold-sync") && h.personOnly.includes("hold-overwrite"), h.steps.map((s: { id: string; authority: string }) => `${s.id}:${s.authority}`));
check("pressure write withheld while the calc is incomplete", h.withheld.some((w: { parameter: string }) => w.parameter === "PE_M_Fan_ExternalStaticPressure"), h.withheld);

// Deterministic guard test: the portable mirror of ApplyHandoff.cs's checks.
const live = pristine(h);
const nudged = pristine(h);
{ const fr = nudged.get(6404729)!; fr.point = [fr.point![0]! + 1 / 12, fr.point![1]!, fr.point![2]!]; for (const c of fr.connectors) c.point = [c.point[0]! + 1 / 12, c.point[1]!, c.point[2]!]; }
const resized = pristine(h);
{ const tr = resized.get(6811131)!; tr.connectors[0]!.widthIn = 20; }
const joined = pristine(h);
{ joined.get(6404729)!.connectors.find((c) => c.index === 4)!.connectedTo = "6034271:3"; }
const unrelated = pristine(h); // a hand edit to an element the handoff does not touch: not a target, so not a diff
const cases = {
  clean: guard(h, live, "apply"),
  handNudgedFr1: guard(h, nudged, "apply"),
  handResizedTransition: guard(h, resized, "apply"),
  handJoinedFr1: guard(h, joined, "apply"),
  unrelatedEdit: guard(h, unrelated, "apply"),
  synchronize: guard(h, live, "synchronize-with-central"),
  overwrite: guard(h, live, "overwrite-or-discard"),
  unknownAct: guard(h, live, "delete-everything"),
  mutantNoTargets: guard({ ...h, targets: [] }, nudged, "apply"),
};
check("guard: clean -> proceed", cases.clean.verdict === "proceed", cases.clean);
check("guard: FR-1 hand-nudged 1 in -> refuse with location + connector diffs", cases.handNudgedFr1.verdict === "refuse" && "diffs" in cases.handNudgedFr1 && cases.handNudgedFr1.diffs.some((d) => d.startsWith("6404729: location moved 1.000")), cases.handNudgedFr1);
check("guard: transition hand-resized -> refuse", cases.handResizedTransition.verdict === "refuse", cases.handResizedTransition);
check("guard: FR-1 hand-joined -> refuse", cases.handJoinedFr1.verdict === "refuse", cases.handJoinedFr1);
check("guard: synchronize -> hold (ADR 0038)", cases.synchronize.verdict === "hold", cases.synchronize);
check("guard: overwrite/discard -> hold (ADR 0038)", cases.overwrite.verdict === "hold", cases.overwrite);
check("guard: unknown act -> refuse", cases.unknownAct.verdict === "refuse", cases.unknownAct);
check("guard mutant sentinel: dropping the targets lets the hand edit through (so the refuse test is not vacuous)", cases.mutantNoTargets.verdict === "proceed", cases.mutantNoTargets);
writeFileSync(join(OUT, "guard-test.json"), JSON.stringify(cases, null, 2) + "\n");

// C# compatibility: every field ApplyHandoff.cs reads exists in the converged handoff, and the C# compiles.
const cs = readFileSync(join(POD, "scripts/ApplyHandoff.cs"), "utf8");
const reads = [...new Set([...cs.matchAll(/(\b[a-z]+|\])\["([A-Za-z]+)"\]/g)].map((m) => `${m[1]}.${m[2]}`))];
const scope: Record<string, unknown[]> = {
  h: [h], t: h.targets, x: h.targets.map((t: { expected: unknown }) => t.expected),
  c: h.targets.flatMap((t: { expected: { connectors: unknown[] } }) => t.expected.connectors),
  s: h.steps, want: h.steps.flatMap((s: { expectAfter?: unknown[] }) => s.expectAfter ?? []),
  "]": [h.tolerance, h.for], Input: [{ handoff: h }],
};
const podOnly = new Set(["s.deltaFt", "s.elementIds", "s.expectAfter"]);
const missing = reads.filter((r) => {
  const [v, f] = r.split(".") as [string, string];
  let objs = scope[v] ?? [];
  if (v === "s" && podOnly.has(r)) objs = h.steps.filter((s: { authority: string }) => s.authority === "pod-script");
  // ApplyHandoff reads `why` only to report steps it does not perform (authority != "pod-script").
  if (r === "s.why") objs = h.steps.filter((s: { authority: string }) => s.authority !== "pod-script");
  if (!objs.length) return true;
  return v === "]" ? !objs.some((o) => o && typeof o === "object" && f in (o as object)) : !objs.every((o) => o && typeof o === "object" && f in (o as object));
});
check("every field ApplyHandoff.cs reads is present at the level it reads it", missing.length === 0, { reads, missing });
const t4CsPath = join(REPO, "../t3-79de4dc6-461d979d1c627133/labs/raze-20261219/fans-pod/scripts/ApplyHandoff.cs");
const t4CsSha = existsSync(t4CsPath) ? sha(readFileSync(t4CsPath)) : null;
let csCompile: Record<string, unknown> = { ran: false };
{
  const projDir = join(WORK, "applyhandoff-compile");
  mkdirSync(projDir, { recursive: true });
  const ref = (p: string) => existsSync(p) ? p : null;
  const scripting = ref(join(REPO, ".artifacts/build/Pe.Revit.Scripting/Debug.R25/Pe.Revit.Scripting.dll"));
  const revitApi = ref(join(process.env.HOME!, ".nuget/packages/nice3point.revit.api.revitapi/2025.4.60/ref/net8.0-windows7.0/RevitAPI.dll"));
  const revitUi = ref(join(process.env.HOME!, ".nuget/packages/nice3point.revit.api.revitapiui/2025.4.60/ref/net8.0-windows7.0/RevitAPIUI.dll"));
  const newtonsoft = ref(join(process.env.HOME!, ".nuget/packages/newtonsoft.json/13.0.1/lib/netstandard2.0/Newtonsoft.Json.dll"));
  if (scripting && revitApi && revitUi && newtonsoft) {
    writeFileSync(join(projDir, "usings.cs"), ["System", "System.Collections.Generic", "System.IO", "System.Linq", "Autodesk.Revit.DB", "Autodesk.Revit.UI", "Pe.Revit.Scripting", "Pe.Revit.Scripting.Context"].map((u) => `global using ${u};`).join("\n") + "\n");
    writeFileSync(join(projDir, "ApplyHandoffCompile.csproj"), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>net8.0-windows</TargetFramework><EnableWindowsTargeting>true</EnableWindowsTargeting><OutputType>Library</OutputType><LangVersion>latest</LangVersion><Nullable>disable</Nullable><EnableDefaultCompileItems>false</EnableDefaultCompileItems><NoWarn>CS8632</NoWarn></PropertyGroup>
  <ItemGroup>
    <Compile Include="${join(POD, "scripts/ApplyHandoff.cs")}" /><Compile Include="usings.cs" />
    <Reference Include="RevitAPI"><HintPath>${revitApi}</HintPath></Reference>
    <Reference Include="RevitAPIUI"><HintPath>${revitUi}</HintPath></Reference>
    <Reference Include="Pe.Revit.Scripting"><HintPath>${scripting}</HintPath></Reference>
    <Reference Include="Newtonsoft.Json"><HintPath>${newtonsoft}</HintPath></Reference>
  </ItemGroup>
</Project>
`);
    const t = performance.now();
    const r = spawnSync("dotnet", ["build", projDir, "-nologo", "-v", "q"], { encoding: "utf8", env: { ...process.env, USERPROFILE: process.env.HOME } });
    const log = `${r.stdout}\n${r.stderr}`;
    writeFileSync(join(OUT, "apply-handoff-compile.txt"), log);
    const errors = Number(log.match(/(\d+) Error\(s\)/)?.[1] ?? (r.status === 0 ? 0 : -1));
    csCompile = { ran: true, exit: r.status, errors, ms: r1(performance.now() - t), sourceSha256: sha(readFileSync(join(POD, "scripts/ApplyHandoff.cs"))), track4SourceSha256: t4CsSha, scriptingDll: scripting };
    check("Track 4's ApplyHandoff.cs compiles on Linux against Pe.Revit.Scripting + Revit 2025 refs (0 errors)", r.status === 0 && errors === 0, csCompile);
    for (const d of ["bin", "obj"]) rmSync(join(projDir, d), { recursive: true, force: true }); // 54 MB of copied reference assemblies
  } else {
    csCompile = { ran: false, why: "reference assemblies not found", scripting, revitApi, revitUi, newtonsoft };
    check("ApplyHandoff.cs compile references present", false, csCompile);
  }
}
check("ApplyHandoff.cs on this branch is byte-identical to Track 4's worktree copy", t4CsSha !== null && sha(readFileSync(join(POD, "scripts/ApplyHandoff.cs"))) === t4CsSha, { here: sha(readFileSync(join(POD, "scripts/ApplyHandoff.cs"))), track4: t4CsSha });
metrics.handoff = { path: handoffPath, targets: h.targets.length, preState: h.converged.preState, executable: h.executable, personOnly: h.personOnly, heldActs: HELD_ACT_KINDS, guard: Object.fromEntries(Object.entries(cases).map(([k, v]) => [k, v.verdict])), applyHandoffReads: reads, csCompile };

// ============ wrap up ==========================================================================================
const leftovers = readdirSync(dirs.moved).filter((f) => f.endsWith(".ui.json"));
check("no UI lockfiles left anywhere in the project folder", leftovers.length === 0, leftovers);
const failed = checks.filter((c) => !c.pass);
writeFileSync(join(OUT, "checks.json"), JSON.stringify(checks, null, 2) + "\n");
writeFileSync(join(OUT, "proof-metrics.json"), JSON.stringify({ node: process.version, sqlite: (new DatabaseSync(":memory:").prepare("select sqlite_version() v").get() as { v: string }).v, checks: { total: checks.length, failed: failed.length }, ...metrics }, null, 2) + "\n");
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length ? 1 : 0);
