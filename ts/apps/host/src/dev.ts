import "./ensure-source-lane.ts";
import { spawnHostChild } from "@pe/host-internal/host-child";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { Deferred, Effect } from "effect";
import { NodeRuntime } from "@effect/platform-node";
import { checkoutRootFrom } from "@pe/host-contracts/service-identity";
import { serviceFilePath } from "@pe/host-contracts/pe-service";
import { publishDevTraySession } from "../scripts/dev-tray-session.ts";
import { hostOwnership } from "./host-ownership.ts";
import { prepareDevRouteProjection } from "./source-closures.ts";

// scripts/time-cold-start.ts reads these marks (ms since process start); silent otherwise.
const mark = (phase: string) =>
  process.env.PE_START_TIMING &&
  console.error(`PE_START_TIMING ${phase} ${Math.round(performance.now())}`);
mark("entry");
// The host graph imports closures from disk: prepare them, then link it (see source-closures.ts).
const routeProjection = await prepareDevRouteProjection();
mark("projection");
const { hostProgram } = await import("./host-program.ts");
mark("hostGraph");

if (process.argv.includes("--share"))
  throw new Error("--share was removed. Use the Share switch on the installed host (/pe/share).");

// Reject foreign spawn plumbing before claiming or evicting any checkout's host.
if (
  resolve(hostOwnership.sourceRoot ?? "").toLowerCase() !==
  resolve(checkoutRootFrom(import.meta.dirname) ?? "").toLowerCase()
)
  throw new Error("Dev host source identity does not match this checkout.");

const parentDisconnected = Effect.callback<never>((resume) => {
  const stop = () => resume(Effect.interrupt);
  process.once("disconnect", stop);
  if (process.send && !process.connected) stop();
  return Effect.sync(() => process.removeListener("disconnect", stop));
});

const program = hostProgram(
  (handle, ready) =>
    Effect.gen(function* () {
      const child = yield* Effect.acquireRelease(
        Effect.sync(() =>
          spawnHostChild(
            "Dev frontend",
            process.execPath,
            [fileURLToPath(new URL("../scripts/dev-web.ts", import.meta.url))],
            {
              cwd: new URL("../", import.meta.url),
              stdio: ["ignore", "inherit", "inherit", "ipc"],
              windowsHide: true,
            },
          ),
        ),
        (child) =>
          Effect.promise(async () => {
            if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
            await new Promise<void>((resolve) => {
              const timeout = setTimeout(() => child.kill(), 5_000);
              child.once("exit", () => {
                clearTimeout(timeout);
                resolve();
              });
              if (child.connected) child.disconnect();
            });
          }),
      );
      // Only the SDK claim winner starts an optimizer. The child receives the exact bound
      // endpoint over IPC, never discovers a host by port or another checkout's environment.
      const url = yield* Effect.tryPromise({
        try: () =>
          new Promise<string>((resolve, reject) => {
            // Bridge, not tuned: double route-closure build measured ~57s at 38% load; commit 2 reuses the host projection.
            const timeout = setTimeout(
              () => reject(new Error("Dev frontend did not start within 180s")),
              180_000,
            );
            child.once("error", (error) => {
              clearTimeout(timeout);
              reject(error);
            });
            child.once("exit", (code) => {
              clearTimeout(timeout);
              reject(new Error(`Dev frontend exited (${code})`));
            });
            child.once("message", (message) => {
              clearTimeout(timeout);
              const frontend = message as { url?: string; pid?: number; processStartUtc?: string };
              if (
                !frontend ||
                typeof frontend.url !== "string" ||
                typeof frontend.pid !== "number" ||
                !/^http:\/\/127\.0\.0\.1:\d+$/.test(frontend.url) ||
                frontend.pid !== child.pid ||
                typeof frontend.processStartUtc !== "string" ||
                !Number.isFinite(Date.parse(frontend.processStartUtc))
              )
                reject(new Error("Invalid dev frontend address"));
              else if (process.argv.includes("--no-tray")) resolve(frontend.url);
              else
                void publishDevTraySession({
                  schemaVersion: 1,
                  sourceRoot: hostOwnership.sourceRoot!,
                  serviceFile: serviceFilePath(hostOwnership.rootPath, hostOwnership.serviceName),
                  hostInstanceId: handle.serviceFile.instanceId,
                  frontendOrigin: frontend.url,
                  frontendPid: frontend.pid,
                  frontendStartUtc: frontend.processStartUtc,
                }).then(() => resolve(frontend.url!), reject);
            });
            child.send({
              port: handle.serviceFile.port,
              sourceRoot: handle.serviceFile.sourceRoot,
              name: hostOwnership.serviceName,
              routeProjection,
            });
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      yield* Deferred.succeed(ready, url);
      return yield* Effect.callback<never, Error>((resume) => {
        child.once("exit", (code) =>
          resume(Effect.fail(new Error(`Dev frontend exited (${code})`))),
        );
        if (child.exitCode !== null || child.signalCode !== null)
          resume(Effect.fail(new Error("Dev frontend stopped")));
      });
    }),
  () => {
    if (process.connected) process.send?.("retired");
    else console.log("Dev session retiring after host shutdown.");
  },
);

// effect-edge: process-main
NodeRuntime.runMain(Effect.raceFirst(program, parentDisconnected));
