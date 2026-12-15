import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { exited, stopOwned, wait } from "../../../tests/e2e/owned-runtime.ts";
import { desktopPeDbPath, resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { serviceCredentials } from "@pe/host-contracts/node/service-credentials";

import { diagnosticSecrets, reveal } from "@pe/host-contracts/credential-read";

import { writeServiceFile } from "@pe/revit-client/pe-service";
import { afterEach, expect, test } from "vite-plus/test";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("SDK verified discovery finds a live claimed incumbent via its owner lock without spawning PowerShell", async () => {
  const root = temp();
  const emptyPathDir = temp();
  const claimed = await serviceCredentials.claimServiceHost(root, {
    name: "host",
    lane: "installed",
    version: "0.7.31",
    port: 5180,
    executablePath: process.execPath,
    shutdown: "/admin/shutdown",
    policy: { evicts: [] },
  });
  if (!claimed.claimed) throw Error(claimed.reason);
  const prevPath = process.env.PATH;
  const prevPathWin = process.env.Path;
  try {
    expect(claimed.handle.serviceFile.lockIdentity).toBeTruthy();
    expect(await serviceCredentials.discoverService(root, "host")).toEqual(
      claimed.handle.serviceFile,
    );
    // SDK beta.242 probes the kernel-released SQLite owner lock rather than spawning PowerShell,
    // so discovery succeeds even when PATH holds no executables.
    process.env.PATH = emptyPathDir;
    if (prevPathWin !== undefined) process.env.Path = emptyPathDir;
    expect(await serviceCredentials.discoverService(root, "host", { verifyOwner: true })).toEqual(
      claimed.handle.serviceFile,
    );
    expect(await serviceCredentials.readServiceFile(root, "host")).toEqual(
      claimed.handle.serviceFile,
    );
    expect(await serviceCredentials.discoverService(root, "host")).toEqual(
      claimed.handle.serviceFile,
    );
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevPathWin === undefined) delete process.env.Path;
    else process.env.Path = prevPathWin;
    await claimed.handle.release();
  }
});

test("claim denial and release revoke only their own shutdown credentials", async () => {
  const root = temp();
  const descriptor = {
    name: "host",
    lane: "installed",
    version: "test",
    port: 53123,
    executablePath: process.execPath,
    shutdown: "/admin/shutdown",
    policy: { evicts: [] },
  };
  const result = await serviceCredentials.claimServiceHost(root, descriptor);
  if (!result.claimed) throw Error(result.reason);
  const { handle } = result;
  const token = reveal(handle.serviceFile.token);
  try {
    expect(diagnosticSecrets.current().has(token)).toBe(true);
    const record = await serviceCredentials.readServiceFile(root, descriptor.name);
    if (!record) throw Error("Missing service receipt");
    const before = diagnosticSecrets.current();
    expect(before.has(token)).toBe(true);
    const denied = await serviceCredentials.claimServiceHost(root, descriptor);
    expect(denied.claimed).toBe(false);
    expect(diagnosticSecrets.current()).toEqual(before);
    expect(
      serviceCredentials.authorizeShutdownFor(handle)({ "x-pe-service-token": token }, null),
    ).toBe(true);
    expect(JSON.stringify(handle)).not.toContain(token);

    const successorToken = "fixture-successor-credential";
    await writeServiceFile(root, descriptor.name, {
      ...record,
      instanceId: "successor",
      token: () => successorToken,
    });
    await handle.release();
    expect(() => reveal(handle.serviceFile.token)).toThrow(TypeError);
    expect(() => reveal(record.token)).toThrow(TypeError);
    const successor = await serviceCredentials.readServiceFile(root, descriptor.name);
    expect(successor?.instanceId).toBe("successor");
    expect(reveal(successor!.token)).toBe(successorToken);
    expect(diagnosticSecrets.current().has(successorToken)).toBe(true);
  } finally {
    await handle.release();
  }
}, 15_000);

const temp = () => {
  const root = mkdtempSync(join(tmpdir(), "pe-binding-"));
  roots.push(root);
  return root;
};

test("the launcher selects a free port, the plugin claims it and records a fatal diagnostic before exit", async () => {
  const root = temp();
  const foreign = createServer((_req, res) => res.end("existing listener"));
  const home = process.env.PE_TOOLS_PRODUCT_HOME;
  process.env.PE_TOOLS_PRODUCT_HOME = root;
  let host: ChildProcess | undefined;
  try {
    foreign.listen(0, "127.0.0.1");
    await once(foreign, "listening");
    const addr = foreign.address();
    if (!addr || typeof addr === "string") throw Error("Expected a loopback port");
    const cwd = join(import.meta.dirname, "..");
    const build = join(root, "fixture");
    const exec = promisify(execFile);
    await exec(
      "dotnet",
      ["build", "scripts/launcher-fixture/LauncherFixture.csproj", "-o", build],
      { cwd },
    );
    const resolvePort = async (preferred: number) =>
      Number(
        (
          await exec("dotnet", [
            join(build, "LauncherFixture.dll"),
            "--resolve-port",
            String(preferred),
          ])
        ).stdout.trim(),
      );
    const port = await resolvePort(addr.port);
    expect(port).toBeGreaterThan(0);
    expect(port).not.toBe(addr.port);
    expect(await resolvePort(port)).toBe(port);

    const cfg = resolveDesktopHostConfig(["--no-revit"]);
    const trigger = join(root, "crash-pid");
    const preload = join(root, "crash.mjs");
    writeFileSync(
      preload,
      `
      import { readFileSync, existsSync } from "node:fs";
      import { isMainThread } from "node:worker_threads";
      const trigger = ${JSON.stringify(trigger)};
      if (isMainThread) setInterval(() => {
        if (existsSync(trigger) && readFileSync(trigger, "utf8") === String(process.pid))
          throw Error("claimed host crash witness");
      }, 50).unref();
    `,
    );
    host = spawn(
      process.execPath,
      ["scripts/run-t3-pe.ts", "--no-web", "--no-revit", "--port", String(port)],
      {
        cwd,
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        env: {
          ...process.env,
          NODE_OPTIONS: [process.env.NODE_OPTIONS, "--import=" + pathToFileURL(preload).href]
            .filter(Boolean)
            .join(" "),
        },
      },
    );
    let log = "";
    const streamStart = performance.now();
    let endedStreams = 0;
    let claim: { pid: number; atMs: number } | undefined;
    let commitWarningMs: number | undefined;
    for (const stream of [host.stdout, host.stderr]) {
      let tail = "";
      stream?.on("data", (chunk) => {
        log = (log + chunk).slice(-6000);
        const text = tail + chunk;
        tail = text.slice(-128);
        const atMs = Math.round(performance.now() - streamStart);
        const claimPid = /pe-host service claim acquired pid=(\d+) port=/.exec(text)?.[1];
        if (!claim && claimPid) claim = { pid: Number(claimPid), atMs };
        if (text.includes("Could not commit fatal diagnostic")) commitWarningMs ??= atMs;
      });
      stream?.once("end", () => endedStreams++);
    }
    const receipt = await wait(
      async () => {
        if (host!.exitCode !== null) throw Error(log);
        return (
          (await serviceCredentials.discoverService(cfg.rootPath, cfg.serviceName)) ?? undefined
        );
      },
      "plugin claim",
      90_000,
    );
    expect(receipt.port).toBe(port);
    expect((await fetch(`http://127.0.0.1:${port}/host/status`)).status).toBe(200);
    expect(await (await fetch(`http://127.0.0.1:${addr.port}/`)).text()).toBe("existing listener");

    writeFileSync(trigger, String(receipt.pid));
    await exited(host, 15_000);
    expect(host.exitCode).toBeGreaterThan(0);
    expect(readFileSync(join(cfg.rootPath, "logs", "host-fatal.jsonl"), "utf8")).toContain(
      "claimed host crash witness",
    );
    using db = new DatabaseSync(desktopPeDbPath(cfg), { readOnly: true });
    const rows = db
      .prepare(
        "SELECT json_extract(payload_json, '$.body.code') AS code FROM host_fact WHERE kind = 'receipt' AND json_extract(payload_json, '$.body.kind') = 'diagnostic'",
      )
      .all();
    // SCT-39: preserve the first assertion's observation before using another connection.
    const firstCodes = ["reading.failed", "process.uncaught"].filter((code) =>
      rows.some((row) => row.code === code),
    );
    try {
      expect(rows).toContainEqual({ code: "process.uncaught" });
    } catch (failure) {
      throw withEvidence(failure, () => {
        const second = observeFatalReceipt(desktopPeDbPath(cfg));
        const complete = endedStreams === 2;
        return {
          checkpoint: "fatal-receipt",
          fatalFileWitness: true,
          firstCodes,
          second,
          secondSeesMissedReceipt:
            second.observation === "ok"
              ? Number(second.counts?.processUncaught) > 0 &&
                !firstCodes.includes("process.uncaught")
              : "unknown",
          hostPid: receipt.pid ?? "unknown",
          hostStart: receipt.processStartUtc ?? "unknown",
          launcherPid: host?.pid ?? "unknown",
          streamCoverage: complete ? "complete" : "unknown",
          claimAcquiredMs: claim?.pid === receipt.pid && claim ? claim.atMs : "unknown",
          commitWarningMs: commitWarningMs ?? (complete ? "absent" : "unknown"),
        };
      });
    }
  } finally {
    if (host?.connected) host.disconnect();
    if (host) await exited(host, 20_000).catch(() => stopOwned(host!));
    if (home === undefined) delete process.env.PE_TOOLS_PRODUCT_HOME;
    else process.env.PE_TOOLS_PRODUCT_HOME = home;
    foreign.closeAllConnections();
    await new Promise<void>((done) => foreign.close(() => done()));
  }
}, 150_000);

// One read-only SQLite statement samples all three receipt kinds before teardown.
const observeFatalReceipt = (path: string) => {
  try {
    using db = new DatabaseSync(path, { readOnly: true, timeout: 0 });
    const counts = db
      .prepare(`
      SELECT
        min(100, count(*) FILTER (WHERE bodyKind = 'usage' AND event = 'app_boot')) AS appBoot,
        min(100, count(*) FILTER (WHERE bodyKind = 'diagnostic' AND code = 'reading.failed')) AS readingFailed,
        min(100, count(*) FILTER (WHERE bodyKind = 'diagnostic' AND code = 'process.uncaught')) AS processUncaught
      FROM (SELECT json_extract(payload_json, '$.body.kind') AS bodyKind,
                   json_extract(payload_json, '$.body.event') AS event,
                   json_extract(payload_json, '$.body.code') AS code
            FROM host_fact WHERE kind = 'receipt')
    `)
      .get();
    return { observation: "ok" as const, counts };
  } catch (error) {
    const code = error instanceof Error && "errcode" in error ? error.errcode : undefined;
    const category = code === 5 || code === 6 ? "busy" : "other";
    return { observation: "failed" as const, category };
  }
};
// Evidence decorates the primary failure; a collection error never replaces it.
const withEvidence = (failure: unknown, collect: () => object) => {
  let record: string;
  try {
    record = JSON.stringify(collect());
  } catch {
    record = '{"checkpoint":"fatal-receipt","evidence":"collection-failed"}';
  }
  if (failure instanceof Error) failure.message += `\nSCT-39 evidence ${record}`;
  return failure;
};
