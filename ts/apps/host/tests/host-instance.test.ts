import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { fakeSdk, openRevit, sessionCensus } from "../../../tests/isolated-home/fake-sdk.ts";
import { startHostInstance } from "../scripts/host-instance.ts";
import type { Machine } from "@pe/host-contracts/agent";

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
  const read = async (host: typeof a) => (await host.fetch("/pe/homes")).text();
  expect(await read(a)).toContain(a.paths.home);
  expect(await read(b)).toContain(b.paths.home);
  expect(await read(b)).not.toContain(a.paths.root);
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

test.skipIf(process.platform === "win32")(
  "a Host pointed at one Revit session acts on that session alone",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "pe-instance-sdk-"));
    const sdk = fakeSdk(dir);
    const started = "2026-01-02T03:04:05.000Z";
    const revit = (id: string, pid: number) => ({
      ...openRevit({ id, pid, processStartUtc: started }, []),
      sourceRoot: "/another/checkout",
    });
    sdk.say({
      replies: {
        "session list": sessionCensus([revit("mine", 4101), revit("theirs", 4102)]),
        "doc list": { result: { documents: [] } },
      },
    });
    const { PATH } = process.env;
    process.env.PATH = sdk.path;
    onTestFinished(() => void (process.env.PATH = PATH));
    await using host = await startHostInstance({
      web: false,
      revit: { launchId: "mine", stateRoot: join(dir, "state") },
    });
    const { serviceName } = (await (await host.fetch("/host/status")).json()) as {
      serviceName: string;
    };
    const acts = async () => {
      const answer = await host.fetch("/pe/reads/value", {
        method: "POST",
        headers: { "content-type": "application/json", [HOST_RUNTIME_SERVICE_HEADER]: serviceName },
        body: JSON.stringify({ read: "host.resource", args: { kind: "shell" } }),
      });
      const { value } = (await answer.json()) as {
        value: { frames: { domain: string; outcome: { value: Machine } }[] };
      };
      const machine = value.frames.find(({ domain }) => domain === "Machine");
      return machine?.outcome.value.revit.sessions?.map(({ row, attachment }) => [
        row.launchId,
        row.execution?.allowed,
        attachment !== null,
      ]);
    };
    await expect.poll(acts, { timeout: 15_000 }).toEqual([
      ["mine", true, true],
      ["theirs", false, false],
    ]);
  },
  120_000,
);
