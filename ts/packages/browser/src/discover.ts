import { execFile } from "node:child_process";
import { access, readdir, readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { runtimeRoot } from "@pe/runtime/runtime-owner";
import { BrowserError } from "./errors.ts";

export type DailyBrowserKind = "chrome" | "edge" | "helium" | "vivaldi";

export const DAILY_BROWSER_KINDS: readonly DailyBrowserKind[] = [
  "chrome",
  "edge",
  "helium",
  "vivaldi",
];

export function isDailyBrowserKind(value: unknown): value is DailyBrowserKind {
  return typeof value === "string" && (DAILY_BROWSER_KINDS as readonly string[]).includes(value);
}

export const browserHome = (home?: string): string =>
  home ? resolve(home) : stateTree(runtimeRoot()).directory("browser").path;

export const defaultPersistentProfile = (home?: string) => join(browserHome(home), "profile");

export const defaultDownloadDir = (home?: string) => join(browserHome(home), "downloads");

function windowsLocalAppData(): string {
  return process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
}

export function dailyUserDataDirs(): ReadonlyArray<{ kind: DailyBrowserKind; path: string }> {
  if (process.platform === "win32") {
    const local = windowsLocalAppData();
    return [
      { kind: "chrome", path: join(local, "Google", "Chrome", "User Data") },
      { kind: "chrome", path: join(local, "Google", "Chrome Beta", "User Data") },
      { kind: "chrome", path: join(local, "Google", "Chrome Dev", "User Data") },
      { kind: "chrome", path: join(local, "Google", "Chrome SxS", "User Data") },
      { kind: "edge", path: join(local, "Microsoft", "Edge", "User Data") },
      { kind: "edge", path: join(local, "Microsoft", "Edge Beta", "User Data") },
      { kind: "edge", path: join(local, "Microsoft", "Edge Dev", "User Data") },
      { kind: "edge", path: join(local, "Microsoft", "Edge SxS", "User Data") },
      { kind: "helium", path: join(local, "imput", "Helium", "User Data") },
      { kind: "helium", path: join(local, "net.imput.helium", "User Data") },
      { kind: "helium", path: join(local, "net.imput.helium") },
      { kind: "vivaldi", path: join(local, "Vivaldi", "User Data") },
      { kind: "vivaldi", path: join(local, "Vivaldi Snapshot", "User Data") },
    ];
  }
  if (process.platform === "darwin") {
    const support = join(homedir(), "Library", "Application Support");
    return [
      { kind: "chrome", path: join(support, "Google", "Chrome") },
      { kind: "chrome", path: join(support, "Google", "Chrome Beta") },
      { kind: "chrome", path: join(support, "Google", "Chrome Dev") },
      { kind: "chrome", path: join(support, "Google", "Chrome Canary") },
      { kind: "edge", path: join(support, "Microsoft Edge") },
      { kind: "edge", path: join(support, "Microsoft Edge Beta") },
      { kind: "edge", path: join(support, "Microsoft Edge Dev") },
      { kind: "edge", path: join(support, "Microsoft Edge Canary") },
      { kind: "helium", path: join(support, "net.imput.helium") },
      { kind: "vivaldi", path: join(support, "Vivaldi") },
      { kind: "vivaldi", path: join(support, "Vivaldi Snapshot") },
    ];
  }
  const config = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  return [
    { kind: "chrome", path: join(config, "google-chrome") },
    { kind: "chrome", path: join(config, "google-chrome-beta") },
    { kind: "chrome", path: join(config, "google-chrome-unstable") },
    { kind: "chrome", path: join(config, "chromium") },
    { kind: "edge", path: join(config, "microsoft-edge") },
    { kind: "edge", path: join(config, "microsoft-edge-beta") },
    { kind: "edge", path: join(config, "microsoft-edge-dev") },
    { kind: "helium", path: join(config, "net.imput.helium") },
    { kind: "vivaldi", path: join(config, "vivaldi") },
    { kind: "vivaldi", path: join(config, "vivaldi-snapshot") },
  ];
}

export const defaultChromeProfile = () => dailyUserDataDirs()[0].path;

export function isDailyUserDataDir(candidate: string): boolean {
  const target = resolve(candidate);
  return dailyUserDataDirs().some(({ path }) => {
    const root = resolve(path);
    const rel =
      process.platform === "win32"
        ? relative(root.toLowerCase(), target.toLowerCase())
        : relative(root, target);
    return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/") && !/^[a-z]:/i.test(rel));
  });
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export async function activeEndpoint(userDataDir: string): Promise<string> {
  const raw = await readFile(join(userDataDir, "DevToolsActivePort"), "utf8");
  const lines = raw
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const [port, wsPath] = lines;
  if (!/^\d+$/.test(port ?? "") || Number(port) < 1 || Number(port) > 65535 || !wsPath) {
    throw new BrowserError("InvalidResponse", `Invalid DevToolsActivePort in ${userDataDir}`, {
      outcome: "not-sent",
    });
  }
  if (wsPath.startsWith("/devtools/")) {
    return `ws://127.0.0.1:${port}${wsPath}`;
  }
  if (wsPath.startsWith("ws://")) {
    try {
      const parsed = new URL(wsPath);
      if (
        LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()) &&
        parsed.port === port &&
        parsed.pathname.startsWith("/devtools/")
      ) {
        return wsPath;
      }
    } catch {}
  }
  throw new BrowserError("InvalidResponse", `Invalid DevToolsActivePort in ${userDataDir}`, {
    outcome: "not-sent",
  });
}

function probeTcpLoopback(port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolveProbe) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const done = (alive: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolveProbe(alive);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.once("timeout", () => done(false));
  });
}

export async function discoverDailyDebugEndpoint(
  explicitProfile?: string,
  kind?: DailyBrowserKind,
): Promise<{ kind: DailyBrowserKind | "custom"; profile: string; endpoint: string }> {
  const candidates: ReadonlyArray<{ kind: DailyBrowserKind | "custom"; path: string }> =
    explicitProfile
      ? [{ kind: kind ?? "custom", path: resolve(explicitProfile) }]
      : kind
        ? dailyUserDataDirs().filter((entry) => entry.kind === kind)
        : dailyUserDataDirs();
  // FOOTGUN: Browsers leave DevToolsActivePort behind on exit. A stale file can name a port that another browser now owns.
  const readable: Array<{
    kind: DailyBrowserKind | "custom";
    profile: string;
    endpoint: string;
    mtimeMs: number;
  }> = [];
  for (const candidate of candidates) {
    try {
      const [endpoint, info] = await Promise.all([
        activeEndpoint(candidate.path),
        stat(join(candidate.path, "DevToolsActivePort")),
      ]);
      readable.push({
        kind: candidate.kind,
        profile: candidate.path,
        endpoint,
        mtimeMs: info.mtimeMs,
      });
    } catch {}
  }
  readable.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const entry of readable) {
    try {
      const port = Number(new URL(entry.endpoint).port);
      if (Number.isInteger(port) && port > 0 && (await probeTcpLoopback(port))) {
        return { kind: entry.kind, profile: entry.profile, endpoint: entry.endpoint };
      }
    } catch {}
  }
  const checked = candidates.map((c) => c.path).join(", ");
  throw new BrowserError(
    "ConsentPending",
    `No active Chrome/Edge/Helium/Vivaldi remote debugging endpoint found (checked: ${checked}). Enable remote debugging at chrome://inspect/#remote-debugging (Edge: edge://inspect/#remote-debugging, Vivaldi: vivaldi://inspect/#remote-debugging), or launch Pea's persistent profile with --persistent.`,
    { outcome: "not-sent", data: { checked: candidates.map((c) => c.path) } },
  );
}

function expandWindowsEnvVars(value: string): string {
  return value.replace(/%([^%]+)%/g, (whole, name: string) => {
    const direct = process.env[name];
    if (direct !== undefined) return direct;
    const upper = name.toUpperCase();
    for (const [k, v] of Object.entries(process.env)) {
      if (k.toUpperCase() === upper && v !== undefined) return v;
    }
    return whole;
  });
}

async function queryWindowsAppPath(exeName: string): Promise<string | null> {
  if (process.platform !== "win32") return null;
  for (const hive of ["HKCU", "HKLM"]) {
    try {
      const { stdout } = await promisify(execFile)(
        "reg.exe",
        [
          "query",
          `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`,
          "/ve",
        ],
        { timeout: 3000, windowsHide: true },
      );
      const match = stdout.match(/(REG_(?:SZ|EXPAND_SZ))\s+(.+?)\r?\n/);
      const kind = match?.[1];
      const raw = match?.[2]?.trim().replace(/^"|"$/g, "");
      if (!raw) continue;
      const expanded = kind === "REG_EXPAND_SZ" ? expandWindowsEnvVars(raw) : raw;
      if (expanded) return expanded;
    } catch {}
  }
  return null;
}

const PLAYWRIGHT_LINUX_TARGETS: ReadonlyArray<
  readonly [prefix: string, binaries: readonly string[]]
> = [
  ["chromium-", ["chrome-linux64/chrome", "chrome-linux/chrome"]],
  [
    "chromium_headless_shell-",
    [
      "chrome-headless-shell-linux64/chrome-headless-shell",
      "chrome-headless-shell-linux/chrome-headless-shell",
      "chrome-linux/headless_shell",
    ],
  ],
];

export async function playwrightCacheCandidates(roots?: readonly string[]): Promise<string[]> {
  const dirs = roots ?? [
    ...new Set(
      [
        process.env.PLAYWRIGHT_BROWSERS_PATH,
        process.env.XDG_CACHE_HOME ? join(process.env.XDG_CACHE_HOME, "ms-playwright") : undefined,
        join(homedir(), ".cache", "ms-playwright"),
      ].filter((d): d is string => Boolean(d) && d !== "0"),
    ),
  ];
  const out: string[] = [];
  for (const dir of dirs) {
    const entries = await readdir(dir).catch(() => null);
    if (!entries) continue;
    for (const [prefix, binaries] of PLAYWRIGHT_LINUX_TARGETS) {
      const rev = (n: string) => Number(n.slice(prefix.length)) || -1;
      for (const name of entries
        .filter((e) => e.startsWith(prefix))
        .sort((a, b) => rev(b) - rev(a))) {
        for (const bin of binaries) out.push(join(dir, name, bin));
      }
    }
  }
  return out;
}

function checkoutChromium(): string | null {
  try {
    const require = createRequire(import.meta.url);
    const playwright: typeof import("playwright-core") = require("playwright-core");
    return playwright.chromium.executablePath();
  } catch {
    return null;
  }
}

export async function findBrowserExecutable(explicit?: string): Promise<string> {
  if (explicit) {
    try {
      await access(explicit);
      return resolve(explicit);
    } catch (cause) {
      throw new BrowserError("ExecutableNotFound", `Browser executable not found: ${explicit}`, {
        outcome: "not-sent",
        cause,
      });
    }
  }
  const candidates: string[] = [];
  if (process.platform === "win32") {
    const pf = process.env.PROGRAMFILES ?? "C:/Program Files";
    const pf86 = process.env["PROGRAMFILES(X86)"] ?? "C:/Program Files (x86)";
    const local = windowsLocalAppData();
    candidates.push(
      join(pf, "Google/Chrome/Application/chrome.exe"),
      join(pf86, "Google/Chrome/Application/chrome.exe"),
      join(local, "Google/Chrome/Application/chrome.exe"),
      join(pf86, "Microsoft/Edge/Application/msedge.exe"),
      join(pf, "Microsoft/Edge/Application/msedge.exe"),
      join(local, "Microsoft/Edge/Application/msedge.exe"),
      join(local, "imput/Helium/Application/chrome.exe"),
      join(local, "imput/Helium/Application/helium.exe"),
      join(pf, "imput/Helium/Application/chrome.exe"),
      join(pf, "Helium/Helium.exe"),
      join(local, "Vivaldi/Application/vivaldi.exe"),
      join(pf, "Vivaldi/Application/vivaldi.exe"),
      join(pf86, "Vivaldi/Application/vivaldi.exe"),
    );
    for (const exe of ["chrome.exe", "msedge.exe", "helium.exe", "vivaldi.exe"]) {
      const fromReg = await queryWindowsAppPath(exe);
      if (fromReg) candidates.push(fromReg);
    }
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Helium.app/Contents/MacOS/Helium",
      "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi",
    );
  } else {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/microsoft-edge",
      "/usr/bin/helium",
      "/usr/bin/helium-browser",
      "/usr/bin/vivaldi",
      "/usr/bin/vivaldi-stable",
      "/usr/bin/vivaldi-snapshot",
    );
    const bundled = checkoutChromium();
    if (bundled) candidates.push(bundled);
    candidates.push(...(await playwrightCacheCandidates()));
  }
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return resolve(candidate);
    } catch {}
  }
  throw new BrowserError(
    "ExecutableNotFound",
    "No Chrome, Chromium, Edge, Helium, or Vivaldi executable found; pass --executable PATH.",
    { outcome: "not-sent" },
  );
}
