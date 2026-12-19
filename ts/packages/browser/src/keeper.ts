import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:net";
import { Duplex, Readable, Writable } from "node:stream";
import { appendFile, mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { Effect, Semaphore } from "effect";
import type { SessionInfo, SessionReceipt, Viewport } from "./browser.ts";
import { decodeKeeperConfig } from "./keeper-config.ts";
import { connectCdp, type CdpClient } from "./cdp.ts";
import { getBrowserEndpoint, getProtocol } from "./protocol.ts";
import { stateDirectory } from "@pe/host-contracts/node/service-identity";
import { CLOSE_BUDGET_MS, publishJson, publishSessionReceipt } from "./receipts.ts";
import { acquireAttachment, releaseAttachment, type AttachmentLock } from "./attachment-lock.ts";
import { guardianClient } from "./attached-guardian.ts";
import { browserWorkerCommand } from "./worker.ts";
import { BrowserError } from "./errors.ts";
import { keeperObservations } from "./observations.ts";
import { prepareContentProfile, restrictContentTargets } from "./content-settings.ts";
import { launchApp, overlayFeature, uninstallApp } from "./app-window.ts";
import {
  activeEndpoint,
  assertProfileAvailable,
  chromeExecutable,
  defaultChromeProfile,
  launchGuarded,
  type Guardian,
} from "./platform.ts";

interface Lease {
  socket: Duplex;
  sessionId: string;
  created: boolean;
}
interface Request {
  id: string;
  token: string;
  op: string;
  args?: Record<string, unknown>;
}
const attempt = <A>(body: () => Promise<A>) =>
  Effect.tryPromise({ try: body, catch: (error) => error });
const ignore = (body: () => Promise<unknown>) =>
  Effect.promise(async () => {
    try {
      await body();
    } catch (error) {
      console.error("keeper: asynchronous operation failed", error);
    }
  });

export const defaultViewport = { width: 1600, height: 900 };
/**
 * Size the real window until the page viewport is exactly `want`. An Emulation override would lift
 * whenever its CDP client detached, so every connect and disconnect would relayout the page.
 */
async function holdViewport(
  cdp: CdpClient,
  targetId: string,
  want: Viewport,
  app = false,
): Promise<void> {
  const { sessionId } = await cdp.send("Target.attachToTarget", {
    targetId,
    flatten: true,
  });
  try {
    const { windowId } = await cdp.send("Browser.getWindowForTarget", { targetId });
    let got: [number, number, boolean?] = [0, 0];
    for (let attempt = 0; attempt <= 5; attempt++) {
      got = (
        (await cdp.sendRaw(
          "Runtime.evaluate",
          {
            expression: app
              ? "[innerWidth, innerHeight, !!(navigator.windowControlsOverlay?.visible && navigator.windowControlsOverlay.getTitlebarAreaRect().width > 0)]"
              : "[innerWidth, innerHeight]",
            returnByValue: true,
          },
          { sessionId },
        )) as { result: { value: [number, number, boolean?] } }
      ).result.value;
      const matches = got[0] === want.width && got[1] === want.height;
      if (matches && (!app || got[2])) return;
      if (attempt === 5) break;
      if (!matches) {
        const { bounds } = await cdp.send("Browser.getWindowBounds", { windowId });
        if (bounds.width === undefined || bounds.height === undefined)
          throw new BrowserError("ViewportUnavailable", "Chrome did not report window dimensions");
        await cdp.send("Browser.setWindowBounds", {
          windowId,
          bounds: {
            windowState: "normal",
            width: bounds.width + want.width - got[0],
            height: bounds.height + want.height - got[1],
          },
        });
      }
      await new Promise((done) => setTimeout(done, 100));
    }
    if (app && !got[2])
      throw new BrowserError(
        "AppOverlayUnavailable",
        "Chrome did not activate Window Controls Overlay for this app",
      );
    throw new BrowserError(
      "ViewportUnavailable",
      `Viewport ${want.width}x${want.height} not reached; the window gives ${got[0]}x${got[1]}`,
      { outcome: "unknown" },
    );
  } finally {
    await cdp.sendRaw("Target.detachFromTarget", { sessionId }).catch(() => {});
  }
}

export async function runBrowserKeeper(configFile: string): Promise<void> {
  const config = decodeKeeperConfig(JSON.parse(await readFile(configFile, "utf8")));
  const storage = stateDirectory(config.home, config.id);
  const directory = storage.path;
  const viewport = config.open?.viewport ?? defaultViewport;
  const receiptFile = join(directory, "session.json");
  const trace = (phase: string, detail?: unknown) =>
    appendFile(
      join(directory, "lifecycle-timeline.jsonl"),
      JSON.stringify({ phase, when: new Date().toISOString(), pid: process.pid, detail }) + "\n",
    );
  const leases = new Map<string, Lease>();
  const created = new Set<string>();
  const sockets = new Set<Duplex>();
  const pending = new Map<string, { controller: AbortController; socket: Duplex }>();
  let guardian: Guardian | undefined;
  let attachedGuardian: ReturnType<typeof spawn> | undefined;
  let attachmentLock: AttachmentLock | undefined;
  let cdp: CdpClient | undefined;
  let server: Server | undefined;
  let lock: string | undefined;
  let allocatedProfile: string | undefined;
  let appManifestId: string | undefined;
  let appClaimFile: string | undefined;
  let appCleanup: SessionReceipt["appCleanup"];
  let info: SessionInfo = {
    id: config.id,
    custody: config.open ? "owned" : "attached",
    mode: config.open?.mode ?? (config.open ? "headless" : "attached"),
    endpoint: "",
    temporaryProfile: !config.open?.profile && !!config.open,
    keeperPid: process.pid,
    receipt: receiptFile,
    receiptId: randomUUID(),
    createdAt: new Date().toISOString(),
  };
  let receipt: SessionReceipt | undefined;
  let finish: (() => void) | undefined;
  let closing = false;
  let errorText: string | undefined;
  let errorCode: string | undefined;
  let errorData: unknown;
  const writeReceipt = async (status: "active" | "closed") => {
    await publishSessionReceipt(storage, {
      ...(receipt ?? { controlPort: 0, token: config.token }),
      info,
      status,
      ...(appCleanup ? { appCleanup } : {}),
      ...(errorText ? { error: errorText, errorCode, errorData } : {}),
    });
  };
  const persistCreated = () =>
    writeFile(join(directory, "created-targets.json"), JSON.stringify([...created]));
  const retire = async (targetId: string, close: boolean, socket?: Duplex) => {
    const lease = leases.get(targetId);
    if (!lease || (socket && lease.socket !== socket))
      throw new BrowserError("PageBusy", "Page is not leased by this client", {
        outcome: "not-sent",
      });
    // Borrowed tabs can be released, never closed by lifecycle cleanup.
    if (close && targetId === info.targetId)
      throw new BrowserError("AppTargetReleaseOnly", "Release the app page or stop its session", {
        outcome: "not-sent",
      });
    if (close && !lease.created)
      throw new BrowserError("BorrowedPage", "Borrowed page cannot be closed; use release", {
        outcome: "not-sent",
      });
    leases.delete(targetId);
    await cdp!.sendRaw("Target.detachFromTarget", { sessionId: lease.sessionId }).catch((error) => {
      console.error("keeper: asynchronous operation failed", error);
    });
    if (close && lease.created) {
      await cdp!.sendRaw("Target.closeTarget", { targetId });
      created.delete(targetId);
      await persistCreated();
    }
  };
  const program = Effect.scoped(
    Effect.gen(function* () {
      const mutex = yield* Semaphore.make(1);
      // The scope is acquired before any process/profile mutation, so partial launch failures unwind too.
      yield* Effect.acquireRelease(Effect.void, () =>
        Effect.gen(function* () {
          closing = true;
          const deadlineMs = Date.now() + CLOSE_BUDGET_MS;
          yield* ignore(() =>
            publishJson(storage, "closing.json", { receiptId: info.receiptId, deadlineMs }),
          );
          yield* ignore(() => trace("cleanup.begin"));
          for (const operation of pending.values()) operation.controller.abort();
          for (const socket of sockets) socket.destroy();
          if (server) yield* ignore(() => new Promise<void>((done) => server!.close(() => done())));
          yield* ignore(() => trace("server.closed"));
          if (cdp) {
            if (appManifestId) {
              const manifestId = appManifestId;
              const client = cdp;
              yield* ignore(async () => {
                try {
                  await uninstallApp(client, manifestId);
                  if (process.platform === "win32")
                    await writeFile(join(directory, "app-uninstalled"), manifestId);
                  else if (appClaimFile) await rm(appClaimFile, { force: true });
                  appCleanup = { manifestId };
                } catch (error) {
                  appCleanup = { manifestId, error: String(error) };
                }
              });
            }
            // Owned browser shutdown closes all tabs once; only attachments need per-target retirement.
            for (const targetId of config.open ? [] : created)
              yield* ignore(() =>
                trace("target.close.begin", targetId)
                  .then(() => cdp!.sendRaw("Target.closeTarget", { targetId }, { timeoutMs: 1000 }))
                  .finally(() => trace("target.close.end", targetId)),
              );
            created.clear();
            yield* ignore(persistCreated);
            if (config.open)
              yield* ignore(() =>
                trace("browser.close.begin")
                  .then(() => cdp!.sendRaw("Browser.close", {}, { timeoutMs: 3000 }))
                  .then(
                    (result) => trace("browser.close.replied", result),
                    (error) =>
                      trace("browser.close.error", {
                        code: (error as BrowserError).code,
                        message: (error as Error).message,
                      }),
                  )
                  .finally(() => trace("browser.close.end")),
              );
            yield* ignore(() => cdp!.close());
          }
          if (guardian)
            yield* Effect.promise(async () => {
              try {
                await trace("guardian.stop.begin");
                await guardian!.stop(Math.max(1, deadlineMs - Date.now()));
                await trace("guardian.stop.end");
              } catch (error) {
                await trace("guardian.stop.failed", String(error));
                errorText = String(error);
                errorCode = "CleanupFailed";
              }
            });
          if (attachedGuardian) {
            attachedGuardian.stdin?.end();
            yield* ignore(
              () =>
                new Promise<void>((done) => {
                  if (attachedGuardian!.exitCode !== null) done();
                  else attachedGuardian!.once("exit", () => done());
                }),
            );
          }
          if (attachmentLock) yield* ignore(() => releaseAttachment(attachmentLock!));
          if (lock && !guardian)
            yield* ignore(async () => {
              if ((await readFile(lock!, "utf8")) === config.id) await rm(lock!);
            });
          if (!guardian && info.temporaryProfile && allocatedProfile)
            yield* ignore(async () => {
              if (
                (await readFile(join(allocatedProfile!, ".pe-browser-owner"), "utf8")) === config.id
              )
                await rm(allocatedProfile!, { recursive: true, force: true });
            });
        }),
      );
      yield* attempt(async () => {
        if (config.open) {
          const options = config.open;
          info.viewport = viewport;
          const executable = await chromeExecutable(options.executablePath);
          const profile = resolve(options.profile ?? join(directory, "profile"));
          allocatedProfile = profile;
          // Owned launch never adopts the daily Chrome user-data root.
          const daily = resolve(defaultChromeProfile());
          if (
            daily &&
            (profile.toLowerCase() === daily.toLowerCase() ||
              profile
                .toLowerCase()
                .startsWith(daily.toLowerCase() + (process.platform === "win32" ? "\\" : "/")))
          )
            throw new Error(
              "Daily Chrome profiles require explicit consented attach, not owned launch",
            );
          await assertProfileAvailable(profile, directory);
          await mkdir(profile, { recursive: true });
          lock = profile + ".pe-browser.lock";
          try {
            const handle = await open(lock, "wx", 0o600);
            await handle.writeFile(config.id);
            await handle.close();
          } catch (cause) {
            lock = undefined;
            throw new BrowserError("ProfileBusy", "Retained profile is already leased", {
              cause,
              outcome: "not-sent",
            });
          }
          await writeFile(join(profile, ".pe-browser-owner"), config.id);
          if (options.restrictedContent) await prepareContentProfile(profile);
          // Endpoint freshness is tied to this owned launch, never a stale prior file.
          await rm(join(profile, "DevToolsActivePort"), { force: true });
          let args = options.args ?? [];
          if (
            args.some((arg) => /^--(user-data-dir|remote-debugging|headless)(?:[=-]|$)/.test(arg))
          )
            throw new Error("Launch args cannot override lifecycle profile/debugging/mode flags");
          if (options.app) {
            const enable = "--enable-features=";
            const features = args.filter((arg) => arg.startsWith(enable));
            args = [
              ...args.filter((arg) => !arg.startsWith(enable)),
              enable +
                [...features.map((arg) => arg.slice(enable.length)), overlayFeature].join(","),
            ];
          }
          guardian = await launchGuarded({
            id: config.id,
            directory,
            executable,
            profile,
            temporary: !options.profile,
            debuggingPipe: options.app !== undefined || options.privateControl,
            lock,
            args: [
              ...(options.privateControl
                ? ["--remote-debugging-pipe"]
                : [
                    "--remote-debugging-address=127.0.0.1",
                    "--remote-debugging-port=0",
                    ...(options.app ? ["--remote-debugging-pipe"] : []),
                  ]),
              `--user-data-dir=${profile}`,
              "--no-first-run",
              "--no-default-browser-check",
              "--disable-background-timer-throttling",
              "--disable-renderer-backgrounding",
              // Without it a covered or off-screen visible window stops drawing (0 frames in 2 s).
              "--disable-backgrounding-occluded-windows",
              `--window-size=${viewport.width},${viewport.height}`,
              ...(info.mode === "headless" ? ["--headless=new"] : []),
              ...args,
              "about:blank",
            ],
          });
          info = {
            ...info,
            executablePath: executable,
            profile,
            pid: guardian.pid,
            guardianPid: guardian.process.pid,
          };
          const deadline = Date.now() + (options.timeoutMs ?? 20000);
          let last: unknown;
          while (!options.privateControl && Date.now() < deadline) {
            if (guardian.process.exitCode !== null)
              throw new Error("Chrome guardian exited during launch");
            try {
              info.endpoint = await activeEndpoint(profile);
              break;
            } catch (error) {
              last = error;
            }
            await new Promise((done) => setTimeout(done, 50));
          }
          if (!options.privateControl && !info.endpoint)
            throw new Error("Chrome launch endpoint deadline exceeded", { cause: last });
        } else {
          info = {
            ...info,
            endpoint: await getBrowserEndpoint(config.attach!.endpoint!),
            profile: config.attach?.profile,
          };
          attachmentLock = await acquireAttachment(info.endpoint, {
            id: info.id,
            home: config.home.path,
            receipt: receiptFile,
            receiptId: info.receiptId,
          });
        }
        if (config.open) {
          const debugging = guardian?.debugging;
          if ((config.open.app || config.open.privateControl) && !debugging)
            throw new BrowserError(
              "PwaDomainUnavailable",
              "Chrome PWA commands require a local CDP pipe",
            );
          cdp = await connectCdp(debugging ?? info.endpoint, {
            timeoutMs: config.open.timeoutMs ?? 20000,
          });
        } else {
          await persistCreated();
          const guardianFile = join(directory, "attached-guardian.json");
          await writeFile(
            guardianFile,
            JSON.stringify({
              endpoint: info.endpoint,
              receipt: receiptFile,
              storage,
              lock: attachmentLock,
              timeoutMs: config.attach?.timeoutMs ?? 20000,
            }),
            { mode: 0o600 },
          );
          const worker = browserWorkerCommand("attached-guardian", guardianFile);
          attachedGuardian = spawn(worker.command, worker.args, {
            detached: true,
            windowsHide: true,
            stdio: ["pipe", "pipe", "pipe"],
          });
          attachedGuardian.on("error", () => {});
          attachedGuardian.stderr?.on("data", () => {});
          info = { ...info, guardianPid: attachedGuardian.pid };
          cdp = guardianClient(
            await connectCdp(
              { readable: attachedGuardian.stdout!, writable: attachedGuardian.stdin! },
              { timeoutMs: config.attach?.timeoutMs ?? 20000 },
            ),
          );
        }
        const version = (await cdp.sendRaw(
          "Browser.getVersion",
          {},
          { timeoutMs: config.open?.timeoutMs ?? config.attach?.timeoutMs ?? 20000 },
        )) as { product: string };
        info.browserVersion = version.product;
        if (config.open?.restrictedContent) {
          await restrictContentTargets(cdp, () => {
            void cdp?.send("Browser.close").catch(() => {});
          });
        }
        if (config.open) {
          const { targetInfos } = await cdp.send("Target.getTargets");
          const pages = targetInfos.filter((target) => target.type === "page");
          if (config.open.app) {
            const source = pages.find((target) => target.url === "about:blank");
            if (!source) throw new BrowserError("AppTargetUnavailable", "No Chrome startup page");
            const signal = AbortSignal.timeout(config.open.timeoutMs ?? 20000);
            const claimFile = join(allocatedProfile ?? directory, ".pe-browser-app");
            appClaimFile = claimFile;
            const previous = await readFile(claimFile, "utf8").catch(
              (error: NodeJS.ErrnoException) => {
                if (error.code === "ENOENT") return undefined;
                throw error;
              },
            );
            if (previous !== undefined) {
              const url = URL.parse(previous);
              if (!url || !["http:", "https:"].includes(url.protocol) || url.href !== previous)
                throw new BrowserError(
                  "InvalidAppClaim",
                  "The profile has an invalid app cleanup claim",
                );
              await uninstallApp(cdp, previous);
              await rm(claimFile);
            }
            info.targetId = await launchApp(
              cdp,
              source.targetId,
              config.open.app,
              signal,
              async (id) => {
                await writeFile(claimFile, id, { flag: "wx", flush: true });
                appManifestId = id;
              },
            );
            await holdViewport(cdp, info.targetId, viewport, true);
            await cdp.send("Target.closeTarget", { targetId: source.targetId });
          } else {
            for (const target of pages) {
              // A restored headless tab may start hidden. Chromium defers the renderer's resize
              // until that tab is selected, even though its browser window bounds have changed.
              if (info.mode === "headless")
                await cdp.send("Target.activateTarget", { targetId: target.targetId });
              await holdViewport(cdp, target.targetId, viewport);
            }
          }
        }
      });
      if (!cdp) throw new BrowserError("SessionClosed", "The browser connection is unavailable.");
      cdp.subscribe((event) => {
        if (!event.sessionId) return;
        for (const [targetId, lease] of leases)
          if (lease.sessionId === event.sessionId && !lease.socket.destroyed)
            lease.socket.write(JSON.stringify({ targetId, event }) + "\n");
      });
      const observations = keeperObservations(cdp);
      const locked = <A>(body: () => Promise<A>) =>
        // effect-edge: island, phase 5
        Effect.runPromise(mutex.withPermit(attempt(body)));
      const dispatch = async (socket: Duplex, request: Request): Promise<unknown> => {
        const args = request.args ?? {};
        if (closing)
          throw new BrowserError("SessionClosed", "Browser session is closing", {
            outcome: "not-sent",
          });
        switch (request.op) {
          case "info":
            return info;
          case "targets": {
            const result = (await cdp!.sendRaw("Target.getTargets")) as {
              targetInfos: { targetId: string; type: string; title: string; url: string }[];
            };
            return result.targetInfos.map((target) => ({
              id: target.targetId,
              type: target.type,
              title: target.title,
              url: target.url,
              ...(info.endpoint && {
                webSocketDebuggerUrl: new URL(`/devtools/page/${target.targetId}`, info.endpoint)
                  .href,
              }),
            }));
          }
          case "protocol":
            return getProtocol(info.endpoint, { allowBundled: true, client: cdp! });
          case "observe.start":
            try {
              const observation = pending.get(request.id);
              if (!observation)
                throw new BrowserError("SessionClosed", "The observation request ended.");
              return await observations.start(socket, args, observation.controller.signal);
            } finally {
              pending.delete(request.id);
            }
          case "observe.stop":
            return observations.stop(socket, args.observationId);
          case "page":
            return locked(async () => {
              if (args.url !== undefined && typeof args.url !== "string")
                throw new BrowserError("InvalidOptions", "Page url must be a string", {
                  outcome: "not-sent",
                });
              let targetId = typeof args.targetId === "string" ? args.targetId : undefined;
              let own = false;
              if (targetId && leases.has(targetId))
                throw new BrowserError("PageBusy", `Target ${targetId} is already leased`, {
                  outcome: "not-sent",
                  data: { targetId },
                });
              if (!targetId) {
                const result = (await cdp!.sendRaw("Target.createTarget", {
                  url: args.url ?? "about:blank",
                })) as { targetId: string };
                targetId = result.targetId;
                own = true;
                created.add(targetId);
                await persistCreated();
              }
              try {
                const attached = (await cdp!.sendRaw("Target.attachToTarget", {
                  targetId,
                  flatten: true,
                })) as { sessionId: string };
                leases.set(targetId, {
                  socket,
                  sessionId: attached.sessionId,
                  created:
                    targetId !== info.targetId &&
                    (info.custody === "owned" || own || created.has(targetId)),
                });
                if (args.url && !own)
                  await cdp!.sendRaw(
                    "Page.navigate",
                    { url: args.url },
                    { sessionId: attached.sessionId },
                  );
                return { targetId };
              } catch (error) {
                if (own) {
                  await cdp!.sendRaw("Target.closeTarget", { targetId }).catch((error) => {
                    console.error("keeper: asynchronous operation failed", error);
                  });
                  created.delete(targetId);
                  await persistCreated();
                }
                throw error;
              }
            });
          case "page.close":
          case "page.release":
            return locked(async () => {
              await retire(String(args.targetId), request.op === "page.close", socket);
              return null;
            });
          case "page.send":
          case "browser.send": {
            const controller = pending.get(request.id)?.controller ?? new AbortController();
            pending.set(request.id, { controller, socket });
            try {
              const lease =
                request.op === "page.send" ? leases.get(String(args.targetId)) : undefined;
              if (request.op === "page.send" && (!lease || lease.socket !== socket))
                throw new BrowserError("PageBusy", "Page is not leased by this client", {
                  outcome: "not-sent",
                });
              return await cdp!.sendRaw(
                String(args.method),
                (args.params as Record<string, unknown>) ?? {},
                {
                  ...(lease ? { sessionId: lease.sessionId } : {}),
                  signal: controller.signal,
                  timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
                },
              );
            } finally {
              pending.delete(request.id);
            }
          }
          case "cancel":
            if (pending.get(String(args.requestId))?.socket === socket)
              pending.get(String(args.requestId))?.controller.abort();
            return null;
          case "close":
            setTimeout(() => finish?.(), 20);
            return null;
          default:
            throw new BrowserError("InvalidOperation", `Unknown keeper operation ${request.op}`, {
              outcome: "not-sent",
            });
        }
      };
      yield* attempt(async () => {
        const serve = (socket: Duplex) => {
          sockets.add(socket);
          socket.setEncoding("utf8");
          let buffer = "";
          socket.on("error", () => {});
          socket.on("close", () => {
            sockets.delete(socket);
            observations.removeSocket(socket);
            for (const operation of pending.values())
              if (operation.socket === socket) operation.controller.abort();
            if (closing) return;
            void locked(async () => {
              for (const [targetId, lease] of leases)
                if (lease.socket === socket)
                  await retire(targetId, lease.created).catch((error) => {
                    console.error("keeper: asynchronous operation failed", error);
                  });
            });
          });
          socket.on("data", (chunk: string) => {
            buffer += chunk;
            if (buffer.length > 16 * 1024 * 1024) {
              socket.destroy();
              return;
            }
            let index: number;
            while ((index = buffer.indexOf("\n")) >= 0) {
              const line = buffer.slice(0, index);
              buffer = buffer.slice(index + 1);
              let request: Request;
              try {
                request = JSON.parse(line);
              } catch {
                socket.destroy();
                return;
              }
              if (request.token !== config.token || typeof request.id !== "string") {
                socket.destroy();
                return;
              }
              const startedAt = new Date().toISOString();
              if (request.op.endsWith(".send") || request.op === "observe.start")
                pending.set(request.id, { controller: new AbortController(), socket });
              const operation = {
                keeperRequestId: request.id,
                sessionId: info.id,
                receiptId: info.receiptId,
                method: request.args?.method,
                targetId: request.args?.targetId,
                startedAt,
              };
              const journal = async (state: Record<string, unknown>) => {
                if (!request.op.endsWith(".send")) return;
                const file = await open(join(directory, "operations.jsonl"), "a", 0o600);
                try {
                  await file.writeFile(JSON.stringify({ ...operation, ...state }) + "\n");
                  await file.sync();
                } finally {
                  await file.close();
                }
              };
              void journal({ state: "started", outcome: "unknown" })
                .then(() => dispatch(socket, request))
                .then(async (result) => {
                  await journal({
                    state: "finished",
                    finishedAt: new Date().toISOString(),
                    outcome: "completed",
                  });
                  if (!socket.destroyed)
                    socket.write(JSON.stringify({ id: request.id, result: result ?? null }) + "\n");
                })
                .catch(async (error) => {
                  const e = error as Error & {
                    code?: string;
                    method?: string;
                    outcome?: string;
                    requestId?: number;
                    protocolCode?: number;
                    data?: unknown;
                  };
                  const result = {
                    message: e.message,
                    code: e.code ?? "LifecycleError",
                    method: e.method,
                    outcome: e.outcome,
                    requestId: e.requestId,
                    protocolCode: e.protocolCode,
                    data: e.data,
                  };
                  try {
                    await journal({
                      state: "finished",
                      finishedAt: new Date().toISOString(),
                      ...result,
                    });
                  } catch (journalError) {
                    socket.destroy(journalError as Error);
                    return;
                  }
                  if (!socket.destroyed)
                    socket.write(JSON.stringify({ id: request.id, error: result }) + "\n");
                });
            }
          });
        };
        let controlPort = 0;
        if (config.open?.privateControl) {
          serve(
            Duplex.from({
              readable: Readable.toWeb(process.stdin),
              writable: Writable.toWeb(process.stdout),
            }),
          );
        } else {
          server = createServer(serve);
          await new Promise<void>((done, reject) => {
            server!.once("error", reject);
            server!.listen(0, "127.0.0.1", done);
          });
          controlPort = (server.address() as { port: number }).port;
        }
        receipt = {
          info,
          token: config.token,
          controlPort,
          status: "active",
        };
        await writeReceipt("active");
      });
      yield* Effect.promise(
        () =>
          new Promise<void>((done) => {
            finish = done;
            process.once("SIGTERM", done);
            process.once("SIGINT", done);
            if (config.lifetime === "caller") {
              process.stdin.resume();
              process.stdin.once("end", done);
              if (process.stdin.readableEnded) done();
            }
            guardian?.process.once("exit", done);
          }),
      );
    }),
  );
  try {
    // effect-edge: cli-main
    await Effect.runPromise(program);
  } catch (error) {
    errorText = error instanceof Error ? error.message : String(error);
    errorCode = (error as { code?: string }).code;
    errorData = (error as { data?: unknown }).data;
    throw error;
  } finally {
    await trace("terminal.begin", { errorCode });
    await writeReceipt("closed");
    await trace("terminal.published", { errorCode });
  }
}
