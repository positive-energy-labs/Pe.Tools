import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { openBrowser } from "@pe/browser";
import { readWorkspaceDoc, writeWorkspaceDoc } from "./challenger-a-runtime.ts";

const execFileAsync = promisify(execFile);
const RUNTIME_SCRIPT = resolve(import.meta.dirname, "challenger-a-runtime.ts");
const OUT_DIR =
  process.env.T2_OUT_DIR ||
  "/home/pe/.t3/worktrees/Pe.Tools/t3-1b528381-6d718786eaccefe3/.artifacts/runs/raze-lab-20261219/t2-runtime";

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return Number(
    sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!.toFixed(2),
  );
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
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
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
    const m = /^Pss:\s+(\d+)\s+kB/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"));
    if (m) pssKb = Number(m[1]);
  } catch {}
  return {
    pid,
    vmRssMb: kb("VmRSS") !== null ? Number((kb("VmRSS")! / 1024).toFixed(2)) : null,
    vmHwmMb: kb("VmHWM") !== null ? Number((kb("VmHWM")! / 1024).toFixed(2)) : null,
    pssMb: pssKb !== null ? Number((pssKb / 1024).toFixed(2)) : null,
    rssAnonMb: kb("RssAnon") !== null ? Number((kb("RssAnon")! / 1024).toFixed(2)) : null,
    rssFileMb: kb("RssFile") !== null ? Number((kb("RssFile")! / 1024).toFixed(2)) : null,
    threads: num("Threads"),
  };
}

function inspectFds(pid: number) {
  const names = readdirSync(`/proc/${pid}/fd`);
  const counts = { sqliteFiles: 0, otherFiles: 0, sockets: 0, pipes: 0, anonInodes: 0 };
  for (const fd of names) {
    try {
      const target = readlinkSync(`/proc/${pid}/fd/${fd}`);
      if (target.startsWith("socket:")) counts.sockets++;
      else if (target.startsWith("pipe:")) counts.pipes++;
      else if (target.startsWith("anon_inode:")) counts.anonInodes++;
      else if (/\.(db|sqlite|sqlite3)(-wal|-shm)?$/i.test(target)) counts.sqliteFiles++;
      else counts.otherFiles++;
    } catch {}
  }
  return { totalFds: names.length, counts };
}

function inspectSockets(pid: number) {
  const parse = (args: string[]) => {
    try {
      return execFileSync("ss", args, { encoding: "utf8" })
        .split("\n")
        .slice(1)
        .filter((l) => l.includes(`pid=${pid},`) || l.includes(`pid=${pid})`))
        .map((l) => l.trim());
    } catch {
      return [];
    }
  };
  return { tcpListening: parse(["-ltnp"]), tcpEstablished: parse(["-tnp"]) };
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
    await pause(10);
  }
  throw new Error(`Timed out (${timeoutMs}ms): ${label}`);
}

/** Real loopback HTTP server speaking the Pe.Revit.Sdk bridge wire contract (X-Pe-Bridge-Token, /status, /op/run). */
async function startRevitBridgeEndpoint(sessionsDir: string) {
  const token = randomBytes(24).toString("hex");
  let opInFlight = false;
  let totalOps = 0;
  let concurrentRejections = 0;

  const srv = createServer(async (req, res) => {
    if (req.headers["x-pe-bridge-token"] !== token) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    if (req.url === "/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          pid: process.pid,
          revitVersion: 2026,
          activeDoc: "Snowdon_MEP_2026.rvt",
          opInFlight,
          totalOps,
        }),
      );
      return;
    }
    if (req.url === "/op/run" && req.method === "POST") {
      // Revit's single-threaded Idling API cannot interleave two unqueued ops;
      // without a Host queue, a second uncoordinated caller collides and gets 409 busy.
      if (opInFlight) {
        concurrentRejections++;
        res.writeHead(409, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            error: "revit.busy",
            detail: "Another op is already executing on Revit API thread",
          }),
        );
        return;
      }
      opInFlight = true;
      totalOps++;
      await pause(80); // Simulate 80ms Revit API transaction
      opInFlight = false;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, opSeq: totalOps }));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  await mkdir(sessionsDir, { recursive: true });
  const endpointFile = join(sessionsDir, `${process.pid}.json`);
  writeFileSync(
    endpointFile,
    JSON.stringify({
      pid: process.pid,
      processStartUtc: new Date().toISOString(),
      revitVersion: 2026,
      port,
      instanceId: "sim-revit-2026-inst-1",
      token,
    }),
  );

  return {
    port,
    token,
    endpointFile,
    getStats: () => ({ totalOps, concurrentRejections }),
    close: async () => {
      srv.closeAllConnections();
      await new Promise<void>((r) => srv.close(() => r()));
    },
  };
}

async function spawnEphemeralServer(
  workspaceDir: string,
  sessionsDir: string,
  themeCssPath: string,
  idleExitMs = 300,
) {
  const t0 = performance.now();
  const child = spawn(
    process.execPath,
    [
      RUNTIME_SCRIPT,
      "serve",
      "--workspace",
      workspaceDir,
      "--sessions",
      sessionsDir,
      "--theme",
      themeCssPath,
      "--idle-exit-ms",
      String(idleExitMs),
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let out = "";
  child.stdout!.on("data", (d: Buffer) => {
    out += d.toString();
  });
  child.stderr!.on("data", (d: Buffer) => {
    out += d.toString();
  });

  const ready = await waitFor(
    async () => {
      if (child.exitCode !== null) throw new Error(`Challenger A exited early:\n${out}`);
      const m = /^READY (\{.*\})$/m.exec(out);
      if (m)
        return JSON.parse(m[1]!) as { pid: number; port: number; origin: string; token: string };
      return undefined;
    },
    "Challenger A READY",
    10_000,
  );
  const listenReadyMs = Number((performance.now() - t0).toFixed(2));
  const healthRes = await fetch(`${ready.origin}/health`, {
    headers: { "x-session-token": ready.token },
  });
  assert.equal(healthRes.status, 200);
  const healthOkMs = Number((performance.now() - t0).toFixed(2));
  const htmlRes = await fetch(`${ready.origin}/`);
  assert.equal(htmlRes.status, 200);
  const htmlOkMs = Number((performance.now() - t0).toFixed(2));
  return { child, ...ready, startup: { listenReadyMs, healthOkMs, htmlOkMs } };
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  const root = await mkdtemp(join(tmpdir(), "pe-t2-chA-"));
  const workspaceDir = join(root, "workspace");
  const sessionsDir = join(root, "sdk-sessions");
  const themeCssPath = join(root, "theme.css");
  await mkdir(join(workspaceDir, "settings"), { recursive: true });

  const initialDoc = JSON.stringify(
    { ductVelMaxFpm: 1500, frictionInWgPer100Ft: 0.08, author: "seed" },
    null,
    2,
  );
  writeWorkspaceDoc(workspaceDir, "settings/ducts.json", initialDoc);
  await writeFile(
    themeCssPath,
    "body { font-family: system-ui; background: #f7f7f5; color: #1a1a1a; padding: 24px; }\n",
  );

  const revitBridge = await startRevitBridgeEndpoint(sessionsDir);

  try {
    console.log("=== Part 2: Benchmarking Challenger A (Ephemeral Hostless Runtime) ===");

    // 1. Direct CLI / Agent Disk Ops (ZERO daemon running)
    const coldCliReadMs: number[] = [];
    const coldCliWriteMs: number[] = [];
    const coldCliRevitMs: number[] = [];
    for (let i = 0; i < 5; i++) {
      const tr = performance.now();
      await execFileAsync(
        process.execPath,
        [RUNTIME_SCRIPT, "read", "--workspace", workspaceDir, "--path", "settings/ducts.json"],
        {
          encoding: "utf8",
        },
      );
      coldCliReadMs.push(performance.now() - tr);

      const tw = performance.now();
      await execFileAsync(
        process.execPath,
        [
          RUNTIME_SCRIPT,
          "write",
          "--workspace",
          workspaceDir,
          "--path",
          "settings/ducts.json",
          "--content",
          JSON.stringify(
            { ductVelMaxFpm: 1500 + i * 50, author: "cli-cold-bench", iter: i },
            null,
            2,
          ),
        ],
        { encoding: "utf8" },
      );
      coldCliWriteMs.push(performance.now() - tw);

      const trv = performance.now();
      const { stdout: rvOut } = await execFileAsync(
        process.execPath,
        [RUNTIME_SCRIPT, "revit-status", "--sessions", sessionsDir],
        {
          encoding: "utf8",
        },
      );
      assert.equal(JSON.parse(rvOut).status, 200);
      coldCliRevitMs.push(performance.now() - trv);
    }

    const warmDiskReadMs: number[] = [];
    const warmDiskWriteMs: number[] = [];
    for (let i = 0; i < 20; i++) {
      const tr = performance.now();
      const doc = readWorkspaceDoc(workspaceDir, "settings/ducts.json");
      assert.ok(doc);
      warmDiskReadMs.push(performance.now() - tr);

      const tw = performance.now();
      const wr = writeWorkspaceDoc(
        workspaceDir,
        "settings/ducts.json",
        JSON.stringify({ ductVelMaxFpm: 1600 + i, author: "warm-inproc", iter: i }, null, 2),
        doc.etag,
      );
      assert.equal(wr.ok, true);
      warmDiskWriteMs.push(performance.now() - tw);
    }

    // 2. Startup benchmark (2 quick cold starts + 1 main instrumented server)
    const coldStarts = [];
    for (let i = 0; i < 2; i++) {
      const s = await spawnEphemeralServer(workspaceDir, sessionsDir, themeCssPath, 300);
      coldStarts.push(s.startup);
      s.child.kill("SIGTERM");
      await new Promise<void>((r) => s.child.once("exit", () => r()));
    }

    const srv = await spawnEphemeralServer(workspaceDir, sessionsDir, themeCssPath, 300);
    coldStarts.push(srv.startup);

    await pause(300);
    const idleProc = readProcStatus(srv.pid);
    const fdsIdle = inspectFds(srv.pid);
    const socketsIdle = inspectSockets(srv.pid);

    // 3. Direct Revit bridge concurrency test (2 uncoordinated clients hitting Revit bridge simultaneously)
    const sendRevitOp = () =>
      fetch(`http://127.0.0.1:${revitBridge.port}/op/run`, {
        method: "POST",
        headers: { "X-Pe-Bridge-Token": revitBridge.token, "content-type": "application/json" },
        body: JSON.stringify({ op: "ducts.apply" }),
      }).then(async (r) => ({ status: r.status, body: await r.json() }));
    const [opA, opB] = await Promise.all([sendRevitOp(), sendRevitOp()]);

    // 4. Real Headless Chromium + Live Agent Disk Write + HMR Edit-to-Paint + Tab-Close Auto-Exit
    const browser = await openBrowser({ mode: "headless", home: join(root, "chromium") });
    let browserMetrics: Record<string, unknown> = {};
    let procWithBrowser: ReturnType<typeof readProcStatus> | null = null;
    try {
      const page = await browser.page();
      try {
        await page.send("Runtime.enable");
        await page.send("Network.enable");
        await page.send("Emulation.setDeviceMetricsOverride", {
          width: 1100,
          height: 700,
          deviceScaleFactor: 1,
          mobile: false,
        });

        const navT0 = performance.now();
        await page.send("Page.navigate", { url: srv.origin });
        await waitFor(
          async () => {
            const st = await page.evaluate(() => ({
              ready: document.readyState,
              status: document.getElementById("status")?.textContent,
              seq: Number(document.getElementById("paint-seq")?.textContent ?? "0"),
              revit: document.getElementById("revit-status")?.textContent,
            }));
            return st.ready === "complete" &&
              st.status === "connected" &&
              st.seq >= 1 &&
              st.revit?.includes("Snowdon_MEP_2026")
              ? st
              : undefined;
          },
          "Challenger A Chromium interactive",
          15_000,
        );
        const bootToInteractiveMs = Number((performance.now() - navT0).toFixed(2));
        procWithBrowser = readProcStatus(srv.pid);

        // Live external Agent CLI disk write -> fs.watch -> SSE -> Chromium paint (5 trials)
        const agentPushLatencies: number[] = [];
        for (let trial = 1; trial <= 5; trial++) {
          const prevSeq = await page.evaluate(() =>
            Number(document.getElementById("paint-seq")?.textContent ?? "0"),
          );
          const marker = `agent-live-trial-${trial}`;
          const tWrite = performance.now();
          await execFileAsync(process.execPath, [
            RUNTIME_SCRIPT,
            "write",
            "--workspace",
            workspaceDir,
            "--path",
            "settings/ducts.json",
            "--content",
            JSON.stringify(
              {
                ductVelMaxFpm: 1800 + trial * 25,
                frictionInWgPer100Ft: 0.08,
                author: "external-agent-direct-disk",
                marker,
              },
              null,
              2,
            ),
          ]);
          await waitFor(
            async () => {
              const st = await page.evaluate(() => ({
                seq: Number(document.getElementById("paint-seq")?.textContent ?? "0"),
                text: document.getElementById("doc-content")?.textContent ?? "",
              }));
              return st.seq > prevSeq && st.text.includes(marker) ? st : undefined;
            },
            `live browser paint for ${marker}`,
            5_000,
          );
          agentPushLatencies.push(performance.now() - tWrite);
        }

        // Capture real screenshot showing live agent write reflected in Chromium with zero p3
        const shot = (await page.send("Page.captureScreenshot", { format: "png" })) as {
          data: string;
        };
        const shotPath = join(OUT_DIR, "challenger-a-live-update.png");
        await writeFile(shotPath, Buffer.from(shot.data, "base64"));

        // HMR / CSS live edit-to-paint benchmark (5 trials)
        const hmrLatencies: number[] = [];
        const colors = ["#eef6ff", "#f3f0ff", "#ecfdf5", "#fffbeb", "#f8fafc"];
        for (let i = 0; i < colors.length; i++) {
          const prevVer = await page.evaluate(() =>
            Number(document.getElementById("theme-version")?.textContent ?? "0"),
          );
          const tEdit = performance.now();
          await writeFile(
            themeCssPath,
            `body { font-family: system-ui; background: ${colors[i]}; color: #111; padding: 24px; /* v${i + 1} */ }\n`,
          );
          await waitFor(
            async () => {
              const ver = await page.evaluate(() =>
                Number(document.getElementById("theme-version")?.textContent ?? "0"),
              );
              return ver > prevVer ? ver : undefined;
            },
            `HMR paint v${i + 1}`,
            5_000,
          );
          hmrLatencies.push(performance.now() - tEdit);
        }

        // Concurrent CLI + Browser Safety Stress Test (5 browser HTTP PUTs + 5 direct CLI disk writes racing on same ETag)
        const baseDoc = readWorkspaceDoc(workspaceDir, "settings/ducts.json")!;
        const browserPut = (idx: number) =>
          fetch(`${srv.origin}/api/doc?path=settings/ducts.json`, {
            method: "PUT",
            headers: { "content-type": "application/json", "x-session-token": srv.token },
            body: JSON.stringify({
              content: JSON.stringify(
                { winner: `browser-${idx}`, ductVelMaxFpm: 2000 + idx },
                null,
                2,
              ),
              expectedEtag: baseDoc.etag,
            }),
          }).then((r) => ({ actor: `browser-${idx}`, status: r.status }));

        const cliPut = (idx: number) =>
          execFileAsync(process.execPath, [
            RUNTIME_SCRIPT,
            "write",
            "--workspace",
            workspaceDir,
            "--path",
            "settings/ducts.json",
            "--content",
            JSON.stringify({ winner: `cli-${idx}`, ductVelMaxFpm: 2100 + idx }, null, 2),
            "--etag",
            baseDoc.etag,
          ]).then(
            () => ({ actor: `cli-${idx}`, status: 200 }),
            (err: { code?: number }) => ({
              actor: `cli-${idx}`,
              status: err.code === 2 ? 409 : 500,
            }),
          );

        const raceResults = await Promise.all([
          ...Array.from({ length: 5 }, (_, i) => browserPut(i)),
          ...Array.from({ length: 5 }, (_, i) => cliPut(i)),
        ]);
        const winners = raceResults.filter((r) => r.status === 200);
        const conflicts = raceResults.filter((r) => r.status === 409);
        const errors = raceResults.filter((r) => r.status !== 200 && r.status !== 409);
        const finalDoc = readWorkspaceDoc(workspaceDir, "settings/ducts.json")!;
        const finalJsonValid = (() => {
          try {
            JSON.parse(finalDoc.content);
            return true;
          } catch {
            return false;
          }
        })();

        browserMetrics = {
          bootToInteractiveMs,
          agentDiskWriteToBrowserPaint: summarize(agentPushLatencies),
          hmrCssEditToPaint: summarize(hmrLatencies),
          screenshotPath: shotPath,
          concurrentCasStress: {
            totalWriters: raceResults.length,
            winnersCount: winners.length,
            conflictsCount: conflicts.length,
            unexpectedErrors: errors.length,
            finalJsonValid,
            winnerActor: winners[0]?.actor ?? null,
            lockfileClean: !existsSync(join(workspaceDir, ".pe-workspace.lock")),
          },
        };
      } finally {
        await page.release();
      }
    } finally {
      await browser.close();
    }

    // 5. Prove tab-close auto-exit (zero lingering daemon!)
    const exitWaitT0 = performance.now();
    const autoExit = await new Promise<{
      exited: boolean;
      code: number | null;
      signal: NodeJS.Signals | null;
      ms: number;
    }>((resolveExit) => {
      if (srv.child.exitCode !== null) {
        resolveExit({
          exited: true,
          code: srv.child.exitCode,
          signal: srv.child.signalCode,
          ms: 0,
        });
        return;
      }
      const timer = setTimeout(() => {
        srv.child.kill("SIGKILL");
        resolveExit({
          exited: false,
          code: null,
          signal: "SIGKILL",
          ms: Number((performance.now() - exitWaitT0).toFixed(2)),
        });
      }, 5_000);
      srv.child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolveExit({
          exited: true,
          code,
          signal,
          ms: Number((performance.now() - exitWaitT0).toFixed(2)),
        });
      });
    });

    const locCount = readFileSync(RUNTIME_SCRIPT, "utf8").split("\n").length;
    const report = {
      measuredAt: new Date().toISOString(),
      prototypeLoc: locCount,
      startup: {
        runs: coldStarts,
        listenReady: summarize(coldStarts.map((r) => r.listenReadyMs)),
        healthOk: summarize(coldStarts.map((r) => r.healthOkMs)),
        htmlOk: summarize(coldStarts.map((r) => r.htmlOkMs)),
      },
      memory: {
        idle: idleProc,
        withBrowserOpen: procWithBrowser,
      },
      fdsIdle,
      socketsIdle,
      directCliDiskLatency: {
        coldCliSubprocessRead: summarize(coldCliReadMs),
        coldCliSubprocessWrite: summarize(coldCliWriteMs),
        coldCliDirectRevitStatus: summarize(coldCliRevitMs),
        warmInProcDiskRead: summarize(warmDiskReadMs),
        warmInProcAtomicCasWrite: summarize(warmDiskWriteMs),
      },
      directRevitBridgeConcurrencyProbe: {
        twoUncoordinatedConcurrentOps: [opA, opB],
        bridgeStats: revitBridge.getStats(),
        finding:
          "Without a Host serializer/queue, two concurrent uncoordinated clients hitting the single-threaded Revit bridge collide (one gets 409 revit.busy).",
      },
      browser: browserMetrics,
      tabCloseAutoExit: {
        idleGraceConfiguredMs: 300,
        ...autoExit,
      },
    };

    const outPath = join(OUT_DIR, "challenger-a.json");
    await writeFile(outPath, JSON.stringify(report, null, 2) + "\n");
    console.log("Wrote Challenger A metrics to", outPath);
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await revitBridge.close().catch(() => {});
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

await main();
