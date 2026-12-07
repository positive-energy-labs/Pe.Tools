import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { errnoCode } from "./errors.ts";
import { CLOSE_BUDGET_MS } from "./receipts.ts";

const guardianConfig = z.object({
  id: z.string(),
  directory: z.string(),
  executable: z.string(),
  args: z.array(z.string()),
  profile: z.string(),
  temporary: z.boolean(),
  lock: z.string(),
  debuggingPipe: z.boolean().optional(),
});
export type GuardianConfig = z.input<typeof guardianConfig>;

function stopRequest(): Promise<number | undefined> {
  return new Promise((resolve) => {
    let command = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      command += chunk;
      const line = command.indexOf("\n");
      if (line === -1 && command.length < 32) return;
      const match = /^C(\d{1,30})\n/.exec(command);
      resolve(match ? Math.max(1, Math.min(Number(match[1]), CLOSE_BUDGET_MS)) : undefined);
    });
    process.stdin.once("end", () => resolve(undefined));
    process.stdin.once("error", () => resolve(undefined));
    process.stdout.once("error", () => resolve(undefined));
    process.once("SIGTERM", () => resolve(undefined));
    process.once("SIGINT", () => resolve(undefined));
  });
}

const ps = promisify(execFile);

async function terminateGroup(pid: number, deadline: number): Promise<void> {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (errnoCode(error) === "ESRCH") return;
    throw error;
  }
  while (performance.now() < deadline) {
    const { stdout } = await ps("ps", ["-A", "-o", "pgid=,stat="], {
      timeout: Math.max(1, Math.ceil(deadline - performance.now())),
    });
    const active = stdout.split("\n").some((row) => {
      const [group, state] = row.trim().split(/\s+/);
      // A zombie has exited and cannot write to the profile. Its parent owns reaping it.
      return Number(group) === pid && state && !state.startsWith("Z");
    });
    if (!active) return;
    await pause(10);
  }
  throw new Error("Owned process group did not exit within its shutdown budget");
}

async function releaseProfile(config: GuardianConfig): Promise<void> {
  const owned = async (file: string) =>
    (await readFile(file, "utf8").catch((error) => {
      if (errnoCode(error) === "ENOENT") return undefined;
      throw error;
    })) === config.id;
  try {
    if (config.temporary && (await owned(join(config.profile, ".pe-browser-owner"))))
      await rm(config.profile, { recursive: true, force: true });
  } finally {
    if (await owned(config.lock)) await rm(config.lock);
  }
}

export async function runPosixGuardian(configFile: string): Promise<void> {
  const config = guardianConfig.parse(JSON.parse(await readFile(configFile, "utf8")));
  const stop = stopRequest();
  const browser = spawn(config.executable, config.args, {
    detached: true,
    stdio: config.debuggingPipe ? ["ignore", "ignore", "ignore", 3, 4] : "ignore",
  });
  const exited = new Promise<number | null>((resolve) => browser.once("exit", resolve));
  let deadline: number | undefined;
  let result = "clean";
  try {
    try {
      await once(browser, "spawn");
      if (config.debuggingPipe) {
        // Pass CDP through to Chrome without keeping a second copy of each pipe open.
        closeSync(3);
        closeSync(4);
      }
      console.log(browser.pid);
      const budget = await Promise.race([stop, exited.then(() => undefined)]);
      deadline = performance.now() + (budget ?? CLOSE_BUDGET_MS);
      const rootExit =
        browser.exitCode ??
        (budget === undefined
          ? null
          : await Promise.race([exited, pause(budget / 2, null, { ref: false })]));
      if (rootExit !== 0 && (budget !== undefined || !config.temporary))
        result = "Owned browser did not exit cleanly; graceful profile flush is unproven";
    } finally {
      if (browser.pid)
        await terminateGroup(browser.pid, deadline ?? performance.now() + CLOSE_BUDGET_MS);
      await releaseProfile(config);
    }
  } catch (error) {
    result = String(error);
    process.exitCode = 1;
  } finally {
    process.stdin.pause();
    const certificate = join(config.directory, "guardian-cleanup.txt");
    const pending = certificate + ".tmp";
    await writeFile(pending, result);
    await rename(pending, certificate);
  }
}
