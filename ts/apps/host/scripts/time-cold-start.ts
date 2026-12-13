/** Times the SDK checkout attach path through service claim, HTTP health and Vite readiness. */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { exited, stopOwned } from "../../../tests/e2e/owned-runtime.ts";

const { values } = parseArgs({
  options: {
    runs: { type: "string", default: "3" },
    "max-healthy-ms": { type: "string" },
  },
});
const hostDir = join(import.meta.dirname, "..");
const delay = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function run() {
  const dir = await mkdtemp(join(tmpdir(), "pe-cold-start-"));
  const home = join(dir, "home");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PE_TOOLS_PRODUCT_HOME: home,
    LOCALAPPDATA: join(dir, "localappdata"),
    APPDATA: join(dir, "appdata"),
    PE_BROWSER_HOME: join(dir, "browser-home"),
    PE_LANE: "dev",
  };
  for (const key of [
    "PE_TOOLS_HOST_SERVICE_NAME",
    "PE_TOOLS_HOST_BASE_URL",
    "PE_TOOLS_FRONTEND_BASE_URL",
    "PE_SERVICE_LEASE_PATH",
    "PE_TEST_HOME_ROOT",
  ])
    delete env[key];
  await mkdir(env.LOCALAPPDATA!, { recursive: true });
  await mkdir(env.APPDATA!, { recursive: true });

  const started = performance.now();
  const at = () => Math.round(performance.now() - started);
  const host = spawn(
    process.execPath,
    ["scripts/run-t3-pe.ts", "--frontend", "--no-revit", "--no-tray"],
    { cwd: hostDir, env, stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true },
  );
  const phases: Record<string, number> = {};
  let log = "";
  const read = (chunk: Buffer) => {
    log += chunk.toString();

    if (/Browser: http/.test(log)) phases.frontend ??= at();
  };
  host.stdout!.on("data", read);
  host.stderr!.on("data", read);
  try {
    const serviceDir = join(home, ".local-state", "state", "service");
    const deadline = Date.now() + 300_000;
    while (phases.healthy === undefined || phases.frontend === undefined) {
      if (host.exitCode !== null) throw new Error(`Source host exited:\n${log.slice(-3000)}`);
      if (Date.now() > deadline) throw new Error(`No healthy host in 300 s:\n${log.slice(-3000)}`);
      await delay(100);
      if (phases.healthy !== undefined) continue;
      for (const file of (await readdir(serviceDir).catch(() => [])).filter((f) =>
        f.endsWith(".json"),
      )) {
        const row = JSON.parse(await readFile(join(serviceDir, file), "utf8").catch(() => "{}"));
        if (!log.includes(`Plugin host pid=${row.pid}\n`)) continue;
        phases.serviceFile ??= at();
        // The SDK loader's own readiness probe: the payload's `service.health` route.
        const ok = await fetch(`http://127.0.0.1:${row.port}/host/status`, {
          signal: AbortSignal.timeout(2_000),
        }).then(
          (response) => response.status < 400,
          () => false,
        );
        if (ok) phases.healthy = at();
      }
    }
    return phases;
  } finally {
    // The supervisor retires on parent disconnect; the tree kill only covers a host that did not.
    if (host.connected) host.disconnect();
    await exited(host, 15_000).catch(() => stopOwned(host));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }).catch(() => {});
  }
}

const runs: Record<string, number>[] = [];
for (let i = 0; i < Number(values.runs); i++) {
  runs.push(await run());
  console.log(`run ${i + 1}: ${JSON.stringify(runs.at(-1))}`);
}
const median = (name: string) => {
  const sorted = runs.map((r) => r[name] ?? NaN).sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
};
// Marks are cumulative; a phase's own cost is its mark minus the previous one.
const order = ["serviceFile", "healthy", "frontend"];
console.log("phase         at(ms)  own(ms)   (median of " + runs.length + ")");
for (const [i, name] of order.entries())
  console.log(
    `${name.padEnd(12)} ${String(median(name)).padStart(7)} ${String(median(name) - (i ? median(order[i - 1]!) : 0)).padStart(8)}`,
  );
const max = values["max-healthy-ms"];
if (max && !(median("healthy") <= Number(max))) {
  console.error(`FAIL: median healthy ${median("healthy")} ms exceeds ${max} ms`);
  process.exit(1);
}
