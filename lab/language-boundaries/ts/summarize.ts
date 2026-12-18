/** Merge every lane into <OUT>/benchmarks.json: headline numbers first, then each lane's full record. */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadavg } from "node:os";
import { FIXTURE, OUT, ROOT } from "./paths.ts";

const read = (f: string) => (existsSync(resolve(OUT, f)) ? JSON.parse(readFileSync(resolve(OUT, f), "utf8")) : null);
const rt = read("bench-runtime.json"), br = read("bench-browser.json"), ec = read("bench-editcycle.json"), fe = read("bench-feasibility.json"), cc = read("crosscheck-real-buildcalc.json");
const git = (...a: string[]) => spawnSync("git", a, { cwd: ROOT }).stdout.toString().trim();
const med = (x: any) => x?.median ?? null;
const ruleHomes = git("grep", "-n", "-E", "autoJoinGapIn|AutoJoinGapIn|JoinGapIn", "HEAD", "--", "dotnet/*.cs", "ts/*.ts", ":!*Tests*", ":!*.test.ts", ":!*journeys*", ":!*product.ts", ":!*fixture*")
  .split("\n").filter(Boolean).map((l) => l.replace(/^HEAD:/, ""));

const headline = {
  sameWorkloadSameAnswer: rt && {
    ducts_B1_vs_B2: rt.equivalence.ductsB1vsB2.length === 0, ducts_B1_vs_B3: rt.equivalence.ductsB1vsB3.length === 0,
    space_B1_vs_B2: rt.equivalence.spaceB1vsB2.length === 0, space_B1_vs_B3: rt.equivalence.spaceB1vsB3.length === 0,
    spaceDigest: rt.equivalence.spaceDigest, wasmSpaceDigest: fe?.wasm?.spaceDigest ?? null, browserDigestsAgree: br?.inTab?.digestsAgree ?? null,
  },
  editToResultMs_median: ec && {
    ts_viteHmr_browserTab: med(br?.hmrSaveToTabMs), ts_freshNodeCli_verdict: med(ec.ts_cli?.verdictOnlyMs), ts_freshNodeCli_fullB1: med(ec.ts_cli?.fullB1WorkloadMs),
    ts_nodeWatch: med(ec.ts_node_watch?.saveToOutputMs), ts_repo_vpTest_chaddsReplay: med(ec.repo_ts_test?.vpTestMs), ts_repo_tscNoEmit: med(ec.repo_ts_test?.tscNoEmitMs),
    cs_dotnetWatch_methodBodyHotReload: med(ec.cs_watch?.liveMethodBodyMs), cs_dotnetWatch_constRestart: med(ec.cs_watch?.constFieldMs),
    cs_incrementalBuildThenRun: med(ec.cs_incremental?.saveToOutputMs), cs_dotnetRun: med(ec.cs_dotnet_run?.saveToOutputMs), cs_coldBuildThenRun: med(ec.cs_cold?.saveToOutputMs),
    cs_repo_dotnetTest_ductHealth: ec.repo_cs_test ? med({ median: ec.repo_cs_test.rows.filter((r: any) => /->/.test(r.label)).map((r: any) => r.ms).sort((a: number, b: number) => a - b)[1] }) : null,
    revit_reRead_recordedInCapture: JSON.parse(readFileSync(FIXTURE, "utf8")).document.elapsedMs,
  },
  warmPerEvaluationMs_median: rt && Object.fromEntries(Object.entries(rt.warm).filter(([, v]: any) => v?.wallMs).map(([k, v]: any) => [k, med(v.wallMs)])),
  crossingsPerRun: rt && Object.fromEntries(Object.entries(rt.warm).filter(([, v]: any) => v?.wallMs).map(([k, v]: any) => [k, { crossings: v.crossingsPerRun, bytes: v.bytesPerRun }])),
  coldProcessPerRunMs_median: rt && { B1: med(rt.cold.b1.wallMs), B2: med(rt.cold.b2.wallMs), B3: med(rt.cold.b3.wallMs) },
  peakRssKiB_median: rt && { B1_node: med(rt.cold.b1.nodeMaxRssKiB), B2_node: med(rt.cold.b2.nodeMaxRssKiB), B2_dotnetChild: med(rt.cold.b2.childPeakRssKiB),
    B3_node: med(rt.cold.b3.nodeMaxRssKiB), B3_dotnetChild: med(rt.cold.b3.childPeakRssKiB) },
  startupMs_median: rt && Object.fromEntries(Object.entries(rt.startup).map(([k, v]: any) => [k, med(v.wallMs ?? v)])),
  startupPeakRssKiB_median: rt && Object.fromEntries(Object.entries(rt.startup).filter(([, v]: any) => v.maxRssKiB).map(([k, v]: any) => [k, med(v.maxRssKiB)])),
  browser: br && { firstLoadToResultMs: br.firstLoadToResultMs, inTab: Object.fromEntries(Object.entries(br.inTab).filter(([, v]: any) => v?.median != null).map(([k, v]: any) => [k, v.median])) },
  csharpPortability: fe && {
    processes: Object.fromEntries(Object.entries(fe.processes).map(([k, v]: any) => [k, Object.fromEntries(Object.entries(v).map(([op, r]: any) => [op, { wallMs: med(r.wallMs), maxRssKiB: med(r.maxRssKiB), ok: r.ok, error: r.error }]))])),
    wasm: fe.wasm && { runtimeBootMs: fe.wasm.runtimeCreateToExportsMs, filesLoaded: fe.wasm.filesLoaded, bytesUncompressed: fe.wasm.bytesLoadedUncompressed, bytesBrotli: fe.wasm.bytesBrotliEquivalent,
      ductsMs: med(fe.wasm.ductsMs), spaceMs: med(fe.wasm.spaceMs), digest: fe.wasm.spaceDigest },
    artifacts: fe.artifacts,
  },
  splitBrain: rt && {
    at4in: rt.equivalence.diff,
    guardShipped: rt.equivalence.guard.B2.filter((g: any) => g.autoJoinGapIn === 4).map((g: any) => g.shipped),
    guardSingleHome: rt.equivalence.guard.B3,
    rawCheck: rt.equivalence.rawCheck,
    realBuildCalcAt4: cc?.thresholds?.["4"]?.real?.noFlow && { notes: cc.thresholds["4"].real.noFlow.notes, blockers: cc.thresholds["4"].real.noFlow.blockers },
    realBuildCalcAt3: cc?.thresholds?.["3"]?.real?.noFlow && { blockers: cc.thresholds["3"].real.noFlow.blockers },
    repoCsTestAt4: ec?.repo_cs_test?.rows?.find((r: any) => /3\.0 -> 4\.0/.test(r.label)),
    ruleHomesAtHead: ruleHomes,
  },
};
const out = {
  meta: {
    branch: git("rev-parse", "--abbrev-ref", "HEAD"), headSha: git("rev-parse", "HEAD"), baseSha: "09b1d669f", refSha: "54b75cdd185b65793c1f9634ec2854929d67a3f2",
    loadavgAtSummary: loadavg(), runtime: rt?.meta, commands: ["lab/language-boundaries/run-all.sh  (= setup.sh; crosscheck.ts via jiti; bench.ts; browser.ts; editcycle.ts; feasibility.ts; summarize.ts)"],
  },
  headline, runtime: rt, browser: br, editCycle: ec, feasibility: fe, crosscheck: cc,
};
writeFileSync(resolve(OUT, "benchmarks.json"), JSON.stringify(out, null, 1));
console.log(JSON.stringify(headline, null, 1));
