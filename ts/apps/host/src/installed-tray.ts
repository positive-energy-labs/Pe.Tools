import { dirname, join } from "node:path";
import { spawnHostChild } from "@pe/host-internal/host-child";
import { productInstallLayout } from "@pe/host-contracts/contracts";
import { serviceFilePath, type ServiceFile } from "@pe/host-contracts/node/service-credentials";
import type { ServiceHostHandle } from "@pe/host-contracts/node/service-credentials";
import { trayOwnerArguments } from "@pe/host-contracts/node/service-identity";
import { hostOwnership } from "./host-ownership.ts";

export function trayExecutable() {
  if (hostOwnership.lane === "installed") {
    const hostDirectory = hostOwnership.installedRoot
      ? dirname(join(hostOwnership.installedRoot, productInstallLayout["VersionedApp:host"]))
      : dirname(hostOwnership.executablePath);
    return join(hostDirectory, "tray", "Pe.Host.Tray.exe");
  }
  if (!hostOwnership.sourceRoot) throw Error("The native tray needs the Host checkout.");
  return join(
    hostOwnership.sourceRoot,
    ".artifacts",
    "build",
    "Pe.Host.Tray",
    "Debug.R25",
    "Pe.Host.Tray.exe",
  );
}

export function installedTrayArguments(
  file: ServiceFile,
  show: boolean,
  recoveryRequestId?: string,
): string[] {
  return [
    ...trayOwnerArguments(hostOwnership),
    "--parent-pid",
    String(file.pid),
    "--parent-start",
    file.processStartUtc,
    "--service-file",
    serviceFilePath(hostOwnership.rootPath, hostOwnership.serviceName),
    ...(recoveryRequestId ? ["--recover-update", recoveryRequestId] : []),
    ...(show ? ["--show"] : []),
  ];
}

/** Claim-owned child: EOF asks the shim to dispose, and the finalizer awaits its actual exit. */
export async function startInstalledTray(
  handle: ServiceHostHandle,
  show = false,
  recoveryRequestId?: string,
  shutdownRequestId: () => string | null = () => null,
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
          void launch().catch((error) => {
            console.warn(`pe-host tray recovery: ${String(error)}`);
            recover();
          });
      },
      1_000 * 2 ** retries++,
    );
  };
  const launch = async () => {
    const child = spawnHostChild(
      "Tray",
      trayExecutable(),
      installedTrayArguments(handle.serviceFile, show, recoveryRequestId),
      { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] },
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
  };
  try {
    await launch();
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
