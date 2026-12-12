import { basename } from "node:path";
import { stateKind, updateState } from "@pe/host-contracts/node/kinds";
import { serviceFilePath } from "@pe/host-contracts/node/service-credentials";
import { z } from "zod";
import { hostOwnership, hostState } from "./host-ownership.ts";

const revitConnections = new Map<string, string>();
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

export function recordStartup(kind: "unpack" | "revit", observation: object): void {
  if (hostOwnership.lane !== "installed") return;
  pending = pending
    .then(() => {
      const serviceFileName = basename(
        serviceFilePath(hostOwnership.rootPath, hostOwnership.serviceName),
      );
      const file = startupKind.in(hostState(), serviceFileName, process.pid, kind);
      updateState(file, () => ({ ...observation, pid: process.pid }));
    })
    .catch(() => {});
}

export function recordRevitConnection(sessionId: string | null): void {
  if (
    hostOwnership.lane !== "installed" ||
    !sessionId ||
    revitConnections.has(sessionId) ||
    revitConnections.size >= 128
  )
    return;
  revitConnections.set(sessionId, new Date().toISOString());
  recordStartup("revit", { connections: Object.fromEntries(revitConnections) });
}
