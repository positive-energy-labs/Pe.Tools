import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "vite-plus/test";
import { createUpdateRunner } from "../src/update-route.ts";

const updateRouteUrl = pathToFileURL(
  fileURLToPath(new URL("../src/update-route.ts", import.meta.url)),
).href;

interface HandoffRun {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly drainMs: number;
  readonly hostReply: {
    readonly settled: string;
    readonly exitCode?: number;
    readonly message?: string;
  };
  readonly hostStderr: string;
  readonly stubPid: number | null;
  readonly stubResult: string | null;
}

function killQuietly(pid: number | null) {
  if (!pid) return;
  try {
    process.kill(pid);
  } catch {
    // Already exited.
  }
}

async function waitForFileContent(path: string, substring: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const text = readFileSync(path, "utf8");
      if (!substring || text.includes(substring)) return text;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

async function runDetachedHandoffScenario(options: {
  readonly targetDetached: boolean;
  readonly validEnvelope: boolean;
}): Promise<HandoffRun> {
  const dir = mkdtempSync(join(tmpdir(), "pe-update-handoff-"));
  let stubPid: number | null = null;
  try {
    const stubPidFile = join(dir, "stub.pid");
    const stubLogFile = join(dir, "stub.log");
    const stubScript = join(dir, "stub.mjs");
    const updaterScript = join(dir, "updater.mjs");
    const hostScript = join(dir, "host.mjs");

    // Mirrors UpdateCommand.cs: inherits updater's stdout/stderr pipes, then waits for host PID.
    writeFileSync(
      stubScript,
      [
        'import { appendFileSync, writeFileSync } from "node:fs";',
        "const [hostPidArg, pidFile, logFile] = process.argv.slice(2);",
        "const hostPid = Number(hostPidArg);",
        'writeFileSync(pidFile, String(process.pid), "utf8");',
        'appendFileSync(logFile, "started\\n");',
        "const startedAt = Date.now();",
        "const deadline = startedAt + 8_000;",
        "const timer = setInterval(() => {",
        "  try {",
        "    process.kill(hostPid, 0);",
        "    if (Date.now() >= deadline) {",
        "      clearInterval(timer);",
        '      appendFileSync(logFile, "timeout-host-still-running\\n");',
        "      process.exit(1);",
        "    }",
        "  } catch {",
        "    clearInterval(timer);",
        "    const waitMs = Date.now() - startedAt;",
        "    appendFileSync(logFile, `host-exited:${waitMs}\\n`);",
        '    try { process.stdout.write("stub-stdout-after-host-exit\\n"); } catch {}',
        '    try { process.stderr.write("stub-stderr-after-host-exit\\n"); } catch {}',
        '    appendFileSync(logFile, "done\\n");',
        "    process.exit(0);",
        "  }",
        "}, 25);",
      ].join("\n"),
      "utf8",
    );

    const envelope = JSON.stringify({
      result: { state: "running" },
      resolved: null,
      diagnostics: [],
      binary: {
        origin: "installed-global",
        assembly: "Pe.Revit.Cli.dll",
        sha256: "0".repeat(64),
        informationalVersion: "0.1.0-beta.244",
        hostExecutable: "pe-revit.exe",
      },
      command: {
        cwd: dir,
        commandRoot: dir,
        commandRule: "installed-executable",
        commandManifest: join(dir, "product.payloads.json"),
      },
      nextSteps: [],
      guide: "install",
      related: [],
      exitCode: 4,
      contract: {
        hash: "270dda72f1a703191eb1543da8dee85920cece55ea9577379bd39457c6cf52b7",
        sdkVersion: "0.1.0-beta.244",
      },
      effect: {
        state: "sent-effect-unknown",
        name: "update.apply",
      },
    });

    // Mirrors pe-revit update apply: spawns stub inheriting stdout/stderr, prints envelope, exits.
    writeFileSync(
      updaterScript,
      [
        'import { spawn } from "node:child_process";',
        "const [hostPid, stubScriptPath, pidFile, logFile] = process.argv.slice(2);",
        "const stub = spawn(process.execPath, [stubScriptPath, hostPid, pidFile, logFile], {",
        "  detached: true,",
        "  windowsHide: true,",
        '  stdio: ["ignore", "inherit", "inherit"],',
        "});",
        "stub.unref();",
        options.validEnvelope
          ? `process.stdout.write(${JSON.stringify(envelope + "\n")});`
          : 'process.stderr.write("updater failed after spawning stub\\n");',
        `process.exit(${options.validEnvelope ? 4 : 1});`,
      ].join("\n"),
      "utf8",
    );

    // Mirrors Pe.Tools host under Effect NodeRuntime.runMain: exits via natural event-loop drain
    // (never calls process.exit(0)). Any ref'd pipe or child handle deadlocks with the stub.
    writeFileSync(
      hostScript,
      [
        `const mod = await import(${JSON.stringify(updateRouteUrl)});`,
        "const createUpdateRunner = mod.createUpdateRunner ?? mod.default?.createUpdateRunner;",
        'if (typeof createUpdateRunner !== "function") throw Error("Missing createUpdateRunner export");',
        "const [updaterPath, stubScriptPath, pidFile, logFile] = process.argv.slice(2);",
        "const run = createUpdateRunner(",
        "  () => ({",
        "    cmd: process.execPath,",
        "    args: [updaterPath, String(process.pid), stubScriptPath, pidFile, logFile],",
        "    cwd: process.cwd(),",
        "    env: process.env,",
        "  }),",
        "  (launch, verbArgs) => ({",
        "    command: launch.cmd,",
        "    args: [...launch.args, ...verbArgs],",
        `    detached: ${String(options.targetDetached)},`,
        "  }),",
        ");",
        "try {",
        '  const reply = await run(["update", "apply"], true);',
        '  process.stdout.write(JSON.stringify({ settled: "ok", exitCode: reply.exitCode, settledAt: Date.now() }) + "\\n");',
        "} catch (error) {",
        '  process.stdout.write(JSON.stringify({ settled: "error", message: String(error), settledAt: Date.now() }) + "\\n");',
        "}",
      ].join("\n"),
      "utf8",
    );

    const host = spawn(
      process.execPath,
      [
        "--import",
        "jiti/register",
        hostScript,
        updaterScript,
        stubScript,
        stubPidFile,
        stubLogFile,
      ],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let hostStdout = "";
    let hostStderr = "";
    host.stdout?.on("data", (chunk) => {
      hostStdout += String(chunk);
    });
    host.stderr?.on("data", (chunk) => {
      hostStderr += String(chunk);
    });

    const killTimer = setTimeout(() => {
      host.kill();
    }, 20_000);
    let exitCode: number | null = null;
    let signal: NodeJS.Signals | null = null;
    try {
      const exited = (await once(host, "exit")) as [number | null, NodeJS.Signals | null];
      [exitCode, signal] = exited;
    } finally {
      clearTimeout(killTimer);
    }
    const exitedAt = Date.now();

    const pidText = await waitForFileContent(stubPidFile, "", 2_000);
    stubPid = pidText ? Number(pidText.trim()) || null : null;
    const stubResult = await waitForFileContent(stubLogFile, "done", 4_000);

    const lines = hostStdout.trim().split(/\r?\n/).filter(Boolean);
    const hostReply = JSON.parse(lines.at(-1) ?? "{}") as {
      settled: string;
      exitCode?: number;
      message?: string;
      settledAt?: number;
    };
    const drainMs =
      typeof hostReply.settledAt === "number" ? Math.max(0, exitedAt - hostReply.settledAt) : -1;

    return { exitCode, signal, drainMs, hostReply, hostStderr, stubPid, stubResult };
  } finally {
    killQuietly(stubPid);
    rmSync(dir, { recursive: true, force: true });
  }
}

test("createUpdateRunner exports a function", () => {
  expect(typeof createUpdateRunner).toBe("function");
});

test("detached update handoff releases inherited stub pipes so the host exits cleanly instead of deadlocking (Windows --breakaway shape)", async () => {
  const result = await runDetachedHandoffScenario({
    targetDetached: false,
    validEnvelope: true,
  });
  expect(result.signal).toBeNull();
  expect(result.exitCode).toBe(0);
  expect(result.hostReply).toMatchObject({ settled: "ok", exitCode: 4 });
  expect(result.drainMs).toBeGreaterThanOrEqual(0);
  expect(result.drainMs).toBeLessThan(2_000);
  expect(result.stubResult).toContain("host-exited:");
  expect(result.stubResult).toContain("done");
}, 30_000);

test("detached update handoff releases inherited stub pipes when target.detached is true", async () => {
  const result = await runDetachedHandoffScenario({
    targetDetached: true,
    validEnvelope: true,
  });
  expect(result.signal).toBeNull();
  expect(result.exitCode).toBe(0);
  expect(result.hostReply).toMatchObject({ settled: "ok", exitCode: 4 });
  expect(result.drainMs).toBeGreaterThanOrEqual(0);
  expect(result.drainMs).toBeLessThan(2_000);
  expect(result.stubResult).toContain("host-exited:");
  expect(result.stubResult).toContain("done");
}, 30_000);

test("rejected detached update still releases inherited pipes so the host exits cleanly", async () => {
  const result = await runDetachedHandoffScenario({
    targetDetached: false,
    validEnvelope: false,
  });
  expect(result.signal).toBeNull();
  expect(result.exitCode).toBe(0);
  expect(result.hostReply).toMatchObject({ settled: "error" });
  expect(result.drainMs).toBeGreaterThanOrEqual(0);
  expect(result.drainMs).toBeLessThan(2_000);
  expect(result.stubResult).toContain("host-exited:");
  expect(result.stubResult).toContain("done");
}, 30_000);
