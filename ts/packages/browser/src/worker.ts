import { fileURLToPath } from "node:url";
import { BrowserError } from "./errors.ts";

type BrowserWorker = "keeper" | "attached-guardian" | "posix-guardian";
const workerFlag = "--pe-browser-worker";

export function browserWorkerCommand(worker: BrowserWorker, configFile: string) {
  const args = [workerFlag, worker, configFile];
  const extension = import.meta.url.endsWith(".ts")
    ? ".ts"
    : import.meta.url.endsWith(".mjs")
      ? ".mjs"
      : ".js";
  return {
    command: process.execPath,
    args: [fileURLToPath(new URL(`./worker-entry${extension}`, import.meta.url)), ...args],
  };
}

export async function dispatchBrowserWorker(args: readonly string[] = process.argv.slice(2)) {
  if (args[0] !== workerFlag) return false;
  const [, worker, configFile] = args;
  if (
    args.length !== 3 ||
    !configFile ||
    (worker !== "keeper" && worker !== "attached-guardian" && worker !== "posix-guardian")
  )
    throw new BrowserError("InvalidOptions", "Browser worker requires a mode and one config file", {
      outcome: "not-sent",
    });
  if (worker === "keeper") await (await import("./keeper.ts")).runBrowserKeeper(configFile);
  else if (worker === "attached-guardian")
    await (await import("./attached-guardian.ts")).runAttachedGuardian(configFile);
  else await (await import("./posix-guardian.ts")).runPosixGuardian(configFile);
  return true;
}
