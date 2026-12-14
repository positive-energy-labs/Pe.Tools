import { basename } from "node:path";
import { stateKind, updateState } from "@pe/host-contracts/node/kinds";
import { serviceFilePath } from "@pe/host-contracts/node/service-credentials";
import { z } from "zod";
import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";

const revitConnections = new Map<string, string>();
// Retain positive observations through a disconnect before settlement. Process times stay local.
const starts = new Set<number>();
export function observeRevitRoster(sessions: readonly { process: { startUtcUnixMs: number } }[]) {
  for (const { process } of sessions) {
    if (Number.isSafeInteger(process.startUtcUnixMs)) starts.add(process.startUtcUnixMs);
    if (starts.size > 128) starts.delete(starts.values().next().value!);
  }
}
export function observedRevitStart(after: string, before: string) {
  const lower = Date.parse(after);
  const upper = Date.parse(before);
  return [...starts].some((start) => start > lower && start < upper);
}
let pending = Promise.resolve();
const startupKind = stateKind({
  place: (_service: string, _pid: number, kind: "unpack" | "revit") =>
    `Installed host startup observation (${kind})`,
  schema: z.looseObject({ pid: z.int().positive() }),
  segments: (service: string, pid: number, kind: "unpack" | "revit") => [
    "service",
    `${service}.${pid}.${kind}.json`,
  ],
});

export function recordStartup(
  kind: "unpack" | "revit",
  observation: object,
  config: Pick<
    DesktopHostConfigValue,
    "lane" | "rootPath" | "serviceName" | "stateTree" | "processId"
  > = resolveDesktopHostConfig(),
): void {
  if (config.lane !== "installed") return;
  pending = pending
    .then(() => {
      const serviceFileName = basename(serviceFilePath(config.rootPath, config.serviceName));
      const file = startupKind.in(config.stateTree(), serviceFileName, config.processId, kind);
      updateState(file, () => ({ ...observation, pid: config.processId }));
    })
    .catch(() => {});
}

export function recordRevitConnection(
  sessionId: string | null,
  config: Pick<
    DesktopHostConfigValue,
    "lane" | "rootPath" | "serviceName" | "stateTree" | "processId"
  > = resolveDesktopHostConfig(),
): void {
  if (
    config.lane !== "installed" ||
    !sessionId ||
    revitConnections.has(sessionId) ||
    revitConnections.size >= 128
  )
    return;
  revitConnections.set(sessionId, new Date().toISOString());
  recordStartup("revit", { connections: Object.fromEntries(revitConnections) }, config);
}
