import { productInstallLayout } from "@pe/host-contracts/contracts";
import type { ServiceFile } from "@pe/host-contracts/node/service-credentials";
import { serviceFilePath } from "@pe/host-contracts/node/service-credentials";
import { spawnHostChild } from "@pe/host-internal/host-child";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { Effect, Stream } from "effect";
import type { RevitFleet } from "@pe/host-core";
import type { ReceiptExporter } from "./receipt-export.ts";
import type { ActivityHistory } from "./activity.ts";
import { trayOwnerArguments } from "./desktop-config.ts";
import type { ServiceHostHandle } from "@pe/host-contracts/node/service-credentials";

import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";

export function trayExecutable(
  config: Pick<
    DesktopHostConfigValue,
    "lane" | "installedRoot" | "executablePath" | "sourceRoot"
  > = resolveDesktopHostConfig(),
) {
  if (config.lane === "installed") {
    const hostDirectory = config.installedRoot
      ? dirname(join(config.installedRoot, productInstallLayout["VersionedApp:host"]))
      : dirname(config.executablePath);
    return join(hostDirectory, "tray", "Pe.Host.Tray.exe");
  }
  if (!config.sourceRoot) throw Error("The native tray needs the Host checkout.");
  return join(
    config.sourceRoot,
    ".artifacts",
    "build",
    "Pe.Host.Tray",
    "Debug.R25",
    "Pe.Host.Tray.exe",
  );
}

function installedTrayArguments(
  file: ServiceFile,
  show: boolean,
  recoveryRequestId?: string,
  config: Pick<
    DesktopHostConfigValue,
    "lane" | "serviceName" | "rootPath" | "sourceRoot" | "installedRoot"
  > = resolveDesktopHostConfig(),
): string[] {
  return [
    ...trayOwnerArguments(config),
    "--parent-pid",
    String(file.pid),
    "--parent-start",
    file.processStartUtc,
    "--service-file",
    serviceFilePath(config.rootPath, config.serviceName),
    ...(recoveryRequestId ? ["--recover-update", recoveryRequestId] : []),
    ...(show ? ["--show"] : []),
  ];
}

type Observation = {
  activity?: ActivityHistory;
  fleet: RevitFleet["Service"];
  telemetry: ReceiptExporter;
  run: <A, E>(effect: Effect.Effect<A, E>, options?: Effect.RunOptions) => Promise<A>;
};

// Losing a bridge connection says nothing about the process. Keep the Windows wait alive
// across roster changes, keyed by both PID and creation time to exclude PID reuse.
export function observeRevitExits(
  commands: Writable,
  replies: Readable,
  service: string,
  { fleet, telemetry, run, activity }: Observation,
) {
  const watched = new Map<string, number>();
  const finished = new Set<string>();
  const stop = new AbortController();
  const lines = createInterface({ input: replies });
  lines.once("close", () => {
    activity?.disconnect();
    stop.abort();
  });
  lines.on("error", () => lines.close());
  lines.on("line", (line) => {
    if (line.startsWith("activity ")) return activity?.line(line.slice("activity ".length));
    const result = /^revit (\d+) (\d+) (unobserved|-?\d+)$/.exec(line);
    if (!result) return;
    const key = `${result[1]}:${result[2]}`;
    const year = watched.get(key);
    if (!year) return;
    watched.delete(key);
    finished.add(key);
    const code = result[3] === "unobserved" ? undefined : Number(result[3]);
    telemetry.track(
      run(
        Effect.gen(function* () {
          const revitProcessSessionId = yield* telemetry.opaqueId("process", key);
          yield* telemetry.recordEffect({
            kind: "usage",
            event: code === undefined ? "revit_watch_failed" : "revit_process_exit",
            counters: { revitVersion: String(year), revitProcessSessionId, exitCode: code },
          });
        }),
      ),
    );
  });
  const watch = Stream.runForEach(fleet.events, (event) =>
    Effect.sync(() => {
      if (event.type !== "roster" || !commands.writable) return;
      const present = new Set<string>();
      for (const { process, year, selector } of event.roster.sessions) {
        if (selector.lane !== "installed" || selector.serviceName !== service) continue;
        const key = `${process.id}:${process.startUtcUnixMs}`;
        present.add(key);
        if (watched.has(key) || finished.has(key)) continue;
        watched.set(key, year);
        commands.write(`revit ${process.id} ${process.startUtcUnixMs}\n`);
      }
      if (event.roster.complete)
        for (const key of finished) if (!present.has(key)) finished.delete(key);
    }),
  );
  void run(watch, { signal: stop.signal }).catch((error) => {
    if (!stop.signal.aborted) console.warn("Revit process observation stopped", error);
  });
}

/** Claim-owned child: EOF asks the shim to dispose, and the finalizer awaits its actual exit. */
export async function startInstalledTray(
  handle: ServiceHostHandle,
  observation: Observation,
  show = false,
  recoveryRequestId?: string,
  shutdownRequestId: () => string | null = () => null,
  config: DesktopHostConfigValue = resolveDesktopHostConfig(),
): Promise<() => Promise<void>> {
  let stopping = false;
  let retries = 0;
  let recovery: ReturnType<typeof setTimeout> | undefined;
  let current: { child: ReturnType<typeof spawnHostChild>; exited: Promise<void> };
  const recover = () => {
    if (stopping || recovery) return;
    if (retries >= 3) {
      console.warn("pe-host tray recovery exhausted; tray unavailable until the host restarts");
      return;
    }
    recovery = setTimeout(
      () => {
        recovery = undefined;
        if (!stopping)
          void launch(false).catch((error) => {
            console.warn(`pe-host tray recovery: ${String(error)}`);
            recover();
          });
      },
      1_000 * 2 ** retries++,
    );
  };
  const launch = async (showOnStart: boolean) => {
    const child = spawnHostChild(
      "Tray",
      trayExecutable(config),
      installedTrayArguments(handle.serviceFile, showOnStart, recoveryRequestId, config),
      { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] },
    );
    const exited = new Promise<void>((resolve) => {
      child.once("close", (code, signal) => {
        if (code !== 0) console.warn(`pe-host tray exited: ${code ?? signal}`);
        resolve();
        recover();
      });
    });
    current = { child, exited };
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
      child.once("close", () => reject(Error("Tray exited before startup")));
    });
    if (child.stdin && child.stdout)
      observeRevitExits(child.stdin, child.stdout, config.serviceName, observation);
  };
  try {
    await launch(show);
  } catch (error) {
    stopping = true;
    if (recovery) clearTimeout(recovery);
    throw error;
  }
  return async () => {
    stopping = true;
    if (recovery) clearTimeout(recovery);
    const { child, exited } = current;
    const requestId = shutdownRequestId();
    child.stdin?.end(requestId ? `update ${requestId}\n` : undefined);
    // A shim that does not dispose on EOF must not hold the host: the installer stub gives a
    // handed-off host 120 s to exit, and a successor's claim waits on this pid. Bounded, then killed.
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const timer = new Promise<"timeout">((resolve) => {
      timeout = setTimeout(() => resolve("timeout"), 5_000);
    });
    const outcome = await Promise.race([exited, timer]);
    clearTimeout(timeout);
    if (outcome === "timeout") {
      console.warn("pe-host tray did not exit on EOF within 5 s; killing it");
      child.kill();
      await exited;
    }
  };
}
