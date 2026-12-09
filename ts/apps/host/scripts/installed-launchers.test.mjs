import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";

const repo = resolve(import.meta.dirname, "../../../..");
const projects = join(repo, "dotnet/Pe.Host.Launcher");

test(
  "installed --open starts once, waits for the receipt, and reuses the live server",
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
    const ready = join(root, "publish-receipt");
    const launches = [];
    const open = async (option) => {
      const child = spawn(host, [option], {
        env: { ...process.env, PE_FIXTURE_WINDOW_LOG: windowLog },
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
    let coldOpens = [];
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
      writeFileSync(windowLog, "");
      writeFileSync(
        join(root, "product.payloads.json"),
        JSON.stringify({
          payloads: [{ name: "host", service: { preferredPort: 5180 } }],
        }),
      );
      writeFileSync(
        script,
        `
      import assert from "node:assert/strict";
      import { appendFile, access, rename, writeFile } from "node:fs/promises";
      import { createServer } from "node:http";
      import { setTimeout as pause } from "node:timers/promises";
      import { once } from "node:events";
      let input = "";
      for await (const chunk of process.stdin) input += chunk;
      const { desktopBootstrapSecret: secret, desktopBootstrapToken: token } = JSON.parse(input);
      assert.match(secret, /^[a-f0-9]{64}$/);
      assert.equal(token, "");
      assert.deepEqual(process.argv.slice(-2), ["--bootstrap-fd", "0"]);
      assert(![...process.argv, ...Object.entries(process.env).flat()].some(value => value.includes(secret)));
      const pid = process.pid;
      await appendFile(${JSON.stringify(serverLog)}, pid + "\\n");
      for (let attempt = 0; ; attempt++) {
        if (await access(${JSON.stringify(ready)}).then(() => true, () => false)) break;
        if (attempt === 150) throw Error("No fixture readiness signal");
        await pause(100);
      }
      const server = createServer((_req, res) => {
        res.end();
        server.close();
      }).listen(0, "127.0.0.1");
      await once(server, "listening");
      const receipt = ${JSON.stringify(claimPath)};
      await writeFile(receipt + ".new", JSON.stringify({
        pid, port: server.address().port, processStartUtc: new Date(Date.now() - process.uptime() * 1000).toISOString(),
        schemaVersion: 3, lane: "installed", instanceId: "fixture", version: "0.7.42",
        token: "fixture-service-token", health: "/host/status",
      }));
      await rename(receipt + ".new", receipt);
      setTimeout(() => server.close(), 15000).unref();
    `,
      );

      assert.equal(await open("--show-tray"), 1);
      assert.deepEqual(await serverPids(), [], "--show-tray must leave Node stopped");
      coldOpens = [open("--open"), open("--open")];
      for (const launch of coldOpens) void launch.catch(() => {});
      for (let attempt = 0; (await serverPids()).length === 0 && attempt < 30; attempt++)
        await pause(100);
      assert.equal((await serverPids()).length, 1, "cold --open must start one Node");
      assert.equal(await readFile(windowLog, "utf8"), "", "wait for the live service receipt");
      writeFileSync(ready, "");
      assert.deepEqual(await Promise.all(coldOpens), [0, 0]);
      const { port, pid } = JSON.parse(await readFile(claimPath, "utf8"));
      const url = `http://127.0.0.1:${port}/`;
      assert.deepEqual((await readFile(windowLog, "utf8")).trim().split("\n"), [url, url]);
      assert.equal(await open("--open"), 0);
      assert.deepEqual((await readFile(windowLog, "utf8")).trim().split("\n"), [url, url, url]);
      assert.deepEqual(await serverPids(), [pid], "warm --open must reuse the live Node");
      assert.equal((await fetch(url)).ok, true);
    } finally {
      for (const { pid } of launches) {
        if (pid === undefined) continue;
        try {
          process.kill(-pid);
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }
      await Promise.allSettled(coldOpens);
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
      rmSync(root, { force: true, recursive: true });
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
    const tray = join(root, "bin/host/tray/Pe.Host.Tray.exe");
    const source = artifact(
      "TrayProbe.cs",
      String.raw`class TrayProbe { static void Main(string[] args) { System.Console.Write(string.Join("\n", args)); } }`,
    );
    mkdirSync(dirname(tray));
    const csc = join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
    execFileSync(csc, ["/nologo", "/target:winexe", `/out:${tray}`, source]);

    // Both entry points must work before Node or any service file exists in the fixture.
    for (const [option, command] of [
      ["--show-tray", "--show-installed"],
      ["--open", "--open-installed"],
    ]) {
      const args = execFileSync(host, [option], { encoding: "utf8", windowsHide: true }).split(
        "\n",
      );
      assert.deepEqual(args, ["--lane", "installed", "--root", root, command]);
    }

    mkdirSync(join(root, "bin/runtime"));
    copyFileSync(process.execPath, join(root, "bin/runtime/node.exe"));
    artifact(
      "bin/pea/main.mjs",
      "console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));",
    );
    const args = ["", "a b", 'a"b', "C:\\with spaces\\", "ü"];
    const cli = execFileSync(pea, args, { cwd: root, encoding: "utf8", windowsHide: true });
    assert.deepEqual(JSON.parse(cli), { args, cwd: root });

    artifact(
      "product.payloads.json",
      JSON.stringify({ payloads: [{ name: "host", service: { preferredPort: 5180 } }] }),
    );
    artifact(
      "bin/t3/dist/bin.mjs",
      `
    import { createServer } from "node:http";
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    const { desktopBootstrapSecret: secret, desktopBootstrapToken: token, ...bootstrap } = JSON.parse(input);
    const server = createServer((req, res) => {
      res.end();
      server.close();
    }).listen(0, "127.0.0.1", () => {
      console.log(JSON.stringify({
        pid: process.pid, port: server.address().port, argv: process.argv.slice(2), bootstrap,
        web: process.env.PE_TOOLS_WEB_DIST, plugin: process.env.T3CODE_PLUGIN_ENTRY,
        secretOk: /^[0-9a-f]{64}$/.test(secret), legacyTokenEmpty: token === "",
        leaked: [...process.argv, ...Object.entries(process.env).flat()].some(value => value.includes(secret)),
        secretEnv: Object.keys(process.env).some(name => /bootstrap.*(token|secret)/i.test(name)),
      }));
    });
  `,
    );
    child = spawn(host, { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
    exited = once(child, "exit");
    const lines = createInterface({ input: child.stdout });
    const [line] = await Promise.race([
      once(lines, "line"),
      exited.then(([code]) => {
        throw Error(`Host exited early (${code})`);
      }),
    ]);
    const server = JSON.parse(line);
    assert.deepEqual(server.argv, [
      "serve",
      "--mode",
      "desktop",
      "--port",
      "5180",
      "--host",
      "127.0.0.1",
      "--base-dir",
      join(root, "state/T3"),
      "--bootstrap-fd",
      "0",
    ]);
    assert.deepEqual(server.bootstrap, {
      mode: "desktop",
      noBrowser: true,
      host: "127.0.0.1",
      port: 5180,
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
    });
    assert.equal(server.web, join(root, "bin/host/web/client"));
    assert.equal(server.plugin, join(root, "bin/host/pe-plugin.mjs"));
    assert.equal(
      server.secretOk && server.legacyTokenEmpty && !server.leaked && !server.secretEnv,
      true,
    );
    assert.equal(
      (await fetch(`http://127.0.0.1:${server.port}/admin/shutdown`, { method: "POST" })).ok,
      true,
    );
    assert.deepEqual(await exited, [0, null]);
    assert.throws(() => process.kill(server.pid, 0), { code: "ESRCH" });
  },
);
