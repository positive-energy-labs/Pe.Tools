import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";

const repo = resolve(import.meta.dirname, "../../../..");
const projects = join(repo, "dotnet/Pe.Host.Launcher");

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
