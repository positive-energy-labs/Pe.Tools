import { spawn, type ChildProcess } from "node:child_process";
import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { BrowserError } from "./errors.ts";
import { windowsGuardianExecutable, assertPackagedProfileAvailable } from "./native-guardian.ts";
import { isSea } from "node:sea";
import { Readable, Writable } from "node:stream";
import { CLOSE_BUDGET_MS } from "./receipts.ts";
import type { PipeEndpoint } from "./cdp.ts";
import { runtimeRoot } from "@pe/runtime/runtime-owner";
import { logChildStreamErrors } from "@pe/runtime/node-child-streams";

import { stateTree } from "@pe/host-contracts/service-identity";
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
            ...(process.platform === "linux" && !isSea() ? [await checkoutChromium()] : []),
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

async function checkoutChromium(): Promise<string> {
  // Playwright resolves its own cache and browser revision. Installed SEA bundles use system Chrome.
  const playwright: typeof import("playwright-core") = await import(
    import.meta.resolve("playwright-core")
  );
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

export async function assertProfileAvailable(profile: string): Promise<void> {
  if (isSea() && process.platform === "win32") {
    await assertPackagedProfileAvailable(profile);
    return;
  }
  let commands: string[] = [];
  if (process.platform === "win32") {
    const source = `[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false);ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe'" | Select-Object -ExpandProperty CommandLine)`;
    commands = await new Promise<string[]>((done, reject) => {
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
  } else if (process.platform === "linux") {
    for (const pid of await readdir("/proc"))
      if (/^\d+$/.test(pid)) {
        try {
          commands.push((await readFile(`/proc/${pid}/cmdline`, "utf8")).replaceAll("\0", " "));
        } catch (error) {
          console.error("platform: asynchronous operation failed", error);
        }
      }
  } else {
    try {
      await access(join(profile, "SingletonLock"));
      throw new BrowserError("ProfileBusy", "Chrome profile has an existing singleton lock", {
        outcome: "not-sent",
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const normalized = resolve(profile).replaceAll("\\", "/").toLowerCase();
  if (
    commands.some(
      (command) => command && command.replaceAll("\\", "/").toLowerCase().includes(normalized),
    )
  )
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
export async function launchGuarded(config: {
  id: string;
  directory: string;
  executable: string;
  args: string[];
  profile: string;
  temporary: boolean;
  lock: string;
  debuggingPipe?: boolean;
}): Promise<Guardian> {
  await mkdir(config.directory, { recursive: true });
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
        join(config.directory, "guardian-cleanup.txt"),
        String(CLOSE_BUDGET_MS),
        ...(config.debuggingPipe ? ["--debugging-pipe"] : []),
      ],
      { detached: true, windowsHide: true, stdio },
    );
  } else {
    const script = join(config.directory, "guardian.mjs");
    await writeFile(
      script,
      `import {spawn} from 'node:child_process';import fs from 'node:fs';const c=JSON.parse(process.argv[2]);const p=spawn(c.executable,c.args,{detached:true,stdio:c.debuggingPipe?['ignore','ignore','ignore',3,4]:'ignore'});console.log(p.pid);let stopped=false;function stop(){if(stopped)return;stopped=true;try{process.kill(-p.pid,'SIGKILL')}catch (error) { console.error("platform: asynchronous operation failed", error); };if(c.temporary&&fs.readFileSync(c.profile+'/.pe-browser-owner','utf8')===c.id)fs.rmSync(c.profile,{recursive:true,force:true});try{if(fs.readFileSync(c.lock,'utf8')===c.id)fs.unlinkSync(c.lock)}catch (error) { console.error("platform: asynchronous operation failed", error); };process.exit()}process.stdin.resume();process.stdin.on('end',stop);process.on('SIGTERM',stop);`,
    );
    child = spawn(process.execPath, [script, JSON.stringify(config)], {
      detached: true,
      stdio,
    });
  }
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
      child.stdin?.end(`C${Math.max(1, Math.ceil(timeoutMs))}\n`);
      if (child.exitCode === null)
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
      if (process.platform === "win32") {
        let result: string;
        try {
          result = await readFile(join(config.directory, "guardian-cleanup.txt"), "utf8");
        } catch (cause) {
          throw new BrowserError(
            "CleanupFailed",
            `Native guardian exited without a cleanup certificate: ${stderr}`,
            { outcome: "unknown", cause },
          );
        }
        if (result !== "clean")
          throw new BrowserError("CleanupFailed", result, { outcome: "unknown" });
      }
    },
  };
}
