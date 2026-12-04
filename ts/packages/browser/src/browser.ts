import { spawn } from "node:child_process";
import { logChildStreamErrors } from "@pe/runtime/node-child-streams";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProtocolMapping } from "devtools-protocol/types/protocol-mapping.js";
import type { CdpEvent, CdpTarget, CommandOptions } from "./cdp.ts";
import { SessionClient } from "./client.ts";
import { activeEndpoint, browserHome, createOutsideJob, defaultChromeProfile } from "./platform.ts";
import { CLOSE_BUDGET_MS, readSessionReceipt } from "./receipts.ts";
import { BrowserError } from "./errors.ts";
import type { Evaluation } from "./evaluate.ts";
import { browserWorkerCommand } from "./worker.ts";
import { getBrowserEndpoint } from "./protocol.ts";
import type { RevitSessionAdmission } from "./revit-session.ts";

export interface Viewport {
  width: number;
  height: number;
}
export interface OpenBrowserOptions {
  mode?: "headless" | "visible";
  /** Install and open this URL in a visible Chrome app window with Window Controls Overlay. */
  app?: string;
  /** Initial CSS-pixel page viewport, set by sizing the real window. Default 1600x900. */
  viewport?: Viewport;
  executablePath?: string;
  profile?: string;
  home?: string;
  args?: string[];
  timeoutMs?: number;
  lifetime?: "caller" | "session";
  /** Caller-owned browser and keeper use inherited pipes exclusively. */
  privateControl?: boolean;
  /** Private caller-owned browsing with device and document permissions reduced. */
  restrictedContent?: boolean;
}
export interface AttachBrowserOptions {
  endpoint?: string | number;
  revitSession?: string;
  autoConnect?: boolean;
  profile?: string;
  home?: string;
  timeoutMs?: number;
  clientId?: string;
  /** Keep a borrowed connection private and tied to the caller's lifetime. */
  privateControl?: boolean;
}
export interface SessionInfo {
  id: string;
  custody: "owned" | "attached";
  mode: "headless" | "visible" | "attached";
  endpoint: string;
  pid?: number;
  executablePath?: string;
  browserVersion?: string;
  /** Driveable page target in the installed app window, when launched with app. */
  targetId?: string;
  viewport?: Viewport;
  profile?: string;
  temporaryProfile: boolean;
  keeperPid?: number;
  guardianPid?: number;
  receipt: string;
  receiptId: string;
  createdAt: string;
}
export interface BrowserPage extends Evaluation {
  targetId: string;
  send<M extends keyof ProtocolMapping.Commands>(
    method: M,
    ...params: ProtocolMapping.Commands[M]["paramsType"]
  ): Promise<ProtocolMapping.Commands[M]["returnType"]>;
  sendRaw(
    method: string,
    params?: Record<string, unknown>,
    options?: CommandOptions,
  ): Promise<unknown>;
  subscribe(listener: (event: CdpEvent) => void): () => void;
  close(): Promise<void>;
  release(): Promise<void>;
}
export interface BrowserSession {
  info: SessionInfo;
  targets(): Promise<CdpTarget[]>;
  page(options?: { targetId?: string; url?: string; clientId?: string }): Promise<BrowserPage>;
  observe(
    options: ObserveOptions,
    listener: (record: ObservationRecord) => void,
  ): Promise<BrowserObservation>;
  protocol(): Promise<Record<string, unknown>>;
  close(): Promise<void>;
  disconnect(): Promise<void>;
  /** Privileged browser protocol access. Attached custody is not a raw-CDP security sandbox. */
  sendRaw(
    method: string,
    params?: Record<string, unknown>,
    options?: CommandOptions,
  ): Promise<unknown>;
}
export interface ObserveOptions {
  targetId: string;
  /** Match an exact name or a dot-delimited prefix, and enable each named domain. */
  methods?: readonly string[];
  durationMs?: number;
  timeoutMs?: number;
}
export type ObservationEnd = { kind: "end"; targetId: string } & (
  | { reason: "timeout" | "target-closed" | "stopped" }
  | { reason: "connection-lost"; outcome: "unknown" }
);
export type ObservationRecord =
  | { kind: "ready"; targetId: string }
  | ({ kind: "event"; targetId: string } & Pick<CdpEvent, "method" | "params">)
  | ObservationEnd;
export interface BrowserObservation {
  ended: Promise<ObservationEnd>;
  close(): Promise<void>;
}
export interface SessionReceipt {
  info: SessionInfo;
  controlPort: number;
  token: string;
  status: "active" | "closed";
  error?: string;
  errorCode?: string;
  errorData?: unknown;
  appCleanup?: { manifestId: string; error?: string };
}
export interface KeeperConfig {
  id: string;
  token: string;
  home: import("@pe/host-contracts/kinds").StateDirectory;
  open?: OpenBrowserOptions;
  attach?: AttachBrowserOptions;
  lifetime: "caller" | "session";
}

async function start(
  config: Omit<KeeperConfig, "id" | "token" | "home"> & { home?: string },
): Promise<BrowserSession> {
  const home = browserHome(config.home);
  const id = randomUUID();
  const token = randomUUID();
  const directory = join(home.path, id);
  const full: KeeperConfig = { ...config, id, token, home };
  const configFile = join(directory, "config.json");
  const worker = browserWorkerCommand("keeper", configFile);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(configFile, JSON.stringify(full), { mode: 0o600 });
  const receiptFile = join(directory, "session.json");
  // A session keeper outlives its launcher; on Windows that means leaving the launcher's job too.
  const outside = config.lifetime === "session" && process.platform === "win32";
  const privateControl = config.open?.privateControl || config.attach?.privateControl;
  // A hardened Windows machine can refuse process creation through WMI. The plain detached keeper still
  // works there unless the launcher sits in a kill-on-close job, which only a task runner gives it.
  const outsidePid = outside
    ? await createOutsideJob(directory, worker.command, worker.args).catch((error: Error) => {
        console.error(
          `browser: the keeper starts inside its launcher's job and ends with it (${error.message})`,
        );
        return undefined;
      })
    : undefined;
  const child = outsidePid
    ? undefined
    : spawn(worker.command, worker.args, {
        detached: true,
        windowsHide: true,
        stdio: [
          config.lifetime === "caller" ? "pipe" : "ignore",
          privateControl ? "pipe" : "ignore",
          "pipe",
        ],
      });
  let stderr = "";
  let spawnError: Error | undefined;
  if (child)
    logChildStreamErrors("Browser keeper", child, (error) => {
      spawnError = error;
    });
  child?.stderr?.on("data", (chunk) => {
    stderr = (stderr + String(chunk)).slice(-12000);
  });
  child?.once("error", (error) => {
    spawnError = error;
  });
  const exited = async () => {
    if (child) return child.exitCode !== null;
    if (outsidePid === undefined) return true;
    try {
      process.kill(outsidePid, 0);
      return false;
    } catch {
      stderr = await readFile(join(directory, "worker-error.txt"), "utf8").catch(() => "");
      return true;
    }
  };
  const deadline =
    Date.now() +
    (config.open?.timeoutMs ?? config.attach?.timeoutMs ?? 20000) +
    (config.open?.app ? CLOSE_BUDGET_MS : 0) +
    5000;
  try {
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      const receipt = await readSessionReceipt(receiptFile, true);
      if (receipt?.status === "closed")
        throw new BrowserError(
          receipt.errorCode ?? "LaunchFailed",
          receipt.error ?? "Browser keeper failed",
          { outcome: "not-sent", data: receipt.errorData },
        );
      if (receipt?.status === "active") {
        let session: SessionClient;
        if (privateControl) {
          if (!child?.stdout || !child.stdin)
            throw new BrowserError(
              "LaunchFailed",
              "Browser keeper did not open its control pipes",
              { outcome: "not-sent" },
            );
          session = await SessionClient.connectPipe(receipt, child.stdout, child.stdin);
        } else {
          session = await SessionClient.connect(receipt, config.attach?.clientId);
        }
        if (config.lifetime === "caller") session.onDisconnected = () => child?.stdin?.end();
        child?.unref();
        child?.stderr?.destroy();
        return session;
      }
      if (await exited()) throw new Error(`Keeper exited: ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new BrowserError("Timeout", `Browser keeper startup deadline exceeded: ${stderr}`, {
      outcome: "not-sent",
    });
  } catch (error) {
    child?.stdin?.end();
    child?.kill();
    if (outsidePid) {
      try {
        process.kill(outsidePid);
      } catch {}
    }
    throw error;
  }
}
export async function openBrowser(options: OpenBrowserOptions = {}): Promise<BrowserSession> {
  if (options.restrictedContent && !options.privateControl)
    throw new BrowserError(
      "InvalidOptions",
      "Restricted content requires private browser control.",
    );
  if (options.privateControl && options.lifetime === "session")
    throw new BrowserError("InvalidOptions", "Private browser control requires a caller.");
  if (options.app !== undefined) {
    const url = URL.parse(options.app);
    if (!url || !["http:", "https:"].includes(url.protocol) || options.mode === "headless")
      throw new BrowserError(
        "InvalidOptions",
        "App launch requires an HTTP(S) URL and visible Chrome",
        {
          outcome: "not-sent",
        },
      );
    options = { ...options, app: url.href, mode: "visible" };
  }
  return start({ open: options, home: options.home, lifetime: options.lifetime ?? "caller" });
}
export async function attachBrowser(
  options: AttachBrowserOptions,
  admission?: RevitSessionAdmission,
): Promise<BrowserSession> {
  if (options.revitSession !== undefined) {
    if (
      !options.revitSession.trim() ||
      options.endpoint !== undefined ||
      options.autoConnect ||
      options.profile !== undefined
    )
      throw new BrowserError("InvalidOptions", "Choose a Revit session on its own", {
        outcome: "not-sent",
      });
    const { revitSessionEndpoint } = await import("./revit-session.ts");
    const { revitSession, ...attach } = options;
    // Every WebView2 in the Revit process sees the same port argument. The caller must still
    // select the intended page using its URL and target ID.
    const origin = await revitSessionEndpoint(
      revitSession,
      admission?.list,
      undefined,
      admission?.process,
    );
    const endpoint = await getBrowserEndpoint(origin);
    const websocket = new URL(endpoint);
    if (websocket.protocol !== "ws:" || websocket.host !== new URL(origin).host)
      throw new BrowserError(
        "RevitSessionUnavailable",
        "CDP discovery changed the verified Revit endpoint",
        {
          outcome: "not-sent",
        },
      );
    options = { ...attach, endpoint };
  }
  if (!options.endpoint && !options.autoConnect)
    throw new BrowserError("InvalidOptions", "Specify endpoint, revitSession or autoConnect", {
      outcome: "not-sent",
    });
  if (!options.endpoint) {
    const profile = options.profile ?? defaultChromeProfile();
    options = { ...options, profile };
    try {
      options = { ...options, endpoint: await activeEndpoint(profile) };
    } catch (cause) {
      throw new BrowserError(
        "ConsentPending",
        "Chrome consent discovery pending. Enable chrome://inspect/#remote-debugging in the selected running Chrome and approve its connection prompt, then retry.",
        { cause, outcome: "not-sent" },
      );
    }
  }
  return start({
    attach: options,
    home: options.home,
    lifetime: options.privateControl ? "caller" : "session",
  });
}
export async function connectBrowser(
  id: string,
  options: { home?: string; clientId?: string } = {},
): Promise<BrowserSession> {
  if (!/^[a-zA-Z0-9-]+$/.test(id)) throw new Error("Invalid browser session id");
  const receipt = await readSessionReceipt(
    join(browserHome(options.home).path, id, "session.json"),
  );
  if (!receipt)
    throw new BrowserError("InvalidReceipt", `No receipt for ${id}`, { outcome: "not-sent" });
  if (receipt.info.id !== id)
    throw new BrowserError("InvalidReceipt", `Receipt id does not match ${id}`, {
      outcome: "not-sent",
    });
  if (receipt.status !== "active")
    throw new BrowserError("SessionClosed", "Session is closed", { outcome: "not-sent" });
  return SessionClient.connect(receipt, options.clientId);
}
export async function listBrowsers(options: { home?: string } = {}): Promise<SessionInfo[]> {
  const home = browserHome(options.home);
  let entries;
  try {
    entries = await readdir(home.path, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const result: SessionInfo[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const id = entry.name;
    let session: BrowserSession | undefined;
    try {
      // Profiles and unrelated directories are not sessions; an existing bad receipt is an error.
      if (!(await readSessionReceipt(join(home.path, id, "session.json"), true))) continue;
      session = await connectBrowser(id, options);
      result.push(session.info);
    } catch (error) {
      if (
        !["ENOENT", "ENOTDIR", "ECONNREFUSED", "SessionClosed", "PrivateControl"].includes(
          (error as { code?: string }).code ?? "",
        )
      )
        throw error;
    } finally {
      await session?.disconnect();
    }
  }
  return result;
}
