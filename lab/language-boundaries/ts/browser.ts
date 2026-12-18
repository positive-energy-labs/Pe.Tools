/**
 * Browser lane: a Vite dev server (the repo's vite-plus) serving hmr/, a relay at /rpc to a persistent C# engine, and
 * headless Chromium (the repo's playwright-core + provisioned Chromium). Measures (1) each boundary evaluated from a
 * browser tab, and (2) Vite HMR: rules.ts save -> updated text in the tab. Writes <OUT>/bench-browser.json.
 */
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ENGINE, FIXTURE, LAB, OUT, PLENUM, ROOT } from "./paths.ts";
import { Engine } from "./pesr.ts";
import { stats } from "./stats.ts";

const N = Number(process.env.N_WARM ?? 30), N_HMR = Number(process.env.N_HMR ?? 10);
const req = createRequire(resolve(ROOT, "ts/apps/web/package.json"));
const { createServer } = await import(req.resolve("vite-plus").replace(/index\.cjs$/, "index.js"));
const pw: any = await import(req.resolve("playwright-core"));
const chromium = pw.chromium ?? pw.default.chromium;
const RULES_TS = resolve(LAB, "ts/rules.ts");
const original = readFileSync(RULES_TS, "utf8");
const setGap = (g: number) => writeFileSync(RULES_TS, original.replace(/export const AUTO_JOIN_GAP_IN = [\d.]+;/, `export const AUTO_JOIN_GAP_IN = ${g};`));

const engine = new Engine(ENGINE);
const relay = {
  name: "lab-relay",
  configureServer(server: any) {
    server.middlewares.use(async (rq: any, rs: any, next: any) => {
      if (rq.url === "/lab-data/fc4.json") { rs.setHeader("content-type", "application/json"); return rs.end(readFileSync(FIXTURE)); }
      if (rq.url === "/lab-data/plenum-sa7.bin") { rs.setHeader("content-type", "application/octet-stream"); return rs.end(readFileSync(PLENUM)); }
      if (rq.url !== "/rpc") return next();
      const parts: Buffer[] = [];
      for await (const c of rq) parts.push(c);
      const reply = await engine.relay(Buffer.concat(parts));
      rs.setHeader("content-type", "application/json");
      rs.end(reply);
    });
  },
};
const server = await createServer({ root: resolve(LAB, "ts/hmr"), configFile: false, logLevel: "warn", plugins: [relay], cacheDir: resolve(ROOT, ".artifacts/lab-vite"),
  server: { host: "127.0.0.1", port: 0, strictPort: false, fs: { allow: [resolve(LAB, "ts")] } } });
await server.listen();
const url = server.resolvedUrls.local[0];
const browser = await chromium.launch({ headless: true });
const out: any = { url, chromium: browser.version(), n: N, nHmr: N_HMR };
try {
  const page = await browser.newPage();
  const t0 = performance.now();
  await page.goto(url);
  await page.waitForFunction(() => document.getElementById("out")?.textContent?.startsWith("autoJoinGapIn="));
  out.firstLoadToResultMs = performance.now() - t0;
  out.initialText = await page.textContent("#out");

  const b = await page.evaluate((n: number) => (globalThis as any).lab.bench(n), N);
  out.inTab = { b1_allTsInTab: stats(b.b1), b1_allTsInTab_cachedIndex: stats(b.b1cached), b2_relayCached: stats(b.b2cached), b2_relayMeshEachCall: stats(b.b2meshEachCall), b3_relayCached: stats(b.b3cached),
    digestsAgree: new Set(b.digests).size === 1, digest: b.digests[0], diffsAgree: JSON.stringify(b.diffs[0]) === JSON.stringify(b.diffs[1]) && JSON.stringify(b.diffs[0]) === JSON.stringify(b.diffs[2]),
    crossings: b.crossings };

  // HMR: save rules.ts, time until the tab shows the new verdict.
  const hmr: number[] = [], texts: string[] = [];
  for (let i = 0; i < N_HMR; i++) {
    const g = i % 2 === 0 ? 4 : 3;
    await new Promise((r) => setTimeout(r, 300));
    const s0 = performance.now();
    setGap(g);
    await page.waitForFunction((g: number) => document.getElementById("out")?.textContent?.startsWith(`autoJoinGapIn=${g} `), g, { polling: "raf", timeout: 20000 });
    hmr.push(performance.now() - s0);
    texts.push((await page.textContent("#out"))!);
  }
  out.hmrSaveToTabMs = stats(hmr);
  out.hmrSamplesMs = hmr;
  out.hmrTexts = [...new Set(texts)];
  out.reloads = await page.evaluate(() => performance.getEntriesByType("navigation").length);
} finally {
  writeFileSync(RULES_TS, original);
  await browser.close();
  await server.close();
  out.enginePeakRssKiB = engine.peakRssKiB();
  await engine.close();
}
mkdirSync(OUT, { recursive: true });
writeFileSync(resolve(OUT, "bench-browser.json"), JSON.stringify(out, null, 1));
console.log(JSON.stringify({ ...out, inTab: { ...out.inTab, crossings: undefined } }, null, 1));
