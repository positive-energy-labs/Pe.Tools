import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { connect } from "node:net";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";

const repo = resolve(import.meta.dirname, "../../../..");
// KILL_ON_JOB_CLOSE | BREAKAWAY_OK. SILENT_BREAKAWAY_OK would release ordinary children.
const explicitBreakawayFlags = 0x2000 | 0x0800;
const projects = join(repo, "dotnet/Pe.Host.Launcher");

test("the launcher selects a free port beside an exclusive IPv4 wildcard listener", async (t) => {
  const build = mkdtempSync(join(tmpdir(), "Pe Wildcard Fixture "));
  t.after(() => rmSync(build, { recursive: true, force: true }));
  execFileSync(
    "dotnet",
    ["build", join(import.meta.dirname, "launcher-fixture/LauncherFixture.csproj"), "-o", build],
    { cwd: repo },
  );
  const dll = join(build, "LauncherFixture.dll");
  const owner = spawn("dotnet", [dll, "--hold-exclusive-wildcard"], {
    stdio: ["ignore", "pipe", "inherit"],
    timeout: 15_000,
  });
  const exit = once(owner, "exit");
  try {
    const lines = createInterface({ input: owner.stdout });
    const [line] = await Promise.race([
      once(lines, "line"),
      exit.then(() => {
        throw Error("Wildcard listener exited before bind");
      }),
    ]);
    const preferred = Number(line);
    assert.ok(preferred > 0);
    const port = Number(
      execFileSync("dotnet", [dll, "--resolve-port", String(preferred)], { encoding: "utf8" }),
    );
    assert.ok(port > 0);
    assert.notEqual(port, preferred);
    const alternate = createServer().listen(port, "127.0.0.1");
    try {
      await once(alternate, "listening");
      const peer = connect(preferred, "127.0.0.1").setEncoding("utf8");
      let reply = "";
      for await (const chunk of peer) reply += chunk;
      assert.equal(reply, "wildcard owner");
      assert.deepEqual(await exit, [0, null]);
    } finally {
      alternate.close();
    }
  } finally {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill();
    await exit;
  }
});

test(
  "cold --show-tray owns the server while concurrent opens wait for its receipt",
  {
    skip: process.platform !== "linux",
    timeout: 60_000,
  },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "Pe Open Fixture "));
    const hostDir = join(root, "bin/host");
    const host = join(hostDir, "Pe.Host.exe");
    const trayDir = join(hostDir, "tray");
    const claimPath = join(root, "state/service/host.json");
    const serverLog = join(root, "started");
    const windowLog = join(root, "opened");
    const openedWindows = async () =>
      Promise.all(
        (await readdir(windowLog)).map((name) => readFile(join(windowLog, name), "utf8")),
      );
    const jobLog = join(root, "job.log");
    const ready = join(root, "publish-receipt");
    const foreign = createServer((_req, res) => res.end("existing listener"));
    const launches = [];
    function stopLaunches() {
      for (const { pid } of launches) {
        if (pid === undefined) continue;
        try {
          process.kill(-pid);
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }
    }
    const open = async (option) => {
      const child = spawn(host, [option], {
        env: { ...process.env, PE_FIXTURE_WINDOW_LOG: windowLog, PE_FIXTURE_JOB_LOG: jobLog },
        detached: true,
        stdio: "inherit",
        timeout: 15_000,
      });
      launches.push(child);
      const [exitCode] = await once(child, "exit");
      return exitCode;
    };
    const serverPids = async () =>
      (await readFile(serverLog, "utf8")).trim().split("\n").filter(Boolean).map(Number);
    let ownerExit;
    try {
      foreign.listen(0, "127.0.0.1");
      await once(foreign, "listening");
      const preferredPort = foreign.address().port;
      const build = join(root, "build");
      execFileSync(
        "dotnet",
        [
          "build",
          join(import.meta.dirname, "launcher-fixture/LauncherFixture.csproj"),
          "-c",
          "Release",
          "-o",
          build,
        ],
        { cwd: repo },
      );
      cpSync(build, hostDir, { recursive: true });
      cpSync(build, trayDir, { recursive: true });
      copyFileSync(join(hostDir, "LauncherFixture"), host);
      copyFileSync(join(trayDir, "LauncherFixture"), join(trayDir, "Pe.Host.Tray.exe"));
      const node = join(root, "bin/runtime/node.exe");
      const script = join(root, "bin/t3/dist/bin.mjs");
      for (const dir of [dirname(node), dirname(script), dirname(claimPath)])
        mkdirSync(dir, { recursive: true });
      copyFileSync(process.execPath, node);
      writeFileSync(serverLog, "");
      mkdirSync(windowLog);
      writeFileSync(
        join(root, "product.payloads.json"),
        JSON.stringify({
          payloads: [{ name: "host", service: { preferredPort } }],
        }),
      );
      writeFileSync(
        script,
        `
      import assert from "node:assert/strict";
      import { spawn } from "node:child_process";
      import { appendFile, access, rename, writeFile } from "node:fs/promises";
      import { createServer } from "node:http";
      import { setTimeout as pause } from "node:timers/promises";
      import { once } from "node:events";
      let input = "";
      for await (const chunk of process.stdin) input += chunk;
      const { desktopBootstrapSecret: secret, desktopBootstrapToken: token, port } = JSON.parse(input);
      assert.equal(Number(process.argv[process.argv.indexOf("--port") + 1]), port);
      assert.notEqual(port, ${preferredPort});
      assert.match(secret, /^[a-f0-9]{64}$/);
      assert.equal(token, "");
      assert.deepEqual(process.argv.slice(-2), ["--bootstrap-fd", "0"]);
      assert(![...process.argv, ...Object.entries(process.env).flat()].some(value => value.includes(secret)));
      const pid = process.ppid;
      await appendFile(${JSON.stringify(serverLog)}, process.pid + "\\n");
      for (let attempt = 0; ; attempt++) {
        if (await access(${JSON.stringify(ready)}).then(() => true, () => false)) break;
        if (attempt === 150) throw Error("No fixture readiness signal");
        await pause(100);
      }
      const start = new Date(Date.now() - process.uptime() * 1000).toISOString();
      const receipt = ${JSON.stringify(claimPath)};
      const tray = spawn(${JSON.stringify(join(trayDir, "Pe.Host.Tray.exe"))}, [
        "--parent-pid", String(pid), "--parent-start", start, "--service-file", receipt,
      ], { stdio: ["pipe", "ignore", "inherit"] });
      const server = createServer((_req, res) => {
        tray.stdin.end();
        res.end();
        server.close();
      }).listen(port, "127.0.0.1");
      await once(server, "listening");
      await writeFile(receipt + ".new", JSON.stringify({
        pid, port: server.address().port, processStartUtc: start,
        schemaVersion: 3, lane: "installed", instanceId: "fixture", version: "0.7.42",
        token: "fixture-service-token", health: "/host/status",
      }));
      await rename(receipt + ".new", receipt);
      setTimeout(() => server.close(), 15000).unref();
    `,
      );

      // Cold tray activation starts the host; concurrent opens must reuse it.
      ownerExit = open("--show-tray");
      void ownerExit.catch(() => {});
      for (let attempt = 0; (await serverPids()).length === 0 && attempt < 30; attempt++)
        await pause(100);
      assert.equal((await serverPids()).length, 1, "cold --show-tray must start one Node");
      const coldOpens = [open("--open"), open("--open"), open("--show-tray")];
      assert.deepEqual(await openedWindows(), [], "wait for the live service receipt");
      writeFileSync(ready, "");
      assert.deepEqual(await Promise.all(coldOpens), [0, 0, 0]);
      const { port, pid } = JSON.parse(await readFile(claimPath, "utf8"));
      assert.equal(pid, launches[0].pid);
      const url = `http://127.0.0.1:${port}/`;
      assert.deepEqual(await openedWindows(), [url, url]);
      assert.equal(await open("--open"), 0);
      assert.deepEqual(await openedWindows(), [url, url, url]);
      const workers = await serverPids();
      assert.equal(workers.length, 1, "warm --open must reuse the live Node");
      const recordedJobs = (await readFile(jobLog, "utf8")).trim().split("\n").filter(Boolean);
      assert.equal(
        recordedJobs[0],
        `Pe.Host.exe:${explicitBreakawayFlags}`,
        "Host must enable explicit breakaway only",
      );
      assert.equal(
        recordedJobs[1],
        `bind:${workers[0]}`,
        "Host must bind the Node server PID to its job",
      );
      const probe = JSON.parse(
        execFileSync(host, ["--probe-launcher-flags"], { encoding: "utf8" }),
      );
      assert.equal(
        probe.noBreakawayJobFlags,
        0x2000,
        "Disabling breakaway must leave only KILL_ON_JOB_CLOSE",
      );
      assert.equal(probe.breakawayCreationFlags, 0x01000000 | 0x08000000 | 0x00000200);
      assert.equal(
        probe.breakawayCommandLine,
        '"C:\\Program Files\\pe-revit.exe" "update" "apply" "a\\"b" "C:\\dir with space\\\\"',
      );
      const badBreakaway = spawn(host, ["--breakaway"], { stdio: ["ignore", "pipe", "pipe"] });
      const [badCode] = await once(badBreakaway, "exit");
      assert.equal(badCode, 1, "--breakaway without an executable must exit 1");
      assert.equal((await fetch(url)).ok, true);
      assert.equal(await ownerExit, 0);
      assert.equal(
        await (await fetch(`http://127.0.0.1:${preferredPort}`)).text(),
        "existing listener",
      );
    } finally {
      foreign.closeAllConnections();
      foreign.close();
      stopLaunches();
      await Promise.allSettled([ownerExit]);
      rmSync(root, { force: true, recursive: true });
    }
  },
);

test(
  "pea shim allows explicit breakaway, keeps ordinary children bound, and waits for child cleanup on SIGINT",
  {
    skip: process.platform !== "linux",
    timeout: 60_000,
  },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "Pe Pea Fixture "));
    const peaDir = join(root, "bin/pea");
    const pea = join(peaDir, "pea.exe");
    const node = join(root, "bin/runtime/node.exe");
    const mainScript = join(peaDir, "main.mjs");
    const jobLog = join(root, "job.log");
    let child;
    try {
      const build = join(root, "build");
      execFileSync(
        "dotnet",
        [
          "build",
          join(import.meta.dirname, "launcher-fixture/LauncherFixture.csproj"),
          "-c",
          "Release",
          "-o",
          build,
        ],
        { cwd: repo },
      );
      cpSync(build, peaDir, { recursive: true });
      copyFileSync(join(peaDir, "LauncherFixture"), pea);
      mkdirSync(dirname(node), { recursive: true });
      copyFileSync(process.execPath, node);
      writeFileSync(jobLog, "");
      writeFileSync(
        mainScript,
        `
        process.on("SIGINT", () => {
          setTimeout(() => {
            console.log("CLEANED_UP");
            process.exit(42);
          }, 150);
        });
        console.log("READY", process.pid);
        setTimeout(() => process.exit(99), 10000);
        `,
      );
      child = spawn(pea, [], {
        env: { ...process.env, PE_FIXTURE_JOB_LOG: jobLog },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const lines = createInterface({ input: child.stdout });
      const [readyLine] = await once(lines, "line");
      assert.match(readyLine, /^READY [1-9]\d*$/);
      const nodePid = readyLine.split(" ")[1];
      // Send SIGINT to the process group (both shim and Node child), matching Windows Ctrl+C.
      process.kill(-child.pid, "SIGINT");
      const [exitCode, signal] = await once(child, "exit");
      assert.equal(signal, null, "pea shim must not die on SIGINT before child cleans up");
      assert.equal(exitCode, 42, "pea shim must return child's post-cleanup exit code");
      const recordedJobs = (await readFile(jobLog, "utf8")).trim().split("\n").filter(Boolean);
      assert.equal(
        recordedJobs[0],
        `pea.exe:${explicitBreakawayFlags}`,
        "pea must keep ordinary children bound while allowing explicit breakaway",
      );
      assert.equal(recordedJobs[1], `bind:${nodePid}`, "pea must bind its Node child");
    } finally {
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }
      rmSync(root, { force: true, recursive: true });
    }
  },
);

test(
  "Windows launchers forward arguments and use stdin alone for desktop bootstrap",
  {
    skip: process.platform !== "win32",
    timeout: 60_000,
  },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "Pe Launcher Fixture "));
    let child;
    let exited;
    t.after(async () => {
      if (child && child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
      // Windows may still hold the fixture's node.exe briefly after the breakaway child exits.
      rmSync(root, { force: true, recursive: true, maxRetries: 6, retryDelay: 100 });
    });
    function artifact(path, content) {
      const file = join(root, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
      return file;
    }
    function publish(project, name, directory) {
      const output = join(root, "publish", name);
      execFileSync(
        "dotnet",
        [
          "publish",
          join(projects, project + ".csproj"),
          "-c",
          "Release",
          "-r",
          "win-x64",
          "-o",
          output,
        ],
        { cwd: repo },
      );
      const exe = join(root, directory, name);
      mkdirSync(dirname(exe), { recursive: true });
      copyFileSync(join(output, name), exe);
      return exe;
    }
    const host = publish("Pe.Host.Launcher", "Pe.Host.exe", "bin/host");
    const pea = publish("Pea.Launcher", "pea.exe", "bin/pea");
    // The SDK returns its handoff on stdout. Check both pipes with the same
    // hidden window and ignored stdin that the installed host uses.
    const handoff = spawnSync(
      host,
      [
        "--breakaway",
        process.execPath,
        "-e",
        "console.log('handed off'); console.error('diagnostic')",
      ],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 10_000 },
    );
    assert.equal(handoff.status, 0, handoff.error?.message);
    assert.equal(handoff.stdout.trim(), "handed off");
    assert.equal(handoff.stderr.trim(), "diagnostic");
    const tray = join(root, "bin/host/tray/Pe.Host.Tray.exe");
    const source = artifact(
      "TrayProbe.cs",
      String.raw`class TrayProbe { static void Main(string[] args) { System.Console.Write(string.Join("\n", args)); } }`,
    );
    mkdirSync(dirname(tray));
    const csc = join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
    execFileSync(csc, ["/nologo", "/target:winexe", `/out:${tray}`, source]);

    const open = execFileSync(host, ["--open"], { encoding: "utf8", windowsHide: true });
    const ownerMutex = open.split("\n").at(-1);
    assert.match(ownerMutex, /^Global\\PeTools\.Host\./);
    assert.deepEqual(open.split("\n"), [
      "--lane",
      "installed",
      "--root",
      root,
      "--open-installed",
      ownerMutex,
    ]);

    mkdirSync(join(root, "bin/runtime"));
    copyFileSync(process.execPath, join(root, "bin/runtime/node.exe"));
    artifact(
      "bin/pea/main.mjs",
      "console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));",
    );
    const args = ["", "a b", 'a"b', "C:\\with spaces\\", "ü"];
    const cli = execFileSync(pea, args, { cwd: root, encoding: "utf8", windowsHide: true });
    assert.deepEqual(JSON.parse(cli), { args, cwd: root });

    const foreign = createServer((_req, res) => res.end("existing listener"));
    foreign.listen(0, "127.0.0.1");
    await once(foreign, "listening");
    t.after(() => foreign.close());
    const preferredPort = foreign.address().port;
    artifact(
      "product.payloads.json",
      JSON.stringify({ payloads: [{ name: "host", service: { preferredPort } }] }),
    );
    artifact(
      "bin/t3/dist/bin.mjs",
      `
    import { createServer } from "node:http";
    import { once } from "node:events";
    import { resolve } from "node:path";
    import { claimServiceHost, authorizeShutdownFor } from ${JSON.stringify(import.meta.resolve("@pe/revit-client/pe-service-host"))};
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    const { desktopBootstrapSecret: secret, desktopBootstrapToken: token, ...bootstrap } = JSON.parse(input);
    const server = createServer((req, res) => {
      if (!authorizeShutdownFor(claim.handle)(req.headers, undefined)) return res.writeHead(403).end();
      res.end();
      if (req.url === "/admin/shutdown") server.close();
    }).listen(bootstrap.port, "127.0.0.1");
    await once(server, "listening");
    const claim = await claimServiceHost(resolve("../.."), {
      name: "host", lane: "installed", version: "fixture", port: server.address().port,
      entryProcess: "parent", executablePath: resolve("Pe.Host.exe"),
      health: "/host/status", shutdown: "/admin/shutdown", policy: { evicts: [] },
    });
    if (!claim.claimed) throw Error(claim.reason);
    try {
      console.log(JSON.stringify({
        pid: process.pid, port: server.address().port, argv: process.argv.slice(2), bootstrap,
        web: process.env.PE_TOOLS_WEB_DIST, plugin: process.env.T3CODE_PLUGIN_ENTRY,
        showTray: process.env.PE_TOOLS_SHOW_TRAY,
        secretOk: /^[0-9a-f]{64}$/.test(secret), legacyTokenEmpty: token === "",
        leaked: [...process.argv, ...Object.entries(process.env).flat()].some(value => value.includes(secret)),
        secretEnv: Object.keys(process.env).some(name => /bootstrap.*(token|secret)/i.test(name)),
      }));
      await once(server, "close");
    } finally {
      await claim.handle.release();
    }
  `,
    );
    for (const args of [[], ["--show-tray"]]) {
      child = spawn(host, args, {
        windowsHide: true,
        stdio: ["ignore", "pipe", "inherit"],
        env: { ...process.env, PE_TOOLS_SHOW_TRAY: "1" },
      });
      exited = once(child, "exit");
      const lines = createInterface({ input: child.stdout });
      const [line] = await Promise.race([
        once(lines, "line"),
        exited.then(([code]) => {
          throw Error(`Host exited early (${code})`);
        }),
      ]);
      const server = JSON.parse(line);
      assert.equal(server.showTray, args.length ? "1" : "0");
      assert.notEqual(server.port, preferredPort);
      const warm = execFileSync(host, ["--show-tray"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 5_000,
      });
      assert.deepEqual(warm.split("\n"), [
        "--lane",
        "installed",
        "--root",
        root,
        "--show-installed",
        ownerMutex,
      ]);
      assert.equal(
        await (await fetch(`http://127.0.0.1:${preferredPort}`)).text(),
        "existing listener",
      );
      assert.deepEqual(server.argv, [
        "serve",
        "--mode",
        "desktop",
        "--port",
        String(server.port),
        "--host",
        "127.0.0.1",
        "--base-dir",
        join(root, "state/PeaServer"),
        "--bootstrap-fd",
        "0",
      ]);
      assert.deepEqual(server.bootstrap, {
        mode: "desktop",
        noBrowser: true,
        host: "127.0.0.1",
        port: server.port,
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      });
      assert.equal(server.web, join(root, "bin/host/web/client"));
      assert.equal(server.plugin, join(root, "bin/host/pe-plugin.mjs"));
      assert.equal(
        server.secretOk && server.legacyTokenEmpty && !server.leaked && !server.secretEnv,
        true,
      );
      // Both shipped updaters require the receipt PID to match the newly launched entry
      // before they probe health. The worker must still serve that port and release its lock.
      const { discoverService } = await import("@pe/revit-client/pe-service");
      const receipt = await discoverService(root, "host", { verifyOwner: true });
      assert.equal(receipt?.pid, child.pid);
      assert.notEqual(receipt.pid, server.pid);
      assert.equal(receipt.executablePath, host);
      assert.equal(receipt.port, server.port);
      const headers = { "X-Pe-Service-Token": receipt.token() };
      const base = `http://127.0.0.1:${receipt.port}`;
      assert.equal((await fetch(base + receipt.health, { headers })).status, 200);
      assert.equal((await fetch(base + "/admin/shutdown", { method: "POST", headers })).ok, true);
      assert.deepEqual(await exited, [0, null]);
      await assert.rejects(readFile(join(root, "state/service/host.json")), { code: "ENOENT" });
      assert.throws(() => process.kill(server.pid, 0), { code: "ESRCH" });
    }

    // P34 Windows straggler witness: force-killing Pe.Host.exe kills Node and any normal grandchild
    // (provider CLI, MCP, PTY shell, resource-monitor) while an explicit --breakaway child survives.
    artifact(
      "bin/t3/dist/bin.mjs",
      `
      import { spawn } from "node:child_process";
      let input = "";
      for await (const chunk of process.stdin) input += chunk;
      JSON.parse(input);
      const sleeper = "setInterval(() => {}, 60000)";
      const normalGrandchild = spawn(process.execPath, ["-e", sleeper], {
        stdio: "ignore",
        windowsHide: true,
      });
      // Observe the actual breakaway target. Node kills its own non-detached
      // children on exit on Windows, independently of the Pe.Host job.
      const escaped = spawn(
        ${JSON.stringify(host)},
        ["--breakaway", process.execPath, "-e", "console.log(process.pid); setInterval(() => {}, 60000)"],
        { stdio: ["ignore", "pipe", "inherit"], windowsHide: true },
      );
      const { createInterface } = await import("node:readline");
      const { once } = await import("node:events");
      const lines = createInterface({ input: escaped.stdout });
      const [line] = await Promise.race([
        once(lines, "line"),
        once(escaped, "close").then(() => { throw Error("Breakaway process exited before reporting its PID"); }),
      ]);
      console.log(JSON.stringify({ serverPid: process.pid, grandchildPid: normalGrandchild.pid, escapedPid: Number(line) }));
      setInterval(() => {}, 60000);
      `,
    );
    const killChild = spawn(host, { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
    const killExited = once(killChild, "exit");
    let escapedPid;
    try {
      const killLines = createInterface({ input: killChild.stdout });
      const [pidsLine] = await Promise.race([
        once(killLines, "line"),
        killExited.then(([code]) => {
          throw Error(`Straggler fixture host exited early (${code})`);
        }),
      ]);
      const { serverPid, grandchildPid, escapedPid: detachedPid } = JSON.parse(pidsLine);
      escapedPid = detachedPid;
      assert.ok(escapedPid > 0, pidsLine);
      assert.doesNotThrow(() => process.kill(grandchildPid, 0));
      assert.doesNotThrow(() => process.kill(escapedPid, 0));
      killChild.kill();
      await killExited;
      const deadline = Date.now() + 5000;
      const alive = (pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (error) {
          if (error.code === "ESRCH") return false;
          throw error;
        }
      };
      while (Date.now() < deadline && (alive(serverPid) || alive(grandchildPid))) await pause(50);
      assert.equal(alive(serverPid), false, "force-killing Pe.Host.exe must terminate node.exe");
      assert.equal(
        alive(grandchildPid),
        false,
        "force-killing Pe.Host.exe must leave zero grandchild stragglers",
      );
      assert.equal(
        alive(escapedPid),
        true,
        "explicit --breakaway child must survive Pe.Host.exe exit",
      );
    } finally {
      if (killChild.exitCode === null && killChild.signalCode === null) killChild.kill();
      await killExited;
      if (escapedPid) {
        try {
          process.kill(escapedPid);
        } catch {}
      }
    }
  },
);
