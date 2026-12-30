import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test, vi } from "vite-plus/test";
import { PRODUCT_HOME_FILE, startHostInstance } from "../scripts/host-instance.ts";

const module = JSON.stringify(new URL("../scripts/host-instance.ts", import.meta.url).href);
const askForOne = `
  const { openPeDb, peDbSchema } = await import("@pe/host-internal/sqlite");
  const { desktopPeDbPath, resolveDesktopHostConfig } = await import("./src/desktop-config.ts");
  const db = openPeDb(desktopPeDbPath(resolveDesktopHostConfig()));
  const row = { ns: "pod-automations", key: "a:asked/job.ts", value: '{"enabledOverride":true}' };
  db.db.insert(peDbSchema.kv).values(row).run();
  db.close();`;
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

test("a Host runs only the automations its seed asks for, and asks no gateway", async () => {
  let asked = 0;
  const gateway = createServer((_, response) => response.writeHead(503).end(void asked++));
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  onTestFinished(() => void gateway.close());
  const marker = (home: string, pod: string) => join(home, "Pods", pod, "ran");
  const pods = ["asked", "unasked"];
  const host = await startHostInstance({
    web: false,
    seed: ({ home, firm }, env) => {
      const { port } = gateway.address() as AddressInfo;
      mkdirSync(join(firm, "Settings"), { recursive: true });
      const origin = `http://127.0.0.1:${port}`;
      writeFileSync(join(firm, "Settings/aperture.json"), JSON.stringify({ gateway: origin }));
      for (const id of pods) {
        mkdirSync(join(home, "Pods", id), { recursive: true });
        const entrypoints = [{ sourcePath: "job.ts", name: id, everyMinutes: 1 }];
        const pod = { schemaVersion: 2, id, name: id, version: "0.1.0", entrypoints };
        writeFileSync(join(home, "Pods", id, "pod.json"), JSON.stringify(pod));
        const ran = JSON.stringify(marker(home, id));
        writeFileSync(
          join(home, "Pods", id, "job.ts"),
          `import { writeFileSync } from "node:fs";\nwriteFileSync(${ran}, "");\n`,
        );
      }
      execFileSync(process.execPath, ["--input-type=module", "-e", askForOne], {
        cwd: join(import.meta.dirname, ".."),
        env,
      });
    },
  });
  onTestFinished(host.stop);
  await vi.waitFor(() => expect(existsSync(marker(host.paths.home, "asked"))).toBe(true), 90_000);
  const { jobs } = (await createPeClient(host.url, host.fetch).call("operation.call", {
    body: { key: "pod.jobs", request: {} },
  })) as { jobs: Array<{ job: string; last: unknown }> };
  const started = jobs.filter(({ last }) => last !== null).map(({ job }) => job);
  expect(jobs.length).toBeGreaterThan(pods.length);
  expect(started).toEqual(["asked/job.ts"]);
  expect(existsSync(marker(host.paths.home, "unasked"))).toBe(false);
  expect(asked).toBe(0);
}, 150_000);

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
  const failed = startHostInstance({
    web: false,
    seed: (_, env) => void (env.T3CODE_PE_DIR = "/none"),
  });
  await expect(failed).rejects.toThrow(/exited during startup[^]*Host log[^]*bin\.mjs is missing/);
}, 60_000);

test("a Host that is not ready in time says how far it came and leaves its log", async () => {
  const evidence = mkdtempSync(join(tmpdir(), "pe-instance-evidence-"));
  await expect(startHostInstance({ web: false, startupMs: 1_500, evidence })).rejects.toThrow(
    /not ready in 1.5 s[^]*launcher alive, Host process [^]*, first Host line after: /,
  );
  const kept = readdirSync(evidence, { recursive: true, encoding: "utf8" });
  expect(kept.map((file) => file.replace(/\d+/, "N"))).toContain(join("hosts", "N", "host.log"));
}, 60_000);

test("a pinned Host lends its home to one Revit, and a second needs to be a peer", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "pe-instance-state-"));
  const startupDirectory = join(stateRoot, "startup");
  mkdirSync(join(stateRoot, "sessions"));
  mkdirSync(startupDirectory);
  const session = {
    launchId: "lent",
    revitMajorYear: 2026,
    revitProductVersion: "2026.0",
    runtimeTfm: "net8.0-windows",
    shape: "isolated",
    state: "stopped",
    custody: "operator",
    products: [],
    startupDirectory,
    journalPath: join(startupDirectory, "journal.txt"),
    stateRoot,
    createdAtUtc: "2026-01-01T00:00:00Z",
  };
  writeFileSync(join(stateRoot, "sessions", "lent.session.json"), JSON.stringify(session));
  const file = join(startupDirectory, PRODUCT_HOME_FILE);
  const lent = () => JSON.parse(readFileSync(file, "utf8"));
  const start = async (options: Parameters<typeof startHostInstance>[0]) => {
    const instance = await startHostInstance({ web: false, ...options });
    onTestFinished(instance.stop);
    return instance;
  };
  const revit = { launchId: "lent", stateRoot };
  const gone = spawn(process.execPath, ["-e", ""]);
  await once(gone, "exit");
  writeFileSync(file, JSON.stringify({ ownerPid: gone.pid }));

  const sharedRoot = join(stateRoot, "shared");
  const owner = await start({ revit, sharedRoot });
  expect(lent()).toEqual({
    productHome: owner.paths.home,
    sharedRoot: join(sharedRoot, "Software", "Pe.Tools"),
    sourceRoot: join(import.meta.dirname, "../../../.."),
    ownerPid: process.pid,
  });
  const [second, peer, stranger] = await Promise.allSettled([
    start({ revit }),
    start({ revit: { ...revit, peer: true } }),
    start({ revit: { launchId: "unknown", stateRoot } }),
  ]);
  expect(second).toMatchObject({
    reason: { message: expect.stringContaining(`process ${process.pid} started`) },
  });
  expect(stranger).toMatchObject({
    reason: { message: expect.stringContaining("Revit unknown has no session record") },
  });
  expect(peer.status).toBe("fulfilled");
  if (peer.status === "fulfilled") await peer.value.stop();
  expect(lent().productHome).toBe(owner.paths.home);
  await owner.stop();
  expect(existsSync(file)).toBe(false);
}, 240_000);

test("a running Host reports and holds open only its own files", async ({ skip }) => {
  if (process.platform !== "linux") skip("only Linux lists the open files of a process in /proc");
  const { paths, pid, url, fetch, stop } = await startHostInstance({ web: false });
  onTestFinished(stop);
  const pe = createPeClient(url, fetch);
  await pe.call("homes.put", { body: { user: join(paths.root, "chosen") } });
  await pe.call("reads.value", { body: { read: "pods.roster", args: {} } });
  const told = await (await fetch("/host/status")).text();
  const read = (id: number, name: string) => readFileSync(`/proc/${id}/${name}`, "utf8");
  const children = (id: number) => read(id, `task/${id}/children`).match(/\d+/g) ?? [];
  const family = (id: number): number[] => [id, ...children(id).flatMap((at) => family(+at))];
  const roots = (id: number) => read(id, "cmdline").split("--state-root\0")[1] ?? [];
  const sdk = () => family(pid).flatMap(roots);
  await expect.poll(() => sdk().join(), { timeout: 30_000 }).toContain(paths.sdkState);
  const fds = family(pid).map((id) => `/proc/${id}/fd`);
  const open = String(spawnSync("find", [...fds, "-type", "l", "-printf", "%l\\n"]).stdout);
  const seen = [...(told.match(/(?<=")\/[^"]+/g) ?? []), ...sdk(), ...open.trim().split("\n")];
  expect(seen).toEqual(expect.arrayContaining([paths.home, expect.stringMatching(/pe\.db$/)]));
  const system = /^(socket|pipe|anon_inode|\/memfd):|^\/(usr|lib|etc|dev|proc|sys)\//;
  const checkout = join(import.meta.dirname, "../../../..");
  const programs = family(pid).flatMap((id) => {
    const exe = readlinkSync(`/proc/${id}/exe`);
    const cli = /[^\0]*\/pesdk\.cli\/(?=[^\0]*\/pe-sdk\.dll\0)/.exec(read(id, "cmdline"));
    return [...(exe.endsWith("/dotnet") ? [`${dirname(exe)}/`] : []), ...(cli ?? [])];
  });
  expect(new Set(programs).size).toBe(2);
  const ours = [`${paths.root}/`, `${checkout}/`, process.execPath, ...programs];
  const own = (at: string) =>
    system.test(at) || at === checkout || ours.some((root) => at.startsWith(root));
  expect(seen.filter((at) => !own(at))).toEqual([]);
}, 240_000);
