import { requireHostMount } from "./command-registry.ts";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse as Response } from "effect/http";
import { hostOwnership, hostState } from "./host-ownership.ts";
import { serviceFilePath } from "@pe/host-contracts/pe-service";
import { parsePeRevitEnvelope, peRevitLauncher, withStderr } from "./pe-revit-launch.ts";
import {
  createUpdateReader,
  updateAdmissionKind,
  isUpdatePlanId,
  UpdateReader,
  type UpdateFact,
  type UpdateRunner,
} from "./update-reader.ts";

/** Detached apply must outlive this host's libuv kill-on-close job. */
export const updateVerb: UpdateRunner = (verbArgs, detached = false) => {
  const launch = peRevitLauncher();
  return new Promise((resolve, reject) => {
    const child = spawn(launch.cmd, [...launch.args, ...verbArgs], {
      cwd: launch.cwd,
      detached,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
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
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      // A detached apply hands off to the installer stub, which inherits this pipe and then waits for
      // THIS host to exit (`--wait-pid`). Waiting for the pipe to close here deadlocks both until the
      // stub gives up (install refused: "Processes still running after 120 seconds"). Resolve on the
      // envelope the CLI prints at handoff; the pipe closes whenever the stub finishes.
      if (detached) settle(() => parsePeRevitEnvelope(stdout, verbArgs, launch));
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-4096);
    });
    child.on("error", reject);
    child.on("close", () => {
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

export const makeInstalledUpdateReader = (
  fact?: (fact: UpdateFact) => void,
  handoff?: () => void,
) =>
  createUpdateReader({
    handoff,
    file: updateAdmissionKind.in(hostState()),
    automaticOffPath: join(hostOwnership.rootPath, "state", "host-update-automatic-off"),
    fact,
    run: updateVerb,
    installed: hostOwnership.lane === "installed",
    pid: process.pid,
    manifest: join(hostOwnership.rootPath, "product.payloads.json"),
    serviceFile: serviceFilePath(hostOwnership.rootPath, hostOwnership.serviceName),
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
      if (hostOwnership.lane !== "installed")
        return Response.jsonUnsafe(
          { error: "Only the installed app updates itself." },
          { status: 409 },
        );
      const body = yield* request.json.pipe(Effect.catch(() => Effect.succeed(null)));
      const planId = (body as { planId?: unknown } | null)?.planId;
      if (!isUpdatePlanId(planId))
        return Response.jsonUnsafe(
          { error: "An update planId must be a canonical UUID." },
          { status: 400 },
        );
      const reader = yield* UpdateReader;
      // The refusal's own words reach the caller: a kept admission names its file and reason.
      const outcome = yield* Effect.tryPromise({
        try: () => reader.apply(planId),
        catch: (error) => error,
      }).pipe(Effect.catch((error) => Effect.succeed({ error: String(error) })));
      if ("error" in outcome) return Response.jsonUnsafe(outcome, { status: 409 });
      const receipt = outcome.receipt;
      const refused = receipt?.state === "refused" || receipt?.state === "failed";
      // No receipt means the acknowledgement was lost: the request exists (requestId) and its
      // outcome is unknown. Recovery and the exit handoff belong to the reader, never to this reply.
      return Response.jsonUnsafe(
        {
          accepted: receipt !== null && !refused,
          status: receipt?.state ?? "unknown",
          requestId: outcome.requestId,
          planId,
          receiptPath: receipt?.receiptPath ?? null,
          receipt,
          error:
            outcome.receiptLeg.error ??
            (refused ? (receipt?.legs.at(-1)?.detail ?? `Update ${receipt?.state}.`) : null),
        },
        { status: refused ? 409 : 202 },
      );
    }),
  ),
);
