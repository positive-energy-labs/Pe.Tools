// Drive the Fans Pod page in real headless Chromium and prove it computes the SAME result artifact as
// the CLI's Node run of the same engine bytes, state by state. Writes screenshots and a receipt.
//   node labs/raze-20261219/fans-pod/tools/drive-chromium.mjs <out-dir>
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const pod = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repo = resolve(pod, "../../..");
const out = resolve(process.argv[2] ?? join(pod, ".out"));
mkdirSync(out, { recursive: true });
const { chromium } = createRequire(join(repo, "ts/packages/browser/package.json"))("playwright-core");
const { run } = await import(pathToFileURL(join(pod, "engine/engine.mjs")).href);

const types = { ".html": "text/html", ".mjs": "text/javascript", ".js": "text/javascript", ".json": "application/json" };
const server = createServer((req, res) => {
  const path = normalize(join(pod, decodeURIComponent(new URL(req.url, "http://x").pathname)));
  if (!path.startsWith(pod)) return res.writeHead(403).end();
  try {
    const body = readFileSync(path);
    res.writeHead(200, { "content-type": types[extname(path)] ?? "application/octet-stream" }).end(body);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}/pages/fans/index.html`;

const json = (p) => JSON.parse(readFileSync(join(pod, p), "utf8"));
const base = { capture: json("captures/chadds-fc4-extension.capture.json"), criteria: json("criteria/firm.fork.json"), proposal: json("proposals/fc4-return.json") };
/** The Node twin of a page state: same inputs object, same engine bytes. */
const nodeRun = (s) => {
  const criteria = structuredClone(base.criteria);
  criteria.forks.autoJoinGapIn.value = s.gap;
  return run({ capture: base.capture, criteria, proposal: s.proposal });
};

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 1500 }, deviceScaleFactor: 1 });
const consoleErrors = [];
page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text()));
page.on("pageerror", (e) => consoleErrors.push(String(e)));
await page.goto(url);
await page.waitForSelector('[data-testid="result-hash"]');

const steps = [];
async function check(name, expect) {
  await page.waitForFunction(() => window.fansPod?.result || window.fansPod?.error);
  const s = await page.evaluate(() => ({ state: structuredClone(window.fansPod.state), hash: window.fansPod.result?.resultHash ?? null }));
  const shown = await page.textContent('[data-testid="result-hash"]');
  const twin = nodeRun(s.state);
  const text = {
    honesty: (await page.textContent('[data-testid="honesty"]')).replace(/\s+/g, " ").trim(),
    independent: (await page.textContent('[data-testid="independent"]')).trim(),
    handoff: (await page.textContent('[data-testid="handoff"]')).trim(),
    pairAfter: (await page.textContent('[data-testid="pair-after"]')).trim(),
    bug: (await page.$('[data-testid="bug"]')) != null,
    insufficient: (await page.$('[data-testid="insufficient"]')) ? (await page.textContent('[data-testid="insufficient"]')).trim() : null,
  };
  const shot = join(out, `chromium-${String(steps.length + 1).padStart(2, "0")}-${name}.png`);
  await page.screenshot({ path: shot, fullPage: true });
  const failures = Object.entries(expect).filter(([k, v]) => (typeof v === "function" ? !v(text[k]) : text[k] !== v)).map(([k]) => k);
  const step = {
    name,
    selected: s.state.proposal.selected,
    gap: s.state.gap,
    browserHash: s.hash,
    shownHash: shown,
    nodeHash: twin.resultHash,
    sameAsNode: s.hash === twin.resultHash && shown === twin.resultHash,
    text,
    failures,
    screenshot: shot,
  };
  steps.push(step);
  console.log(`${step.sameAsNode && !failures.length ? "PASS" : "FAIL"} ${name} ${s.hash?.slice(0, 12)} node=${twin.resultHash.slice(0, 12)} ${failures.join(",")}`);
}

await check("default-move-return-run", {
  honesty: (t) => t.startsWith("Incomplete capture: no total static pressure is claimed"),
  independent: (t) => t.startsWith("yes"),
  bug: true,
  handoff: (t) => t.includes("pod-script: move-1") && t.includes("person only: connect-1") && t.includes("PE_M_Fan_ExternalStaticPressure"),
  pairAfter: (t) => t.startsWith("0.000 in apart"),
});
await page.check('input[name="alt"][value="assume-joined"]');
await check("assume-joined", { independent: (t) => t.startsWith("no"), handoff: (t) => t.includes("pod-script: none") });
await page.fill("#gap", "3");
await page.dispatchEvent("#gap", "change");
await check("assume-joined-gap-3", { bug: false, honesty: (t) => t.includes("inferred-join:6034271:3") });
await page.fill("#gap", "4");
await page.dispatchEvent("#gap", "change");
await page.check('input[name="alt"][value="move-return-run"]');
await page.fill("#dz", "-0.2");
await page.dispatchEvent("#dz", "change");
await check("move-edited-dz", { pairAfter: (t) => !t.startsWith("0.000") });
await page.fill("#gap", "25");
await page.dispatchEvent("#gap", "change");
await check("gap-25-capture-cannot-answer", { insufficient: (t) => t != null && t.includes("outside the read"), independent: (t) => t.startsWith("unknown"), bug: false });

await browser.close();
server.close();
const receipt = {
  lane: "real headless Chromium (playwright-core, Playwright chromium-1255) + Node, same engine/engine.mjs bytes",
  url,
  engineSha256: JSON.parse(readFileSync(join(pod, "provenance.json"), "utf8")).engine.sha256,
  steps,
  consoleErrors,
  pass: steps.every((s) => s.sameAsNode && !s.failures.length) && consoleErrors.length === 0,
};
writeFileSync(join(out, "chromium-receipt.json"), JSON.stringify(receipt, null, 2) + "\n");
console.log(receipt.pass ? "CHROMIUM PASS" : "CHROMIUM FAIL", join(out, "chromium-receipt.json"));
process.exit(receipt.pass ? 0 : 1);
