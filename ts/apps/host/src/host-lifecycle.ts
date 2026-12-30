import { hostProcessIdentity, productPathNames } from "@pe/host-contracts/contracts";
import { runtimeOwnerRejection, wrapServiceToken } from "@pe/host-contracts/node/service-identity";
import { readServiceFile, sweepDeadServiceFiles } from "@positive-energy/revit-client/pe-service";
import {
  authorizeShutdownFor,
  claimServiceHost,
  rememberServicePort,
  startHostStopServer,
  type HostStopDecision,
  type HostStopServerHandle,
  type ServiceHostDescriptor,
  type ServiceHostHandle,
} from "@positive-energy/revit-client/pe-service-host";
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

const unverifiedStartTimeReason = "The host process start time could not be verified.";

interface ClaimTelemetry {
  readonly bootToListenMs: number;
  readonly claimMs: number;
  readonly claimAttempts: number;
}

export class HostLifecycle extends Context.Service<
  HostLifecycle,
  {
    readonly handle: Deferred.Deferred<ServiceHostHandle>;
    readonly onClaimRefused?: (reason: string, claim: ClaimTelemetry) => Promise<void>;
    readonly startTray?: (handle: ServiceHostHandle) => Promise<() => Promise<void>>;
    readonly requestShutdown?: () => void;
    readonly isBusyForStop?: () => string | false | Promise<string | false>;
  }
>()("pe/HostLifecycle") {}

export async function startHostStopGuard(
  installRoot: string,
  options: {
    readonly isBusy?: () => string | false | Promise<string | false>;
    readonly requestShutdown?: () => void;
  },
): Promise<HostStopServerHandle> {
  return startHostStopServer(installRoot, async (): Promise<HostStopDecision> => {
    const busy = await options.isBusy?.();
    if (typeof busy === "string" && busy.trim().length > 0) {
      return { ok: false, reason: busy };
    }
    setImmediate(() => options.requestShutdown?.());
    return { ok: true };
  });
}

export const claimedServiceAuthority = Effect.fnUntraced(function* ({
  handle,
}: Pick<HostLifecycle["Service"], "handle">) {
  const polled = yield* Deferred.poll(handle);
  if (Option.isNone(polled)) return undefined;
  const claimed = yield* Effect.exit(polled.value);
  if (Exit.isFailure(claimed)) return undefined;
  const authorize = authorizeShutdownFor(claimed.value);
  return (headers: Readonly<Record<string, string | undefined>>) => authorize(headers, undefined);
});

export function resolveHostVersion(
  ownership: Pick<DesktopHostConfigValue, "lane" | "rootPath"> = resolveDesktopHostConfig(),
): string {
  if (ownership.lane !== "installed") return "dev";
  const manifestPath = join(ownership.rootPath, productPathNames.installManifestFileName);
  let version: unknown;
  try {
    version = (JSON.parse(readFileSync(manifestPath, "utf8")) as { version?: unknown }).version;
  } catch (cause) {
    throw new Error(`Installed host cannot read its install manifest at ${manifestPath}.`, {
      cause,
    });
  }
  if (typeof version !== "string" || version.length === 0)
    throw new Error(`Install manifest ${manifestPath} has no usable "version".`);
  return version;
}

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
    health: hostProcessIdentity.healthPath,
    policy: {
      evicts: ownership.lane === "dev" && process.env.PE_DEV_TAKE_OVER_HOST === "1" ? ["dev"] : [],
    },
    wrapToken: wrapServiceToken,
  };
}

export const acquireHostServiceClaim = (port: number, bootToListenMs: number) =>
  Effect.gen(function* () {
    const ownership = Option.getOrElse(yield* Effect.serviceOption(DesktopHostConfig), () =>
      resolveDesktopHostConfig(),
    );
    const {
      handle: handleDeferred,
      startTray,
      onClaimRefused,
      requestShutdown,
      isBusyForStop,
    } = yield* HostLifecycle;
    const appBase = ownership.rootPath;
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
        readServiceFile(appBase, ownership.serviceName, wrapServiceToken),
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
        times: 6,
        schedule: Schedule.spaced("1 second"),
        while: (reason) => {
          const busy =
            ownership.lane === "dev" &&
            (reason.startsWith(
              `service '${ownership.serviceName}' is busy in another supervisor (`,
            ) ||
              reason.includes("atomic service claim lock"));
          if (busy)
            console.warn(
              `Dev host waiting to claim its service (busy in another supervisor): ${reason}`,
            );
          const unverified = reason === unverifiedStartTimeReason;
          if (unverified) console.warn(`pe-host retrying service claim: ${reason}`);
          return busy || unverified;
        },
      }),
      Effect.catch((reason) =>
        Effect.sync(() => console.error(`pe-host service claim refused: ${reason}`)).pipe(
          Effect.andThen(measuredClaim),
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
    yield* Deferred.succeed(handleDeferred, handle);
    const claim = yield* measuredClaim;
    yield* Effect.acquireRelease(
      Effect.sync(() => writeTerminalContext(ownership.rootPath, ownership.serviceName)),
      (terminal) => Effect.sync(() => terminal.retire()),
    );
    yield* Effect.result(
      Effect.promise(() => rememberServicePort(appBase, ownership.serviceName, port)),
    );
    yield* Effect.result(
      Effect.promise(() =>
        sweepDeadServiceFiles(appBase, {
          prefix: `${hostProcessIdentity.serviceName}-source-`,
          exclude: [ownership.serviceName],
        }),
      ),
    );
    console.log(`pe-host service claim acquired pid=${handle.serviceFile.pid} port=${port}`);
    if (ownership.lane === "installed") {
      yield* Effect.acquireRelease(
        Effect.promise(() =>
          startHostStopGuard(ownership.installedRoot ?? ownership.rootPath, {
            isBusy: isBusyForStop,
            requestShutdown,
          }),
        ),
        (stopServer) => Effect.promise(() => stopServer.close().catch(() => {})),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not start installed host stop server", cause),
        ),
      );
    }
    if (ownership.lane === "installed" && startTray)
      yield* Effect.acquireRelease(
        Effect.promise(() => startTray(handle)),
        (dispose) => Effect.promise(dispose),
      );
    return { handle, claim };
  });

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
      const exited = new Promise<void>((done) => {
        child.once("error", (error) => {
          if (child.pid === undefined) done();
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
