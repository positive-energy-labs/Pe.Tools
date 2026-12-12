import { spawn, type ChildProcess } from "node:child_process";
import { access, mkdir, readFile, readdir, readlink, realpath, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, hostname } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { BrowserError, errnoCode } from "./errors.ts";
import { windowsGuardianExecutable, assertPackagedProfileAvailable } from "./native-guardian.ts";
import { installedNodeApp } from "@pe/host-contracts/node/service-identity";
import { Readable, Writable } from "node:stream";
import { CLOSE_BUDGET_MS } from "./receipts.ts";
import type { PipeEndpoint } from "./cdp.ts";
import { runtimeRoot } from "@pe/runtime/runtime-owner";
import { logChildStreamErrors } from "@pe/runtime/node-child-streams";
import { browserWorkerCommand } from "./worker.ts";
import type { GuardianConfig } from "./posix-guardian.ts";

import { stateTree } from "@pe/host-contracts/node/service-identity";
export const browserHome = (home?: string) => stateTree(home ?? runtimeRoot()).directory("browser");
export const defaultChromeProfile = () =>
  process.platform === "win32"
    ? join(
        process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"),
        "Google",
        "Chrome",
        "User Data",
      )
    : process.platform === "darwin"
      ? join(homedir(), "Library", "Application Support", "Google", "Chrome")
      : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "google-chrome");
export async function chromeExecutable(explicit?: string): Promise<string> {
  const candidates = explicit
    ? [explicit]
    : process.platform === "win32"
      ? [
          join(
            process.env.PROGRAMFILES ?? "C:/Program Files",
            "Google/Chrome/Application/chrome.exe",
          ),
          join(
            process.env["PROGRAMFILES(X86)"] ?? "C:/Program Files (x86)",
            "Microsoft/Edge/Application/msedge.exe",
          ),
        ]
      : process.platform === "darwin"
        ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            ...(process.platform === "linux" ? [checkoutChromium()] : []),
          ];
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return resolve(candidate);
    } catch (error) {
      console.error("platform: asynchronous operation failed", error);
    }
  }
  throw new BrowserError(
    "ExecutableNotFound",
    "Chrome executable not found; supply executablePath",
    { outcome: "not-sent" },
  );
}

function checkoutChromium(): string {
  // Resolve the checkout's Playwright cache through Node's loader. Installed bundles use system Chrome.
  const require = createRequire(import.meta.url);
  const playwright: typeof import("playwright-core") = require("playwright-core");
  return playwright.chromium.executablePath();
}

export async function activeEndpoint(profile: string): Promise<string> {
  // ChromeDevTools/chrome-devtools-mcp BrowserManager.ts: explicit userDataDir discovery.
  // Only this endpoint file is read, never profile credentials or preferences.
  const [port, path] = (await readFile(join(profile, "DevToolsActivePort"), "utf8"))
    .trim()
    .split(/\r?\n/);
  if (
    !/^\d+$/.test(port ?? "") ||
    Number(port) < 1 ||
    Number(port) > 65535 ||
    !path?.startsWith("/devtools/browser/")
  )
    throw new Error("Invalid DevToolsActivePort");
  return `ws://127.0.0.1:${port}${path}`;
}

const linuxBrowserImages = new Set([
  "chrome",
  "chromium",
  "chromium-browser",
  "chrome-headless-shell",
  "headless_shell",
  "msedge",
]);

async function isLinuxBrowser(processDir: string): Promise<boolean> {
  const image = await readlink(join(processDir, "exe"));
  return linuxBrowserImages.has(basename(image).replace(/ \(deleted\)$/, ""));
}

function vanishedOrProtected(code: string | undefined): boolean {
  return code === "ENOENT" || code === "ESRCH" || code === "EACCES" || code === "EPERM";
}

async function linuxSingletonInUse(profile: string): Promise<boolean> {
  // Chromium can rewrite argv as one process-title string. Its singleton gives us an exact
  // profile identity even then. Check the listener as well, since a stale lock can name a reused PID.
  try {
    const lock = await readlink(join(profile, "SingletonLock"));
    const owner = /^(.*)-([1-9]\d*)$/.exec(lock);
    if (!owner || owner[1] !== hostname()) return false;
    const processDir = `/proc/${owner[2]}`;
    if (!(await isLinuxBrowser(processDir))) return false;
    const socket = await realpath(join(profile, "SingletonSocket"));
    const listeners = (await readFile(join(processDir, "net", "unix"), "utf8")).split("\n");
    const inode = listeners
      .map((row) => /^\S+\s+\S+\s+\S+\s+00010000\s+0001\s+01\s+(\d+)\s+(.*)$/.exec(row))
      .find((row) => row?.[2] === socket)?.[1];
    if (!inode) return false;
    const descriptors = join(processDir, "fd");
    for (const fd of await readdir(descriptors)) {
      try {
        if ((await readlink(join(descriptors, fd))) === `socket:[${inode}]`) return true;
      } catch (error) {
        if (!vanishedOrProtected(errnoCode(error))) throw error;
      }
    }
    return false;
  } catch (error) {
    const code = errnoCode(error);
    if (vanishedOrProtected(code) || code === "EINVAL") return false;
    throw error;
  }
}

async function linuxProfileInUse(profile: string): Promise<boolean> {
  // An absent directory cannot be the active browser's canonical profile.
  const canonical = await realpath(profile).catch((error) => {
    if (errnoCode(error) === "ENOENT") return undefined;
    throw error;
  });
  if (!canonical) return false;
  if (await linuxSingletonInUse(canonical)) return true;
  for (const pid of await readdir("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    const processDir = `/proc/${pid}`;
    try {
      const argv = (await readFile(join(processDir, "cmdline"), "utf8")).split("\0");
      const endOfSwitches = argv.indexOf("--");
      const switches = argv.slice(1, endOfSwitches === -1 ? undefined : endOfSwitches);
      const argument = switches.findLast((arg) => /^--?user-data-dir(?:=|$)/.test(arg));
      const equals = argument?.indexOf("=") ?? -1;
      if (argument === undefined || equals === -1 || equals === argument.length - 1) continue;
      if (!(await isLinuxBrowser(processDir))) continue;
      const value = argument.slice(equals + 1);
      const path = isAbsolute(value)
        ? value
        : `${await readlink(join(processDir, "cwd"))}/${value}`;
      if ((await realpath(path)) === canonical) return true;
    } catch (error) {
      // Processes can exit during the census, and other users' executable links are protected.
      if (!vanishedOrProtected(errnoCode(error))) throw error;
    }
  }
  return false;
}

export async function assertProfileAvailable(profile: string): Promise<void> {
  if (process.platform === "win32" && installedNodeApp()) {
    await assertPackagedProfileAvailable(profile);
    return;
  }
  let busy = false;
  if (process.platform === "win32") {
    const source = `[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false);ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe'" | Select-Object -ExpandProperty CommandLine)`;
    const commands = await new Promise<string[]>((done, reject) => {
      const census = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", source],
        { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
      );
      let output = "";
      census.stdout?.on("data", (data) => {
        output += String(data);
      });
      const timer = setTimeout(() => {
        census.kill();
        reject(new Error("Profile process census timed out; launch refused"));
      }, 10000);
      census.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      census.once("exit", (code) => {
        clearTimeout(timer);
        if (code !== 0) reject(new Error("Profile process census failed; launch refused"));
        else {
          try {
            done(JSON.parse(output));
          } catch (error) {
            reject(error);
          }
        }
      });
    });
    const normalized = resolve(profile).replaceAll("\\", "/").toLowerCase();
    busy = commands.some(
      (command) => command && command.replaceAll("\\", "/").toLowerCase().includes(normalized),
    );
  } else if (process.platform === "linux") {
    busy = await linuxProfileInUse(profile);
  } else {
    try {
      await access(join(profile, "SingletonLock"));
      throw new BrowserError("ProfileBusy", "Chrome profile has an existing singleton lock", {
        outcome: "not-sent",
      });
    } catch (error) {
      if (errnoCode(error) !== "ENOENT") throw error;
    }
  }
  if (busy)
    throw new BrowserError("ProfileBusy", "Chrome already uses the requested profile; use attach", {
      outcome: "not-sent",
    });
}

const quoteWindows = (arg: string) =>
  `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
/** Start a Windows process outside every job of this process; returns its pid. See Guardian.cs. */
export async function createOutsideJob(
  directory: string,
  command: string,
  args: string[],
): Promise<number> {
  const guardian = await windowsGuardianExecutable(directory);
  const line = [command, ...args].map(quoteWindows).join(" ");
  return new Promise<number>((accept, reject) => {
    const child = spawn(guardian, ["--create-outside-job", process.cwd(), line], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    logChildStreamErrors("Browser job launcher", child, reject);
    let output = "";
    child.stdout.on("data", (chunk) => (output += String(chunk)));
    child.stderr.on("data", (chunk) => (output += String(chunk)));
    child.once("error", reject);
    child.once("exit", (code) => {
      const pid = Number(output.trim());
      if (code === 0 && Number.isInteger(pid) && pid > 0) accept(pid);
      else
        reject(
          new BrowserError(
            "LaunchFailed",
            `Keeper could not start outside the caller job: ${output}`,
            {
              outcome: "not-sent",
            },
          ),
        );
    });
  });
}
export interface Guardian {
  process: ChildProcess;
  pid: number;
  debugging?: PipeEndpoint;
  stop(timeoutMs?: number): Promise<void>;
}
export async function launchGuarded(config: GuardianConfig): Promise<Guardian> {
  await mkdir(config.directory, { recursive: true });
  const certificate = join(config.directory, "guardian-cleanup.txt");
  const stdio: "pipe"[] = config.debuggingPipe
    ? ["pipe", "pipe", "pipe", "pipe", "pipe"]
    : ["pipe", "pipe", "pipe"];
  let child: ChildProcess;
  if (process.platform === "win32") {
    const executable = await windowsGuardianExecutable(config.directory);
    // libuv's Windows child job must not kill the guardian with its keeper.
    child = spawn(
      executable,
      [
        config.executable,
        [config.executable, ...config.args].map(quoteWindows).join(" "),
        config.id,
        config.profile,
        String(config.temporary),
        config.lock,
        certificate,
        String(CLOSE_BUDGET_MS),
        ...(config.debuggingPipe ? ["--debugging-pipe"] : []),
      ],
      { detached: true, windowsHide: true, stdio },
    );
  } else {
    const file = join(config.directory, "posix-guardian.json");
    await writeFile(file, JSON.stringify(config), { mode: 0o600 });
    const worker = browserWorkerCommand("posix-guardian", file);
    child = spawn(worker.command, worker.args, {
      detached: true,
      stdio,
    });
  }
  logChildStreamErrors("Browser guardian", child);
  let stderr = "";
  child.stderr?.on("data", (data) => {
    stderr = (stderr + String(data)).slice(-8000);
  });
  const pid = await new Promise<number>((accept, reject) => {
    let text = "";
    const timer = setTimeout(() => {
      child.stdin?.end();
      reject(new Error(`Guardian startup timed out: ${stderr}`));
    }, 15000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Guardian exited ${code}: ${stderr}`));
    });
    child.stdout?.on("data", (data) => {
      text += String(data);
      const match = text.match(/(?:^|\n)(\d+)\r?\n/);
      if (match) {
        clearTimeout(timer);
        accept(Number(match[1]));
      }
    });
  });
  const [, , , writable, readable] = child.stdio;
  const debugging =
    readable instanceof Readable && writable instanceof Writable
      ? { readable, writable }
      : undefined;
  return {
    process: child,
    pid,
    debugging,
    stop: async (timeoutMs = CLOSE_BUDGET_MS) => {
      if (child.exitCode === null && child.signalCode === null) {
        child.stdin?.end(`C${Math.max(1, Math.ceil(timeoutMs))}\n`);
        await new Promise<void>((accept, reject) => {
          const timer = setTimeout(
            () =>
              reject(
                new BrowserError(
                  "CleanupTimeout",
                  `Native guardian did not finish within its ${timeoutMs}ms shutdown budget`,
                  { outcome: "unknown" },
                ),
              ),
            timeoutMs + 1000,
          );
          child.once("exit", () => {
            clearTimeout(timer);
            accept();
          });
        });
      }
      let result: string;
      try {
        result = await readFile(certificate, "utf8");
      } catch (cause) {
        throw new BrowserError(
          "CleanupFailed",
          `Native guardian exited without a cleanup certificate: ${stderr}`,
          { outcome: "unknown", cause },
        );
      }
      if (result !== "clean")
        throw new BrowserError("CleanupFailed", result, { outcome: "unknown" });
    },
  };
}
