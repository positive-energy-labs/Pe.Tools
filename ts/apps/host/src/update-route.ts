import { requireHostMount } from "./command-registry.ts";
import { execFile, spawn } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse as Response } from "effect/http";
import { updateSurfaceSchema } from "@pe/agent-contracts";
import { hostOwnership, hostState } from "./host-ownership.ts";
import { parsePeRevitEnvelope, peRevitLauncher, withStderr } from "./pe-revit-launch.ts";
import {
  createUpdateReader,
  updateAdmissionKind,
  isUpdatePlanId,
  UpdateReader,
  UpdateLaunchFailure,
  type UpdateFact,
  type UpdateRunner,
} from "./update-reader.ts";

/** Detached apply must outlive this host's libuv kill-on-close job. */
export const updateVerb: UpdateRunner = (verbArgs, detached = false) => {
  return new Promise((resolve, reject) => {
    let launch: ReturnType<typeof peRevitLauncher>;
    let child: ReturnType<typeof spawn>;
    try {
      launch = peRevitLauncher();
      child = spawn(launch.cmd, [...launch.args, ...verbArgs], {
        cwd: launch.cwd,
        detached,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (cause) {
      reject(new UpdateLaunchFailure("Tools could not start its installed updater.", { cause }));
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
    child.stdout!.on("data", (chunk) => {
      stdout += chunk;
      // A detached apply hands off to the installer stub, which inherits this pipe and then waits for
      // THIS host to exit (`--wait-pid`). Waiting for the pipe to close here deadlocks both until the
      // stub gives up (install refused: "Processes still running after 120 seconds"). Resolve on the
      // envelope the CLI prints at handoff; the pipe closes whenever the stub finishes.
      if (detached) settle(() => parsePeRevitEnvelope(stdout, verbArgs, launch));
    });
    child.stderr!.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-4096);
    });
    child.on("error", (error) => {
      reject(new UpdateLaunchFailure("Tools could not start the updater.", { cause: error }));
    });
    child.on("close", () => {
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

/** The pinned SDK has no product-wide update lease. The worker and its MSI both name
 * the request directory even if the launcher died before recording the handoff. */
export async function installedUpdaterActive(root: string): Promise<boolean> {
  const command = String.raw`
    $ErrorActionPreference = 'Stop'
    $processes = Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='msiexec.exe' OR Name='pe-revit.exe' OR Name='Pe.Revit.Cli.exe'"
    $active = $processes | Where-Object {
      ($_.Name -in 'powershell.exe', 'msiexec.exe' -and
       $_.CommandLine -match '\\Pe\.Revit\.Sdk\\update\\[0-9a-f-]{36}\\(?:update\.ps1|[^"]+\.msi)(?:"|\s|$)') -or
      ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($env:PE_UPDATE_CENSUS_ROOT, [StringComparison]::OrdinalIgnoreCase) -and
       $_.CommandLine -match '\bupdate\s+apply\b')
    }
    if ($active) { 'running' } else { 'clear' }
  `;
  const { stdout } = await promisify(execFile)(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", command],
    {
      env: { ...process.env, PE_UPDATE_CENSUS_ROOT: join(root, "\\") },
      windowsHide: true,
      timeout: 8_000,
    },
  );
  const answer = stdout.trim();
  if (answer !== "clear" && answer !== "running")
    throw Error("Updater process census did not answer.");
  return answer === "running";
}

export const makeInstalledUpdateReader = (
  fact?: (fact: UpdateFact) => void,
  handoff?: () => void,
  boundPort?: () => number | null,
) =>
  createUpdateReader({
    handoff,
    file: updateAdmissionKind.in(hostState()),
    automaticOffPath: join(hostOwnership.rootPath, "state", "host-update-automatic-off"),
    fact,
    run: updateVerb,
    installed: hostOwnership.lane === "installed",
    pid: process.pid,
    boundPort,
    installerActive: () => installedUpdaterActive(hostOwnership.rootPath),
    manifest: join(hostOwnership.rootPath, "product.payloads.json"),
  });

export const updateRoutes = Layer.mergeAll(
  HttpRouter.add(...requireHostMount("GET", "/host/update", "Reading").address, (request) =>
    Effect.gen(function* () {
      const reader = yield* UpdateReader;
      // Ordinary readers share Machine's clock; Recheck explicitly reads the feed and plan.
      const current = reader.current();
      return Response.jsonUnsafe(
        !new URL(request.url, "http://host").searchParams.has("recheck") &&
          current.planLeg.attemptedAtUtc
          ? current
          : yield* Effect.promise(() => reader.refresh()),
      );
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
      } | null;
      const planId = body?.planId;
      if (!isUpdatePlanId(planId))
        return Response.jsonUnsafe(
          { error: "An update planId must be a canonical UUID." },
          { status: 400 },
        );
      const reader = yield* UpdateReader;
      const surface = updateSurfaceSchema.optional().safeParse(body?.surface);
      if (!surface.success)
        return Response.jsonUnsafe({ error: "Unknown update surface." }, { status: 400 });
      // The refusal's own words reach the caller: a kept admission names its file and reason.
      const outcome = yield* Effect.tryPromise({
        try: () => reader.apply(planId, surface.data ?? "command"),
        catch: (error) => error,
      }).pipe(Effect.catch((error) => Effect.succeed({ error: String(error) })));
      if ("error" in outcome) return Response.jsonUnsafe(outcome, { status: 409 });
      const receipt = outcome.receipt;
      const failure = outcome.lifecycle.state === "failed" ? outcome.lifecycle : null;
      const unknown = outcome.lifecycle.state === "unknown" ? outcome.lifecycle : null;
      // No receipt means the acknowledgement was lost: the request exists (requestId) and its
      // outcome is unknown. Recovery and the exit handoff belong to the reader, never to this reply.
      return Response.jsonUnsafe(
        {
          accepted: receipt !== null && !failure && !unknown,
          status: unknown ? "unknown" : (receipt?.state ?? (failure ? "failed" : "unknown")),
          requestId: outcome.requestId,
          planId,
          receiptPath: receipt?.receiptPath ?? null,
          receipt,
          error: failure?.reason ?? unknown?.reason ?? outcome.receiptLeg.error,
        },
        { status: failure ? 409 : 202 },
      );
    }),
  ),
);
