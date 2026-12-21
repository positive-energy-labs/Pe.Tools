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
export function createUpdateRunner(
  resolveLaunch: () => ReturnType<typeof peRevitLauncher> = peRevitLauncher,
  resolveTarget: typeof resolveUpdateSpawn = resolveUpdateSpawn,
): UpdateRunner {
  return (verbArgs, detached = false) =>
    new Promise((resolve, reject) => {
      let launch: ReturnType<typeof peRevitLauncher>;
      let child: ReturnType<typeof spawnHostChild>;
      let stdout = "";
      let stderr = "";
      let settled = false;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const fail = (error: unknown) => {
        // A stream error can precede process exit. Keep the cleanup deadline until finish().
        settled = true;
        reject(error);
      };
      try {
        launch = resolveLaunch();
        const target = resolveTarget(launch, verbArgs, detached);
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
          (cause) => fail(new Error("Tools lost a pipe to the updater.", { cause })),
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
      if (!detached) timeout = setTimeout(() => child.kill(), 9_000);
      const finish = () => {
        clearTimeout(timeout);
        if (detached) {
          // The installer inherits the CLI pipes and waits for this host to exit.
          output.destroy();
          errors.destroy();
        }
        if (settled) return;
        try {
          resolve(parsePeRevitEnvelope(stdout, verbArgs, launch));
          settled = true;
        } catch (error) {
          fail(withStderr(error, stderr));
        }
      };
      output.setEncoding("utf8");
      errors.setEncoding("utf8");
      output.on("data", (chunk) => {
        if (settled) return;
        stdout += chunk;
        if (!detached) return;
        try {
          resolve(parsePeRevitEnvelope(stdout, verbArgs, launch));
          settled = true;
          if (child.exitCode !== null || child.signalCode !== null) finish();
        } catch {
          // Wait for remaining chunks or child exit.
        }
      });
      errors.on("data", (chunk) => {
        stderr = (stderr + chunk).slice(-4096);
      });
      child.once("error", (cause) => {
        fail(new UpdateLaunchFailure("Tools could not start the updater.", { cause }));
      });
      child.once("close", finish);
      if (detached)
        child.once("exit", () => {
          // On Windows the last read may complete after process exit. A complete
          // envelope or normal pipe close ends this wait immediately.
          if (settled) finish();
          else timeout = setTimeout(finish, 250);
        });
    });
}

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
    run: createUpdateRunner(() => peRevitLauncher(config)),
    sessionFilesRoot:
      config.revitState.kind === "isolated" ? config.revitState.sessionFilesRoot : undefined,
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
