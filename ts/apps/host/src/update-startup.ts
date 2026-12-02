import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { serviceFilePath } from "@pe/host-contracts/pe-service";
import { hostOwnership } from "./host-ownership.ts";

const revitConnections = new Map<string, string>();
let pending = Promise.resolve();

export function recordStartup(kind: "unpack" | "revit", observation: object): void {
  if (hostOwnership.lane !== "installed") return;
  pending = pending
    .then(async () => {
      const path = `${serviceFilePath(hostOwnership.rootPath, hostOwnership.serviceName)}.${process.pid}.${kind}.json`;
      const temp = `${path}.${process.pid}.tmp`;
      try {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(temp, JSON.stringify({ pid: process.pid, ...observation }));
        await rename(temp, path);
      } finally {
        await unlink(temp).catch(() => {});
      }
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
