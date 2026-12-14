import { z } from "zod";
import { stateKind } from "@pe/host-contracts/node/kinds";
import { recordUpdateFact, type ReceiptExporter } from "./receipt-export.ts";
import { readUpdateTimings } from "./update-timings.ts";
import { requireHostMount } from "./command-registry.ts";
import { spawnHostChild } from "@pe/host-internal/host-child";
import { join } from "node:path";
import { Deferred, Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse as Response } from "effect/http";
import { updateFailure, updateSurfaceSchema } from "@pe/host-contracts/agent";
import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";
import { serviceFilePath } from "@pe/host-contracts/node/service-credentials";
import { parsePeRevitEnvelope, peRevitLauncher, withStderr } from "./pe-revit-launch.ts";
import {
  createUpdateReader,
  updateAdmissionKind,
  isUpdatePlanId,
  UpdateReader,
  UpdateLaunchFailure,
  UpdateAbandoned,
  UpdateResponseRefusal,
  type UpdateFact,
  type UpdateRunner,
} from "./update-reader.ts";

/**
 * Resolve how the SDK updater is spawned. On Windows installed hosts, Node's child_process
 * (libuv uv_spawn) never sets CREATE_BREAKAWAY_FROM_JOB, so detached update handoff routes
 * through Pe.Host.exe --breakaway to escape the host's kill-on-close Job Object.
 */
function resolveUpdateSpawn(
  launch: { readonly cmd: string; readonly args: readonly string[] },
  verbArgs: readonly string[],
  detached: boolean,
  env?: {
    readonly platform: NodeJS.Platform;
    readonly lane: "dev" | "installed";
    readonly executablePath: string;
  },
): { readonly command: string; readonly args: string[]; readonly detached: boolean } {
  const resolvedEnv =
    env ??
    (() => {
      const config = resolveDesktopHostConfig();
      return {
        platform: process.platform,
        lane: config.lane,
        executablePath: config.executablePath,
      };
    })();
  if (detached && resolvedEnv.platform === "win32" && resolvedEnv.lane === "installed") {
    return {
      command: resolvedEnv.executablePath,
      args: ["--breakaway", launch.cmd, ...launch.args, ...verbArgs],
      detached: false,
    };
  }
  return {
    command: launch.cmd,
    args: [...launch.args, ...verbArgs],
    detached,
  };
}

/** Detached apply must outlive this host's kill-on-close job. */
const updateVerb: UpdateRunner = (verbArgs, detached = false) => {
  return new Promise((resolve, reject) => {
    let launch: ReturnType<typeof peRevitLauncher>;
    let child: ReturnType<typeof spawnHostChild>;
    try {
      launch = peRevitLauncher();
      const target = resolveUpdateSpawn(launch, verbArgs, detached);
      child = spawnHostChild(
        "Revit SDK updater",
        target.command,
        target.args,
        {
          cwd: launch.cwd,
          env: launch.env,
          detached: target.detached,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        },
        (cause) => reject(new UpdateLaunchFailure("Tools lost a pipe to the updater.", { cause })),
      );
    } catch (cause) {
      reject(new UpdateLaunchFailure("Tools could not start its installed updater.", { cause }));
      return;
    }
    const { stdout: output, stderr: errors } = child;
    if (!output || !errors) {
      child.kill();
      reject(new UpdateLaunchFailure("Tools could not capture the updater output."));
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const settle = (envelope: () => Parameters<typeof resolve>[0]) => {
      if (settled) return;
      try {
        const value = envelope();
        settled = true;
        resolve(value);
      } catch (error) {
        if (!detached) reject(error);
      }
    };
    const readTimeout = detached ? undefined : setTimeout(() => child.kill(), 9_000);
    output.on("data", (chunk) => {
      stdout += chunk;
      // A detached apply hands off to the installer stub, which inherits this pipe and then waits for
      // THIS host to exit (`--wait-pid`). Waiting for the pipe to close here deadlocks both until the
      // stub gives up (install refused: "Processes still running after 120 seconds"). Resolve on the
      // envelope the CLI prints at handoff; the pipe closes whenever the stub finishes.
      if (detached) settle(() => parsePeRevitEnvelope(stdout, verbArgs, launch));
    });
    errors.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-4096);
    });
    child.on("error", (error) => {
      reject(new UpdateLaunchFailure("Tools could not start the updater.", { cause: error }));
    });
    child.on(detached ? "exit" : "close", () => {
      clearTimeout(readTimeout);
      if (settled) return;
      try {
        settled = true;
        resolve(parsePeRevitEnvelope(stdout, verbArgs, launch));
      } catch (error) {
        reject(withStderr(error, stderr));
      }
    });
  });
};

const automaticOffKind = stateKind({
  schema: z.string(),
  place: () => "Automatic update pause",
  segments: () => ["host-update-automatic-off"],
});

export const makeInstalledUpdateReader = (
  fact?: (fact: UpdateFact) => void,
  handoff?: (requestId: string, warningMs: number) => void,
  boundPort?: () => number | null,
  config: DesktopHostConfigValue = resolveDesktopHostConfig(),
) =>
  createUpdateReader({
    handoff,
    file: updateAdmissionKind.in(config.stateTree()),
    automaticOff: automaticOffKind.in(config.stateTree()),
    fact,
    run: updateVerb,
    installed: config.lane === "installed",
    pid: config.processId,
    boundPort,
    manifest: join(config.rootPath, "product.payloads.json"),
    serviceFile: serviceFilePath(config.rootPath, config.serviceName),
  });

export const updateRoutes = Layer.mergeAll(
  HttpRouter.add(...requireHostMount("GET", "/host/update", "Reading").address, (request) =>
    Effect.gen(function* () {
      const reader = yield* UpdateReader;
      const query = new URL(request.url, "http://host").searchParams;
      if (query.has("timings")) {
        const updateTimings = yield* Effect.promise(() => reader.timings());
        return Response.jsonUnsafe({ updateTimings });
      }
      // Ordinary readers share Machine's clock; Recheck explicitly reads the feed and plan.
      const current = reader.current();
      const status =
        !query.has("recheck") && current.planLeg.attemptedAtUtc
          ? current
          : yield* Effect.promise(() => reader.refresh());
      const updateTimings = yield* Effect.promise(() => reader.timings());
      return Response.jsonUnsafe({ ...status, updateTimings });
    }),
  ),
  HttpRouter.add(...requireHostMount("POST", "/host/update/automatic", "Act").address, (request) =>
    Effect.gen(function* () {
      const body = yield* request.json.pipe(Effect.catch(() => Effect.succeed(null)));
      const enabled = (body as { enabled?: unknown } | null)?.enabled;
      if (typeof enabled !== "boolean")
        return Response.jsonUnsafe({ error: "Say enabled: true or false." }, { status: 400 });
      const reader = yield* UpdateReader;
      return yield* Effect.tryPromise(() => reader.setAutomatic(enabled)).pipe(
        Effect.map((update) => Response.jsonUnsafe(update)),
        Effect.catch((error) =>
          Effect.succeed(Response.jsonUnsafe({ error: String(error) }, { status: 409 })),
        ),
      );
    }),
  ),
  HttpRouter.add(...requireHostMount("POST", "/host/update", "Command").address, (request) =>
    Effect.gen(function* () {
      const body = (yield* request.json.pipe(Effect.catch(() => Effect.succeed(null)))) as {
        planId?: unknown;
        surface?: unknown;
        requestId?: unknown;
        action?: unknown;
        version?: unknown;
      } | null;
      const reader = yield* UpdateReader;
      if (body?.action === "resume" && typeof body.version === "string") {
        const version = body.version;
        return yield* Effect.tryPromise({
          try: () => reader.resumeAutomatic(version),
          catch: (error) => error,
        }).pipe(
          Effect.map(() => Response.jsonUnsafe({ accepted: true })),
          Effect.catch((error) =>
            Effect.succeed(
              Response.jsonUnsafe(
                {
                  error:
                    error instanceof UpdateResponseRefusal
                      ? error.message
                      : "Pe.Tools could not save the update response.",
                },
                { status: 409 },
              ),
            ),
          ),
        );
      }
      if (
        (body?.action === "dismiss" || body?.action === "abandon" || body?.action === "shown") &&
        isUpdatePlanId(body.requestId)
      ) {
        const { requestId, action } = body;
        return yield* Effect.tryPromise({
          try: () => reader.respond(requestId, action),
          catch: (error) => error,
        }).pipe(
          Effect.map(() => Response.jsonUnsafe({ accepted: true })),
          Effect.catch((error) =>
            Effect.succeed(
              Response.jsonUnsafe(
                {
                  error:
                    error instanceof UpdateResponseRefusal
                      ? error.message
                      : "Pe.Tools could not save the update response.",
                },
                { status: 409 },
              ),
            ),
          ),
        );
      }
      const planId = body?.planId;
      if (!isUpdatePlanId(planId))
        return Response.jsonUnsafe(
          { error: "An update planId must be a canonical UUID." },
          { status: 400 },
        );
      const surface = updateSurfaceSchema.optional().safeParse(body?.surface);
      if (!surface.success)
        return Response.jsonUnsafe({ error: "Unknown update surface." }, { status: 400 });
      // The refusal's own words reach the caller: a kept admission names its file and reason.
      const outcome = yield* Effect.tryPromise({
        try: () => reader.apply(planId, surface.data ?? "command"),
        catch: (error) => error,
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed(
            error instanceof UpdateAbandoned
              ? {
                  accepted: false,
                  status: "abandoned",
                  requestId: error.requestId,
                  planId,
                  error: error.message,
                }
              : reader.refuseApply(error),
          ),
        ),
      );

      if ("error" in outcome) return Response.jsonUnsafe(outcome, { status: 409 });
      const receipt = outcome.receipt;
      const decision = "outcome" in outcome.lifecycle ? outcome.lifecycle.outcome : null;
      const error = decision ? updateFailure(decision) : null;
      const status = decision?.status ?? "pending";
      const accepted = status !== "failed" && status !== "refused";
      return Response.jsonUnsafe(
        {
          accepted,
          status,
          requestId: outcome.requestId,
          planId,
          receiptPath: receipt?.receiptPath ?? null,
          receipt,
          error,
        },
        { status: accepted ? 202 : 409 },
      );
    }),
  ),
);

/** Let the SDK handoff outlive the serving process, while the Tray records its resume route. */
export const hostUpdateLifecycle = Effect.fn("HostUpdates.lifecycle")(function* (
  config: Pick<DesktopHostConfigValue, "rootPath" | "serviceName">,
  telemetry: ReceiptExporter,
  boundPort: () => number | null,
  shutdown: () => void,
) {
  const handoff = yield* Deferred.make<{ requestId: string; warningMs: number }>();
  let requestId: string | null = null;
  const serviceFile = serviceFilePath(config.rootPath, config.serviceName);
  const reader = makeInstalledUpdateReader(
    (fact) =>
      recordUpdateFact(telemetry, fact, (receipt) => readUpdateTimings(receipt, serviceFile)),
    (requestId, warningMs) =>
      void Deferred.doneUnsafe(handoff, Effect.succeed({ requestId, warningMs })),
    boundPort,
  );
  yield* Effect.forkScoped(
    Deferred.await(handoff).pipe(
      Effect.flatMap((handoff) =>
        Effect.sleep(500 + handoff.warningMs).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              requestId = handoff.requestId;
              reader.stopping();
            }),
          ),
          Effect.andThen(Effect.sleep(500)),
          Effect.andThen(Effect.sync(shutdown)),
        ),
      ),
    ),
  );
  const recovering = yield* Effect.promise(() => reader.resumeHandoff());
  return { reader, recovering, requestId: () => requestId };
});
