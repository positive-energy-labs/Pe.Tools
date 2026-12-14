import { hostProcessIdentity } from "@pe/host-contracts/contracts";
import { rememberServicePort } from "@pe/revit-client/pe-service-host";
import {
  type ServiceHostDescriptor,
  type ServiceHostHandle,
  serviceCredentials,
} from "@pe/host-contracts/node/service-credentials";
import { runtimeOwnerRejection } from "@pe/host-contracts/node/service-identity";
import { execHostFile, spawnHostChild } from "@pe/host-internal/host-child";
import { Clock, Context, Deferred, Effect, Exit, Option, Schedule } from "effect";
import { HttpRouter, HttpServerResponse as Response } from "effect/http";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { requireHostMount } from "./command-registry.ts";
import { trayOwnerArguments } from "./desktop-config.ts";

import {
  DesktopHostConfig,
  resolveDesktopHostConfig,
  type DesktopHostConfigValue,
} from "./desktop-config.ts";

import { trayExecutable } from "./installed-tray.ts";

import { RequestIdentity, type InProcDoor } from "@pe/host-core";
import { writeTerminalContext } from "./page-identity.ts";

/** The SDK's refusal when the host's own start time could not be read in time; transient under load. */
const unverifiedStartTimeReason = "The host process start time could not be verified.";

/** What the service claim measured: how long the host took to listen and to win (or lose) the claim. */
interface ClaimTelemetry {
  /** Process start to the bound listener's claim request. */
  readonly bootToListenMs: number;
  /** Claim request to the claim acquired or finally refused, retries included. */
  readonly claimMs: number;
  /** SDK `claimServiceHost` calls made, at least one. */
  readonly claimAttempts: number;
}

export class HostLifecycle extends Context.Service<
  HostLifecycle,
  {
    readonly handle: Deferred.Deferred<ServiceHostHandle>;
    /**
     * Records a refused claim before the host dies. The claim bounds it and swallows its
     * failure, so shutdown never waits on telemetry.
     */
    readonly onClaimRefused?: (reason: string, claim: ClaimTelemetry) => Promise<void>;
    readonly startTray?: (handle: ServiceHostHandle) => Promise<() => Promise<void>>;
    /** Asks the serving T3 process to shut down. */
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
 * The installed launcher owns the Windows job. The SDK verifies its image and start time
 * before publishing its PID. Node holds the service lock for the lifetime of the listener.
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
    entryProcess: ownership.lane === "installed" ? "parent" : undefined,
    sourceRoot: ownership.lane === "dev" ? (ownership.sourceRoot ?? undefined) : undefined,
    shutdown: hostProcessIdentity.shutdownPath,
    // Service-file schema 3: the relative path a READER may probe to decide this host is UP.
    // `pe-revit session list` narrates companion legs and never starts them, so without this it
    // can only infer liveness from a TCP accept — and a reused port makes a stranger look like us.
    // Declaring the health path is what gets this leg the `health` rung instead of the `tcp` one.
    health: hostProcessIdentity.healthPath,
    policy: {
      evicts: ownership.lane === "dev" && process.env.PE_DEV_TAKE_OVER_HOST === "1" ? ["dev"] : [],
    },
  };
}

export const acquireHostServiceClaim = (port: number, bootToListenMs: number) =>
  Effect.gen(function* () {
    const ownership = Option.getOrElse(yield* Effect.serviceOption(DesktopHostConfig), () =>
      resolveDesktopHostConfig(),
    );
    const { handle: handleDeferred, startTray, onClaimRefused } = yield* HostLifecycle;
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
      const existing = yield* Effect.promise(() =>
        serviceCredentials.readServiceFile(appBase, ownership.serviceName),
      );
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
        return serviceCredentials.claimServiceHost(appBase, buildHostDescriptor(port, ownership));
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
        serviceCredentials.sweepDeadServiceFiles(appBase, {
          prefix: `${hostProcessIdentity.serviceName}-source-`,
          exclude: [ownership.serviceName],
        }),
      ),
    );
    console.log(`pe-host service claim acquired pid=${handle.serviceFile.pid} port=${port}`);
    if (ownership.lane === "installed" && startTray)
      yield* Effect.acquireRelease(
        Effect.promise(() => startTray(handle)),
        (dispose) => Effect.promise(dispose),
      );
    yield* Deferred.succeed(handleDeferred, handle);
    return { handle, claim };
  });

/** Vite is a child of the claimed dev host. Closing the plugin scope retires both. */
export const startCheckoutFrontend = Effect.fn("HostLifecycle.startCheckoutFrontend")(function* (
  config: DesktopHostConfigValue,
  handle: ServiceHostHandle,
  ready: Deferred.Deferred<string>,
  requestShutdown: () => void,
) {
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const directory = join(config.sourceRoot!, "ts", "apps", "host");
      const child = spawnHostChild(
        "Dev frontend",
        process.execPath,
        [join(directory, "scripts", "dev-web.ts")],
        {
          cwd: directory,
          stdio: ["ignore", "inherit", "inherit", "ipc"],
          windowsHide: true,
          env: {
            ...process.env,
            PE_SERVICE_LEASE_PATH: undefined,
            PE_SERVICE_LEASE_TOKEN: undefined,
          },
        },
      );
      let retiring = false;
      const fail = (error: Error) => {
        if (retiring) return;
        console.error("Dev frontend failed", error.message);
        if (process.connected) process.send?.("frontend-failed");
        requestShutdown();
      };
      const timeout = setTimeout(() => fail(Error("Frontend did not start within 180s")), 180_000);
      // Output is inherited. Wait for process exit, since a disconnected Windows IPC
      // channel can leave "close" pending even after the process has terminated.
      const exited = new Promise<void>((done) => {
        child.once("error", (error) => {
          if (child.pid === undefined) done(); // Spawn failed, so no exit event will follow.
          fail(error);
        });
        child.once("exit", () => {
          clearTimeout(timeout);
          done();
          fail(Error("Frontend process exited"));
        });
      });
      child.once("message", (url) => {
        clearTimeout(timeout);
        if (typeof url !== "string" || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url))
          return fail(Error("Invalid checkout frontend origin"));
        Deferred.doneUnsafe(ready, Effect.succeed(url));
      });
      child.send({
        port: handle.serviceFile.port,
        sourceRoot: config.sourceRoot,
        name: config.serviceName,
        instanceId: handle.serviceFile.instanceId,
        publish: process.env.PE_DEV_NO_TRAY !== "1",
      });
      return async () => {
        retiring = true;
        clearTimeout(timeout);
        const kill = setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
        if (child.connected) child.disconnect();
        await exited;
        clearTimeout(kill);
      };
    }),
    (dispose) => Effect.promise(dispose),
  );
});

/**
 * Graceful self-shutdown authorized by the SDK claim's per-launch token (`x-pe-service-token` header
 * or a JSON body `{ token }`), validated through `authorizeShutdownFor`. Respond before
 * requesting shutdown so T3 can flush the response as it retires the plugin.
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
      const { requestShutdown } = yield* HostLifecycle;

      yield* Effect.forkDetach(
        Effect.andThen(
          Effect.yieldNow,
          Effect.sync(() => requestShutdown?.()),
        ),
      );
      return yield* Response.json({ shuttingDown: true, lane: ownership.lane });
    }),
);

/** The native launcher owns PWA identity, registration and the browser's install flow. */
async function openWindow(
  port: number,
  ownership: DesktopHostConfigValue,
  readRoot: ReturnType<InProcDoor["fetch"]>,
): Promise<void> {
  const backend = `http://127.0.0.1:${port}/`;
  const response = await readRoot("/", {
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
export const adminWindowRoute = (door: InProcDoor) =>
  HttpRouter.add(...requireHostMount("POST", "/admin/window", "Act").address, () =>
    Effect.gen(function* () {
      const { caller, requestId } = yield* RequestIdentity;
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
        openWindow(
          handle.serviceFile.port,
          ownership,
          door.fetch({ requestId, caller: { kind: "anonymous" }, readOnly: true }),
        ),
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
