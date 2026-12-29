import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join, relative, resolve } from "node:path";
import { CHECKOUT, git } from "./env.ts";

export const LOOK_EVERY = 15;
export const TO_CLOSE = 240;
export const TO_LAUNCH = 120;
export const NO_THREAD = "a fleet job without a thread";

export class Failed extends Error {
  readonly did: string;
  readonly output: string;
  readonly codes: readonly string[];

  constructor(why: string, did = "", output = "", codes: readonly string[] = []) {
    super(why);
    this.name = "Failed";
    this.did = did;
    this.output = output;
    this.codes = codes;
  }
}

export class Deferred extends Error {
  constructor(why: string) {
    super(why);
    this.name = "Deferred";
  }
}

export interface NeedsPayload {
  capability: string;
  ref: string;
  argv: string[];
}

export function buildNeedsPayload(
  capability: string,
  scriptPath: string,
  extraArgs: readonly string[],
  checkout = CHECKOUT,
): NeedsPayload {
  const rel = relative(checkout, resolve(scriptPath)).replaceAll("\\", "/");
  return {
    capability,
    ref: git(["rev-parse", "HEAD"], checkout),
    argv: ["node", rel, ...extraArgs],
  };
}

export function emitNeedsAndExit(
  capability: string,
  scriptPath = process.argv[1] || "",
  extraArgs = process.argv.slice(2),
): never {
  const payload = buildNeedsPayload(capability, scriptPath, extraArgs);
  process.stdout.write(`NEEDS ${JSON.stringify(payload)}\n`);
  process.exit(5);
}

export function maybeReexecWithSdkSource(): void {
  if (process.platform !== "win32" || "RestoreConfigFile" in process.env) return;
  const res = spawnSync(
    "python",
    [
      join(CHECKOUT, "tools", "workstation.py"),
      "with-sdk-source",
      "--",
      process.execPath,
      ...process.argv.slice(1),
    ],
    { stdio: "inherit" },
  );
  process.exit(res.status ?? 1);
}

export function computeDeadlineDelayMs(
  jobEndsEpochSec: number,
  nowEpochSec = Date.now() / 1000,
): number {
  return Math.max(0, Math.round((jobEndsEpochSec - TO_CLOSE - nowEpochSec) * 1000));
}

export interface JobVerdictRecord {
  check: string;
  run: string;
  commit: string;
  edited: boolean;
  verdict: "PASS" | "FAIL";
  failure: string | null;
  knownFaults: readonly { fault: string; step: number; name: string }[];
  reusedRevit: boolean;
  seconds: number;
  host?: string;
  checkout?: string;
  runDir: string;
  teardown: string;
  steps: readonly { name: string; ok: boolean; seconds: number }[];
}

export function formatJobResultLine(record: JobVerdictRecord): string {
  return JSON.stringify({
    ...record,
    host: record.host ?? hostname(),
    checkout: record.checkout ?? CHECKOUT,
  });
}

export function appendJobResult(resultFile: string, record: JobVerdictRecord): void {
  appendFileSync(resultFile, `${formatJobResultLine(record)}\n`, "utf8");
}

export interface SessionLock {
  path: string;
  release(): void;
}

export function holdSessionLock(
  session: string,
  driveName: string,
  checkout = CHECKOUT,
): SessionLock | null {
  const dir = join(checkout, ".artifacts", "drive-sessions");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${session}.lock`);
  try {
    const fd = openSync(path, "wx");
    try {
      writeFileSync(fd, `drive ${driveName}, process ${process.pid}`, "utf8");
    } finally {
      closeSync(fd);
    }
    return {
      path,
      release() {
        try {
          unlinkSync(path);
        } catch {
          return;
        }
      },
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      try {
        const text = readFileSync(path, "utf8");
        const m = /process (\d+)/.exec(text);
        const ownerPid = m ? Number(m[1]) : 0;
        if (ownerPid > 0) {
          try {
            process.kill(ownerPid, 0);
            return null;
          } catch (killErr) {
            if ((killErr as NodeJS.ErrnoException).code === "EPERM") return null;
          }
        }
        unlinkSync(path);
        return holdSessionLock(session, driveName, checkout);
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function readSessionHolder(session: string, checkout = CHECKOUT): string {
  const path = join(checkout, ".artifacts", "drive-sessions", `${session}.lock`);
  return existsSync(path) ? readFileSync(path, "utf8") : "another drive";
}

export function admissionRefusal(kind: string, checkout = CHECKOUT): string | null {
  const script = join(checkout, ".agents", "skills", "execute", "machine.py");
  const reading = spawnSync("python", [script, "admit", kind, "--json"], {
    encoding: "utf8",
    timeout: 8000,
  });
  if (reading.error) {
    return `HOLD setup: machine admission failed: ${reading.error.message}`;
  }
  try {
    const verdict = JSON.parse(reading.stdout || "{}") as Record<string, unknown>;
    if (
      reading.status !== 0 ||
      verdict.verdict !== "ADMIT" ||
      verdict.kind !== kind ||
      "error" in verdict
    ) {
      return `HOLD setup: machine admission refused: ${(reading.stdout || "").trim()}`;
    }
    return null;
  } catch (error) {
    return `HOLD setup: machine admission failed: ${String(error)}`;
  }
}

export async function requireSetupAdmission(
  kind: string,
  waitMinutes = 0,
  checkout = CHECKOUT,
): Promise<void> {
  const deadline = Date.now() + waitMinutes * 60_000;
  for (;;) {
    const refused = admissionRefusal(kind, checkout);
    if (!refused) return;
    if (Date.now() >= deadline) throw new Failed(refused);
    await new Promise((r) => setTimeout(r, 30_000));
  }
}

export function secondsSinceInput(): number {
  if (process.platform !== "win32") {
    throw new Failed("--when-idle works on Windows only");
  }
  const ps = [
    "$code = @'",
    "using System; using System.Runtime.InteropServices;",
    "public static class IdleProbe {",
    "  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }",
    '  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO info);',
    '  [DllImport("kernel32.dll")] public static extern uint GetTickCount();',
    '  [DllImport("kernel32.dll")] public static extern uint WTSGetActiveConsoleSessionId();',
    '  [DllImport("kernel32.dll")] public static extern bool ProcessIdToSessionId(uint pid, out uint sid);',
    "}",
    "'@",
    "Add-Type -TypeDefinition $code",
    "$sid = [uint32]0",
    "if (-not [IdleProbe]::ProcessIdToSessionId([uint32]$PID, [ref]$sid) -or $sid -ne [IdleProbe]::WTSGetActiveConsoleSessionId()) { exit 42 }",
    "$info = New-Object IdleProbe+LASTINPUTINFO; $info.cbSize = 8",
    "if (-not [IdleProbe]::GetLastInputInfo([ref]$info)) { exit 43 }",
    "[Console]::Write(([uint32]([IdleProbe]::GetTickCount() - $info.dwTime)) / 1000.0)",
  ].join("\n");
  const res = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], {
    encoding: "utf8",
    timeout: 8000,
  });
  if (res.status === 42) {
    throw new Failed(
      "this drive is not in the desktop session a person uses, so it cannot see whether they are here",
    );
  }
  if (res.status !== 0) {
    throw new Failed(`Windows did not say when it last had input: ${res.stderr}`);
  }
  const value = Number(res.stdout.trim());
  if (!Number.isFinite(value)) throw new Failed(`Unexpected idle reading: ${res.stdout}`);
  return value;
}

export function requireCli(name: string, timeoutMs = 10_000): string {
  const hint = `${name} CLI is unavailable or blocked on this host; Pea live drives must target --needs windows (kp-pc)`;
  const done = spawnSync(name, ["--version"], {
    encoding: "utf8",
    timeout: timeoutMs,
    shell: process.platform === "win32",
  });
  if (done.error) {
    throw new Failed(`${hint} (${name}: ${done.error.message})`);
  }
  if (done.status !== 0) {
    const detail = (done.stderr || done.stdout || "").trim();
    throw new Failed(`${hint} (${name} --version exited ${done.status})`, "", detail);
  }
  return name;
}

export interface ParsedDriveFlags {
  keepOpen: boolean;
  reuseSession: boolean;
  session: string | null;
  whenIdleMinutes: number | null;
  remaining: string[];
}

export function parseDriveFlags(
  argv: readonly string[],
  envVars: NodeJS.ProcessEnv = process.env,
): ParsedDriveFlags {
  let keepOpen = envVars.PE_KEEP_WARM === "1";
  let reuseSession = envVars.PE_KEEP_WARM === "1";
  let session: string | null = null;
  let whenIdleMinutes: number | null = null;
  const remaining: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--keep") {
      keepOpen = true;
    } else if (arg === "--reuse") {
      reuseSession = true;
    } else if (arg === "--session" && i + 1 < argv.length) {
      session = argv[i + 1]!;
      i += 1;
    } else if (arg === "--when-idle" && i + 1 < argv.length) {
      whenIdleMinutes = Number(argv[i + 1]!);
      i += 1;
    } else {
      remaining.push(arg);
    }
  }
  return { keepOpen, reuseSession, session, whenIdleMinutes, remaining };
}
