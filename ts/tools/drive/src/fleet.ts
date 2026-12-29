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
import { CHECKOUT, git, pidAlive, sleep } from "./env.ts";

export const LOOK_EVERY = 15;
export const TO_CLOSE = 240;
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

export const buildNeedsPayload = (
  capability: string,
  scriptPath: string,
  extraArgs: readonly string[],
  checkout = CHECKOUT,
) => ({
  capability,
  ref: git(["rev-parse", "HEAD"], checkout),
  argv: ["node", relative(checkout, resolve(scriptPath)).replaceAll("\\", "/"), ...extraArgs],
});

export function emitNeedsAndExit(
  capability: string,
  scriptPath = process.argv[1] || "",
  extraArgs = process.argv.slice(2),
): never {
  process.stdout.write(
    `NEEDS ${JSON.stringify(buildNeedsPayload(capability, scriptPath, extraArgs))}\n`,
  );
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

export const computeDeadlineDelayMs = (
  jobEndsEpochSec: number,
  nowEpochSec = Date.now() / 1000,
): number => Math.max(0, Math.round((jobEndsEpochSec - TO_CLOSE - nowEpochSec) * 1000));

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

export const formatJobResultLine = (record: JobVerdictRecord): string =>
  JSON.stringify({
    ...record,
    host: record.host ?? hostname(),
    checkout: record.checkout ?? CHECKOUT,
  });

export const appendJobResult = (resultFile: string, record: JobVerdictRecord): void =>
  appendFileSync(resultFile, `${formatJobResultLine(record)}\n`, "utf8");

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
      release: () => {
        try {
          unlinkSync(path);
        } catch {
          return;
        }
      },
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return null;
    try {
      const m = /process (\d+)/.exec(readFileSync(path, "utf8"));
      if (m && pidAlive(Number(m[1]))) return null;
      unlinkSync(path);
      return holdSessionLock(session, driveName, checkout);
    } catch {
      return null;
    }
  }
}

export const readSessionHolder = (session: string, checkout = CHECKOUT): string => {
  const path = join(checkout, ".artifacts", "drive-sessions", `${session}.lock`);
  return existsSync(path) ? readFileSync(path, "utf8") : "another drive";
};

export async function requireSetupAdmission(
  kind: string,
  waitMinutes = 0,
  checkout = CHECKOUT,
): Promise<void> {
  const deadline = Date.now() + waitMinutes * 60_000;
  for (;;) {
    const r = spawnSync(
      "python",
      [join(checkout, ".agents", "skills", "execute", "machine.py"), "admit", kind, "--json"],
      { encoding: "utf8", timeout: 8000 },
    );
    let refused: string | null = r.error
      ? `HOLD setup: machine admission failed: ${r.error.message}`
      : null;
    if (!refused) {
      try {
        const v = JSON.parse(r.stdout || "{}") as Record<string, unknown>;
        if (r.status !== 0 || v.verdict !== "ADMIT" || v.kind !== kind || "error" in v) {
          refused = `HOLD setup: machine admission refused: ${(r.stdout || "").trim()}`;
        }
      } catch (e) {
        refused = `HOLD setup: machine admission failed: ${String(e)}`;
      }
    }
    if (!refused) return;
    if (Date.now() >= deadline) throw new Failed(refused);
    await sleep(30_000);
  }
}

const IDLE_PS = [
  "$c = @'\nusing System; using System.Runtime.InteropServices;",
  'public static class IdleProbe { [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; } [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO i); [DllImport("kernel32.dll")] public static extern uint GetTickCount(); [DllImport("kernel32.dll")] public static extern uint WTSGetActiveConsoleSessionId(); [DllImport("kernel32.dll")] public static extern bool ProcessIdToSessionId(uint p, out uint s); }\n\'@',
  "Add-Type -TypeDefinition $c; $sid = [uint32]0",
  "if (-not [IdleProbe]::ProcessIdToSessionId([uint32]$PID, [ref]$sid) -or $sid -ne [IdleProbe]::WTSGetActiveConsoleSessionId()) { exit 42 }",
  "$i = New-Object IdleProbe+LASTINPUTINFO; $i.cbSize = 8; if (-not [IdleProbe]::GetLastInputInfo([ref]$i)) { exit 43 }",
  "[Console]::Write(([uint32]([IdleProbe]::GetTickCount() - $i.dwTime)) / 1000.0)",
].join("\n");

export function secondsSinceInput(): number {
  if (process.platform !== "win32") throw new Failed("--when-idle works on Windows only");
  const res = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", IDLE_PS], {
    encoding: "utf8",
    timeout: 8000,
  });
  if (res.status === 42) throw new Failed("this drive is not in the active desktop session");
  if (res.status !== 0) throw new Failed(`Windows idle check failed: ${res.stderr}`);
  const value = Number(res.stdout.trim());
  if (!Number.isFinite(value)) throw new Failed(`Unexpected idle reading: ${res.stdout}`);
  return value;
}

export function parseDriveFlags(argv: readonly string[], envVars: NodeJS.ProcessEnv = process.env) {
  let keepOpen = envVars.PE_KEEP_WARM === "1";
  let reuseSession = envVars.PE_KEEP_WARM === "1";
  let session: string | null = null;
  let whenIdleMinutes: number | null = null;
  const remaining: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--keep") keepOpen = true;
    else if (arg === "--reuse") reuseSession = true;
    else if (arg === "--session" && i + 1 < argv.length) session = argv[++i]!;
    else if (arg === "--when-idle" && i + 1 < argv.length) whenIdleMinutes = Number(argv[++i]!);
    else remaining.push(arg);
  }
  return { keepOpen, reuseSession, session, whenIdleMinutes, remaining };
}
