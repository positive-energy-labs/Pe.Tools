import { reveal } from "@pe/host-contracts/credential-read";
import { requireHostMount } from "./command-registry.ts";
import { execHostFile } from "@pe/host-internal/host-child";
import { existsSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { Clock, Context, Deferred, Effect, Exit, Layer, Option, Schedule } from "effect";
import { HttpRouter, HttpServer, HttpServerResponse as Response } from "effect/http";
import { hostProcessIdentity } from "@pe/host-contracts/contracts";
import {
  discoverService,
  readServiceFile,
  sweepDeadServiceFiles,
  type ServiceFile,
} from "@pe/host-contracts/node/service-credentials";
import {
  claimServiceHost,
  chooseServicePort,
  rememberServicePort,
  type ServiceHostDescriptor,
  type ServiceHostHandle,
} from "@pe/host-contracts/node/service-credentials";
import {
  DesktopHostConfig,
  resolveDesktopHostConfig,
  type DesktopHostConfigValue,
} from "./desktop-config.ts";

export type HostOwnership = Pick<
  DesktopHostConfigValue,
  | "executablePath"
  | "lane"
  | "processId"
  | "serviceName"
  | "sourceRoot"
  | "installedRoot"
  | "rootPath"
>;
import { trayExecutable } from "./installed-tray.ts";
import { ListenedAt, type ClaimTelemetry } from "./claim-telemetry.ts";
import {
  runtimeOwnerRejection,
  trayOwnerArguments,
} from "@pe/host-contracts/node/service-identity";
import { RequestIdentity } from "@pe/host-core";
import { writeTerminalContext } from "./page-identity.ts";

/** The SDK's refusal when the host's own start time could not be read in time; transient under load. */
const unverifiedStartTimeReason = "The host process start time could not be verified.";

// The dev script authorizes same-checkout dev takeover only; the SDK owns cooperative retirement.
const DEV_TAKEOVER_ARGUMENT = "--take-over-host";
/** The installed host's preferred port (product.payloads.json `preferredPort`); every client reads the bound port from the service file. */
export const installedPort = 5180;

type PortOccupant = {
  readonly pid: number;
  readonly executable: string;
  readonly serviceName?: string;
};

/** A successful exclusive bind proves availability; the actual host bind and SDK claim still arbitrate races. */
function installedPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const server = createServer().unref();
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") resolve(false);
      else reject(error);
    });
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () =>
      server.close((error) => (error ? reject(error) : resolve(true))),
    );
  });
}

/** Native netstat's numeric listener rows; unknown formats never establish an owner. */
function tcpListenerPids(stdout: string, port: number): number[] {
  const endpoints = new Set([`127.0.0.1:${port}`, `0.0.0.0:${port}`, `[::]:${port}`]);
  const pids = new Set<number>();
  for (const line of stdout.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    if (fields[0] !== "TCP") continue;
    if (fields.length !== 5) throw Error("Unrecognized native TCP owner census row.");
    if (fields[3] !== "LISTENING" || !endpoints.has(fields[1]!)) continue;
    const pid = Number(fields[4]);
    if (!/^[1-9]\d*$/.test(fields[4]!) || !Number.isSafeInteger(pid))
      throw Error("Native TCP owner census returned an invalid process id.");
    pids.add(pid);
  }
  return [...pids];
}

/** Read-only Windows census; SDK readers own record parsing. Never signal an occupant. */
async function readPortOccupants(appBase: string, port: number): Promise<PortOccupant[]> {
  // Get-NetTCPConnection requires CIM, which is unavailable even to SYSTEM in Windows Sandbox.
  // netstat reads the native TCP table; Get-Process/SDK discovery retain independent PID/path/start proof.
  const tcp = await execHostFile("netstat", ["-ano", "-p", "tcp"], {
    windowsHide: true,
    timeout: 5_000,
  });
  const pids = tcpListenerPids(tcp.stdout, port);
  if (pids.length === 0) return [];
  const { stdout } = await execHostFile(
    "powershell",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$ErrorActionPreference='Stop'; $owners=@(${pids.join(",")}); $rows=@(foreach ($ownerPid in $owners) { $p=Get-Process -Id $ownerPid; [pscustomobject]@{pid=$ownerPid;executable=$(if ($p.Path) {$p.Path} else {$p.ProcessName + ' (path unavailable)'})} }); ConvertTo-Json -InputObject $rows -Compress`,
    ],
    { windowsHide: true, timeout: 5_000 },
  );
  const occupants = JSON.parse(stdout) as PortOccupant[];
  const entries = await readdir(join(appBase, "state", "service")).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  const records = await Promise.all(
    entries
      .filter((entry) => entry.endsWith(".json"))
      .map(async (entry) => {
        const name = entry.slice(0, -5);
        return { name, file: await readServiceFile(appBase, name) };
      }),
  );
  return occupants.map((occupant) => ({
    ...occupant,
    serviceName: records.find(({ file }) => file?.pid === occupant.pid && file.port === port)?.name,
  }));
}

const bindingDependencies = {
  discover: discoverService,
  readRecord: readServiceFile,
  choosePort: chooseServicePort,
  portAvailable: installedPortAvailable,
  occupants: readPortOccupants,
  healthy: async (file: ServiceFile) => {
    try {
      const response = await fetch(
        `http://127.0.0.1:${file.port}${file.health ?? hostProcessIdentity.healthPath}`,
        { signal: AbortSignal.timeout(1_000), redirect: "manual" },
      );
      await response.body?.cancel();
      return response.status >= 200 && response.status < 400;
    } catch {
      return false;
    }
  },
  retire: async (file: ServiceFile) => {
    const response = await fetch(
      `http://127.0.0.1:${file.port}${hostProcessIdentity.shutdownPath}`,
      {
        method: "POST",
        headers: { "x-pe-service-token": reveal(file.token) },
        signal: AbortSignal.timeout(5_000),
      },
    );
    await response.body?.cancel();
    if (!response.ok) throw new Error(`shutdown returned HTTP ${response.status}`);
  },
  sleep: (ms: number) => sleep(ms),
  alive: (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  },
};

const sameExecutable = (a: string, b: string) =>
  a.replaceAll("\\", "/").toLowerCase() === b.replaceAll("\\", "/").toLowerCase();

function describeOccupant(occupant: PortOccupant): string {
  return `pid ${occupant.pid}, executable ${occupant.executable}${occupant.serviceName ? `, service '${occupant.serviceName}'` : ""}`;
}

/** Installed reuse/refusal happens before bind. Dev retains SDK port choice and takeover, never on the installed port. */
export async function prepareHostBinding(
  open: boolean,
  version: string,
  ownership: HostOwnership = resolveDesktopHostConfig(),
  dependencies = bindingDependencies,
  updatePort: number | null = null,
): Promise<number | ServiceFile> {
  const appBase = ownership.rootPath;
  let live =
    ownership.lane === "installed" || open
      ? await dependencies.discover(appBase, ownership.serviceName, { verifyOwner: true })
      : null;
  if (ownership.lane === "dev") {
    if (live) {
      const rejection = runtimeOwnerRejection(ownership, {
        ...live,
        serviceName: ownership.serviceName,
      });
      if (rejection) throw Error(`Dev host reuse refused: ${rejection}`);
    }
    if (open && live?.version === version) return live;
    // A dev host never takes the installed port, even a remembered one: a test Revit's orphaned dev
    // host held 5180 and the user's installed host refused to start (2026-11-03). 0 = any free port.
    const port = await dependencies.choosePort(appBase, ownership.serviceName, 0);
    return port === installedPort ? 0 : port;
  }
  if (!live && !(await dependencies.portAvailable(installedPort))) {
    let owners: PortOccupant[] = [];
    try {
      owners = await dependencies.occupants(appBase, installedPort);
    } catch {
      // A failed census cannot establish a booting peer; the tail still chooses a free port.
    }
    if (owners.some((owner) => sameExecutable(owner.executable, ownership.executablePath))) {
      // The socket precedes the SDK record. Binding elsewhere here creates a second claimant,
      // whose SDK takeover can shut down the first after waiting on its claim lease.
      for (let attempt = 0; attempt <= 60; attempt++) {
        live = await dependencies.discover(appBase, ownership.serviceName, { verifyOwner: true });
        if (live) break;
        if (await dependencies.portAvailable(installedPort)) return installedPort;
        if (attempt === 60) {
          // Verified discovery can fail for a recorded peer; a second SDK claim would shut it down.
          const recorded = await dependencies.readRecord(appBase, ownership.serviceName);
          if (recorded)
            throw new Error(
              `Installed host refused: service '${ownership.serviceName}' has an unverifiable record (${describeOccupant({ pid: recorded.pid, executable: recorded.executablePath ?? "unknown", serviceName: ownership.serviceName })}) on port ${recorded.port}. The first host keeps serving.`,
            );
          break;
        }
        await dependencies.sleep(500);
      }
    }
  }
  if (live) {
    const owners = await dependencies.occupants(appBase, live.port);
    const verified =
      live.lane === "installed" &&
      live.executablePath &&
      sameExecutable(live.executablePath, ownership.executablePath) &&
      owners.some(
        (owner) => owner.pid === live.pid && sameExecutable(owner.executable, live.executablePath!),
      ) &&
      (await dependencies.healthy(live));
    if (!verified)
      throw new Error(
        `Installed host refused: service '${ownership.serviceName}' has a live ${live.lane} record (${describeOccupant({ pid: live.pid, executable: live.executablePath ?? "unknown", serviceName: ownership.serviceName })}); not a verified serving installed incumbent. ${owners.map(describeOccupant).join("; ")}`,
      );
    if (live.version === version) return live;
    console.log(`pe-host retiring ${live.version} incumbent pid ${live.pid} on port ${live.port}`);
    try {
      await dependencies.retire(live);
    } catch (cause) {
      throw new Error(
        `Installed host refused: stale incumbent pid ${live.pid}, version ${live.version} failed to retire.`,
        { cause },
      );
    }
    // Wait for the PROCESS to exit, not just the port: the SDK claim refuses while the retiring pid
    // is alive (installed policy evicts nothing), and a host disposing its tray releases the port
    // seconds before it exits. That race left 0.7.4's stub-relaunched host a silent claim loser.
    for (let attempt = 0; attempt <= 30; attempt++) {
      if (!dependencies.alive(live.pid)) break;
      if (attempt === 30)
        throw new Error(
          `Installed host refused: stale incumbent pid ${live.pid}, version ${live.version} is still running after shutdown.`,
        );
      await dependencies.sleep(1_000);
    }
  }
  if (updatePort !== null) {
    // The installer waits for the predecessor PID. Anything still listening here has a
    // separate lifetime. Give it five seconds to leave without evicting a foreign listener.
    for (let attempt = 0; attempt <= 10; attempt++) {
      if (await dependencies.portAvailable(updatePort)) return updatePort;
      if (attempt < 10) await dependencies.sleep(500);
    }
    console.warn(
      `pe-host: update origin port ${updatePort} is still occupied; choosing a different address.`,
    );
  }
  if (await dependencies.portAvailable(installedPort)) return installedPort;
  let detail: string;
  try {
    const owners = await dependencies.occupants(appBase, installedPort);
    detail = owners.length
      ? owners.map(describeOccupant).join("; ")
      : "unknown listener or inaccessible port";
  } catch (cause) {
    detail = `owner census unavailable: ${String(cause)}`;
  }
  // Departs from v0.7.30 (which refused and left the user with no host): a foreign holder of the
  // preferred port never blocks the installed host. Pe.App, tray, Pea, MCP and the SDK supervisor
  // read the bound port from the service file; the PWA's origin (and its site data) follows the port.
  console.warn(
    `pe-host: 127.0.0.1:${installedPort} is held (${detail}); binding a free port instead. No takeover.`,
  );
  return 0;
}

/**
 * Lifecycle handles shared between the launch root and the request handlers (Pillar 3):
 * - `latch`: raced against `Layer.launch`; tripping it closes the launch scope so every finalizer
 *   runs (graceful server close, the T3 sidecar, service-file release), replacing the old
 *   `process.exit(0)` that skipped them.
 * - `handle`: resolved once the SDK claim (`claimServiceHost`) installs this host's identity on bind.
 *   The shutdown route awaits it to authorize with the claim's per-launch token; the claim owns the
 *   service-file lifecycle (write on claim, delete on release) — no locally minted token or writer.
 */
export class HostLifecycle extends Context.Service<
  HostLifecycle,
  {
    readonly latch: Deferred.Deferred<void>;
    readonly handle: Deferred.Deferred<ServiceHostHandle>;
    readonly onBound?: (port: number, claim: ClaimTelemetry) => void;
    /**
     * Records a refused claim before the host dies. `ServiceFileLive` bounds it and swallows its
     * failure, so shutdown never waits on telemetry.
     */
    readonly onClaimRefused?: (reason: string, claim: ClaimTelemetry) => Promise<void>;
    readonly startTray?: (handle: ServiceHostHandle) => Promise<() => Promise<void>>;
    /** When mounted inside T3 (`T3PluginHost`), asks the outer host server process to shut down. */
    readonly requestShutdown?: () => void;
  }
>()("pe/HostLifecycle") {}

/**
 * The host version reported in the service file. On the installed lane it is read from the payload
 * manifest the MSI copies to the install root — `product.payloads.json` is the single authority for
 * the installed layout and its version, so nothing is stamped into this package at pack time. A
 * missing or unparsable manifest is fatal: reporting a placeholder version to `session list` would
 * be a lie about which build is serving. The source lane is "dev" and reads nothing.
 */
export function resolveHostVersion(
  ownership: Pick<DesktopHostConfigValue, "lane" | "rootPath"> = resolveDesktopHostConfig(),
): string {
  if (ownership.lane !== "installed") return "dev";
  const manifestPath = join(ownership.rootPath, "product.payloads.json");
  let version: unknown;
  try {
    version = (JSON.parse(readFileSync(manifestPath, "utf8")) as { version?: unknown }).version;
  } catch (cause) {
    throw new Error(`Installed host cannot read its payload manifest at ${manifestPath}.`, {
      cause,
    });
  }
  if (typeof version !== "string" || version.length === 0)
    throw new Error(`Payload manifest ${manifestPath} has no usable "version".`);
  return version;
}

/**
 * Build the SDK claim descriptor on bind. `executablePath` names the manifest launch entry
 * for installed reuse, and the receipt's PID belongs to the Node process holding the owner lock.
 * Dev receipts match by checkout instead of the runner's executable.
 */
function buildHostDescriptor(
  port: number,
  ownership: Pick<
    DesktopHostConfigValue,
    "serviceName" | "lane" | "executablePath" | "sourceRoot" | "rootPath"
  >,
): ServiceHostDescriptor {
  return {
    name: ownership.serviceName,
    lane: ownership.lane,
    version: resolveHostVersion(ownership),
    port,
    executablePath: ownership.executablePath,
    sourceRoot: ownership.lane === "dev" ? (ownership.sourceRoot ?? undefined) : undefined,
    shutdown: hostProcessIdentity.shutdownPath,
    // Service-file schema 3: the relative path a READER may probe to decide this host is UP.
    // `pe-revit session list` narrates companion legs and never starts them, so without this it
    // can only infer liveness from a TCP accept — and a reused port makes a stranger look like us.
    // Declaring the health path is what gets this leg the `health` rung instead of the `tcp` one.
    health: hostProcessIdentity.healthPath,
    policy: {
      evicts:
        ownership.lane === "dev" && process.argv.includes(DEV_TAKEOVER_ARGUMENT) ? ["dev"] : [],
    },
  };
}

/**
 * Claims sole ownership through the product's credential adapter over the SDK. The SDK
 * writes the identity file with the actual bound port, evicts a policy-permitted
 * incumbent end-to-end (SDK-owned — no local probe/takeover), and its handle deletes the file on
 * graceful shutdown. Depends on `HttpServer` so it runs after bind (the bound port is authoritative,
 * A10 discovery is file-based), and on `HostLifecycle` to publish the claim handle for the shutdown
 * route. A source host can wait out another supervisor's startup lease.
 */
/**
 * Acquires the SDK service claim for `port` inside the current Scope, writes the exact
 * `schemaVersion 3` service receipt file, restores env vars on release, starts the installed tray
 * when configured, and resolves `HostLifecycle.handle`.
 * Shared verbatim by both standalone `ServiceFileLive` and the T3 server plugin `onListening`.
 */
export const acquireHostServiceClaim = (port: number) =>
  Effect.gen(function* () {
    const ownership = Option.getOrElse(yield* Effect.serviceOption(DesktopHostConfig), () =>
      resolveDesktopHostConfig(),
    );
    const { handle: handleDeferred, startTray, onBound, onClaimRefused } = yield* HostLifecycle;
    // The bind time is captured when the listener binds, before the routes build. Uptime now is
    // only the fallback for graphs that provide no server layer (standalone unit tests).
    const listenedAt = yield* Effect.serviceOption(ListenedAt);
    const bootToListenMs =
      listenedAt._tag === "Some" ? listenedAt.value.ms : Math.round(process.uptime() * 1000);
    const appBase = ownership.rootPath;
    // Both variables describe a host that is RUNNING — a spawned child reads them to call back
    // into this process. They become lies the moment the claim releases, so they are scoped to it
    // and restored on the way out. (Unrestored, an in-process host inside a test run leaves its
    // dead port in `PE_TOOLS_HOST_BASE_URL` for every later file.)
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const previous = {
          [hostProcessIdentity.hostBaseUrlVariable]:
            process.env[hostProcessIdentity.hostBaseUrlVariable],
          [hostProcessIdentity.serviceNameVariable]:
            process.env[hostProcessIdentity.serviceNameVariable],
        };
        process.env[hostProcessIdentity.hostBaseUrlVariable] = `http://127.0.0.1:${port}`;
        process.env[hostProcessIdentity.serviceNameVariable] = ownership.serviceName;
        return previous;
      }),
      (previous) =>
        Effect.sync(() => {
          for (const [name, value] of Object.entries(previous))
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }),
    );
    console.log(
      `pe-host service claim requested name=${ownership.serviceName} leaseHandoff=${Boolean(process.env.PE_SERVICE_LEASE_PATH)}`,
    );
    if (ownership.lane === "dev") {
      const existing = yield* Effect.promise(() => readServiceFile(appBase, ownership.serviceName));
      if (existing) {
        const rejection = runtimeOwnerRejection(ownership, {
          ...existing,
          serviceName: ownership.serviceName,
        });
        if (rejection)
          return yield* Effect.die(new Error(`Dev host service claim refused: ${rejection}`));
      }
    }
    const claimStartedAt = yield* Clock.currentTimeMillis;
    let claimAttempts = 0;
    const measuredClaim = Effect.gen(function* () {
      return {
        bootToListenMs,
        claimMs: Math.max(0, (yield* Clock.currentTimeMillis) - claimStartedAt),
        claimAttempts: Math.max(1, claimAttempts),
      } satisfies ClaimTelemetry;
    });
    const acquireClaim = Effect.acquireRelease(
      Effect.promise(() => {
        claimAttempts++;
        return claimServiceHost(appBase, buildHostDescriptor(port, ownership));
      }).pipe(
        Effect.flatMap((result) =>
          result.claimed ? Effect.succeed(result.handle) : Effect.fail(result.reason),
        ),
      ),
      (handle) => Effect.promise(() => handle.release()),
    );
    const handle = yield* acquireClaim.pipe(
      Effect.retry({
        // Seven 15-second SDK attempts cover the loader's 90-second startup budget.
        times: 6,
        schedule: Schedule.spaced("1 second"),
        while: (reason) => {
          // The SDK exposes both transient refusals only in their reason text, so match these
          // exact ones. Policy conflicts and owner refusals are never retried.
          // Lease contention: a disappearing lock can look unreadable at the boundary of an attempt.
          const busy =
            ownership.lane === "dev" &&
            reason.startsWith(`service '${ownership.serviceName}' is busy in another supervisor (`);
          if (busy) console.warn(`Dev host waiting to claim its service: ${reason}`);
          // The start-time probe spawns PowerShell under a 3s timeout, which post-install CPU load
          // can exceed on either lane (0.7.41 sandbox: 3.045s, host died with zero retries).
          const unverified = reason === unverifiedStartTimeReason;
          if (unverified) console.warn(`pe-host retrying service claim: ${reason}`);
          return busy || unverified;
        },
      }),
      Effect.catch((reason) =>
        Effect.sync(() => console.error(`pe-host service claim refused: ${reason}`)).pipe(
          // The refusal reaches host.log.txt before the unwind starts the finalizers.
          Effect.andThen(measuredClaim),
          // The fault is evidence, never a gate: bounded and swallowed so the die below is prompt.
          Effect.flatMap((claim) =>
            Effect.tryPromise({
              try: async () => onClaimRefused?.(reason, claim),
              catch: String,
            }).pipe(Effect.timeout("2 seconds"), Effect.ignore),
          ),
          Effect.andThen(Effect.die(new Error(`host service claim refused: ${reason}`))),
        ),
      ),
    );
    const claim = yield* measuredClaim;
    // The owner's terminal context belongs to the claim holder alone: written after the claim,
    // removed with it. A host that loses the claim never touches the holder's file.
    yield* Effect.acquireRelease(
      Effect.sync(() => writeTerminalContext(ownership.rootPath, ownership.serviceName)),
      (terminal) => Effect.sync(() => terminal.retire()),
    );
    yield* Effect.result(
      Effect.promise(() => rememberServicePort(appBase, ownership.serviceName, port)),
    );
    // Hygiene: other worktrees' crashed hosts leave corpses; sweep dead host-source-* files (never
    // our own live claim, never the installed "host", never unreadable files — those are doctor's).
    yield* Effect.result(
      Effect.promise(() =>
        sweepDeadServiceFiles(appBase, {
          prefix: `${hostProcessIdentity.serviceName}-source-`,
          exclude: [ownership.serviceName],
        }),
      ),
    );
    console.log(`pe-host service claim acquired pid=${handle.serviceFile.pid} port=${port}`);
    onBound?.(port, claim);
    if (ownership.lane === "installed" && startTray)
      yield* Effect.acquireRelease(
        Effect.promise(() => startTray(handle)),
        (dispose) => Effect.promise(dispose),
      );
    yield* Deferred.succeed(handleDeferred, handle);
    return handle;
  });

export const ServiceFileLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const server = yield* HttpServer.HttpServer;
    const address = server.address;
    const port = address._tag === "UnixPathAddress" ? 0 : address.port;
    yield* acquireHostServiceClaim(port);
  }),
);

/**
 * Graceful self-shutdown authorized by the SDK claim's per-launch token (`x-pe-service-token` header
 * or a JSON body `{ token }`), validated through `authorizeShutdownFor`. Respond 200 FIRST, then trip
 * the latch on a detached fiber so the response flushes before the launch scope tears the server down.
 * No dev-lane header guard: the installed-lane C# supervisor no longer evicts a healthy dev host (D4),
 * so the token alone is the authority.
 */
export const adminShutdownRoute = HttpRouter.add(
  ...requireHostMount("POST", hostProcessIdentity.shutdownPath, "Act").address,
  () =>
    Effect.gen(function* () {
      const { caller } = yield* RequestIdentity;
      const ownership = Option.getOrElse(yield* Effect.serviceOption(DesktopHostConfig), () =>
        resolveDesktopHostConfig(),
      );
      if (caller.kind !== "service" || caller.service !== ownership.serviceName)
        return yield* Response.json({ error: "Forbidden" }, { status: 403 });
      const { latch, requestShutdown } = yield* HostLifecycle;

      yield* Effect.forkDetach(
        Deferred.succeed(latch, undefined).pipe(
          Effect.andThen(Effect.yieldNow),
          Effect.andThen(Effect.sync(() => requestShutdown?.())),
        ),
      );
      return yield* Response.json({ shuttingDown: true, lane: ownership.lane });
    }),
);

/** The native launcher owns PWA identity, registration and the browser's install flow. */
export async function openWindow(
  port: number,
  ownership: DesktopHostConfigValue = resolveDesktopHostConfig(),
): Promise<void> {
  const backend = `http://127.0.0.1:${port}/`;
  const response = await fetch(backend, {
    headers: { Accept: "text/html" },
    redirect: "manual",
    signal: AbortSignal.timeout(60_000),
  });
  const location = response.headers.get("location");
  if (!response.ok && !(response.status >= 300 && response.status < 400 && location))
    throw Error(`Window page is unavailable (HTTP ${response.status}).`);
  const destination = new URL(location ?? backend, backend);
  if (
    destination.protocol !== "http:" ||
    destination.hostname !== "127.0.0.1" ||
    destination.username ||
    destination.password
  )
    throw Error("Window page is not this local frontend.");
  await response.body?.cancel();
  const executable = trayExecutable(ownership);
  if (!existsSync(executable)) throw Error("Native PWA launcher is not built for this runtime.");
  await execHostFile(
    executable,
    [...trayOwnerArguments(ownership), "--launch-window", destination.href],
    {
      windowsHide: true,
      timeout: 10_000,
    },
  );
}

/** Same installed-PWA/install flow as the tray and --open, authorized by the claim token. */
export const adminWindowRoute = HttpRouter.add(
  ...requireHostMount("POST", "/admin/window", "Act").address,
  () =>
    Effect.gen(function* () {
      const { caller } = yield* RequestIdentity;
      const ownership = Option.getOrElse(yield* Effect.serviceOption(DesktopHostConfig), () =>
        resolveDesktopHostConfig(),
      );
      if (caller.kind !== "service" || caller.service !== ownership.serviceName)
        return yield* Response.json({ error: "Forbidden" }, { status: 403 });
      const polled = yield* Deferred.poll((yield* HostLifecycle).handle);
      if (polled._tag === "None")
        return yield* Response.json({ error: "Host service claim is not ready." }, { status: 503 });
      const handleExit = yield* Effect.exit(polled.value);
      if (!Exit.isSuccess(handleExit))
        return yield* Response.json({ error: "Host service claim failed." }, { status: 503 });
      const handle = handleExit.value;
      const opened = yield* Effect.tryPromise(() =>
        openWindow(handle.serviceFile.port, ownership),
      ).pipe(
        Effect.map(() => true),
        Effect.catch(() => Effect.succeed(false)),
      );
      if (!opened)
        return yield* Response.json(
          { error: "Could not open the PWA or its install page." },
          { status: 502 },
        );
      return yield* Response.json({ opened: true });
    }),
);
