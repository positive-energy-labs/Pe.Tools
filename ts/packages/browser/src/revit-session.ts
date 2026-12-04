import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { productIdentity } from "@pe/host-contracts/contracts";
import { peRevitLaunch, run } from "@pe/host-contracts/pe-revit-cli";
import { decodeVerbEnvelope, sessionListArgv } from "@pe/host-contracts/pe-revit-contract";
import { resolveLaneAndRoot } from "@pe/runtime/runtime-owner";
import { BrowserError } from "./errors.ts";

const listenerSnapshotSchema = z.object({
  listeners: z.array(z.number()),
  processes: z.array(
    z.object({
      ProcessId: z.number(),
      ParentProcessId: z.number(),
      Name: z.string(),
      StartUtc: z.string().nullish(),
    }),
  ),
});
type ListenerSnapshot = z.infer<typeof listenerSnapshotSchema>;

export interface RevitSessionAdmission {
  process: { pid: number; startedAt: number };
  list: (id: string) => Promise<readonly unknown[]>;
}

async function listSessions(id: string) {
  const { lane, sourceRoot } = resolveLaneAndRoot();
  const envelope = await run(
    sessionListArgv({ id }),
    peRevitLaunch({
      lane,
      devWorkingDirectory: sourceRoot,
      vendorName: productIdentity.vendorName,
      productName: productIdentity.productName,
    }),
  );
  if (envelope.exitCode !== 0)
    throw new Error(
      envelope.diagnostics.map((diagnostic) => diagnostic.detail).join("; ") ||
        "pe-revit session list did not return active session data",
    );
  const { result } = decodeVerbEnvelope("session list", envelope);
  if (
    !result ||
    !("sessions" in result) ||
    result.state !== "ok" ||
    result.processReadErrors.length ||
    result.unreadableReceipts.length
  )
    throw Error("The SDK could not verify its Revit sessions.");
  return result.sessions;
}

async function listenerSnapshot(port: number): Promise<ListenerSnapshot> {
  if (process.platform !== "win32") throw new Error("Revit WebView2 attachment requires Windows");
  // The caller has already validated port as an integer in the TCP port range.
  const script = [
    `$listeners = @(Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess)`,
    "$processes = @(Get-CimInstance Win32_Process -ErrorAction Stop | Select-Object ProcessId,ParentProcessId,Name,@{Name='StartUtc';Expression={$_.CreationDate.ToUniversalTime().ToString('o')}})",
    "@{listeners=$listeners;processes=$processes} | ConvertTo-Json -Compress",
  ].join("\n");
  const { stdout } = await promisify(execFile)(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { timeout: 10_000, windowsHide: true },
  );
  return listenerSnapshotSchema.parse(JSON.parse(stdout));
}

const positiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export async function revitSessionEndpoint(
  id: string,
  list: (id: string) => Promise<readonly unknown[]> = listSessions,
  snapshot: (port: number) => Promise<ListenerSnapshot> = listenerSnapshot,
  expected?: RevitSessionAdmission["process"],
): Promise<string> {
  try {
    const rows = (await list(id)).filter(
      (row): row is Record<string, unknown> =>
        isRecord(row) && row.case === "controlled-active" && row.id === id,
    );
    const [row] = rows;
    if (rows.length !== 1 || !row)
      throw new Error(`Expected one controlled-active Revit session matching ${id}`);
    const { process, devtoolsPort: port, bridge, custody } = row;
    const pid = isRecord(process) ? process.pid : undefined;
    if (!positiveInteger(port) || port > 65535 || !positiveInteger(pid))
      throw new Error(`Revit session ${id} needs a Revit PID and a debugging port from --devtools`);
    if (
      expected &&
      (expected.pid !== pid ||
        !isRecord(process) ||
        typeof process.processStartUtc !== "string" ||
        Date.parse(process.processStartUtc) !== expected.startedAt)
    )
      throw new Error("The SDK session no longer matches the observed Revit process.");
    if (
      expected &&
      (custody !== "controlled" ||
        !isRecord(bridge) ||
        bridge.bridge !== "ready" ||
        typeof bridge.sessionDescriptor !== "string" ||
        !bridge.sessionDescriptor)
    )
      throw new Error("The SDK cannot verify the Revit bridge session descriptor.");
    const { listeners, processes } = await snapshot(port);
    const owners = new Set(listeners);
    const owner = owners.values().next().value;
    if (owners.size !== 1 || !positiveInteger(owner))
      throw new Error(`Expected a single CDP listener process on port ${port}`);
    const byPid = new Map(processes.map((process) => [process.ProcessId, process]));
    const browser = byPid.get(owner);
    if (browser?.Name.toLowerCase() === "msedgewebview2.exe") {
      const seen = new Set([owner]);
      let child = browser;
      for (
        let parent = byPid.get(child.ParentProcessId);
        parent && !seen.has(parent.ProcessId);
        parent = byPid.get(child.ParentProcessId)
      ) {
        const parentStart = Date.parse(parent.StartUtc ?? "");
        if (expected && !(parentStart <= Date.parse(child.StartUtc ?? ""))) break;
        if (
          parent.ProcessId === pid &&
          parent.Name.toLowerCase() === "revit.exe" &&
          (!expected || parentStart === expected.startedAt)
        )
          return `http://127.0.0.1:${port}`;
        seen.add(parent.ProcessId);
        child = parent;
      }
    }
    throw new Error(
      `CDP listener on port ${port} is not a WebView2 process under Revit PID ${pid}`,
    );
  } catch (cause) {
    throw new BrowserError(
      "RevitSessionUnavailable",
      cause instanceof Error ? cause.message : String(cause),
      {
        cause,
        outcome: "not-sent",
      },
    );
  }
}
