import { serviceFilePath, serviceCredentials } from "@pe/host-contracts/node/service-credentials";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vite-plus/test";

import { hostServiceName } from "@pe/host-contracts/node/service-identity";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";

test("dev takeover keeps the incumbent serving until the SDK claim can proceed", async () => {
  const state = mkdtempSync(join(tmpdir(), "pe-host-takeover-"));
  const previousLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = state;
  const name = `${hostServiceName("dev", resolve(import.meta.dirname, "../../../.."))}-no-revit`;
  const appBase = resolveDesktopHostConfig().rootPath;
  const serviceDir = join(appBase, "state", "service");
  const lockPath = join(serviceDir, `${name}.lock`);
  const children: ChildProcess[] = [];
  const health = (url: string) =>
    fetch(`${url}/host/status`, { signal: AbortSignal.timeout(2_000) })
      .then((response) => response.status)
      .catch(() => 0);
  const occupied = createServer();
  const launch = (takeOver: boolean, port?: number) => {
    const child = spawn(
      process.execPath,
      [
        "scripts/run-t3-pe.ts",
        "--no-web",
        "--no-revit",
        ...(takeOver ? ["--take-over-host"] : []),
        ...(port ? ["--port", String(port)] : []),
      ],
      {
        cwd: resolve(import.meta.dirname, ".."),
        env: {
          ...process.env,
          PE_LANE: "dev",
          PE_SERVICE_LEASE_PATH: undefined,
          PE_SERVICE_LEASE_TOKEN: undefined,
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    children.push(child);
    let output = "";
    child.stdout?.on("data", (data) => (output += String(data)));
    child.stderr?.on("data", (data) => (output += String(data)));
    return { child, output: () => output };
  };
  // Allow the real T3 server to initialize its checkout database before plugin registration.
  const start = 120_000;
  try {
    const first = launch(false);
    let incumbent = await serviceCredentials.readServiceFile(appBase, name);
    await expect
      .poll(
        async () => {
          incumbent = await serviceCredentials.readServiceFile(appBase, name);
          return incumbent?.pid;
        },
        { timeout: start },
      )
      .toSatisfy(
        (pid) => typeof pid === "number" && first.output().includes(`Plugin host pid=${pid}\n`),
      );
    const oldUrl = `http://127.0.0.1:${incumbent!.port}`;
    await expect.poll(() => health(oldUrl), { timeout: 15_000 }).toBe(200);

    occupied.listen(0, "127.0.0.1");
    await once(occupied, "listening");
    const address = occupied.address();
    if (!address || typeof address === "string") throw Error("Expected TCP address");
    const receiptPath = serviceFilePath(appBase, name);
    const originalReceipt = readFileSync(receiptPath, "utf8");
    const refused = launch(true, address.port);
    await once(refused.child, "exit");
    expect(refused.child.exitCode).toBe(1);
    expect(refused.output()).toContain("EADDRINUSE");
    expect(readFileSync(receiptPath, "utf8") === originalReceipt).toBe(true);
    expect(await health(oldUrl)).toBe(200);
    await new Promise<void>((done) => occupied.close(() => done()));

    // This supervisor dies without releasing its lease. The waiter must recover it itself.
    const holder = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import { writeFileSync } from "node:fs";
      import { randomUUID } from "node:crypto";
      const lease = { pid: process.pid, token: randomUUID(), acquiredUtc: new Date().toISOString() };
      writeFileSync(process.argv[1], JSON.stringify(lease), {flag: "wx"});
      process.send("locked");
      process.stdin.resume();
    `,
        lockPath,
      ],
      { stdio: ["pipe", "ignore", "inherit", "ipc"] },
    );
    children.push(holder);
    await once(holder, "message");
    const second = launch(true, address.port);
    await expect
      .poll(() => second.output(), { timeout: 30_000 })
      .toContain("Waiting for checkout supervisor lease");
    expect(JSON.parse(readFileSync(lockPath, "utf8")).pid).toBe(holder.pid);
    expect(await health(oldUrl)).toBe(200);
    const dead = once(holder, "exit");
    holder.kill();
    await dead;
    let successor = await serviceCredentials.readServiceFile(appBase, name);
    await expect
      .poll(
        async () => {
          successor = await serviceCredentials.readServiceFile(appBase, name);
          return successor?.pid;
        },
        { timeout: 30_000 },
      )
      .toSatisfy(
        (pid) => typeof pid === "number" && second.output().includes(`Plugin host pid=${pid}\n`),
      );
    expect(successor!.port).toBe(address.port);
    await expect.poll(() => first.child.exitCode, { timeout: 15_000 }).toBe(0);
    await expect
      .poll(() => health(`http://127.0.0.1:${successor!.port}`), { timeout: 15_000 })
      .toBe(200);
  } finally {
    if (occupied.listening) occupied.close();
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill();
        await exited;
      }
    }
    rmSync(lockPath, { force: true });
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalAppData;
    rmSync(state, { recursive: true, force: true });
  }
}, 300_000);
