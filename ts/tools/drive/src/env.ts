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
} from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveStateRoot } from "@positive-energy/revit-client/session-discovery";

export const CHECKOUT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
export const ADDIN = "dotnet/Pe.App/Pe.App.csproj";
export const ADDIN_GENERATION = "dotnet/Pe.App.Generation/Pe.App.Generation.csproj";
export const DEV_REVIT_YEAR = "2026";
export const PRODUCT_ID = "Pe.Tools";
export const PRODUCT_SLUG = "PeTools";
export const NOT_BUILT = ["tools/[!w]*", "docs", "eval", ".agents", "dotnet/*Tests/*"] as const;
const COPIED = [
  "Pods",
  "Pages",
  ".agents",
  ".claude",
  ".codex",
  ".pea",
  "settings",
  "preferences.json",
  "AGENTS.md",
];
const INSTALLED_UNSET = [
  "PE_TOOLS_PRODUCT_HOME",
  "PE_TOOLS_SOURCE_ROOT",
  "PE_TOOLS_HOST_SERVICE_NAME",
  "PE_TOOLS_FRONTEND_BASE_URL",
  "PE_TOOLS_HOST_BASE_URL",
  "PE_TOOLS_HOST_EXECUTABLE_PATH",
  "PE_REVIT_STATE_ROOT",
];

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export const localInstallRoot = (): string =>
  join(
    process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"),
    "Positive Energy",
    "Pe.Tools",
  );

export interface ModelCopy {
  source: string;
  copy: string;
  sourceSha256: string;
  copySha256: string;
  replaced?: boolean;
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
  host: {
    launcher?: number;
    pid?: number;
    port?: number;
    service?: string;
    instanceId?: string;
    owned?: boolean;
  } | null;
  web: boolean | string;
  hostOnly: boolean;
  commit: string;
  revitBefore: number[];
  revitPids?: number[];
  serviceBefore?: { pid?: number; port?: number } | null;
  unrelatedServicesBefore?: Record<string, [number, number]>;
  t3Port?: number;
  t3Dir?: string | null;
  devYear?: string;
  snapshot?: boolean;
  reuse?: boolean;
  configuration?: string;
  addinBuilds?: string[] | null;
  browser?: { pid?: number };
}

export interface ProcessInfo {
  ProcessId: number;
  ParentProcessId: number;
  Name: string;
  CommandLine: string;
}

export const runDir = (run: string, checkout = CHECKOUT): string =>
  join(checkout, ".artifacts", "accept", run);
export const loadRun = (run: string, checkout = CHECKOUT): RunState =>
  JSON.parse(readFileSync(join(runDir(run, checkout), "run.json"), "utf8")) as RunState;

export function saveRun(run: string, state: RunState, checkout = CHECKOUT): void {
  const target = join(runDir(run, checkout), "run.json");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(`${target}.tmp`, JSON.stringify(state, null, 2), "utf8");
  renameSync(`${target}.tmp`, target);
}

export function appendRunLog(run: string, text: string, checkout = CHECKOUT): void {
  const line = `- ${new Date().toISOString().slice(0, 19)} ${text}`;
  process.stdout.write(`${line}\n`);
  mkdirSync(runDir(run, checkout), { recursive: true });
  appendFileSync(join(runDir(run, checkout), "LOG.md"), `${line}\n`, "utf8");
}

export function recordCommand(
  run: string,
  entry: Record<string, unknown>,
  checkout = CHECKOUT,
): void {
  const path = join(runDir(run, checkout), "ev", "commands.jsonl");
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(entry)}\n`, "utf8");
}

export function git(args: readonly string[], cwd = CHECKOUT): string {
  const res = spawnSync("git", [...args], { cwd, encoding: "utf8" });
  if (res.status !== 0)
    throw new Error(`git ${args.join(" ")} failed (${res.status}): ${res.stderr}`);
  return (res.stdout ?? "").replace(/[\r\n]+$/, "");
}

export const mainCheckout = (cwd = CHECKOUT): string =>
  dirname(git(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd));
export const samePath = (left: string | null | undefined, right: string): boolean => {
  if (!left) return false;
  const [a, b] = [resolve(left), resolve(right)];
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
};
export const valueList = (args: readonly string[], flag: string): string[] =>
  args.flatMap((a, i) => (a === flag && i + 1 < args.length ? [args[i + 1]!] : []));

export function sha256File(filePath: string): string {
  const digest = createHash("sha256");
  const fd = openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(1 << 20);
  try {
    for (
      let n = readSync(fd, buf, 0, buf.length, null);
      n > 0;
      n = readSync(fd, buf, 0, buf.length, null)
    )
      digest.update(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return digest.digest("hex");
}

export function copyHashed(source: string, target: string): string {
  mkdirSync(dirname(target), { recursive: true });
  const hash = sha256File(source);
  copyFileSync(source, target);
  const st = statSync(source);
  utimesSync(target, st.atime, st.mtime);
  chmodSync(target, st.mode | 0o200);
  return hash;
}

let cachedDocsDir: string | null = null;
export function ownerHome(): string {
  if (!cachedDocsDir) {
    const ps =
      process.platform === "win32"
        ? spawnSync(
            "powershell",
            [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              "[Environment]::GetFolderPath('MyDocuments')",
            ],
            { encoding: "utf8", timeout: 8000 },
          )
        : null;
    cachedDocsDir = (ps?.status === 0 ? ps.stdout.trim() : "") || join(homedir(), "Documents");
  }
  return join(cachedDocsDir, "Pe.Tools");
}

export function createIsolatedHome(ownerDir: string | null, hostOnly: boolean): string {
  const home = join(mkdtempSync(join(tmpdir(), "pe-accept-")), "Pe.Tools");
  mkdirSync(home, { recursive: true });
  if (hostOnly || !ownerDir) return home;
  const podsRoot = resolve(ownerDir, "Pods");
  for (const name of COPIED) {
    const src = join(ownerDir, name);
    if (!existsSync(src)) continue;
    const st = lstatSync(src);
    if (st.isDirectory()) {
      cpSync(src, join(home, name), {
        recursive: true,
        verbatimSymlinks: true,
        filter: (p) => {
          const b = basename(p);
          return (
            b !== "obj" &&
            b !== "bin" &&
            !(name === "Pods" && b === "output" && dirname(dirname(p)) === podsRoot)
          );
        },
      });
    } else if (st.isFile()) copyFileSync(src, join(home, name));
  }
  return home;
}

export function walkFileStats(
  roots: readonly string[],
  relBase?: string,
): Record<string, [number, number]> {
  const entries: Array<[string, [number, number]]> = [];
  const queue = [...roots];
  while (queue.length > 0) {
    let dirEntries;
    try {
      dirEntries = readdirSync(queue.pop()!, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of dirEntries) {
      if (e.isSymbolicLink()) continue;
      const full = join(e.parentPath, e.name);
      try {
        if (e.isDirectory()) queue.push(full);
        else {
          const st = statSync(full, { bigint: true });
          const key = relBase ? full.slice(relBase.length + 1).replaceAll("\\", "/") : full;
          entries.push([key, [Number(st.size), Number(st.mtimeNs)]]);
        }
      } catch {
        continue;
      }
    }
  }
  return Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)));
}

export const ownerFiles = (roots: readonly string[]): Record<string, [number, number]> =>
  walkFileStats(roots);
export const ownerDiff = (
  before: Record<string, [number, number]>,
  after: Record<string, [number, number]>,
) => ({
  added: Object.keys(after)
    .filter((k) => !(k in before))
    .sort(),
  removed: Object.keys(before)
    .filter((k) => !(k in after))
    .sort(),
  changed: Object.keys(after)
    .filter(
      (k) => k in before && (before[k]![0] !== after[k]![0] || before[k]![1] !== after[k]![1]),
    )
    .sort(),
});

export const sdkStateRoot = (state: Pick<RunState, "lane" | "home">): string | null =>
  state.lane === "installed" || !state.home
    ? null
    : resolveStateRoot(join(state.home, ".local-state", "sdk", "state"));

export function buildRunEnv(
  state: Pick<RunState, "lane" | "home">,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  if (state.lane === "installed") {
    for (const k of INSTALLED_UNSET) delete env[k];
    env.PE_LANE = "installed";
  } else {
    env.PE_TOOLS_PRODUCT_HOME = state.home;
    const root = sdkStateRoot(state);
    if (root) env.PE_REVIT_STATE_ROOT = root;
  }
  return env;
}

export const freePort = (): Promise<number> =>
  new Promise((res, rej) => {
    const s = createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => res(typeof a === "object" && a ? a.port : 0));
    });
  });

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
    const p = JSON.parse(res.stdout) as ProcessInfo | ProcessInfo[];
    return Array.isArray(p) ? p : [p];
  }
  return (spawnSync("ps", ["-eo", "pid=,ppid=,comm=,args="], { encoding: "utf8" }).stdout ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim().split(/\s+/))
    .filter((p) => p.length >= 3)
    .map((p) => ({
      ProcessId: Number(p[0]),
      ParentProcessId: Number(p[1]),
      Name: p[2]!,
      CommandLine: p.slice(3).join(" "),
    }));
}

export function checkoutResidue(rows: readonly ProcessInfo[], checkout = CHECKOUT): ProcessInfo[] {
  const parents = new Map(rows.map((r) => [r.ProcessId, r.ParentProcessId]));
  const ancestors = new Set<number>();
  for (let cur: number | undefined = process.pid; cur && !ancestors.has(cur); ) {
    ancestors.add(cur);
    const next: number | undefined =
      parents.get(cur) ?? (cur === process.pid ? process.ppid : undefined);
    cur = next && next > 0 ? next : undefined;
  }
  const key = checkout.toLowerCase();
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
  )
    return;
  const target =
    process.platform === "win32" && !container.startsWith("\\\\?\\")
      ? container.startsWith("\\\\")
        ? `\\\\?\\UNC\\${container.slice(2)}`
        : `\\\\?\\${container}`
      : container;
  for (let i = 0; i < 8; i += 1) {
    try {
      rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 });
      return;
    } catch (error) {
      if (!existsSync(container)) return;
      if (i === 7)
        throw new Error(`No Revit left open, but home stays on disk: ${target} (${String(error)})`);
      await sleep(2000);
    }
  }
}

export function isSubpath(child: string, parent: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(`..${sep}`);
}
