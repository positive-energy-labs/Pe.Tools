/**
 * Single-process / portable C# options, measured: JIT vs ReadyToRun vs NativeAOT (partial trim) process startup and
 * one-shot work, and C# compiled to WebAssembly (Mono browser-wasm, interpreter, no workload) running the SAME
 * Kernel/DuctHealth/Pe.Space code in a Chromium tab next to the TS port. Writes <OUT>/bench-feasibility.json.
 * Requires: setup.sh (builds JIT, publishes R2R + AOT + WASM).
 */
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { ENGINE_DLL, FIXTURE, LAB, OUT, PLENUM, ROOT } from "./paths.ts";
import { frame, sha256 } from "./pesr.ts";
import { stats } from "./stats.ts";

const N = Number(process.env.N_COLD ?? 10);
const A = resolve(ROOT, ".artifacts");
const bytes = new Uint8Array(readFileSync(PLENUM));
const fixture = JSON.parse(readFileSync(FIXTURE, "utf8"));
const frames = {
  ping: frame(Buffer.from(JSON.stringify({ op: "ping" }))),
  space: frame(Buffer.from(JSON.stringify({ op: "space", chunk: sha256(bytes) })), { sha: sha256(bytes), bytes }),
  ducts: frame(Buffer.from(JSON.stringify({ op: "ducts", snapshot: fixture, thresholds: [3, 4] }))),
};
const flavours: Record<string, string[]> = {
  jit: ["dotnet", ENGINE_DLL],
  readyToRun: ["dotnet", resolve(A, "lab-r2r/Lab.Engine.dll")],
  nativeAotPartialTrim: [resolve(A, "lab-aot-partial/Lab.Engine")],
};
function once(cmd: string[], input: Uint8Array) {
  const t0 = performance.now();
  const r = spawnSync("/usr/bin/time", ["-f", "RSS %M", ...cmd], { input, maxBuffer: 1 << 26 });
  const wallMs = performance.now() - t0;
  const rss = Number(/RSS (\d+)/.exec(r.stderr.toString())?.[1] ?? 0);
  let body: any = null, error: string | null = null;
  try { body = JSON.parse(r.stdout.toString()).body; } catch { error = r.stderr.toString().split("\n").find((l) => /Exception|error/i.test(l)) ?? `exit ${r.status}`; }
  return { wallMs, rss, body, error, status: r.status };
}
const out: any = { n: N, processes: {} };
for (const [name, cmd] of Object.entries(flavours)) {
  if (!existsSync(cmd.at(-1)!)) { out.processes[name] = { missing: cmd.at(-1) }; continue; }
  const row: any = {};
  for (const [op, input] of Object.entries(frames)) {
    const xs = Array.from({ length: N }, () => once(cmd, input));
    const last = xs.at(-1)!;
    row[op] = { wallMs: stats(xs.map((x) => x.wallMs)), maxRssKiB: stats(xs.map((x) => x.rss)), ok: !last.error && !!last.body,
      error: last.error, check: op === "space" ? last.body?.digest : op === "ducts" ? last.body?.diff?.autoJoinsAdded : last.body?.pong,
      engine: op === "space" ? { buildMs: last.body?.buildMs, queryMs: last.body?.queryMs } : undefined };
  }
  out.processes[name] = row;
}
const size = (p: string) => (existsSync(p) ? statSync(p).size : 0);
out.artifacts = {
  jitAppBytes: readdirSync(resolve(A, "lab-bin/Lab.Engine/Release/net10.0")).filter((f) => f.endsWith(".dll")).reduce((a, f) => a + size(resolve(A, "lab-bin/Lab.Engine/Release/net10.0", f)), 0),
  readyToRunAppBytes: readdirSync(resolve(A, "lab-r2r")).filter((f) => f.endsWith(".dll")).reduce((a, f) => a + size(resolve(A, "lab-r2r", f)), 0),
  nativeAotBinaryBytes: size(resolve(A, "lab-aot-partial/Lab.Engine")),
};

// ---- C# in the browser (WASM) vs the TS port in the same Chromium ----
const WWW = resolve(A, "lab-bin/Lab.Wasm/Release/net10.0/publish/wwwroot");
if (existsSync(WWW)) {
  const types: Record<string, string> = { ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json", ".html": "text/html", ".dat": "application/octet-stream" };
  const server = createServer((rq, rs) => {
    const url = rq.url!.split("?")[0]!;
    const file = url === "/" ? resolve(LAB, "ts/wasm/index.html") : url === "/lab-data/fc4.json" ? FIXTURE : url === "/lab-data/plenum-sa7.bin" ? PLENUM : join(WWW, url);
    if (!existsSync(file)) { rs.statusCode = 404; return rs.end(); }
    rs.setHeader("content-type", types[extname(file)] ?? "application/octet-stream");
    rs.end(readFileSync(file));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as any).port}/`;
  const req = createRequire(resolve(ROOT, "ts/apps/web/package.json"));
  const pw: any = await import(req.resolve("playwright-core"));
  const browser = await (pw.chromium ?? pw.default.chromium).launch({ headless: true });
  try {
    const page = await browser.newPage();
    const t0 = performance.now();
    await page.goto(url);
    await page.waitForFunction(() => (globalThis as any).lab?.readyMs != null, null, { timeout: 120000 });
    const navToReadyMs = performance.now() - t0;
    const readyMs = await page.evaluate(() => (globalThis as any).lab.readyMs);
    const loaded = await page.evaluate(() => performance.getEntriesByType("resource").map((e: any) => ({ name: e.name.split("/").pop(), bytes: e.encodedBodySize })));
    const fw = loaded.filter((e: any) => !/lab-data/.test(e.name));
    const brotli = fw.reduce((a: number, e: any) => a + size(join(WWW, "_framework", e.name + ".br")), 0);
    const r = await page.evaluate((n: number) => (globalThis as any).lab.run(n), 6);
    out.wasm = {
      what: "Lab.Wasm: Kernel.cs + Rules.cs + Space.cs + real Pe.Space/Pe.Shared.RevitData on Mono browser-wasm (interpreter), PublishTrimmed=false",
      navToReadyMs, runtimeCreateToExportsMs: readyMs, filesLoaded: fw.length, bytesLoadedUncompressed: fw.reduce((a: number, e: any) => a + e.bytes, 0), bytesBrotliEquivalent: brotli,
      ductsMs: stats(r.ducts.slice(1)), ductsFirstCallMs: r.ducts[0], spaceMs: stats(r.space.slice(1)), spaceFirstCallMs: r.space[0],
      spaceDigest: r.spaceResult.digest, spaceBuildMs: r.spaceResult.buildMs, spaceQueryMs: r.spaceResult.queryMs, autoJoinsAdded: r.diff.autoJoinsAdded,
    };
  } finally { await browser.close(); server.close(); }
}
mkdirSync(OUT, { recursive: true });
writeFileSync(resolve(OUT, "bench-feasibility.json"), JSON.stringify(out, null, 1));
console.log(JSON.stringify(out, null, 1));
