import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gestures, openBrowser } from "@pe/browser";

const WORKTREE_ROOT = resolve(import.meta.dirname, "../../..");
const HOST_DIR = join(WORKTREE_ROOT, "ts", "apps", "host");
const PEA_BIN = join(WORKTREE_ROOT, "ts", "apps", "pea", "dist-installed", "main.mjs");
const T3CODE_PE_DIR = process.env.T3CODE_PE_DIR || "/home/pe/src/t3code-pe-w3";
const OUT_DIR =
  process.env.T2_OUT_DIR ||
  "/home/pe/.t3/worktrees/Pe.Tools/t3-1b528381-6d718786eaccefe3/.artifacts/runs/raze-lab-20261219/t2-runtime";

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

function percentile(values: number[], p: number): number {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx]!.toFixed(2));
}

function summarize(values: number[]) {
  return {
    count: values.length,
    minMs: Number(Math.min(...values).toFixed(2)),
    p50Ms: percentile(values, 50),
    p95Ms: percentile(values, 95),
    maxMs: Number(Math.max(...values).toFixed(2)),
    meanMs: Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(2)),
  };
}

function readProcStatus(pid: number) {
  let status: string;
  try {
    status = readFileSync(`/proc/${pid}/status`, "utf8");
  } catch {
    return null;
  }
  const kb = (key: string) => {
    const m = new RegExp(`^${key}:\\s+(\\d+)\\s+kB`, "m").exec(status);
    return m ? Number(m[1]) : null;
  };
  const num = (key: string) => {
    const m = new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(status);
    return m ? Number(m[1]) : null;
  };
  let pssKb: number | null = null;
  try {
    const smaps = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
    const m = /^Pss:\s+(\d+)\s+kB/m.exec(smaps);
    if (m) pssKb = Number(m[1]);
  } catch {
    // smaps_rollup may be restricted
  }
  const rssKb = kb("VmRSS");
  const hwmKb = kb("VmHWM");
  return {
    pid,
    vmRssMb: rssKb !== null ? Number((rssKb / 1024).toFixed(2)) : null,
    vmHwmMb: hwmKb !== null ? Number((hwmKb / 1024).toFixed(2)) : null,
    pssMb: pssKb !== null ? Number((pssKb / 1024).toFixed(2)) : null,
    rssAnonMb: kb("RssAnon") !== null ? Number((kb("RssAnon")! / 1024).toFixed(2)) : null,
    rssFileMb: kb("RssFile") !== null ? Number((kb("RssFile")! / 1024).toFixed(2)) : null,
    threads: num("Threads"),
  };
}

function getChildPids(pid: number): number[] {
  const out: number[] = [];
  const visit = (p: number) => {
    try {
      const tasks = readdirSync(`/proc/${p}/task`);
      for (const tid of tasks) {
        const children = readFileSync(`/proc/${p}/task/${tid}/children`, "utf8")
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .map(Number);
        for (const c of children) {
          if (!out.includes(c)) {
            out.push(c);
            visit(c);
          }
        }
      }
    } catch {
      // process may have exited
    }
  };
  visit(pid);
  return out;
}

function inspectFds(pid: number) {
  const fdDir = `/proc/${pid}/fd`;
  const names = readdirSync(fdDir);
  const sqliteFiles: string[] = [];
  const otherFiles: string[] = [];
  const sockets: string[] = [];
  const pipes: string[] = [];
  const anonInodes: string[] = [];
  for (const fd of names) {
    try {
      const target = readlinkSync(join(fdDir, fd));
      if (target.startsWith("socket:")) sockets.push(target);
      else if (target.startsWith("pipe:")) pipes.push(target);
      else if (target.startsWith("anon_inode:")) anonInodes.push(target);
      else if (/\.(db|sqlite|sqlite3)(-wal|-shm|-journal)?$/i.test(target))
        sqliteFiles.push(target);
      else otherFiles.push(target);
    } catch {
      // transient fd
    }
  }
  return {
    totalFds: names.length,
    counts: {
      sqliteFiles: sqliteFiles.length,
      otherFiles: otherFiles.length,
      sockets: sockets.length,
      pipes: pipes.length,
      anonInodes: anonInodes.length,
    },
    sqliteFiles: [...new Set(sqliteFiles)].sort(),
    otherFiles: [...new Set(otherFiles)].sort(),
  };
}

function inspectSocketsForPids(pids: number[]) {
  const pidSet = new Set(pids);
  const parseSs = (args: string[]) => {
    try {
      const raw = execFileSync("ss", args, { encoding: "utf8" });
      return raw
        .split("\n")
        .slice(1)
        .filter((line) => {
          const matches = [...line.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1]));
          return matches.some((p) => pidSet.has(p));
        })
        .map((l) => l.trim());
    } catch {
      return [];
    }
  };
  return {
    tcpListening: parseSs(["-ltnp"]),
    tcpEstablished: parseSs(["-tnp"]),
    unixSockets: parseSs(["-xnp"]),
  };
}

function findFiles(rootDir: string, predicate: (p: string) => boolean): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (predicate(full)) found.push(full);
    }
  };
  walk(rootDir);
  return found.sort();
}

async function waitFor<T>(
  fn: () => Promise<T | undefined>,
  label: string,
  timeoutMs: number,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== undefined) return val;
    await pause(25);
  }
  throw new Error(`Timed out after ${timeoutMs}ms: ${label}`);
}

async function stopProcessCleanly(
  launcher: ChildProcess,
  hostPid: number,
  port: number,
  serviceToken?: string,
) {
  const t0 = performance.now();
  let shutdownMethod = "ipc-disconnect";
  if (serviceToken) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/admin/shutdown`, {
        method: "POST",
        headers: { "x-pe-service-token": serviceToken },
        signal: AbortSignal.timeout(5_000),
      });
      await res.text();
      if (res.ok) shutdownMethod = "POST /admin/shutdown";
    } catch {
      // fall back to disconnect
    }
  }
  if (shutdownMethod === "ipc-disconnect" && launcher.connected) {
    launcher.disconnect();
  }
  const exited = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolveExit) => {
      if (launcher.exitCode !== null || launcher.signalCode !== null) {
        resolveExit({ code: launcher.exitCode, signal: launcher.signalCode });
        return;
      }
      const timer = setTimeout(() => {
        launcher.kill("SIGKILL");
        try {
          process.kill(hostPid, "SIGKILL");
        } catch {}
      }, 15_000);
      launcher.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolveExit({ code, signal });
      });
    },
  );
  const shutdownMs = Number((performance.now() - t0).toFixed(2));
  let hostStillAlive = false;
  try {
    process.kill(hostPid, 0);
    hostStillAlive = true;
  } catch {
    hostStillAlive = false;
  }
  return {
    shutdownMethod,
    shutdownMs,
    exitCode: exited.code,
    signal: exited.signal,
    hostStillAlive,
  };
}

interface StartedP3 {
  root: string;
  home: string;
  baseDir: string;
  env: NodeJS.ProcessEnv;
  launcher: ChildProcess;
  hostPid: number;
  port: number;
  serviceFilePath: string;
  serviceToken: string;
  serviceName: string;
  contextToken?: string;
  startup: {
    claimAcquiredMs: number;
    healthOkMs: number;
    htmlOkMs: number;
  };
  getLog: () => string;
}

async function startBuiltP3(): Promise<StartedP3> {
  const root = await mkdtemp(join(tmpdir(), "pe-t2-p3-"));
  const home = join(root, "home");
  const firm = join(root, "firm");
  const baseDir = join(root, "t3-base");
  await mkdir(home, { recursive: true });
  await mkdir(firm, { recursive: true });
  await mkdir(baseDir, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PE_LANE: "dev",
    PE_TOOLS_PRODUCT_HOME: home,
    PE_TOOLS_SHARED_ROOT: firm,
    LOCALAPPDATA: join(root, "local"),
    APPDATA: join(root, "appdata"),
    PE_BROWSER_HOME: join(root, "browser-home"),
  };
  for (const key of [
    "T3CODE_PE_DIR",
    "PE_TOOLS_HOST_SERVICE_NAME",
    "PE_TOOLS_HOST_BASE_URL",
    "PE_TOOLS_FRONTEND_BASE_URL",
    "PE_SERVICE_LEASE_PATH",
    "PE_TEST_HOME_ROOT",
    "T3_BOOT_SERVICE_UNIT",
    "T3_SERVICE_LAUNCHER_CONTEXT",
  ]) {
    delete env[key];
  }

  const t0 = performance.now();
  const launcher = spawn(
    process.execPath,
    ["scripts/run-t3-pe.ts", "--base-dir", baseDir, "--no-tray"],
    {
      cwd: HOST_DIR,
      env,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    },
  );
  let log = "";
  let claimAcquiredMs = NaN;
  const onData = (chunk: Buffer) => {
    log += chunk.toString();
    if (
      Number.isNaN(claimAcquiredMs) &&
      /pe-host service claim acquired pid=\d+ port=\d+/.test(log)
    ) {
      claimAcquiredMs = Number((performance.now() - t0).toFixed(2));
    }
  };
  launcher.stdout?.on("data", onData);
  launcher.stderr?.on("data", onData);

  const claimed = await waitFor(
    async () => {
      if (launcher.exitCode !== null) throw new Error(`p3 launcher exited early:\n${log}`);
      const m = /pe-host service claim acquired pid=(\d+) port=(\d+)/.exec(log);
      if (m) return { hostPid: Number(m[1]), port: Number(m[2]) };
      return undefined;
    },
    "p3 service claim acquired",
    60_000,
  );

  // Health check
  await waitFor(
    async () => {
      const res = await fetch(`http://127.0.0.1:${claimed.port}/host/status`, {
        signal: AbortSignal.timeout(2_000),
      }).catch(() => null);
      return res && res.ok ? true : undefined;
    },
    "/host/status 200",
    15_000,
  );
  const healthOkMs = Number((performance.now() - t0).toFixed(2));

  // HTML check
  const htmlRes = await fetch(`http://127.0.0.1:${claimed.port}/`, {
    signal: AbortSignal.timeout(5_000),
  });
  assert.ok(htmlRes.ok, `GET / returned ${htmlRes.status}`);
  const html = await htmlRes.text();
  assert.match(html, /<html\b/i);
  const htmlOkMs = Number((performance.now() - t0).toFixed(2));

  // Locate service receipt + terminal context token
  const serviceDir = join(home, ".local-state", "state", "service");
  const serviceFiles = existsSync(serviceDir)
    ? readdirSync(serviceDir).filter((f) => f.endsWith(".json"))
    : [];
  assert.ok(serviceFiles.length > 0, `No service file found in ${serviceDir}`);
  const serviceFilePath = join(serviceDir, serviceFiles[0]!);
  const serviceDoc = JSON.parse(readFileSync(serviceFilePath, "utf8")) as {
    token: string;
    name?: string;
    port: number;
    pid: number;
  };
  const serviceName = serviceFiles[0]!.replace(/\.json$/, "");
  const contextPath = join(serviceDir, `${serviceName}.context`);
  const contextToken = existsSync(contextPath)
    ? readFileSync(contextPath, "utf8").trim()
    : undefined;

  return {
    root,
    home,
    baseDir,
    env,
    launcher,
    hostPid: claimed.hostPid,
    port: claimed.port,
    serviceFilePath,
    serviceToken: serviceDoc.token,
    serviceName,
    contextToken,
    startup: { claimAcquiredMs, healthOkMs, htmlOkMs },
    getLog: () => log,
  };
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  console.log("=== Part 1: Measuring Real Built p3 Baseline on Linux ===");

  // Run 1: Full instrumentation
  const p3 = await startBuiltP3();
  const report: Record<string, unknown> = {
    measuredAt: new Date().toISOString(),
    t3Dir: T3CODE_PE_DIR,
    hostPluginBytes: statSync(join(HOST_DIR, "dist", "pe-plugin.mjs")).size,
    peaCliBundleBytes: statSync(PEA_BIN).size,
    serviceName: p3.serviceName,
    port: p3.port,
  };

  try {
    // Let idle settle
    await pause(1500);
    const childPids = getChildPids(p3.hostPid);
    const allPids = [p3.hostPid, ...childPids];
    const idleProc = readProcStatus(p3.hostPid);
    const childProcs = childPids.map(readProcStatus).filter((x) => x !== null);
    const fdsIdle = inspectFds(p3.hostPid);
    const socketsIdle = inspectSocketsForPids(allPids);

    console.log("Idle p3 process:", idleProc, "children:", childProcs);
    console.log("Idle FDs:", fdsIdle.counts, "SQLite files:", fdsIdle.sqliteFiles);
    console.log("Sockets:", socketsIdle);

    // Inspect SQLite / WAL files & lock behavior
    const dbFilesOnDisk = [
      ...findFiles(p3.home, (p) => /\.(db|sqlite|sqlite3)(-wal|-shm|-journal)?$|\.epoch$/i.test(p)),
      ...findFiles(p3.baseDir, (p) => /\.(db|sqlite|sqlite3)(-wal|-shm|-journal)?$/i.test(p)),
    ];
    const peDbPath = dbFilesOnDisk.find((p) => p.endsWith("/pe.db"));
    assert.ok(peDbPath, `pe.db not found under ${p3.home}`);

    const walProbe: Record<string, unknown> = {
      dbFilesOnDisk: dbFilesOnDisk.map((p) => p.replace(p3.root, "<isolated-root>")),
    };

    // 1. External reader while p3 is live
    const extReadT0 = performance.now();
    const extDb = new DatabaseSync(peDbPath);
    try {
      const journalMode = (extDb.prepare("PRAGMA journal_mode").get() as { journal_mode: string })
        .journal_mode;
      const syncMode = (extDb.prepare("PRAGMA synchronous").get() as { synchronous: number })
        .synchronous;
      const kvCount = (extDb.prepare("SELECT count(*) AS c FROM kv").get() as { c: number }).c;
      const factMax = (
        extDb.prepare("SELECT max(seq) AS m FROM host_fact").get() as { m: number | null }
      ).m;
      const tables = (
        extDb
          .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      walProbe.externalRead = {
        ok: true,
        latencyMs: Number((performance.now() - extReadT0).toFixed(2)),
        journalMode,
        synchronous: syncMode,
        kvCount,
        factMax,
        tableCount: tables.length,
        tables,
      };

      // 2. External write while p3 is live
      extDb.exec("PRAGMA busy_timeout = 1000;");
      const extWriteT0 = performance.now();
      extDb.exec("BEGIN IMMEDIATE");
      extDb
        .prepare("INSERT OR REPLACE INTO kv (ns, key, value) VALUES (?, ?, ?)")
        .run("t2_probe", "direct_write", JSON.stringify({ from: "external-cli", ts: Date.now() }));
      extDb.exec("COMMIT");
      const extWriteMs = Number((performance.now() - extWriteT0).toFixed(2));

      // 3. Test write-lock contention: external holds BEGIN IMMEDIATE while a second writer with short timeout tries to write
      extDb.exec("BEGIN IMMEDIATE");
      extDb
        .prepare("INSERT OR REPLACE INTO kv (ns, key, value) VALUES (?, ?, ?)")
        .run("t2_probe", "lock_hold", JSON.stringify({ held: true }));
      const contenderDb = new DatabaseSync(peDbPath);
      contenderDb.exec("PRAGMA busy_timeout = 50;");
      let busyErrorCode: string | null = null;
      let busyErrorMsg: string | null = null;
      const contendT0 = performance.now();
      try {
        contenderDb.exec("BEGIN IMMEDIATE");
        contenderDb.exec("COMMIT");
      } catch (err: unknown) {
        const e = err as { errstr?: string; code?: string; message?: string };
        busyErrorCode = e.errstr ?? e.code ?? "SQLITE_ERROR";
        busyErrorMsg = e.message ?? String(err);
      } finally {
        contenderDb.close();
      }
      const contendMs = Number((performance.now() - contendT0).toFixed(2));
      // Also test if p3 HTTP write blocks while external holds BEGIN IMMEDIATE (release lock after 250ms)
      const placesInitRes = await fetch(`http://127.0.0.1:${p3.port}/pe/places`, {
        headers: { "x-pe-runtime-service": p3.serviceName },
      });
      const placesInit = (await placesInitRes.json()) as { hostStart: string; ticket: number };
      const releaseTimer = setTimeout(() => {
        try {
          extDb.exec("COMMIT");
        } catch {}
      }, 250);
      const httpDuringLockT0 = performance.now();
      const placeRes = await fetch(`http://127.0.0.1:${p3.port}/pe/places`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-pe-runtime-service": p3.serviceName,
          ...(p3.contextToken ? { "x-pe-context": p3.contextToken } : {}),
        },
        body: JSON.stringify({
          hostStart: placesInit.hostStart,
          ticket: placesInit.ticket,
          place: {
            id: "00000000-0000-4000-8000-000000000001",
            route: "settings",
            document: null,
            work: null,
            fields: { probe: "wal-lock" },
          },
        }),
      });
      await placeRes.text();
      clearTimeout(releaseTimer);
      const httpDuringLockMs = Number((performance.now() - httpDuringLockT0).toFixed(2));

      walProbe.externalWrite = {
        ok: true,
        latencyMs: extWriteMs,
      };
      walProbe.lockContention = {
        externalShortTimeoutBusyMs: contendMs,
        busyErrorCode,
        busyErrorMsg,
        p3WriteWhileExternalHeld250ms: {
          status: placeRes.status,
          latencyMs: httpDuringLockMs,
          note: "p3 busy_timeout=5000 absorbs brief write locks, but direct writes bypass HostFacts/RouteWorkspace in-memory caches",
        },
      };
    } finally {
      extDb.close();
    }

    // Real Headless Chromium boot-to-interactive benchmark
    const origin = `http://127.0.0.1:${p3.port}`;
    const browser = await openBrowser({ mode: "headless", home: join(p3.root, "chromium") });
    let browserMetrics: Record<string, unknown> = {};
    let procWithBrowser: ReturnType<typeof readProcStatus> | null = null;
    try {
      const page = await browser.page();
      try {
        const exceptions: unknown[] = [];
        let requestCount = 0;
        let totalEncodedBytes = 0;
        let feedConnected = false;
        let feedStatus: number | null = null;
        page.subscribe(({ method, params }) => {
          if (method === "Runtime.exceptionThrown") exceptions.push(params);
          if (method === "Network.requestWillBeSent") requestCount++;
          if (method === "Network.loadingFinished") {
            const bytes = (params as { encodedDataLength?: number })?.encodedDataLength ?? 0;
            totalEncodedBytes += bytes;
          }
          if (method === "Network.responseReceived") {
            const resp = (params as { response?: { url?: string; status?: number } })?.response;
            if (resp?.url && new URL(resp.url).pathname === "/feed") {
              feedStatus = resp.status ?? null;
              if (resp.status === 200) feedConnected = true;
            }
          }
        });
        await page.send("Runtime.enable");
        await page.send("Network.enable");
        await page.send("Emulation.setDeviceMetricsOverride", {
          width: 1280,
          height: 800,
          deviceScaleFactor: 1,
          mobile: false,
        });

        // 1) Root shell boot-to-interactive
        const navRootT0 = performance.now();
        const navRoot = await page.send("Page.navigate", { url: origin });
        assert.equal(navRoot.errorText, undefined);
        let rootDomCompleteMs = NaN;
        const input = gestures(page);
        await waitFor(
          async () => {
            const state = await page.evaluate(() => ({
              ready: document.readyState,
              manual: !!document.querySelector("#pe-manual:popover-open"),
              hasButton: !!document.querySelector(
                'button[aria-label*="How this tool works"], button',
              ),
            }));
            if (state.ready === "complete" && Number.isNaN(rootDomCompleteMs)) {
              rootDomCompleteMs = Number((performance.now() - navRootT0).toFixed(2));
            }
            if (state.ready !== "complete") return undefined;
            if (state.manual) return true;
            await input
              .click({ role: "button", name: "How this tool works (Alt+/)" })
              .catch(() => {});
            return undefined;
          },
          "p3 root shell interactive",
          30_000,
        );
        const rootInteractiveMs = Number((performance.now() - navRootT0).toFixed(2));

        // 2) /settings route boot-to-interactive + SSE /feed
        const navSettingsT0 = performance.now();
        const navSettings = await page.send("Page.navigate", { url: `${origin}/settings` });
        assert.equal(navSettings.errorText, undefined);
        await waitFor(
          async () => {
            const st = await page.evaluate(() => ({
              ready: document.readyState,
              pathname: location.pathname,
              hasSelect: !!document.querySelector('select[aria-label="Setting owner"]'),
            }));
            return st.ready === "complete" && st.pathname === "/settings" && st.hasSelect
              ? true
              : undefined;
          },
          "p3 /settings interactive",
          30_000,
        );
        const settingsInteractiveMs = Number((performance.now() - navSettingsT0).toFixed(2));
        await pause(400);

        // Capture screenshot of p3 /settings
        const shot = (await page.send("Page.captureScreenshot", { format: "png" })) as {
          data: string;
        };
        const shotPath = join(OUT_DIR, "p3-baseline-settings.png");
        await writeFile(shotPath, Buffer.from(shot.data, "base64"));

        procWithBrowser = readProcStatus(p3.hostPid);
        browserMetrics = {
          rootDomCompleteMs,
          rootInteractiveMs,
          settingsInteractiveMs,
          feedConnected,
          feedStatus,
          totalRequests: requestCount,
          totalTransferKb: Number((totalEncodedBytes / 1024).toFixed(1)),
          exceptionsCount: exceptions.length,
          screenshotPath: shotPath,
        };
      } finally {
        await page.release();
      }
    } finally {
      await browser.close();
    }

    await pause(500);
    const procAfterBrowser = readProcStatus(p3.hostPid);

    // Warm HTTP round-trip latency
    const statusLatencies: number[] = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      const res = await fetch(`${origin}/host/status`);
      assert.equal(res.status, 200);
      await res.json();
      statusLatencies.push(performance.now() - t0);
    }

    const readLatencies: number[] = [];
    let readSampleStatus = 0;
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      const res = await fetch(`${origin}/pe/reads/value`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-pe-runtime-service": p3.serviceName,
          ...(p3.contextToken ? { "x-pe-context": p3.contextToken } : {}),
        },
        body: JSON.stringify({ read: "host.resource", args: { kind: "inventory" } }),
      });
      readSampleStatus = res.status;
      await res.text();
      readLatencies.push(performance.now() - t0);
    }

    // Cold built `pea` CLI subprocess round-trip (5 runs)
    const peaCliLatencies: number[] = [];
    let peaCliSampleOk = false;
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const out = execFileSync(process.execPath, [PEA_BIN, "host", "status", "--json"], {
        cwd: WORKTREE_ROOT,
        env: {
          ...p3.env,
          PE_TOOLS_HOST_BASE_URL: origin,
          PE_TOOLS_HOST_SERVICE_NAME: p3.serviceName,
        },
        encoding: "utf8",
      });
      peaCliLatencies.push(performance.now() - t0);
      if (i === 0) {
        const parsed = JSON.parse(out) as { ok?: boolean; status?: unknown };
        peaCliSampleOk = Boolean(parsed);
      }
    }

    // Clean shutdown of Run 1
    const shutdownRun1 = await stopProcessCleanly(
      p3.launcher,
      p3.hostPid,
      p3.port,
      p3.serviceToken,
    );
    const serviceFileRemovedAfterShutdown = !existsSync(p3.serviceFilePath);

    // Runs 2 & 3 for cold-start distribution
    const coldRuns = [p3.startup];
    for (let r = 2; r <= 3; r++) {
      const run = await startBuiltP3();
      try {
        coldRuns.push(run.startup);
      } finally {
        await stopProcessCleanly(run.launcher, run.hostPid, run.port, run.serviceToken);
        await rm(run.root, { recursive: true, force: true }).catch(() => {});
      }
    }

    report.startup = {
      runs: coldRuns,
      claimAcquired: summarize(coldRuns.map((r) => r.claimAcquiredMs)),
      healthOk: summarize(coldRuns.map((r) => r.healthOkMs)),
      htmlOk: summarize(coldRuns.map((r) => r.htmlOkMs)),
    };
    report.memory = {
      idle: idleProc,
      childProcessesIdle: childProcs,
      withBrowserOpen: procWithBrowser,
      afterBrowserClose: procAfterBrowser,
    };
    report.fdsIdle = fdsIdle;
    report.socketsIdle = socketsIdle;
    report.sqliteWalProbe = walProbe;
    report.browser = browserMetrics;
    report.rpcLatency = {
      warmGetHostStatus: summarize(statusLatencies),
      warmPostReadsValue: {
        sampleStatus: readSampleStatus,
        ...summarize(readLatencies),
      },
      coldPeaCliSubprocessStatus: {
        sampleOk: peaCliSampleOk,
        ...summarize(peaCliLatencies),
      },
    };
    report.shutdown = {
      ...shutdownRun1,
      serviceFileRemovedAfterShutdown,
    };

    // Also measure standalone built p3 server shell (t3code-pe-w3/apps/server/dist/bin.mjs)
    // to quantify the additive T3 server layer (RSS, FDs, SQLite statev2, startup) on Linux.
    report.t3ServerShellStandalone = await measureStandaloneT3ServerShell();

    const outPath = join(OUT_DIR, "p3-baseline.json");
    await writeFile(outPath, JSON.stringify(report, null, 2) + "\n");
    console.log("Wrote baseline metrics to", outPath);
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await stopProcessCleanly(p3.launcher, p3.hostPid, p3.port, p3.serviceToken).catch(() => {});
    await rm(p3.root, { recursive: true, force: true }).catch(() => {});
  }
}

async function measureStandaloneT3ServerShell() {
  const binPath = join(T3CODE_PE_DIR, "apps", "server", "dist", "bin.mjs");
  if (!existsSync(binPath)) {
    return { available: false, reason: `${binPath} not found` };
  }
  const { randomBytes } = await import("node:crypto");
  const { createServer } = await import("node:net");
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const addr = probe.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  await new Promise<void>((r) => probe.close(() => r()));

  const baseDir = await mkdtemp(join(tmpdir(), "pe-t2-t3shell-"));
  const env: NodeJS.ProcessEnv = { ...process.env, T3CODE_HOME: baseDir };
  for (const k of ["T3_BOOT_SERVICE_UNIT", "T3_SERVICE_LAUNCHER_CONTEXT", "T3CODE_PLUGIN_ENTRY"]) {
    delete env[k];
  }
  const t0 = performance.now();
  const child = spawn(
    process.execPath,
    [binPath, "serve", "--port", String(port), "--base-dir", baseDir, "--bootstrap-fd", "0"],
    { cwd: join(T3CODE_PE_DIR, "apps", "server"), env, stdio: ["pipe", "pipe", "pipe"] },
  );
  let log = "";
  child.stdout?.on("data", (d: Buffer) => {
    log += d.toString();
  });
  child.stderr?.on("data", (d: Buffer) => {
    log += d.toString();
  });
  child.stdin!.end(
    JSON.stringify({
      mode: "desktop",
      noBrowser: true,
      port,
      host: "127.0.0.1",
      t3Home: baseDir,
      desktopBootstrapToken: "derived-from-secret",
      desktopBootstrapSecret: randomBytes(32).toString("base64url"),
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
    }) + "\n",
  );
  try {
    await waitFor(
      async () => {
        if (child.exitCode !== null) throw new Error(`t3 shell exited early:\n${log}`);
        const res = await fetch(`http://127.0.0.1:${port}/`, {
          signal: AbortSignal.timeout(1000),
        }).catch(() => null);
        return res ? res.status : undefined;
      },
      "t3 server shell listening",
      30_000,
    );
    const startupMs = Number((performance.now() - t0).toFixed(2));
    await pause(1000);
    const proc = readProcStatus(child.pid!);
    const childPids = getChildPids(child.pid!);
    const fds = inspectFds(child.pid!);
    const sockets = inspectSocketsForPids([child.pid!, ...childPids]);
    const dbFiles = findFiles(baseDir, (p) =>
      /\.(db|sqlite|sqlite3)(-wal|-shm|-journal)?$/i.test(p),
    );
    const stopT0 = performance.now();
    child.kill("SIGTERM");
    const exitInfo = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (r) => {
        const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
        child.once("exit", (code, signal) => {
          clearTimeout(timer);
          r({ code, signal });
        });
      },
    );
    const shutdownMs = Number((performance.now() - stopT0).toFixed(2));
    return {
      available: true,
      t3CommitNote:
        "t3code-pe-w3 @ 6ec51ba288 (Dec 12; lacks registerAgent/hasLiveRun added in pinned 5b2977eb99)",
      startupMs,
      idleMemory: proc,
      childProcessesIdle: childPids.map(readProcStatus).filter((x) => x !== null),
      fdsIdle: fds,
      socketsIdle: sockets,
      dbFilesOnDisk: dbFiles.map((p) => p.replace(baseDir, "<t3-base>")),
      shutdown: { shutdownMs, ...exitInfo },
    };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await rm(baseDir, { recursive: true, force: true }).catch(() => {});
  }
}

await main();
