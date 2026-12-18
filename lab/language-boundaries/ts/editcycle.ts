/**
 * Edit-to-observed-result cycle: change ONE engineering rule (the auto-join gap, 3 <-> 4 in) and time save -> updated
 * output in each loop an engineer or agent actually has on Linux. Every edited file is restored in `finally`.
 * Writes <OUT>/bench-editcycle.json. Run: node editcycle.ts [section...]
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ENGINE_DLL, FIXTURE, LAB, OUT, ROOT } from "./paths.ts";
import { stats } from "./stats.ts";

const only = process.argv.slice(2);
const want = (s: string) => only.length === 0 || only.includes(s);
const TS = resolve(LAB, "ts"), CS = resolve(LAB, "dotnet/Lab.Engine"), CSPROJ = resolve(CS, "Lab.Engine.csproj");
const RULES_TS = resolve(TS, "rules.ts"), RULES_CS = resolve(CS, "Rules.cs");
const HEALTH_CS = resolve(ROOT, "dotnet/Pe.Shared.RevitData/Ducts/DuctHealth.cs");
const WALK_TS = resolve(ROOT, "ts/products/ducts/domain/src/fans/calc/walk.ts");
const DOMAIN = resolve(ROOT, "ts/products/ducts/domain");
const TESTS_CSPROJ = resolve(ROOT, "dotnet/Pe.Shared.Portable.Tests/Pe.Shared.Portable.Tests.csproj");
const originals = new Map([RULES_TS, RULES_CS, HEALTH_CS, WALK_TS].map((f) => [f, readFileSync(f, "utf8")]));
const restore = () => { for (const [f, s] of originals) writeFileSync(f, s); };
const log = (...a: unknown[]) => console.error("[edit]", ...a);
const outFile = resolve(OUT, "bench-editcycle.json");
let out: any = {};
try { out = JSON.parse(readFileSync(outFile, "utf8")); } catch {}
const save = () => { mkdirSync(OUT, { recursive: true }); writeFileSync(outFile, JSON.stringify(out, null, 1)); };

const setTs = (g: number) => writeFileSync(RULES_TS, originals.get(RULES_TS)!.replace(/export const AUTO_JOIN_GAP_IN = [\d.]+;/, `export const AUTO_JOIN_GAP_IN = ${g};`));
const setCsConst = (g: number) => writeFileSync(RULES_CS, originals.get(RULES_CS)!.replace(/public const double AutoJoinGapIn = [\d.]+;/, `public const double AutoJoinGapIn = ${g};`));
const setCsLive = (g: number) => writeFileSync(RULES_CS, readFileSync(RULES_CS, "utf8").replace(/public static double LiveGap\(\) => [\d.]+;/, `public static double LiveGap() => ${g};`));
const sh = (cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) => {
  const t0 = performance.now();
  const r = spawnSync(cmd, args, { cwd, env, maxBuffer: 1 << 26 });
  return { ms: performance.now() - t0, status: r.status, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
};
const expect = (text: string, g: number, what: string) => { if (!text.includes(`autoJoinGapIn=${g} `)) throw new Error(`${what}: expected autoJoinGapIn=${g} in ${text.slice(0, 500)}`); };
const gapOf = (i: number) => (i % 2 === 0 ? 4 : 3);

/** Spawn a long-running watcher and time save -> the first stdout line matching `want`. */
function watcher(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) {
  const child = spawn(cmd, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
  const lines: { t: number; line: string }[] = [];
  let buf = "";
  const onData = (d: Buffer) => { buf += d.toString(); let k; while ((k = buf.indexOf("\n")) >= 0) { lines.push({ t: performance.now(), line: buf.slice(0, k) }); buf = buf.slice(k + 1); } };
  child.stdout.on("data", onData); child.stderr.on("data", onData);
  const until = async (pred: (l: string) => boolean, since: number, timeoutMs: number) => {
    const end = performance.now() + timeoutMs;
    while (performance.now() < end) {
      const hit = lines.find((l) => l.t >= since && pred(l.line));
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`timeout waiting; last lines:\n${lines.slice(-15).map((l) => l.line).join("\n")}`);
  };
  const kill = () => { try { process.kill(-child.pid!, "SIGTERM"); } catch {} };
  return { child, lines, until, kill };
}

try {
  // ---- TS: rule in rules.ts ----
  if (want("ts_cli")) {
    log("ts_cli");
    const verdict: number[] = [], full: number[] = [];
    for (let i = 0; i < 8; i++) {
      const g = gapOf(i); setTs(g);
      const a = sh("node", ["run.ts", "b1", "--summary-only"], TS); expect(a.stdout, g, "ts verdict"); verdict.push(a.ms);
      const b = sh("node", ["run.ts", "b1", "--summary"], TS); expect(b.stdout, g, "ts full"); full.push(b.ms);
    }
    out.ts_cli = { what: "save rules.ts -> fresh `node run.ts b1` prints the new verdict (Node 26 strip-only TS, no build step)",
      verdictOnlyMs: stats(verdict), fullB1WorkloadMs: stats(full) };
    save();
  }
  if (want("ts_node_watch")) {
    log("ts_node_watch");
    setTs(3);
    const w = watcher("node", ["--watch", "--watch-preserve-output", "run.ts", "b1", "--summary-only"], TS);
    const xs: number[] = [];
    try {
      await w.until((l) => l.startsWith("autoJoinGapIn=3 "), 0, 20000);
      for (let i = 0; i < 6; i++) {
        const g = gapOf(i);
        await new Promise((r) => setTimeout(r, 400));
        const t0 = performance.now(); setTs(g);
        const hit = await w.until((l) => l.startsWith(`autoJoinGapIn=${g} `), t0, 20000);
        xs.push(hit.t - t0);
      }
    } finally { w.kill(); }
    out.ts_node_watch = { what: "`node --watch` re-runs on save -> new verdict line", saveToOutputMs: stats(xs), samples: xs };
    save();
  }
  if (want("repo_ts_test")) {
    log("repo_ts_test (real ducts-domain chadds-replay test after a walk.ts edit)");
    const xs: number[] = [], status: (number | null)[] = [];
    for (let i = 0; i < 4; i++) {
      writeFileSync(WALK_TS, originals.get(WALK_TS)! + (i % 2 ? "" : "\n// lab edit-cycle probe\n"));
      const r = sh("npx", ["vp", "test", "run", "src/fans/calc/chadds-replay.test.ts"], DOMAIN); xs.push(r.ms); status.push(r.status);
    }
    writeFileSync(WALK_TS, originals.get(WALK_TS)!);
    const tsc: number[] = [];
    for (let i = 0; i < 2; i++) { const r = sh("npx", ["vp", "exec", "tsc", "--noEmit"], DOMAIN); tsc.push(r.ms); status.push(r.status); }
    out.repo_ts_test = { what: "edit ducts-domain walk.ts -> `vp test run chadds-replay.test.ts` (real FC-4 calc) and `tsc --noEmit` for the package",
      vpTestMs: stats(xs), tscNoEmitMs: stats(tsc), exitCodes: status };
    save();
  }

  // ---- C#: rule in Rules.cs (lab engine, binds prebuilt Pe.Space/Pe.Shared.RevitData) ----
  const build = (extra: string[] = []) => sh("dotnet", ["build", CSPROJ, "-c", "Release", "-nologo", "-v", "q", ...extra], CS);
  const runCli = () => sh("dotnet", [ENGINE_DLL, "--cli", FIXTURE], CS);
  if (want("cs_incremental")) {
    log("cs_incremental");
    build();
    const b: number[] = [], r: number[] = [], total: number[] = [];
    for (let i = 0; i < 8; i++) {
      const g = gapOf(i); setCsConst(g);
      const x = build(["--no-restore"]); if (x.status) throw new Error(x.stdout + x.stderr);
      const y = runCli(); expect(y.stdout, g, "cs cli");
      b.push(x.ms); r.push(y.ms); total.push(x.ms + y.ms);
    }
    out.cs_incremental = { what: "save Rules.cs -> `dotnet build --no-restore` (warm build server, one small project) -> `dotnet Lab.Engine.dll --cli` prints the new verdict",
      buildMs: stats(b), runMs: stats(r), saveToOutputMs: stats(total) };
    save();
  }
  if (want("cs_dotnet_run")) {
    log("cs_dotnet_run");
    const xs: number[] = [];
    for (let i = 0; i < 4; i++) {
      const g = gapOf(i); setCsConst(g);
      const x = sh("dotnet", ["run", "-c", "Release", "--project", CSPROJ, "--", "--cli", FIXTURE], CS); expect(x.stdout, g, "dotnet run"); xs.push(x.ms);
    }
    out.cs_dotnet_run = { what: "save Rules.cs -> `dotnet run` (the one-command loop an agent reaches for)", saveToOutputMs: stats(xs) };
    save();
  }
  if (want("cs_cold")) {
    log("cs_cold");
    const xs: number[] = [], bs: number[] = [];
    for (let i = 0; i < 3; i++) {
      sh("dotnet", ["build-server", "shutdown"], CS);
      rmSync(resolve(ROOT, ".artifacts/lab-obj/Lab.Engine"), { recursive: true, force: true });
      rmSync(resolve(ROOT, ".artifacts/lab-bin/Lab.Engine"), { recursive: true, force: true });
      const g = gapOf(i); setCsConst(g);
      const x = build(); if (x.status) throw new Error(x.stdout + x.stderr);
      const y = runCli(); expect(y.stdout, g, "cs cold");
      bs.push(x.ms); xs.push(x.ms + y.ms);
    }
    out.cs_cold = { what: "build servers shut down, obj/bin deleted -> restore+build -> run (fresh clone / fresh agent sandbox)", buildMs: stats(bs), saveToOutputMs: stats(xs) };
    save();
  }
  if (want("cs_watch")) {
    log("cs_watch (dotnet watch hot reload)");
    setCsConst(3);
    const env = { ...process.env, DOTNET_WATCH_SUPPRESS_EMOJIS: "1", DOTNET_WATCH_RESTART_ON_RUDE_EDIT: "1" };
    const w = watcher("dotnet", ["watch", "--non-interactive", "--project", CSPROJ, "run", "--", "--loop", FIXTURE], CS, env);
    const res: any = { const: [], live: [], log: [] };
    try {
      const t0 = performance.now();
      await w.until((l) => l.includes("const=3 live=3"), 0, 180000);
      res.startToFirstOutputMs = performance.now() - t0;
      for (const [kind, set] of [["live", setCsLive], ["const", (g: number) => { const cur = readFileSync(RULES_CS, "utf8"); writeFileSync(RULES_CS, cur.replace(/public const double AutoJoinGapIn = [\d.]+;/, `public const double AutoJoinGapIn = ${g};`)); }]] as const) {
        for (let i = 0; i < 3; i++) {
          const g = gapOf(i);
          await new Promise((r) => setTimeout(r, 1500));
          const s0 = performance.now(); set(g);
          const hit = await w.until((l) => new RegExp(`${kind}=${g}( |$)`).test(l), s0, 180000);
          const between = w.lines.filter((l) => l.t >= s0 && l.t <= hit.t).map((l) => l.line).filter((l) => /dotnet watch|Hot reload|rude|Restart|restart|Building|Build succeeded|changes/i.test(l));
          res[kind].push(hit.t - s0); res.log.push({ kind, g, ms: hit.t - s0, watch: between.slice(0, 8) });
        }
      }
    } finally { w.kill(); }
    out.cs_watch = { what: "`dotnet watch run` (Debug) with the probe looping; save Rules.cs -> new value printed. `live` edits a method body (hot-reloadable); `const` edits the const (a rude edit -> rebuild + restart)",
      startToFirstOutputMs: res.startToFirstOutputMs, liveMethodBodyMs: stats(res.live), constFieldMs: stats(res.const), samples: { live: res.live, const: res.const }, watchLog: res.log };
    save();
  }
  if (want("repo_cs_test")) {
    log("repo_cs_test (real DuctHealth.cs AutoJoinGapIn edit -> dotnet test DuctHealthTests)");
    const run = (label: string) => {
      const r = sh("dotnet", ["test", TESTS_CSPROJ, "-nologo", "-v", "q", "--filter", "FullyQualifiedName~DuctHealthTests"], ROOT);
      const m = /(Passed|Failed)!\s+-\s+Failed:\s+(\d+),\s+Passed:\s+(\d+)/.exec(r.stdout);
      return { label, ms: r.ms, exit: r.status, failed: m ? Number(m[2]) : null, passed: m ? Number(m[3]) : null, tail: r.stdout.split("\n").filter((l) => /Failed |Passed!|Failed!|error/.test(l)).slice(0, 12) };
    };
    const rows = [run("baseline (first build of the test graph in this worktree)"), run("no-op rerun")];
    for (let i = 0; i < 2; i++) {
      writeFileSync(HEALTH_CS, originals.get(HEALTH_CS)!.replace("public const double AutoJoinGapIn = 3.0;", "public const double AutoJoinGapIn = 4.0;"));
      rows.push(run("AutoJoinGapIn 3.0 -> 4.0"));
      writeFileSync(HEALTH_CS, originals.get(HEALTH_CS)!);
      rows.push(run("AutoJoinGapIn 4.0 -> 3.0"));
    }
    out.repo_cs_test = { what: "edit dotnet/Pe.Shared.RevitData/Ducts/DuctHealth.cs AutoJoinGapIn -> `dotnet test Pe.Shared.Portable.Tests --filter DuctHealthTests` (the repo's Revit-free C# proof lane)", rows };
    save();
  }
} finally {
  restore();
  // The C# sections leave Release binaries built from an edited Rules.cs; rebuild so the binary matches the restored source.
  sh("dotnet", ["build", CSPROJ, "-c", "Release", "-nologo", "-v", "q"], CS);
  log("restored and rebuilt", [...originals.keys()].map((f) => f.replace(ROOT + "/", "")).join(", "));
}
console.log(JSON.stringify(out, null, 1));
