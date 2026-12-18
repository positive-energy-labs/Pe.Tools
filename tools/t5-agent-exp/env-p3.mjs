#!/usr/bin/env node
// Track 5 (raze-lab-20261219) Arm B environment: an isolated, real built Pe.Host on Linux.
//
//   node env-p3.mjs start    --dir <envDir> [--checkout <repo>]   boot, seed, write env.json + env.sh
//   node env-p3.mjs probe    --dir <envDir>                       real `pea` calls against it -> probe.json
//   node env-p3.mjs stop     --dir <envDir>                       graceful shutdown + lingering-process sweep
//   node env-p3.mjs selftest --dir <envDir> [--out <receipt.json>] start -> probe -> stop -> zero-lingering proof
//
// What is real here: the built plugin bundle (ts/apps/host/dist/pe-plugin.mjs), the built web client,
// the built `pea` CLI bundle (ts/apps/pea/dist-installed/main.mjs), real node:sqlite databases on disk,
// and real loopback HTTP/WS. What is NOT real: on Linux, run-t3-pe.ts mounts the plugin in
// scripts/portable-plugin-host.ts (a loopback stand-in for the p3/T3 server: no T3 threads, no T3
// auth, no provider runtime), and there is no Revit process (Linux has no Revit; SDK discovery finds no session), so every native
// Revit operation is unavailable. Nothing this harness proves is a Revit claim.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { checkoutRoot, FIRM_V1 as FIRM_SEED, FIXTURE_PATH, FIXTURE_REF } from "./lib.mjs";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    dir: { type: "string" },
    checkout: { type: "string" },
    out: { type: "string" },
  },
});
const verb = positionals[0];
if (!verb || !values.dir) {
  console.error("usage: env-p3.mjs <start|probe|stop|selftest> --dir <envDir> [--checkout <repo>] [--out <file>]");
  process.exit(2);
}
const envDir = resolve(values.dir);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const writeJson = (path, value) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
};
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

function paths(checkout) {
  return {
    checkout,
    hostDir: join(checkout, "ts/apps/host"),
    plugin: join(checkout, "ts/apps/host/dist/pe-plugin.mjs"),
    web: join(checkout, "ts/apps/web/dist/client/index.html"),
    pea: join(checkout, "ts/apps/pea/dist-installed/main.mjs"),
  };
}

/** Every pid whose environment names this env's isolated product home (the lingering-process oracle). */
function processesOwnedBy(home) {
  const needle = `PE_TOOLS_PRODUCT_HOME=${home}`;
  const owned = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    let environ;
    try {
      environ = readFileSync(`/proc/${entry}/environ`, "utf8");
    } catch {
      continue;
    }
    if (!environ.split("\0").includes(needle)) continue;
    let cmd = "";
    try {
      cmd = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0").join(" ").trim();
    } catch {}
    owned.push({ pid: Number(entry), cmd: cmd.slice(0, 240) });
  }
  return owned;
}

function listeningPorts(pids) {
  try {
    const raw = execFileSync("ss", ["-ltnp"], { encoding: "utf8" });
    return raw
      .split("\n")
      .filter((l) => [...l.matchAll(/pid=(\d+)/g)].some((m) => pids.includes(Number(m[1]))))
      .map((l) => l.trim());
  } catch {
    return [];
  }
}

async function waitFor(fn, label, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v !== undefined) return v;
    await pause(50);
  }
  throw new Error(`timed out after ${timeoutMs} ms: ${label}`);
}

function seedFixture(checkout, workspace) {
  // The brief names the Living Project commit as the fixture's source; it is byte-identical on 09b1d669f.
  const fromRef = execFileSync("git", ["-C", checkout, "show", `${FIXTURE_REF}:${FIXTURE_PATH}`]);
  const inCheckout = readFileSync(join(checkout, FIXTURE_PATH));
  const target = join(workspace, "captures", "chadds-fc4-extension.json");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, fromRef);
  return {
    source: `${FIXTURE_REF}:${FIXTURE_PATH}`,
    path: target,
    sha256: sha256(fromRef),
    identicalToCheckoutCopy: sha256(inCheckout) === sha256(fromRef),
    bytes: fromRef.length,
  };
}

async function start(checkoutArg) {
  const p = paths(checkoutRoot(checkoutArg));
  for (const [name, path, make] of [
    ["plugin", p.plugin, "pnpm --dir ts --filter @pe/host build:plugin"],
    ["web", p.web, "pnpm --dir ts --filter @pe/ui build && PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build"],
    ["pea", p.pea, "pnpm --dir ts --filter @pe/pea build (the Linux guardian post-step fails; main.mjs is still emitted)"],
  ])
    if (!existsSync(path)) throw new Error(`${name} build missing at ${path} (${make})`);
  if (existsSync(join(envDir, "env.json"))) throw new Error(`${envDir} already holds an env; stop it first`);

  const home = join(envDir, "home");
  const firm = join(envDir, "firm");
  const baseDir = join(envDir, "t3-base");
  const workspace = join(envDir, "workspace");
  for (const d of [home, firm, baseDir, workspace, join(envDir, "logs")]) mkdirSync(d, { recursive: true });
  const fixture = seedFixture(p.checkout, workspace);
  // The firm tier Pe.Host serves is <PE_TOOLS_SHARED_ROOT>/Settings/ducts.json (ductsFirmSchema).
  const firmFile = join(firm, "Settings", "ducts.json");
  writeJson(firmFile, FIRM_SEED);
  const firmSeed = { path: firmFile, sha256: sha256(readFileSync(firmFile)), content: FIRM_SEED };

  const env = { ...process.env };
  for (const key of [
    "T3CODE_PE_DIR",
    "PE_TOOLS_HOST_SERVICE_NAME",
    "PE_TOOLS_HOST_BASE_URL",
    "PE_TOOLS_FRONTEND_BASE_URL",
    "PE_SERVICE_LEASE_PATH",
    "PE_SERVICE_LEASE_TOKEN",
    "PE_TEST_HOME_ROOT",
    "PE_HOST_CONTEXT",
    "T3_BOOT_SERVICE_UNIT",
    "T3_SERVICE_LAUNCHER_CONTEXT",
  ])
    delete env[key];
  Object.assign(env, {
    PE_LANE: "dev",
    PE_TOOLS_PRODUCT_HOME: home,
    PE_TOOLS_SHARED_ROOT: firm,
    LOCALAPPDATA: join(envDir, "local"),
    APPDATA: join(envDir, "appdata"),
    PE_BROWSER_HOME: join(envDir, "browser-home"),
  });

  const logPath = join(envDir, "logs", "host.log");
  const log = openSync(logPath, "a");
  const t0 = performance.now();
  // Detached, own process group, no IPC: the host outlives this command until `stop`.
  const launcher = spawn(
    process.execPath,
    ["scripts/run-t3-pe.ts", "--base-dir", baseDir, "--no-tray"],
    { cwd: p.hostDir, env, stdio: ["ignore", log, log], detached: true },
  );
  launcher.unref();
  closeSync(log);

  const claim = await waitFor(
    async () => {
      const text = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
      const m = /pe-host service claim acquired pid=(\d+) port=(\d+)/.exec(text);
      if (m) return { hostPid: Number(m[1]), port: Number(m[2]) };
      if (launcher.exitCode !== null) throw new Error(`launcher exited early:\n${text}`);
      return undefined;
    },
    "service claim",
    90_000,
  );
  const origin = `http://127.0.0.1:${claim.port}`;
  await waitFor(
    async () => {
      const r = await fetch(`${origin}/host/status`, { signal: AbortSignal.timeout(2000) }).catch(() => null);
      return r?.ok ? true : undefined;
    },
    "/host/status 200",
    30_000,
  );
  const bootMs = Number((performance.now() - t0).toFixed(1));

  const serviceDir = join(home, ".local-state", "state", "service");
  const serviceFile = readdirSync(serviceDir).find((f) => f.endsWith(".json"));
  if (!serviceFile) throw new Error(`no service receipt in ${serviceDir}`);
  const serviceName = serviceFile.replace(/\.json$/, "");
  const service = readJson(join(serviceDir, serviceFile));

  const record = {
    startedAt: new Date().toISOString(),
    checkout: p.checkout,
    checkoutHead: execFileSync("git", ["-C", p.checkout, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    launcherPid: launcher.pid,
    processGroup: launcher.pid,
    hostPid: claim.hostPid,
    port: claim.port,
    origin,
    serviceName,
    serviceFile: join(serviceDir, serviceFile),
    serviceTokenField: typeof service.token === "string" ? "token" : null,
    home,
    firm,
    baseDir,
    workspace,
    fixture,
    firmSeed,
    bootToHealthyMs: bootMs,
    peaBin: p.pea,
    env: {
      PE_LANE: "dev",
      PE_TOOLS_PRODUCT_HOME: home,
      PE_TOOLS_SHARED_ROOT: firm,
      LOCALAPPDATA: env.LOCALAPPDATA,
      APPDATA: env.APPDATA,
      PE_BROWSER_HOME: env.PE_BROWSER_HOME,
      PE_TOOLS_HOST_BASE_URL: origin,
      PE_TOOLS_HOST_SERVICE_NAME: serviceName,
    },
    lanes: {
      real: [
        "built Pe.Host plugin bundle (pe-plugin.mjs) and its Effect graph",
        "real node:sqlite databases (pe.db, cache.db, owner lock) under the isolated product home",
        "real loopback HTTP + WebSocket on 127.0.0.1",
        "built @pe/web client served by the host",
        "built pea CLI bundle (dist-installed/main.mjs) as a separate OS process",
      ],
      proxy: [
        "T3/p3 server: scripts/portable-plugin-host.ts stands in on Linux (no T3 threads, auth, providers, MCP sessions)",
      ],
      absent: [
        "Revit: no Revit process, no SDK bridge (Linux has no Revit; SDK discovery finds no session); every native Revit operation is unavailable",
        "Windows tray / WebView2",
      ],
    },
  };
  writeJson(join(envDir, "env.json"), record);
  // An agent sources this to point `pea` at this host only.
  const shell = [
    "# Source me: points pea at the isolated raze-lab T5 Pe.Host. Never the installed host.",
    ...Object.entries(record.env).map(([k, v]) => `export ${k}=${JSON.stringify(v)}`),
    `pea() { node ${JSON.stringify(p.pea)} "$@"; }`,
    `export T5_WORKSPACE=${JSON.stringify(workspace)}`,
    "",
  ].join("\n");
  writeFileSync(join(envDir, "env.sh"), shell);
  return record;
}

function pea(record, args, opts = {}) {
  const t0 = performance.now();
  try {
    const stdout = execFileSync(process.execPath, [record.peaBin, ...args], {
      cwd: record.workspace,
      env: { ...process.env, ...record.env },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: opts.timeoutMs ?? 60_000,
    });
    return { args, exitCode: 0, ms: Number((performance.now() - t0).toFixed(1)), stdout };
  } catch (error) {
    return {
      args,
      exitCode: error.status ?? null,
      ms: Number((performance.now() - t0).toFixed(1)),
      stdout: String(error.stdout ?? ""),
      stderr: String(error.stderr ?? "").slice(0, 4000),
    };
  }
}

async function probe() {
  const record = readJson(join(envDir, "env.json"));
  const status = pea(record, ["host", "status", "--json"]);
  const find = pea(record, ["find", "ducts", "--json", "--limit", "20"]);
  const findFans = pea(record, ["find", "fans", "--json", "--limit", "20"]);
  const parse = (r) => {
    try {
      return JSON.parse(r.stdout);
    } catch {
      return null;
    }
  };
  const scratch = join(envDir, "probe-requests");
  mkdirSync(scratch, { recursive: true });
  writeJson(join(scratch, "tiers.json"), { owner: "ducts" });
  writeJson(join(scratch, "fans-pressures.json"), { body: { read: "fans.pressures", args: { target: "chadds-fc4-offline" } } });
  const tiers = pea(record, ["host", "call", "--key", "settings.tiers.read", "--request-file", join(scratch, "tiers.json")]);
  const fans = pea(record, ["host", "call", "--key", "http:reads.value", "--request-file", join(scratch, "fans-pressures.json")]);
  const peaJson = (r) => parse({ stdout: r.stdout.slice(r.stdout.indexOf("{")) });
  const tiersJson = peaJson(tiers);
  const firmTier = tiersJson?.result?.data?.tiers?.find((t) => t.tier === "firm") ?? null;
  const statusJson = parse(status);
  const findRows = parse(find) ?? [];
  const fansRows = parse(findFans) ?? [];
  const html = await fetch(`${record.origin}/`).then(async (r) => ({ status: r.status, isHtml: /<html\b/i.test(await r.text()) }));
  const dbFiles = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (/\.(db|sqlite)(-wal|-shm)?$/.test(e.name)) dbFiles.push(full.replace(record.home, "<home>"));
    }
  };
  walk(record.home);
  const result = {
    probedAt: new Date().toISOString(),
    origin: record.origin,
    webRoot: html,
    sqliteOnDisk: dbFiles.sort(),
    pea: {
      hostStatus: {
        exitCode: status.exitCode,
        ms: status.ms,
        sessions: statusJson?.sessions?.length ?? null,
        keys: statusJson ? Object.keys(statusJson) : null,
        stderr: status.stderr,
      },
      findDucts: { exitCode: find.exitCode, ms: find.ms, rows: findRows.map((r) => `${r.key} | ${r.kind} | ${r.title}`) },
      findFans: { exitCode: findFans.exitCode, ms: findFans.ms, rows: fansRows.map((r) => `${r.key} | ${r.kind} | ${r.title}`) },
      firmTier: {
        exitCode: tiers.exitCode,
        ms: tiers.ms,
        tier: firmTier,
        matchesSeed: firmTier?.sha256 === record.firmSeed.sha256,
      },
      // Expected to refuse: on Linux there is no Revit document, so the Fans calc cannot be read through the host.
      fansPressuresWithoutRevit: { exitCode: fans.exitCode, ms: fans.ms, output: (fans.stdout + (fans.stderr ?? "")).slice(0, 1500) },
    },
    ok:
      status.exitCode === 0 &&
      statusJson !== null &&
      find.exitCode === 0 &&
      html.status === 200 &&
      firmTier?.sha256 === record.firmSeed.sha256,
  };
  writeJson(join(envDir, "probe.json"), result);
  return result;
}

async function stop() {
  const record = readJson(join(envDir, "env.json"));
  const t0 = performance.now();
  let method = "none";
  const service = existsSync(record.serviceFile) ? readJson(record.serviceFile) : null;
  if (service?.token) {
    const r = await fetch(`${record.origin}/admin/shutdown`, {
      method: "POST",
      headers: { "x-pe-service-token": service.token },
      signal: AbortSignal.timeout(5000),
    }).catch((e) => ({ ok: false, status: String(e) }));
    method = `POST /admin/shutdown -> ${r.status}`;
  }
  // Graceful first; SIGTERM the group only if the owner ignores shutdown (recorded, never silent).
  let escalated = null;
  const alive = () => processesOwnedBy(record.home);
  const deadline = Date.now() + 20_000;
  while (alive().length && Date.now() < deadline) await pause(100);
  if (alive().length) {
    escalated = { signal: "SIGTERM", pids: alive() };
    try {
      process.kill(-record.processGroup, "SIGTERM");
    } catch {}
    const d2 = Date.now() + 10_000;
    while (alive().length && Date.now() < d2) await pause(100);
  }
  const lingering = alive();
  const portOpen = await fetch(`${record.origin}/host/status`, { signal: AbortSignal.timeout(1000) })
    .then(() => true)
    .catch(() => false);
  const result = {
    stoppedAt: new Date().toISOString(),
    method,
    escalated,
    stopMs: Number((performance.now() - t0).toFixed(1)),
    lingeringProcesses: lingering,
    listeningSockets: listeningPorts([record.hostPid, record.launcherPid]),
    portStillAnswers: portOpen,
    clean: lingering.length === 0 && !portOpen && escalated === null,
  };
  writeJson(join(envDir, "stop.json"), result);
  copyFileSync(join(envDir, "env.json"), join(envDir, "env.stopped.json"));
  writeFileSync(join(envDir, "env.json.stopped-marker"), result.stoppedAt + "\n");
  // env.json is removed so a second start in the same dir is allowed and nobody sources a dead env.
  execFileSync("rm", ["-f", join(envDir, "env.json"), join(envDir, "env.sh")]);
  return result;
}

if (verb === "start") console.log(JSON.stringify(await start(values.checkout), null, 2));
else if (verb === "probe") console.log(JSON.stringify(await probe(), null, 2));
else if (verb === "stop") {
  const r = await stop();
  console.log(JSON.stringify(r, null, 2));
  process.exitCode = r.clean ? 0 : 1;
} else if (verb === "selftest") {
  const before = processesOwnedBy(join(envDir, "home"));
  const started = await start(values.checkout);
  let probed;
  try {
    probed = await probe();
  } finally {
    var stopped = await stop();
  }
  const receipt = {
    kind: "t5-env-p3-selftest",
    lingeringBefore: before,
    start: started,
    probe: probed,
    stop: stopped,
    pass: before.length === 0 && probed.ok && stopped.clean,
  };
  if (values.out) writeJson(resolve(values.out), receipt);
  console.log(JSON.stringify({ pass: receipt.pass, probeOk: probed.ok, stopClean: stopped.clean, bootToHealthyMs: started.bootToHealthyMs }, null, 2));
  process.exitCode = receipt.pass ? 0 : 1;
} else {
  console.error(`unknown verb ${verb}`);
  process.exit(2);
}
