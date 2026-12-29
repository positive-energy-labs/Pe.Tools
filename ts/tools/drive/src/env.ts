import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveStateRoot } from "@pe/revit-client/session-discovery";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const CHECKOUT = resolve(THIS_DIR, "../../../..");
export const MODEL_CATALOG_REL = join("models", "catalog.json");
export const ADDIN = "dotnet/Pe.App/Pe.App.csproj";
export const ADDIN_GENERATION = "dotnet/Pe.App.Generation/Pe.App.Generation.csproj";
export const DEV_REVIT_YEAR = "2026";
export const PRODUCT_ID = "Pe.Tools";
export const PRODUCT_SLUG = "PeTools";
export const COPIED = [
  "Pods",
  "Pages",
  ".agents",
  ".claude",
  ".codex",
  ".pea",
  "settings",
  "preferences.json",
  "AGENTS.md",
] as const;
export const NOT_BUILT = ["tools/[!w]*", "docs", "eval", ".agents", "dotnet/*Tests/*"] as const;

export function localInstallRoot(): string {
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  return join(localAppData, "Positive Energy", "Pe.Tools");
}

export interface ModelCopy {
  source: string;
  copy: string;
  sourceSha256: string;
  copySha256: string;
  central?: boolean;
  replaced?: boolean;
}

export interface HostRecord {
  launcher?: number;
  pid?: number;
  port?: number;
  service?: string;
  instanceId?: string;
  owned?: boolean;
}

export interface InstalledIdentity {
  root: string;
  version: string | null;
  manifest: string;
  sdk: string;
  host: string;
  pea: string;
  updater?: string;
  sha256: Record<string, string>;
}

export interface RunState {
  run: string;
  checkout: string;
  home: string;
  docs: string[];
  lane: "dev" | "installed";
  installation: InstalledIdentity | null;
  productHomeIsolated: boolean;
  modelCopies: ModelCopy[];
  ownerRoots: string[];
  ownerBefore: string;
  sessions: string[];
  activeSession?: string;
  host: HostRecord | null;
  web: boolean | string;
  hostOnly: boolean;
  commit: string;
  revitBefore: number[];
  revitPids?: number[];
  serviceBefore?: Record<string, unknown> | null;
  unrelatedServicesBefore?: Record<string, [number, number]>;
  t3Port?: number;
  t3Dir?: string | null;
  devYear?: string;
  snapshot?: boolean;
  reuse?: boolean;
  configuration?: string;
  addinBuilds?: string[] | null;
  browser?: { pid?: number; port?: number };
}

export interface OwnerDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

export interface ProcessInfo {
  ProcessId: number;
  ParentProcessId: number;
  Name: string;
  CommandLine: string;
}

export function runDir(run: string, checkout = CHECKOUT): string {
  return join(checkout, ".artifacts", "accept", run);
}

export function loadRun(run: string, checkout = CHECKOUT): RunState {
  return JSON.parse(readFileSync(join(runDir(run, checkout), "run.json"), "utf8")) as RunState;
}

export function saveRun(run: string, state: RunState, checkout = CHECKOUT): void {
  const target = join(runDir(run, checkout), "run.json");
  mkdirSync(dirname(target), { recursive: true });
  const pending = `${target}.tmp`;
  writeFileSync(pending, JSON.stringify(state, null, 2), "utf8");
  renameSync(pending, target);
}

export function appendRunLog(run: string, text: string, checkout = CHECKOUT): void {
  const stamp = new Date().toISOString().slice(0, 19);
  const line = `- ${stamp} ${text}`;
  process.stdout.write(`${line}\n`);
  const dir = runDir(run, checkout);
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, "LOG.md"), `${line}\n`, "utf8");
}

export function recordCommand(
  run: string,
  entry: {
    argv: string[];
    cwd: string;
    start: string;
    end: string;
    exitCode: number;
    output: string | null;
    source?: string;
  },
  checkout = CHECKOUT,
): void {
  const path = join(runDir(run, checkout), "ev", "commands.jsonl");
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(entry)}\n`, "utf8");
}

export function git(args: readonly string[], cwd = CHECKOUT): string {
  const res = spawnSync("git", [...args], { cwd, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${res.status}): ${res.stderr}`);
  }
  return (res.stdout ?? "").replace(/\r?\n$/, "");
}

export function mainCheckout(cwd = CHECKOUT): string {
  return dirname(git(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd));
}

export function samePath(left: string | null | undefined, right: string): boolean {
  if (!left) return false;
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function valueList(args: readonly string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] === flag) out.push(args[i + 1]!);
  }
  return out;
}

export function sha256File(filePath: string): string {
  const digest = createHash("sha256");
  const fd = openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(1 << 20);
  try {
    for (;;) {
      const read = readSync(fd, buf, 0, buf.length, null);
      if (read === 0) break;
      digest.update(buf.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return digest.digest("hex");
}

export function copyHashed(source: string, target: string): string {
  mkdirSync(dirname(target), { recursive: true });
  const digest = createHash("sha256");
  const rfd = openSync(source, "r");
  const wfd = openSync(target, "w");
  const buf = Buffer.allocUnsafe(1 << 20);
  try {
    for (;;) {
      const read = readSync(rfd, buf, 0, buf.length, null);
      if (read === 0) break;
      const slice = buf.subarray(0, read);
      digest.update(slice);
      writeSync(wfd, slice);
    }
  } finally {
    closeSync(rfd);
    closeSync(wfd);
  }
  const st = statSync(source);
  utimesSync(target, st.atime, st.mtime);
  chmodSync(target, st.mode | 0o200);
  return digest.digest("hex");
}

export function ownerHome(): string {
  return join(homedir(), "Documents", "Pe.Tools");
}

export function createIsolatedHome(ownerDir: string | null, hostOnly: boolean): string {
  const container = mkdtempSync(join(tmpdir(), "pe-accept-"));
  const home = join(container, "Pe.Tools");
  mkdirSync(home, { recursive: true });
  if (hostOnly || !ownerDir) return home;
  const podsRoot = resolve(ownerDir, "Pods");
  for (const name of COPIED) {
    const src = join(ownerDir, name);
    if (!existsSync(src)) continue;
    const dst = join(home, name);
    const st = lstatSync(src);
    if (st.isDirectory()) {
      cpSync(src, dst, {
        recursive: true,
        verbatimSymlinks: true,
        filter: (entryPath) => {
          const base = basename(entryPath);
          if (base === "obj" || base === "bin") return false;
          if (name === "Pods" && base === "output" && dirname(dirname(entryPath)) === podsRoot) {
            return false;
          }
          return true;
        },
      });
    } else if (st.isFile()) {
      copyFileSync(src, dst);
    }
  }
  return home;
}

export function ownerFiles(roots: readonly string[]): Record<string, [number, number]> {
  const files: Record<string, [number, number]> = {};
  const queue = [...roots];
  while (queue.length > 0) {
    const dir = queue.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      try {
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          queue.push(full);
        } else {
          const st = statSync(full);
          files[full] = [st.size, Math.trunc(st.mtimeMs * 1_000_000)];
        }
      } catch {
        continue;
      }
    }
  }
  return files;
}

export function ownerDiff(
  before: Record<string, [number, number]>,
  after: Record<string, [number, number]>,
): OwnerDiff {
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  for (const key of Object.keys(after)) {
    if (!(key in before)) {
      added.push(key);
    } else {
      const b = before[key]!;
      const a = after[key]!;
      if (b[0] !== a[0] || b[1] !== a[1]) changed.push(key);
    }
  }
  for (const key of Object.keys(before)) {
    if (!(key in after)) removed.push(key);
  }
  added.sort();
  removed.sort();
  changed.sort();
  return { added, removed, changed };
}

export function sdkStateRoot(state: Pick<RunState, "lane" | "home">): string | null {
  if (state.lane === "installed" || !state.home) return null;
  return resolveStateRoot(join(state.home, ".local-state", "sdk", "state"));
}

export function buildRunEnv(
  state: Pick<RunState, "lane" | "home">,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...base };
  if (state.lane === "installed") {
    for (const key of [
      "PE_TOOLS_PRODUCT_HOME",
      "PE_TOOLS_SOURCE_ROOT",
      "PE_TOOLS_HOST_SERVICE_NAME",
      "PE_TOOLS_FRONTEND_BASE_URL",
      "PE_TOOLS_HOST_BASE_URL",
      "PE_TOOLS_HOST_EXECUTABLE_PATH",
      "PE_REVIT_STATE_ROOT",
    ]) {
      delete result[key];
    }
    result.PE_LANE = "installed";
  } else {
    result.PE_TOOLS_PRODUCT_HOME = state.home;
    const root = sdkStateRoot(state);
    if (root) result.PE_REVIT_STATE_ROOT = root;
  }
  return result;
}

export async function freePort(): Promise<number> {
  return await new Promise<number>((resolvePort, rejectPort) => {
    const server = createServer();
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

export function pidAlive(pid: number | null | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function listProcesses(): ProcessInfo[] {
  if (process.platform === "win32") {
    const res = spawnSync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress",
      ],
      { encoding: "utf8" },
    );
    if (!res.stdout?.trim()) return [];
    const parsed = JSON.parse(res.stdout) as ProcessInfo | ProcessInfo[];
    return Array.isArray(parsed) ? parsed : [parsed];
  }
  const res = spawnSync("ps", ["-eo", "pid=,ppid=,comm=,args="], { encoding: "utf8" });
  const rows: ProcessInfo[] = [];
  for (const line of (res.stdout ?? "").split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    rows.push({
      ProcessId: Number(parts[0]),
      ParentProcessId: Number(parts[1]),
      Name: parts[2]!,
      CommandLine: parts.slice(3).join(" "),
    });
  }
  return rows;
}

export function ancestorPids(rows: readonly ProcessInfo[], startPid = process.pid): Set<number> {
  const parents = new Map<number, number>();
  for (const row of rows) parents.set(row.ProcessId, row.ParentProcessId);
  const seen = new Set<number>();
  let current: number | undefined = startPid;
  while (current && !seen.has(current)) {
    seen.add(current);
    let parent = parents.get(current);
    if (parent === undefined && current === process.pid) parent = process.ppid;
    current = parent && parent > 0 ? parent : undefined;
  }
  return seen;
}

export function checkoutResidue(rows: readonly ProcessInfo[], checkout = CHECKOUT): ProcessInfo[] {
  const key = checkout.toLowerCase();
  const ancestors = ancestorPids(rows);
  return rows.filter(
    (p) => !ancestors.has(p.ProcessId) && (p.CommandLine || "").toLowerCase().includes(key),
  );
}

export async function cleanHome(state: Pick<RunState, "lane" | "home">): Promise<void> {
  if (state.lane === "installed" || process.env.PE_ACCEPT_KEEP_HOME === "1") return;
  const home = resolve(state.home);
  const container = dirname(home);
  if (
    basename(home) !== "Pe.Tools" ||
    !basename(container).startsWith("pe-accept-") ||
    dirname(container) !== resolve(tmpdir())
  ) {
    return;
  }
  const target =
    process.platform === "win32" && !container.startsWith("\\\\?\\")
      ? container.startsWith("\\\\")
        ? `\\\\?\\UNC\\${container.slice(2)}`
        : `\\\\?\\${container}`
      : container;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      rmSync(target, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!existsSync(container)) return;
      if (attempt === 4) {
        throw new Error(
          `No Revit of this run is left open, but its home stays on disk: ${target} (${String(error)})`,
        );
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

export function isSubpath(child: string, parent: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(`..${sep}`);
}
