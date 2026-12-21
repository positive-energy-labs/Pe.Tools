import { afterEach, expect, test, vi } from "vite-plus/test";
import { execFile } from "node:child_process";
import {
  copyFile,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { browserGuardianPlugin } from "../scripts/build-guardian.ts";
import { guardianFileName, assertPackagedProfileAvailable } from "../src/native-guardian.ts";
import { launchGuarded, type Guardian } from "../src/platform.ts";

const { runtime } = vi.hoisted(() => ({ runtime: { directory: null as string | null } }));
vi.mock("@pe/host-contracts/node/service-identity", async (original) => ({
  ...(await original<typeof import("@pe/host-contracts/node/service-identity")>()),
  installedNodeApp: () => (runtime.directory ? { nativeDirectory: runtime.directory } : null),
}));
const roots: string[] = [];
const guardians: Guardian[] = [];
const nodeExecutable = process.execPath;
afterEach(async () => {
  for (const guardian of guardians.splice(0))
    if (guardian.process.exitCode === null && guardian.process.signalCode === null)
      await guardian.stop();
  runtime.directory = null;
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function config(root: string) {
  const directory = join(root, "session");
  const profile = join(root, "profile ü");
  await mkdir(profile, { recursive: true });
  const lock = join(root, "profile.lock");
  await writeFile(lock, "owned-test");
  await writeFile(join(profile, ".pe-browser-owner"), "owned-test");
  return {
    id: "owned-test",
    directory,
    executable: nodeExecutable,
    args: ["-e", "process.exit(0)"],
    profile,
    temporary: true,
    lock,
  };
}

test.skipIf(process.platform === "win32")(
  "POSIX guardian waits for a clean root exit before releasing a retained profile",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pe-guardian-graceful-"));
    roots.push(root);
    const launch = await config(root);
    launch.temporary = false;
    const ready = join(launch.profile, "ready");
    const flushed = join(launch.profile, "flushed");
    launch.args = [
      "-e",
      `const fs = require('node:fs');
       process.on('SIGUSR2', () => setTimeout(() => {
         fs.writeFileSync(process.argv[2], 'saved');
         process.exit(0);
       }, 200));
       fs.writeFileSync(process.argv[1], 'ready');
       setTimeout(() => process.exit(1), 10000);`,
      ready,
      flushed,
    ];
    const guardian = await launchGuarded(launch);
    guardians.push(guardian);
    await expect.poll(() => readFile(ready, "utf8").catch(() => "")).toBe("ready");
    process.kill(guardian.pid, "SIGUSR2");
    await guardian.stop(2000);
    expect(await readFile(flushed, "utf8")).toBe("saved");
    expect(await readdir(root)).not.toContain("profile.lock");
  },
);

test.skipIf(process.platform === "win32").each([true, false])(
  "POSIX guardian reports forced stop and cleans up its process group (temporary=%s)",
  async (temporary) => {
    const root = await mkdtemp(join(tmpdir(), "pe-guardian-forced-"));
    roots.push(root);
    const launch = await config(root);
    launch.temporary = temporary;
    const childFile = join(launch.profile, "descendant");
    launch.args = [
      "-e",
      `const child = require('node:child_process').spawn(process.execPath,
         ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' });
       require('node:fs').writeFileSync(process.argv[1], String(child.pid));
       setTimeout(() => {}, 10000);`,
      childFile,
    ];
    const guardian = await launchGuarded(launch);
    guardians.push(guardian);
    let descendant = "";
    await expect
      .poll(async () => (descendant = await readFile(childFile, "utf8").catch(() => "")))
      .toMatch(/^\d+$/);
    await expect(guardian.stop(1000)).rejects.toMatchObject({
      code: "CleanupFailed",
      message: expect.stringContaining("graceful profile flush is unproven"),
      outcome: "unknown",
    });
    const { stdout } = await promisify(execFile)("ps", ["-A", "-o", "pid=,stat="]);
    const live = stdout.split("\n").filter((row) => {
      const [pid, state] = row.trim().split(/\s+/);
      return (pid === String(guardian.pid) || pid === descendant) && !state?.startsWith("Z");
    });
    expect(live).toEqual([]);
    const remaining = await readdir(root);
    expect(remaining).not.toContain("profile.lock");
    expect(remaining.includes("profile ü")).toBe(!temporary);
  },
);

test.skipIf(process.platform !== "win32")(
  "Installed Node refuses incomplete shared assets without generating or compiling a replacement",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pe-guardian-missing-"));
    roots.push(root);
    const launch = await config(root);
    runtime.directory = root;
    await expect(launchGuarded(launch)).rejects.toMatchObject({
      code: "UnsupportedRuntime",
      outcome: "not-sent",
    });
    expect(await readdir(launch.directory)).toEqual([]);
    await writeFile(join(root, guardianFileName), "incomplete payload");
    await expect(launchGuarded(launch)).rejects.toThrow(`${guardianFileName}.config`);
    expect(await readdir(launch.directory)).toEqual([]);
    expect(await readFile(launch.lock, "utf8")).toBe(launch.id);
  },
);

test.skipIf(process.platform !== "win32")(
  "pack hook delivers a runnable native helper and installed Node joins it without PowerShell or compiler PATH",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pe-guardian-package-"));
    roots.push(root);
    await browserGuardianPlugin(root).closeBundle();
    expect((await readFile(join(root, guardianFileName))).subarray(0, 2).toString()).toBe("MZ");
    expect(await readFile(join(root, guardianFileName + ".config"), "utf8")).toContain(
      "Switch.System.IO.BlockLongPaths=false",
    );
    runtime.directory = root;
    vi.stubGlobal("process", {
      ...process,
      env: { ...process.env, PATH: "" },
    });
    const launch = await config(root);
    await assertPackagedProfileAvailable(launch.profile, launch.directory);
    const guardian = await launchGuarded(launch);
    guardians.push(guardian);
    await guardian.stop();
    expect(await readFile(join(launch.directory, "guardian-cleanup.txt"), "utf8")).toBe("clean");
    expect(await readdir(root)).not.toContain("profile ü");
    expect(await readdir(root)).not.toContain("profile.lock");
    expect(await readdir(launch.directory)).toEqual(
      expect.arrayContaining(["guardian-timeline.jsonl", "guardian-cleanup.txt"]),
    );
    expect(await readdir(launch.directory)).not.toContain(guardianFileName);
    const timeline = (await readFile(join(launch.directory, "guardian-timeline.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(timeline.find((event) => event.phase === "job.empty")).toMatchObject({
      jobActive: 0,
      outstanding: [],
    });
    await unlink(join(root, guardianFileName + ".config"));
    await expect(assertPackagedProfileAvailable(launch.profile, launch.directory)).rejects.toThrow(
      "repair the application payload",
    );
  },
);

test.skipIf(process.platform !== "win32")(
  "prebuilt guardian keeps forced termination a cleanup failure after joining its handles",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pe-guardian-forced-"));
    roots.push(root);
    await browserGuardianPlugin(root).closeBundle();
    runtime.directory = root;
    const launch = await config(root);
    // A process with Chrome's name tests native profile matching without borrowing a user browser.
    launch.executable = join(root, "chrome.exe");
    await copyFile(nodeExecutable, launch.executable);
    launch.args = [
      "-e",
      "setTimeout(() => {}, 60000)",
      "--",
      `--user-data-dir=${launch.profile.replaceAll("\\", "/").toUpperCase()}`,
    ];
    const guardian = await launchGuarded(launch);
    guardians.push(guardian);
    await expect(
      assertPackagedProfileAvailable(launch.profile, launch.directory),
    ).rejects.toMatchObject({
      code: "ProfileBusy",
      outcome: "not-sent",
    });
    await expect(guardian.stop(1000)).rejects.toMatchObject({
      code: "CleanupFailed",
      outcome: "unknown",
    });
    const timeline = await readFile(join(launch.directory, "guardian-timeline.jsonl"), "utf8");
    expect(timeline).toContain('"phase":"job.empty"');
    expect(await readdir(root)).not.toContain("profile ü");
    expect(await readdir(root)).not.toContain("profile.lock");
  },
);
