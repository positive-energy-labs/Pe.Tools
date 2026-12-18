/**
 * Runtime benchmarks for the three boundaries on Linux: equivalence, cold and warm latency, boundary crossings and
 * payloads, startup, and peak memory. Writes <OUT>/bench-runtime.json. Run: node bench.ts
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { cpus, totalmem, release, loadavg } from "node:os";
import { ENGINE, ENGINE_DLL, FIXTURE, LAB, OUT, PLENUM, ROOT } from "./paths.ts";
import { runB1, runB2, runB3, sameNumbers, FAN, THRESHOLDS } from "./boundaries.ts";
import { Engine, frame, sha256 } from "./pesr.ts";
import { buildBvh, decodePlenum, queryAll } from "./space.ts";
import { compare, elementsOf, rawNearOf, run } from "./kernel.ts";
import { withGap } from "./rules.ts";
import { stats } from "./stats.ts";

const N_COLD = Number(process.env.N_COLD ?? 10), N_WARM = Number(process.env.N_WARM ?? 50), WARMUP = 5;
const TS_DIR = resolve(LAB, "ts");
const REF_RUNNER = resolve(ROOT, ".artifacts/ref-54b75cdd1/dotnet/Pe.Space.Runner/bin/Release/net8.0/Pe.Space.Runner.dll");
const snapshot = JSON.parse(readFileSync(FIXTURE, "utf8"));
const bytes = new Uint8Array(readFileSync(PLENUM));
const plenum = { sha: sha256(bytes), bytes };
const log = (...a: unknown[]) => console.error("[bench]", ...a);

function timed(cmd: string, args: string[], input?: Uint8Array, cwd = TS_DIR, env: NodeJS.ProcessEnv = process.env) {
  const t0 = performance.now();
  const r = spawnSync("/usr/bin/time", ["-f", "TIME %e %M", cmd, ...args], { input, cwd, env, maxBuffer: 1 << 28 });
  const wallMs = performance.now() - t0;
  const err = r.stderr.toString();
  const m = /TIME ([\d.]+) (\d+)/.exec(err);
  const mem = /LAB_MEM (.*)/.exec(err);
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} exited ${r.status}: ${err.slice(0, 2000)}`);
  return { wallMs, maxRssKiB: m ? Number(m[2]) : null, mem: mem ? JSON.parse(mem[1]!) : null, stdout: r.stdout };
}
const repeat = (n: number, f: () => { wallMs: number; maxRssKiB: number | null; mem?: any }) => {
  const xs = Array.from({ length: n }, f);
  return { wallMs: stats(xs.map((x) => x.wallMs)), maxRssKiB: stats(xs.map((x) => x.maxRssKiB ?? 0)),
    ...(xs[0]?.mem ? { nodeMaxRssKiB: stats(xs.map((x) => x.mem.nodeMaxRssKiB)), childPeakRssKiB: xs[0].mem.childPeakRssKiB != null ? stats(xs.map((x) => x.mem.childPeakRssKiB)) : null } : {}) };
};

const out: any = {
  meta: { node: process.version, dotnet: spawnSync("dotnet", ["--version"]).stdout.toString().trim(), cpus: cpus().length, cpuModel: cpus()[0]?.model,
    memGiB: Math.round(totalmem() / 2 ** 30), kernel: release(), loadavgAtStart: loadavg(), nCold: N_COLD, nWarm: N_WARM, warmup: WARMUP,
    git: spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT }).stdout.toString().trim(), refCommit: "54b75cdd185b65793c1f9634ec2854929d67a3f2",
    fixtureBytes: readFileSync(FIXTURE).length, plenumBinBytes: bytes.length, plenumJsonBytes: readFileSync(PLENUM.replace(/\.bin$/, ".json")).length },
};

// ---- 1. equivalence: the three boundaries compute the same thing ----
log("equivalence");
{
  const engine = new Engine(ENGINE);
  const [b1, b2, b3] = [await runB1(snapshot, bytes), await runB2(snapshot, plenum, engine.rpc, "eq2"), await runB3(snapshot, plenum, engine.rpc, undefined, "eq3")];
  await engine.close();
  const pick = (o: any) => ({ results: o.ducts.results, diff: o.ducts.diff });
  const sp = (o: any) => ({ hits: o.space.hits, digest: o.space.digest, queries: o.space.queries, triangles: o.space.triangles });
  out.equivalence = {
    ductsB1vsB2: sameNumbers(pick(b1), pick(b2)), ductsB1vsB3: sameNumbers(pick(b1), pick(b3)),
    spaceB1vsB2: sameNumbers(sp(b1), sp(b2)), spaceB1vsB3: sameNumbers(sp(b1), sp(b3)),
    spaceDigest: b1.space.digest, spaceHits: b1.space.hits,
    bvhExamined: { ts: b1.space.examined, csharpPeSpace: b2.space.examined },
    diff: b1.ducts.diff, rawCheck: b1.ducts.rawCheck,
    guard: { B1: b1.ducts.guard, B2: b2.ducts.guard, B3: b3.ducts.guard },
    ductHealthAgreement: b2.ducts.health,
    results: b1.ducts.results,
  };
}

// ---- 2. cold: a fresh process per run (what an agent shell or CLI pays) ----
log("cold runs");
out.cold = {};
for (const b of ["b1", "b2", "b3"]) out.cold[b] = repeat(N_COLD, () => timed("node", ["run.ts", b], undefined, TS_DIR, { ...process.env, LAB_MEM: "1" }));

// ---- 3. warm: one shell process, one persistent engine (what a running host pays per evaluation) ----
log("warm runs");
out.warm = {};
{
  const engine = new Engine(ENGINE);
  const measure = async (name: string, f: () => Promise<any>) => {
    for (let i = 0; i < WARMUP; i++) await f();
    const walls: number[] = [], crossings: any[] = [];
    for (let i = 0; i < N_WARM; i++) { const t0 = performance.now(); const o = await f(); walls.push(performance.now() - t0); crossings.push(o?.crossings ?? []); }
    const c = crossings[0] as any[];
    out.warm[name] = {
      wallMs: stats(walls),
      crossingsPerRun: c.length,
      bytesPerRun: c.reduce((a, x) => a + x.requestBytes + x.chunkBytes + x.responseBytes, 0),
      perCrossing: c.map((x: any, i: number) => ({ op: x.op, requestBytes: x.requestBytes, chunkBytes: x.chunkBytes, responseBytes: x.responseBytes,
        wallMs: stats(crossings.map((cs) => cs[i].wallMs)), engineMs: stats(crossings.map((cs) => cs[i].engineMs)),
        tsSerializeMs: stats(crossings.map((cs) => cs[i].serializeMs)), tsParseMs: stats(crossings.map((cs) => cs[i].parseMs)) })),
    };
  };
  await measure("B1_rebuildIndex", () => runB1(snapshot, bytes));
  const p = decodePlenum(bytes), bvh = buildBvh(p.tris);
  await measure("B1_cachedIndex", async () => {
    const byId = elementsOf(snapshot), near = rawNearOf(snapshot.issues);
    const rs = THRESHOLDS.map((g) => run(byId, near, FAN.unitId, FAN.portIndex, withGap(g)));
    compare(rs[0]!, rs[1]!);
    await queryAll(p, bvh);
    return { crossings: [] };
  });
  await measure("B1_ductsOnly", async () => {
    const byId = elementsOf(snapshot), near = rawNearOf(snapshot.issues);
    const rs = THRESHOLDS.map((g) => run(byId, near, FAN.unitId, FAN.portIndex, withGap(g)));
    compare(rs[0]!, rs[1]!);
    return { crossings: [] };
  });
  await measure("B2_meshEachCall", () => runB2(snapshot, plenum, engine.rpc, null));
  await runB2(snapshot, plenum, engine.rpc, "warm2"); // seed the engine's index cache once
  await measure("B2_cachedIndex", () => runB2(snapshot, null, engine.rpc, "warm2"));
  await measure("B3_meshEachCall", () => runB3(snapshot, plenum, engine.rpc, undefined, null));
  await runB3(snapshot, plenum, engine.rpc, undefined, "warm3");
  await measure("B3_cachedIndex", () => runB3(snapshot, null, engine.rpc, undefined, "warm3"));
  await measure("IPC_ping", async () => ({ crossings: [(await engine.rpc({ op: "ping" })).crossing] }));
  out.warm.enginePeakRssKiB = engine.peakRssKiB();
  out.warm.shellPeakRssKiB = process.resourceUsage().maxRSS;
  await engine.close();
}

// ---- 4. startup: cold process to first answer, and peak RSS ----
log("startup");
const ping = frame(Buffer.from(JSON.stringify({ op: "ping" })));
const gapFrame = frame(Buffer.from("{}"));
out.startup = {
  node_bare: repeat(N_COLD, () => timed("node", ["-e", "0"])),
  node_stripOnly_kernelImport: repeat(N_COLD, () => timed("node", ["--input-type=module", "-e", "await import('./boundaries.ts')"])),
  node_jiti_realBuildCalcImport: repeat(N_COLD, () => timed("node", ["--import", resolve(ROOT, "ts/node_modules/jiti/lib/jiti-register.mjs"), "--input-type=module", "-e",
    `await import(${JSON.stringify(resolve(ROOT, "ts/products/ducts/domain/src/fans/calc/build.ts"))})`])),
  dotnet10_labEngine_ping_jit: repeat(N_COLD, () => timed("dotnet", [ENGINE_DLL], ping)),
  dotnet8_peSpaceRunner_typedGap_jit: repeat(N_COLD, () => timed("dotnet", [REF_RUNNER], gapFrame)),
};
{
  // Spawn-to-first-answer of a persistent engine, then the warm IPC floor.
  const first: number[] = [];
  for (let i = 0; i < N_COLD; i++) {
    const t0 = performance.now(); const e = new Engine(ENGINE); await e.rpc({ op: "ping" }); first.push(performance.now() - t0); await e.close();
  }
  out.startup.persistentEngine_spawnToFirstPong = stats(first);
}

// ---- 5. serialization costs on the TS side ----
log("serialization");
{
  const pj = readFileSync(PLENUM.replace(/\.bin$/, ".json"), "utf8");
  const sj = JSON.stringify(snapshot);
  const t = (f: () => void, n = 20) => { const xs: number[] = []; for (let i = 0; i < n; i++) { const t0 = performance.now(); f(); xs.push(performance.now() - t0); } return stats(xs); };
  const parsed = JSON.parse(pj);
  out.serialization = {
    fc4: { bytes: Buffer.byteLength(sj), stringifyMs: t(() => JSON.stringify(snapshot), 200), parseMs: t(() => JSON.parse(sj), 200) },
    plenumJson: { bytes: Buffer.byteLength(pj), parseMs: t(() => JSON.parse(pj)), stringifyMs: t(() => JSON.stringify(parsed)) },
    plenumBinary: { bytes: bytes.length, decodeMs: t(() => decodePlenum(bytes)), sha256Ms: t(() => sha256(bytes)) },
  };
}

out.meta.loadavgAtEnd = loadavg();
mkdirSync(OUT, { recursive: true });
writeFileSync(resolve(OUT, "bench-runtime.json"), JSON.stringify(out, null, 1));
log("wrote", resolve(OUT, "bench-runtime.json"));
