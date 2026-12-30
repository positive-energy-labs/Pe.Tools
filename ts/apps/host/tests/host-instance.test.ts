import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { startHostInstance } from "../scripts/host-instance.ts";

const module = JSON.stringify(new URL("../scripts/host-instance.ts", import.meta.url).href);
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

test("two Host instances serve at once, know their person, and leave nothing", async () => {
  const [a, b] = await Promise.all([
    startHostInstance({ web: false }),
    startHostInstance({ web: false }),
  ]);
  onTestFinished(async () => void (await Promise.all([a.stop(), b.stop()])));
  expect(a.url).not.toBe(b.url);
  const chosen = join(a.paths.root, "chosen");
  const homes = { body: { user: chosen } };
  await expect(createPeClient(a.url).call("homes.put", homes)).rejects.toThrow(
    "requires a caller context",
  );
  await createPeClient(a.url, a.fetch).call("homes.put", homes);
  const stranger = { method: "PUT", headers: { [HOST_CONTEXT_HEADER]: "stranger" }, body: "{}" };
  expect((await a.fetch("/pe/homes", stranger)).status).toBe(403);
  expect(() => a.fetch(b.url)).toThrow("is not this Host");
  const read = (host: typeof a) => createPeClient(host.url, host.fetch).call("homes.get", {});
  const at = (path: string) => [expect.objectContaining({ tier: "user", path })];
  expect(await read(a)).toMatchObject({ config: { user: chosen }, homes: at(a.paths.home) });
  expect(await read(b)).toMatchObject({ config: {}, homes: at(b.paths.home) });
  expect(JSON.stringify(await read(b))).not.toContain("chosen");
  const outside = mkdtempSync(join(tmpdir(), "pe-instance-outside-"));
  writeFileSync(join(outside, "kept"), "");
  symlinkSync(outside, join(a.paths.home, "link"), "junction");
  const deep = join(a.paths.home, ..."abcdef".split("").map((letter) => letter.repeat(60)));
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, "pack"), "", { mode: 0o444 });
  await a.stop();
  expect(existsSync(join(outside, "kept"))).toBe(true);
  expect([alive(a.pid), existsSync(a.paths.root)]).toEqual([false, false]);
  expect((await b.fetch("/host/status")).status).toBe(200);
  await b.stop();
  expect([alive(b.pid), existsSync(b.paths.root)]).toEqual([false, false]);
}, 240_000);

test("a killed caller takes its Host along, and the next start clears its files", async () => {
  const caller = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { startHostInstance } = await import(${module});
       const { pid, paths } = await startHostInstance({ web: false });
       process.send({ pid, root: paths.root });`,
    ],
    { stdio: ["ignore", "inherit", "inherit", "ipc"] },
  );
  const [{ pid, root }] = (await once(caller, "message")) as [{ pid: number; root: string }];
  expect(alive(pid)).toBe(true);
  caller.kill("SIGKILL");
  await expect.poll(() => alive(pid), { timeout: 20_000 }).toBe(false);
  await (await startHostInstance({ web: false })).stop();
  expect(existsSync(root)).toBe(false);
}, 240_000);

test("a Host that cannot start answers with its own log", async () => {
  const failed = startHostInstance({ web: false, revit: { launchId: "any", stateRoot: "/a;b" } });
  await expect(failed).rejects.toThrow(
    /exited during startup[^]*Host log[^]*cannot contain the session-root separator/,
  );
}, 60_000);
