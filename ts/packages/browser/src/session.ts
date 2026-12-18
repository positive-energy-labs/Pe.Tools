import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  readdir,
  readFile,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Protocol } from "devtools-protocol";
import type { ProtocolMapping } from "devtools-protocol/types/protocol-mapping.js";
import {
  connectCdp,
  type CdpClient,
  type CdpEvent,
  type CdpTarget,
  type CommandOptions,
} from "./cdp.ts";
import {
  activeEndpoint,
  browserHome,
  defaultDownloadDir,
  defaultPersistentProfile,
  discoverDailyDebugEndpoint,
  findBrowserExecutable,
  isDailyUserDataDir,
  type DailyBrowserKind,
} from "./discover.ts";
import { captureDownload, type DownloadOptions, type DownloadResult } from "./download.ts";
import { BrowserError } from "./errors.ts";
import { evaluator, type Evaluation } from "./evaluate.ts";
import { getBrowserEndpoint } from "./protocol.ts";
import {
  discoverRelayBaseUrl,
  isHostUnavailableError,
  relayAttach,
  relayClose,
  relayLaunch,
  relayListSessions,
} from "./relay-client.ts";
import { resolveRevitBrowserEndpoint } from "./revit-session.ts";
import {
  loadPersistedRefs,
  refStorePath,
  setPageRefs,
  snapshotPage,
  type SnapshotOptions,
  type SnapshotResult,
} from "./snapshot.ts";

export interface Viewport {
  width: number;
  height: number;
}

export interface SessionInfo {
  id: string;
  custody: "owned" | "attached";
  mode: "headless" | "visible" | "attached";
  status: "active" | "closed";
  endpoint: string;
  /** Underlying Chrome/Edge CDP WebSocket URL when routed through Pe.Host relay. */
  upstreamEndpoint?: string;
  pid?: number;
  port?: number;
  profile?: string;
  profileDirectory?: string;
  executablePath?: string;
  browser?: string;
  userAgent?: string;
  persistent?: boolean;
  viaRelay?: boolean;
  createdAt: string;
  createdTargets: string[];
}

export interface OpenBrowserOptions {
  id?: string;
  home?: string;
  mode?: "headless" | "visible";
  /** Reuse Pea's built-in persistent profile (`<home>/profile`) across restarts. */
  persistent?: boolean;
  /** Explicit Chrome/Edge user-data-dir (retained across restarts; never deleted on close). */
  profile?: string;
  /** Chrome `--profile-directory` name inside the user-data-dir (e.g. `"Default"`, `"Profile 1"`). */
  profileDirectory?: string;
  executablePath?: string;
  viewport?: Viewport;
  args?: string[];
  timeoutMs?: number;
  /** `"caller"` (default for library/tests): scoped close; `"session"` (default for CLI): stays alive after disconnect(). */
  lifetime?: "caller" | "session";
  /** Skip Pe.Host relay and spawn Chrome directly. */
  direct?: boolean;
}

export interface AttachBrowserOptions {
  id?: string;
  home?: string;
  endpoint?: string | number;
  revitSession?: string;
  autoConnect?: boolean;
  /** Optional browser family filter for `--auto-connect` when multiple browsers expose debugging. */
  browser?: DailyBrowserKind;
  profile?: string;
  timeoutMs?: number;
  /** Skip Pe.Host relay and attach directly to Chrome's WebSocket. */
  direct?: boolean;
}

export interface ActiveTabInfo {
  targetId: string;
  url: string;
  title: string;
  visibilityState: string;
  hasFocus: boolean;
}

export interface ObserveOptions {
  targetId: string;
  methods?: string[];
  durationMs?: number;
  signal?: AbortSignal;
}

export type ObservationEnd = "timeout" | "target-closed" | "connection-lost" | "stopped";

export type ObservationRecord =
  | { kind: "ready"; targetId: string }
  | { kind: "event"; targetId: string; method: string; params: Record<string, unknown> }
  | { kind: "end"; targetId: string; reason: ObservationEnd; outcome?: "unknown" };

export interface BrowserObservation {
  readonly ended: Promise<ObservationEnd>;
  close(): Promise<void>;
}

export interface BrowserPage extends Evaluation {
  readonly targetId: string;
  readonly sessionId: string;
  readonly created: boolean;
  send<M extends keyof ProtocolMapping.Commands>(
    method: M,
    ...params: ProtocolMapping.Commands[M]["paramsType"]
  ): Promise<ProtocolMapping.Commands[M]["returnType"]>;
  sendRaw(
    method: string,
    params?: Record<string, unknown>,
    options?: Omit<CommandOptions, "sessionId">,
  ): Promise<unknown>;
  subscribe(listener: (event: CdpEvent) => void): () => void;
  bringToFront(): Promise<void>;
  snapshot(options?: SnapshotOptions): Promise<SnapshotResult>;
  download(
    trigger?: () => Promise<unknown>,
    options?: Partial<DownloadOptions>,
  ): Promise<DownloadResult>;
  release(): Promise<void>;
  close(): Promise<void>;
}

export interface BrowserSession {
  readonly info: SessionInfo;
  readonly disconnected: AbortSignal;
  targets(): Promise<CdpTarget[]>;
  activeTab(): Promise<ActiveTabInfo | null>;
  page(options?: { targetId?: string; url?: string; create?: boolean }): Promise<BrowserPage>;
  bringToFront(targetId: string): Promise<void>;
  send<M extends keyof ProtocolMapping.Commands>(
    method: M,
    ...params: ProtocolMapping.Commands[M]["paramsType"]
  ): Promise<ProtocolMapping.Commands[M]["returnType"]>;
  sendRaw(
    method: string,
    params?: Record<string, unknown>,
    options?: CommandOptions,
  ): Promise<unknown>;
  observe(
    options: ObserveOptions,
    onRecord: (record: ObservationRecord) => void,
  ): Promise<BrowserObservation>;
  disconnect(): Promise<void>;
  close(): Promise<void>;
}

const DEFAULT_VIEWPORT: Viewport = { width: 1600, height: 900 };
const DEFAULT_OBSERVE_MS = 30_000;
const OWNER_MARKER = ".pe-browser-owner";
const RESERVED_SESSION_IDS = new Set(["profile", "downloads", ".", ".."]);
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RESERVED_CHROME_FLAGS = [
  "--user-data-dir",
  "--remote-debugging-port",
  "--remote-debugging-pipe",
];

/** Validate that a session ID is a single safe path segment and not a reserved folder name. */
export function assertValidSessionId(id: string): string {
  const trimmed = id.trim();
  if (
    !SESSION_ID_RE.test(trimmed) ||
    trimmed.includes("..") ||
    RESERVED_SESSION_IDS.has(trimmed.toLowerCase())
  ) {
    throw new BrowserError(
      "InvalidArgument",
      `Invalid browser session id '${id}'. Use 1–64 alphanumeric, '.', '_', or '-' characters (not 'profile' or 'downloads').`,
      { outcome: "not-sent" },
    );
  }
  return trimmed;
}

function assertAllowedChromeArgs(args: readonly string[] | undefined): void {
  if (!args?.length) return;
  for (const arg of args) {
    const flag = arg.split("=", 1)[0]?.toLowerCase() ?? "";
    if (RESERVED_CHROME_FLAGS.includes(flag)) {
      throw new BrowserError(
        "InvalidArgument",
        `Chrome argument '${arg}' conflicts with @pe/browser ownership; use openBrowser options instead.`,
        { outcome: "not-sent" },
      );
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function endpointPort(endpoint: string): number | undefined {
  try {
    const port = Number(new URL(endpoint).port);
    return Number.isInteger(port) && port > 0 ? port : undefined;
  } catch {
    return undefined;
  }
}

function receiptPath(homeDir: string, id: string): string {
  return join(homeDir, id, "session.json");
}

async function writeReceipt(homeDir: string, info: SessionInfo): Promise<void> {
  assertValidSessionId(info.id);
  const dir = join(homeDir, info.id);
  await mkdir(dir, { recursive: true });
  await writeFile(receiptPath(homeDir, info.id), JSON.stringify(info, null, 2), "utf8");
}

async function readReceipt(homeDir: string, id: string): Promise<SessionInfo | null> {
  if (!SESSION_ID_RE.test(id) || RESERVED_SESSION_IDS.has(id.toLowerCase())) return null;
  try {
    const raw = await readFile(receiptPath(homeDir, id), "utf8");
    const parsed = JSON.parse(raw) as SessionInfo;
    return parsed && typeof parsed.id === "string" && typeof parsed.endpoint === "string"
      ? parsed
      : null;
  } catch {
    return null;
  }
}

/**
 * Remove ONLY `@pe/browser`-owned metadata files (`session.json` and `refs-*.json`) and attempt
 * non-recursive `rmdir`. Never recursively removes a directory—profile removal is strictly gated
 * behind `removeOwnedEphemeralProfile` with verified `.pe-browser-owner` ownership.
 */
async function removeSessionMetadata(homeDir: string, id: string): Promise<void> {
  if (!SESSION_ID_RE.test(id) || RESERVED_SESSION_IDS.has(id.toLowerCase())) return;
  const dir = join(homeDir, id);
  await unlink(join(dir, "session.json")).catch(() => undefined);
  try {
    const entries = await readdir(dir);
    for (const name of entries) {
      if (name.startsWith("refs-") && name.endsWith(".json")) {
        await unlink(join(dir, name)).catch(() => undefined);
      }
    }
  } catch {
    // Directory already gone.
  }
  await rmdir(dir).catch(() => undefined);
}

/** The sole recursive deletion path: deletes an ephemeral profile ONLY when `.pe-browser-owner` matches `ownerId`. */
async function removeOwnedEphemeralProfile(
  ephemeralProfile: string | undefined,
  ownerId: string,
): Promise<void> {
  if (!ephemeralProfile) return;
  const marker = await readFile(join(ephemeralProfile, OWNER_MARKER), "utf8").catch(() => "");
  if (marker.trim() !== ownerId) return;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      await rm(ephemeralProfile, { recursive: true, force: true });
      return;
    } catch {
      await sleep(100);
    }
  }
}

function pidAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

async function probeEndpointAlive(endpoint: string): Promise<boolean> {
  try {
    const client = await connectCdp(endpoint, { timeoutMs: 2_000 });
    await client.close();
    return true;
  } catch {
    return false;
  }
}

/** Acquire a short-lived exclusive file lock around profile launch startup to prevent races. */
async function withProfileLaunchLock<T>(
  userDataDir: string,
  timeoutMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  await mkdir(userDataDir, { recursive: true });
  const lockPath = join(userDataDir, ".pe-launch.lock");
  const deadline = Date.now() + Math.min(timeoutMs, 15_000);
  while (true) {
    try {
      const handle = await open(lockPath, "wx");
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }), "utf8");
      await handle.close();
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      const info = await stat(lockPath).catch(() => null);
      if (info && Date.now() - info.mtimeMs > 60_000) {
        await unlink(lockPath).catch(() => undefined);
        continue;
      }
      if (Date.now() >= deadline) {
        throw new BrowserError(
          "ProfileBusy",
          `Another browser launch is currently acquiring profile ${userDataDir}.`,
          { outcome: "not-sent" },
        );
      }
      await sleep(50);
    }
  }
  try {
    return await fn();
  } finally {
    await unlink(lockPath).catch(() => undefined);
  }
}

async function waitForDevToolsActivePort(
  userDataDir: string,
  child: ChildProcess,
  timeoutMs: number,
): Promise<string> {
  let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let spawnError: Error | undefined;
  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    exited = { code, signal };
  };
  const onError = (error: Error) => {
    spawnError = error;
  };
  child.once("exit", onExit);
  child.once("error", onError);
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      if (spawnError) {
        throw new BrowserError(
          "LaunchFailed",
          `Failed to spawn browser executable: ${spawnError.message}`,
          { outcome: "not-sent", cause: spawnError },
        );
      }
      if (exited) {
        throw new BrowserError(
          "LaunchFailed",
          `Browser exited before opening DevToolsActivePort (code=${exited.code}, signal=${exited.signal}). Check if enterprise policy RemoteDebuggingAllowed=false is blocking debugging.`,
          { outcome: "not-sent", data: exited },
        );
      }
      try {
        return await activeEndpoint(userDataDir);
      } catch {
        await sleep(50);
      }
    }
    throw new BrowserError(
      "Timeout",
      `Browser did not write DevToolsActivePort within ${timeoutMs}ms (if Chrome/Edge is restricted by RemoteDebuggingAllowed policy, remote debugging is disabled on this machine).`,
      { outcome: "unknown" },
    );
  } finally {
    child.off("exit", onExit);
    child.off("error", onError);
  }
}

async function ensureWindowViewport(
  client: CdpClient,
  targetId: string,
  viewport: Viewport,
  required: boolean,
  hasExtensionUiShell = false,
): Promise<void> {
  try {
    const { windowId, bounds } = await client.send("Browser.getWindowForTarget", { targetId });
    // Extension-shell browsers (e.g. Vivaldi's `window.html`) mount tabs as lazy `<webview>`s
    // whose boot `about:blank` renderer can pause before the UI shell finishes hydrating.
    if (hasExtensionUiShell) {
      if (bounds.width !== viewport.width || bounds.height !== viewport.height) {
        await client.send("Browser.setWindowBounds", {
          windowId,
          bounds: { width: viewport.width, height: viewport.height, windowState: "normal" },
        });
      }
      return;
    }
    const { sessionId } = await client.send("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    try {
      let lastInner: [number, number] = [0, 0];
      for (let attempt = 0; attempt < 4; attempt++) {
        const evalRes = (await client.sendRaw(
          "Runtime.evaluate",
          {
            expression: "JSON.stringify([window.innerWidth, window.innerHeight])",
            returnByValue: true,
          },
          { sessionId, timeoutMs: 2_500 },
        )) as { result?: { value?: string } };
        const [innerW, innerH] = JSON.parse(evalRes.result?.value ?? "[0,0]") as [number, number];
        lastInner = [innerW, innerH];
        if (innerW === viewport.width && innerH === viewport.height) return;
        const current =
          attempt === 0
            ? bounds
            : (await client.send("Browser.getWindowForTarget", { targetId })).bounds;
        const nextW = Math.max(200, (current.width ?? viewport.width) + (viewport.width - innerW));
        const nextH = Math.max(
          200,
          (current.height ?? viewport.height) + (viewport.height - innerH),
        );
        await client.send("Browser.setWindowBounds", {
          windowId,
          bounds: { width: nextW, height: nextH, windowState: "normal" },
        });
        await sleep(40);
      }
      if (required) {
        throw new BrowserError(
          "ViewportError",
          `Browser viewport settled at ${lastInner[0]}x${lastInner[1]} instead of requested ${viewport.width}x${viewport.height}.`,
          { outcome: "rejected", data: { requested: viewport, actual: lastInner } },
        );
      }
    } finally {
      await client.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
    }
  } catch (error) {
    if (required) {
      throw error instanceof BrowserError
        ? error
        : new BrowserError("ViewportError", "Failed to apply requested viewport size", {
            outcome: "rejected",
            cause: error,
          });
    }
  }
}

async function stopOwnedProcess(
  client: CdpClient | undefined,
  child: ChildProcess | undefined,
  pid: number | undefined,
  ephemeralProfile: string | undefined,
  ownerId: string,
): Promise<void> {
  if (client && !client.disconnected.aborted) {
    await client.send("Browser.close").catch(() => undefined);
    await client.close().catch(() => undefined);
  }
  const waitExit = async (budgetMs: number) => {
    const end = Date.now() + budgetMs;
    while (Date.now() < end) {
      if (child && child.exitCode !== null) return true;
      if (!child && !pidAlive(pid)) return true;
      await sleep(40);
    }
    return false;
  };
  if (child) {
    const exited = await waitExit(3_000);
    if (!exited) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
      await waitExit(2_000);
    }
  } else if (pid) {
    // Never forcibly kill a numeric PID from a persisted receipt (OS PID reuse risk); only wait
    // briefly for the CDP `Browser.close` above to drain.
    await waitExit(3_000);
  }
  await removeOwnedEphemeralProfile(ephemeralProfile, ownerId);
}

const VIVALDI_UI_EXTENSION_PREFIX = "chrome-extension://mpognobbkildjkofajifpdfhcoklimli/";

/**
 * True for internal browser UI shells that can appear as CDP `page` targets—most notably Vivaldi's
 * React browser chrome (`mpognobbkildjkofajifpdfhcoklimli/window.html`) and DevTools windows.
 * Filtered out of `activeTab()` and `page({ create: false })` while `targets()` stays raw CDP.
 */
export function isInternalUiTarget(target: Pick<CdpTarget, "url">): boolean {
  const url = target.url ?? "";
  return url.startsWith(VIVALDI_UI_EXTENSION_PREFIX) || url.startsWith("devtools://");
}

function isUserPageTarget(target: CdpTarget): boolean {
  return target.type === "page" && !isInternalUiTarget(target);
}

function collectFrameIds(tree: Protocol.Page.FrameTree, out: Set<string>): void {
  out.add(tree.frame.id);
  for (const child of tree.childFrames ?? []) collectFrameIds(child, out);
}

/** Build a live BrowserSession wrapper over one CDP browser WebSocket. */
function makeSession(params: {
  info: SessionInfo;
  client: CdpClient;
  homeDir: string;
  child?: ChildProcess;
  ephemeralProfile?: string;
  relayBaseUrl?: string;
  persistReceipt: boolean;
}): BrowserSession {
  const { info, client, homeDir, child, ephemeralProfile, relayBaseUrl, persistReceipt } = params;
  const createdTargets = new Set<string>(info.createdTargets);
  const openPages = new Set<{ release: () => Promise<void> }>();

  const syncReceipt = async () => {
    info.createdTargets = Array.from(createdTargets);
    if (persistReceipt) await writeReceipt(homeDir, info).catch(() => undefined);
  };

  const targets = async (): Promise<CdpTarget[]> => {
    const { targetInfos } = await client.send("Target.getTargets");
    return targetInfos.map((t) => ({
      id: t.targetId,
      type: t.type,
      url: t.url,
      title: t.title,
    }));
  };

  const attachPage = async (targetId: string, created: boolean): Promise<BrowserPage> => {
    const { sessionId } = await client.send("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    const sendRaw: BrowserPage["sendRaw"] = (method, cmdParams = {}, options = {}) =>
      client.sendRaw(method, cmdParams, { ...options, sessionId });
    const send: BrowserPage["send"] = async (method, ...cmdParams) =>
      (await sendRaw(
        method,
        cmdParams[0] as Record<string, unknown> | undefined,
      )) as ProtocolMapping.Commands[typeof method]["returnType"];
    const evaluate = evaluator(sendRaw);

    let released = false;
    const handle = {
      release: async () => {
        if (released) return;
        released = true;
        openPages.delete(handle);
        if (!client.disconnected.aborted) {
          await client.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
        }
      },
    };
    openPages.add(handle);

    const page: BrowserPage = {
      targetId,
      sessionId,
      created,
      send,
      sendRaw,
      evaluate,
      subscribe: (listener) =>
        client.subscribe((event) => {
          if (event.sessionId === sessionId) listener(event);
        }),
      bringToFront: async () => {
        await send("Page.bringToFront");
      },
      snapshot: async (options = {}) => {
        const storePath = options.storePath ?? refStorePath(homeDir, info.id, targetId);
        return snapshotPage(page, { ...options, storePath });
      },
      download: async (trigger, options = {}) => {
        const frameIds = new Set<string>();
        try {
          const { frameTree } = await send("Page.getFrameTree");
          collectFrameIds(frameTree, frameIds);
        } catch {
          // Non-page target or frame tree unavailable; fall back to GUID-only correlation.
        }
        return captureDownload(
          client,
          {
            downloadDir: options.downloadDir ?? defaultDownloadDir(homeDir),
            timeoutMs: options.timeoutMs,
            signal: options.signal,
            frameIds: options.frameIds ?? frameIds,
          },
          trigger,
        );
      },
      release: handle.release,
      close: async () => {
        await handle.release();
        if (info.custody === "attached" && !created && !createdTargets.has(targetId)) {
          throw new BrowserError(
            "BorrowedTarget",
            `Refusing to close pre-existing user tab ${targetId}; use release() instead.`,
            { outcome: "not-sent" },
          );
        }
        createdTargets.delete(targetId);
        await syncReceipt();
        if (!client.disconnected.aborted) {
          await client.send("Target.closeTarget", { targetId }).catch(() => undefined);
        }
      },
    };

    // Hydrate any persisted CLI snapshot refs for this session/target.
    const persisted = await loadPersistedRefs(refStorePath(homeDir, info.id, targetId));
    if (persisted && Object.keys(persisted.refs).length) setPageRefs(page, persisted);

    return page;
  };

  const session: BrowserSession = {
    info,
    disconnected: client.disconnected,
    targets,
    activeTab: async (): Promise<ActiveTabInfo | null> => {
      const list = (await targets()).filter(isUserPageTarget);
      let fallbackVisible: ActiveTabInfo | null = null;
      for (const t of list) {
        try {
          const p = await attachPage(t.id, createdTargets.has(t.id));
          try {
            const evalRes = (await p.sendRaw(
              "Runtime.evaluate",
              {
                expression:
                  "JSON.stringify({ url: location.href, title: document.title, visibilityState: document.visibilityState, hasFocus: document.hasFocus() })",
                returnByValue: true,
              },
              { timeoutMs: 1_500 },
            )) as { result?: { value?: string } };
            if (!evalRes.result?.value) continue;
            const state = JSON.parse(evalRes.result.value) as {
              url: string;
              title: string;
              visibilityState: string;
              hasFocus: boolean;
            };
            const entry: ActiveTabInfo = { targetId: t.id, ...state };
            if (state.hasFocus) return entry;
            if (!fallbackVisible && state.visibilityState === "visible") fallbackVisible = entry;
          } finally {
            await p.release();
          }
        } catch {
          // Skip uninspectable/closing targets.
        }
      }
      if (fallbackVisible) return fallbackVisible;
      const first = list[0];
      return first
        ? {
            targetId: first.id,
            url: first.url,
            title: first.title,
            visibilityState: "unknown",
            hasFocus: false,
          }
        : null;
    },
    page: async (options = {}) => {
      if (options.targetId) {
        const attached = await attachPage(options.targetId, createdTargets.has(options.targetId));
        if (options.url) {
          try {
            await attached.send("Page.navigate", { url: options.url });
          } catch (error) {
            await attached.release().catch(() => undefined);
            throw error;
          }
        }
        return attached;
      }
      if (options.create === false) {
        const list = (await targets()).filter(isUserPageTarget);
        const match = options.url ? list.find((t) => t.url.includes(options.url!)) : list[0];
        if (!match) {
          throw new BrowserError("TargetNotFound", "No matching page target found", {
            outcome: "not-sent",
          });
        }
        return attachPage(match.id, createdTargets.has(match.id));
      }
      const { targetId } = await client.send("Target.createTarget", {
        url: options.url ?? "about:blank",
      });
      createdTargets.add(targetId);
      await syncReceipt();
      const createdPage = await attachPage(targetId, true);
      if (options.url && options.url !== "about:blank") {
        // Vivaldi's Target.createTarget creates an unnavigated tab (`url: ""`); explicitly
        // navigate when the target hasn't already started loading the requested URL.
        const current = (await targets()).find((t) => t.id === targetId);
        if (!current?.url || current.url === "about:blank") {
          try {
            await createdPage.send("Page.navigate", { url: options.url });
          } catch (error) {
            await createdPage.release().catch(() => undefined);
            throw error;
          }
        }
      }
      return createdPage;
    },
    bringToFront: async (targetId: string) => {
      const p = await attachPage(targetId, createdTargets.has(targetId));
      try {
        await p.bringToFront();
      } finally {
        await p.release();
      }
    },
    send: ((method, ...params) => client.send(method, ...params)) as BrowserSession["send"],
    sendRaw: (method, params, options) => client.sendRaw(method, params, options),
    observe: async (options, onRecord) => {
      if (options.signal?.aborted) {
        onRecord({ kind: "end", targetId: options.targetId, reason: "stopped" });
        return { ended: Promise.resolve("stopped"), close: async () => undefined };
      }
      const { sessionId } = await client.send("Target.attachToTarget", {
        targetId: options.targetId,
        flatten: true,
      });
      const filters = options.methods ?? [];
      const domains = new Set(
        filters
          .map((m) => m.split(".")[0])
          .filter((d): d is string => Boolean(d) && d !== "Target"),
      );
      try {
        for (const domain of domains) {
          await client.sendRaw(`${domain}.enable`, {}, { sessionId });
        }
      } catch (error) {
        if (!client.disconnected.aborted) {
          await client.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
        }
        throw error;
      }
      const matches = (method: string) =>
        filters.length === 0 || filters.some((f) => method === f || method.startsWith(`${f}.`));

      let settled = false;
      let resolveEnd!: (reason: ObservationEnd) => void;
      const ended = new Promise<ObservationEnd>((r) => {
        resolveEnd = r;
      });
      const finish = (reason: ObservationEnd, outcome?: "unknown") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        options.signal?.removeEventListener("abort", onAbort);
        client.disconnected.removeEventListener("abort", onDisconnect);
        onRecord({
          kind: "end",
          targetId: options.targetId,
          reason,
          ...(outcome ? { outcome } : {}),
        });
        if (!client.disconnected.aborted && reason !== "target-closed") {
          void client.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
        }
        resolveEnd(reason);
      };
      const onAbort = () => finish("stopped");
      const onDisconnect = () => finish("connection-lost", "unknown");
      const durationMs = options.durationMs ?? (options.signal ? undefined : DEFAULT_OBSERVE_MS);
      const timer = durationMs ? setTimeout(() => finish("timeout"), durationMs) : undefined;
      const unsubscribe = client.subscribe((event) => {
        if (
          event.method === "Target.targetDestroyed" &&
          event.params.targetId === options.targetId
        ) {
          finish("target-closed");
          return;
        }
        if (event.method === "Target.detachedFromTarget" && event.params.sessionId === sessionId) {
          finish("connection-lost", "unknown");
          return;
        }
        if (event.sessionId === sessionId && matches(event.method)) {
          onRecord({
            kind: "event",
            targetId: options.targetId,
            method: event.method,
            params: event.params,
          });
        }
      });
      options.signal?.addEventListener("abort", onAbort, { once: true });
      client.disconnected.addEventListener("abort", onDisconnect, { once: true });
      if (options.signal?.aborted) {
        onAbort();
      } else if (client.disconnected.aborted) {
        onDisconnect();
      } else {
        onRecord({ kind: "ready", targetId: options.targetId });
      }
      return {
        ended,
        close: async () => {
          finish("stopped");
          await ended;
        },
      };
    },
    disconnect: async () => {
      for (const page of Array.from(openPages)) await page.release();
      await client.close();
    },
    close: async () => {
      for (const page of Array.from(openPages)) await page.release();
      if (relayBaseUrl) {
        await client.close().catch(() => undefined);
        try {
          await relayClose(relayBaseUrl, info.id);
        } catch (error) {
          if (!(error instanceof BrowserError && error.code === "SessionNotFound")) {
            throw error;
          }
        }
        await removeSessionMetadata(homeDir, info.id);
        info.status = "closed";
        return;
      }
      if (info.custody === "attached") {
        if (!client.disconnected.aborted) {
          for (const targetId of createdTargets) {
            await client.send("Target.closeTarget", { targetId }).catch(() => undefined);
          }
          await client.close().catch(() => undefined);
        }
        await removeSessionMetadata(homeDir, info.id);
        info.status = "closed";
        return;
      }
      await stopOwnedProcess(client, child, info.pid, ephemeralProfile, info.id);
      await removeSessionMetadata(homeDir, info.id);
      info.status = "closed";
    },
  };

  return session;
}

/** Launch a Chrome/Edge instance and connect over direct CDP (or via Pe.Host relay for session lifetime). */
export async function openBrowser(options: OpenBrowserOptions = {}): Promise<BrowserSession> {
  const homeDir = browserHome(options.home);
  const mode = options.mode ?? "headless";
  const lifetime = options.lifetime ?? "caller";
  const timeoutMs = options.timeoutMs ?? 30_000;
  const viewport = options.viewport ?? DEFAULT_VIEWPORT;
  const explicitViewport = Boolean(options.viewport);
  const explicitId = options.id ? assertValidSessionId(options.id) : undefined;
  assertAllowedChromeArgs(options.args);

  const resolvedProfile = options.profile ? resolve(options.profile) : undefined;
  const resolvedExecutable = options.executablePath ? resolve(options.executablePath) : undefined;

  if (resolvedProfile && isDailyUserDataDir(resolvedProfile)) {
    throw new BrowserError(
      "DailyProfileUnsupported",
      "Chrome/Edge 136+ blocks --remote-debugging-port on the default daily User Data folder. Use attachBrowser({ autoConnect: true }) to connect to your daily browser, or use { persistent: true } for Pea's persistent profile.",
      { outcome: "not-sent" },
    );
  }

  // Persistent CLI/user sessions route through Pe.Host when running so Chrome lives outside
  // caller shell job objects on Windows and survives every agent turn.
  if (lifetime === "session" && !options.direct && !options.home) {
    const relay = discoverRelayBaseUrl();
    if (relay) {
      try {
        const info = await relayLaunch(
          relay,
          {
            id: explicitId,
            mode,
            persistent: options.persistent,
            profile: resolvedProfile,
            profileDirectory: options.profileDirectory,
            executablePath: resolvedExecutable,
            viewport: explicitViewport ? viewport : undefined,
            args: options.args,
          },
          timeoutMs,
        );
        const client = await connectCdp(info.endpoint, { timeoutMs });
        return makeSession({
          info,
          client,
          homeDir,
          relayBaseUrl: relay,
          persistReceipt: false,
        });
      } catch (error) {
        if (!isHostUnavailableError(error)) throw error;
      }
    }
  }

  const id = explicitId ?? randomUUID().slice(0, 12);

  const persistent = Boolean(options.persistent || resolvedProfile);
  const userDataDir = resolvedProfile
    ? resolvedProfile
    : options.persistent
      ? defaultPersistentProfile(options.home)
      : join(homeDir, id, "profile");
  const ephemeralProfile = persistent ? undefined : userDataDir;

  const existingReceipt = await readReceipt(homeDir, id);
  if (existingReceipt && (await probeEndpointAlive(existingReceipt.endpoint))) {
    throw new BrowserError("SessionExists", `Browser session '${id}' is already active.`, {
      outcome: "not-sent",
    });
  }

  return withProfileLaunchLock(userDataDir, timeoutMs, async () => {
    // Refuse to disturb a live browser already owning this profile (e.g. concurrent --persistent launch).
    const existingEndpoint = await activeEndpoint(userDataDir).catch(() => null);
    if (existingEndpoint && (await probeEndpointAlive(existingEndpoint))) {
      throw new BrowserError(
        "ProfileBusy",
        `Browser profile '${userDataDir}' is already in use by a running browser (${existingEndpoint}); use attach instead.`,
        { endpoint: existingEndpoint, outcome: "not-sent" },
      );
    }

    if (ephemeralProfile) {
      await writeFile(join(userDataDir, OWNER_MARKER), id, "utf8");
    }
    // Safe: we just verified no live browser answers `existingEndpoint` under the profile lock.
    await unlink(join(userDataDir, "DevToolsActivePort")).catch(() => undefined);

    const executablePath = await findBrowserExecutable(resolvedExecutable);
    const chromeArgs = [
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      ...(options.profileDirectory ? [`--profile-directory=${options.profileDirectory}`] : []),
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      `--window-size=${viewport.width},${viewport.height}`,
      ...(mode === "headless" ? ["--headless=new"] : []),
      ...(options.args ?? []),
      "about:blank",
    ];

    const detached = lifetime === "session";
    const child = spawn(executablePath, chromeArgs, {
      detached,
      stdio: "ignore",
      windowsHide: true,
    });
    if (detached) child.unref();

    let client: CdpClient | undefined;
    try {
      const endpoint = await waitForDevToolsActivePort(userDataDir, child, timeoutMs);
      client = await connectCdp(endpoint, { timeoutMs });
      const version = await client.send("Browser.getVersion");
      const { targetInfos } = await client.send("Target.getTargets");
      const hasExtensionUiShell = targetInfos.some((t) => isInternalUiTarget(t));
      const firstPage = targetInfos.find((t) => t.type === "page" && !isInternalUiTarget(t));
      if (firstPage) {
        await ensureWindowViewport(
          client,
          firstPage.targetId,
          viewport,
          explicitViewport,
          hasExtensionUiShell,
        );
      }
      const info: SessionInfo = {
        id,
        custody: "owned",
        mode,
        status: "active",
        endpoint,
        pid: child.pid,
        port: endpointPort(endpoint),
        profile: userDataDir,
        ...(options.profileDirectory ? { profileDirectory: options.profileDirectory } : {}),
        executablePath,
        browser: version.product,
        userAgent: version.userAgent,
        persistent,
        viaRelay: false,
        createdAt: new Date().toISOString(),
        createdTargets: [],
      };
      await writeReceipt(homeDir, info);
      return makeSession({
        info,
        client,
        homeDir,
        child: detached ? undefined : child,
        ephemeralProfile,
        persistReceipt: true,
      });
    } catch (error) {
      await stopOwnedProcess(client, child, child.pid, ephemeralProfile, id);
      await removeSessionMetadata(homeDir, id);
      throw error;
    }
  });
}

/** Attach to an already-running Chrome/Edge (daily profile via DevToolsActivePort, explicit endpoint, or Revit WebView2). */
export async function attachBrowser(options: AttachBrowserOptions = {}): Promise<BrowserSession> {
  const homeDir = browserHome(options.home);
  const timeoutMs = options.timeoutMs ?? 60_000;
  const selectorCount =
    Number(options.endpoint !== undefined) +
    Number(Boolean(options.revitSession)) +
    Number(Boolean(options.autoConnect));
  if (selectorCount !== 1) {
    throw new BrowserError(
      "InvalidArgument",
      "Specify exactly one of endpoint, revitSession, or autoConnect.",
      { outcome: "not-sent" },
    );
  }
  if (options.revitSession && options.profile) {
    throw new BrowserError("InvalidArgument", "Cannot combine --revit-session with --profile.", {
      outcome: "not-sent",
    });
  }
  const explicitId = options.id ? assertValidSessionId(options.id) : undefined;
  const resolvedProfile = options.profile ? resolve(options.profile) : undefined;

  // Route daily-Chrome/Edge attach through Pe.Host relay when available so ONE persistent
  // WebSocket stays approved across all Pea turns and CLI calls (zero re-prompts).
  if (!options.direct && !options.home) {
    const relay = discoverRelayBaseUrl();
    if (relay) {
      try {
        const info = await relayAttach(
          relay,
          {
            id: explicitId,
            endpoint: options.endpoint,
            revitSession: options.revitSession,
            autoConnect: options.autoConnect,
            browser: options.browser,
            profile: resolvedProfile,
            timeoutMs,
          },
          timeoutMs,
        );
        const client = await connectCdp(info.endpoint, { timeoutMs });
        return makeSession({
          info,
          client,
          homeDir,
          relayBaseUrl: relay,
          persistReceipt: false,
        });
      } catch (error) {
        if (!isHostUnavailableError(error)) throw error;
      }
    }
  }

  const id =
    explicitId ??
    (options.autoConnect
      ? options.browser
        ? `daily-${options.browser}`
        : "daily"
      : randomUUID().slice(0, 12));

  let wsEndpoint: string;
  let profile = resolvedProfile;
  if (options.autoConnect) {
    const found = await discoverDailyDebugEndpoint(resolvedProfile, options.browser);
    wsEndpoint = found.endpoint;
    profile = found.profile;
  } else if (options.revitSession) {
    wsEndpoint = await resolveRevitBrowserEndpoint(options.revitSession);
  } else {
    wsEndpoint = await getBrowserEndpoint(options.endpoint!);
  }

  const client = await connectCdp(wsEndpoint, { timeoutMs });
  try {
    const version = await client.send("Browser.getVersion");
    const info: SessionInfo = {
      id,
      custody: "attached",
      mode: "attached",
      status: "active",
      endpoint: wsEndpoint,
      port: endpointPort(wsEndpoint),
      ...(profile ? { profile } : {}),
      browser: version.product,
      userAgent: version.userAgent,
      viaRelay: false,
      createdAt: new Date().toISOString(),
      createdTargets: [],
    };
    await writeReceipt(homeDir, info);
    return makeSession({
      info,
      client,
      homeDir,
      persistReceipt: true,
    });
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
}

/** List live browser sessions (both Pe.Host relay sessions and local receipts; prunes stale receipts only). */
export async function listBrowsers(
  options: { home?: string; direct?: boolean } = {},
): Promise<SessionInfo[]> {
  const homeDir = browserHome(options.home);
  const found = new Map<string, SessionInfo>();

  if (!options.direct && !options.home) {
    const relay = discoverRelayBaseUrl();
    if (relay) {
      for (const s of await relayListSessions(relay)) found.set(s.id, s);
    }
  }

  let entries: string[] = [];
  try {
    entries = await readdir(homeDir);
  } catch {
    entries = [];
  }
  for (const name of entries) {
    if (found.has(name) || RESERVED_SESSION_IDS.has(name.toLowerCase())) continue;
    const info = await readReceipt(homeDir, name);
    if (!info) continue;
    const alive =
      info.custody === "owned" && info.pid
        ? pidAlive(info.pid) && (await probeEndpointAlive(info.endpoint))
        : await probeEndpointAlive(info.endpoint);
    if (alive) {
      found.set(info.id, info);
    } else {
      // Only remove stale receipt metadata; never delete a profile dir during listing.
      await removeSessionMetadata(homeDir, info.id);
    }
  }
  return Array.from(found.values());
}

/** Reconnect to an existing live session by id (checks Pe.Host relay first, then local receipts). */
export async function connectBrowser(
  id: string,
  options: { home?: string; timeoutMs?: number; direct?: boolean } = {},
): Promise<BrowserSession> {
  assertValidSessionId(id);
  const homeDir = browserHome(options.home);
  const timeoutMs = options.timeoutMs ?? 15_000;

  if (!options.direct && !options.home) {
    const relay = discoverRelayBaseUrl();
    if (relay) {
      const sessions = await relayListSessions(relay);
      const match = sessions.find((s) => s.id === id);
      if (match) {
        const client = await connectCdp(match.endpoint, { timeoutMs });
        return makeSession({
          info: match,
          client,
          homeDir,
          relayBaseUrl: relay,
          persistReceipt: false,
        });
      }
    }
  }

  const info = await readReceipt(homeDir, id);
  if (!info) {
    throw new BrowserError("SessionNotFound", `No active browser session '${id}'`, {
      outcome: "not-sent",
    });
  }
  let endpoint = info.endpoint;
  // Only re-read DevToolsActivePort for ATTACHED sessions (which never close/kill the browser).
  // Owned sessions stay pinned to their original recorded endpoint so stale receipts never adopt
  // or stop a different browser instance.
  if (info.custody === "attached" && info.profile) {
    if (!(await probeEndpointAlive(endpoint))) {
      const fresh = await activeEndpoint(info.profile).catch(() => null);
      if (fresh) {
        endpoint = fresh;
        info.endpoint = fresh;
        info.port = endpointPort(fresh);
      }
    }
  }
  try {
    const client = await connectCdp(endpoint, { timeoutMs });
    const ephemeralProfile =
      info.custody === "owned" && !info.persistent ? info.profile : undefined;
    return makeSession({
      info,
      client,
      homeDir,
      ephemeralProfile,
      persistReceipt: true,
    });
  } catch (error) {
    // A failed connection NEVER deletes profile data; only remove stale receipt if proven unreachable.
    if (info.custody === "owned" && info.pid && !pidAlive(info.pid)) {
      await removeSessionMetadata(homeDir, info.id);
    }
    throw new BrowserError("SessionClosed", `Browser session '${id}' could not be reached.`, {
      endpoint,
      outcome: "not-sent",
      cause: error,
    });
  }
}
