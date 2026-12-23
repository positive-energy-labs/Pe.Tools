import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { productIdentity } from "@pe/host-contracts/contracts";
import { peRevitLaunch, run } from "@pe/host-contracts/node/pe-revit-cli";
import { decodeVerbEnvelope, sessionListArgv } from "@pe/host-contracts/pe-revit-contract";
import { resolveLaneAndRoot } from "@pe/runtime/runtime-owner";
import { isLoopbackUrl } from "./discover.ts";
import { BrowserError } from "./errors.ts";
import { getBrowserEndpoint } from "./protocol.ts";

const listenerSnapshotSchema = z.object({
  listeners: z.array(z.object({ LocalAddress: z.string(), OwningProcess: z.number() })),
  processes: z.array(
    z.object({
      ProcessId: z.number(),
      ParentProcessId: z.number(),
      Name: z.string(),
      CommandLine: z.string().nullish(),
      StartUtc: z.string().nullish(),
    }),
  ),
});
type ListenerSnapshot = z.infer<typeof listenerSnapshotSchema>;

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
  const script = [
    `$listeners = @(Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction SilentlyContinue | Select-Object LocalAddress,OwningProcess)`,
    "$processes = @(Get-CimInstance Win32_Process -ErrorAction Stop | Select-Object ProcessId,ParentProcessId,Name,@{n='CommandLine';e={if ($_.Name -eq 'msedgewebview2.exe') {$_.CommandLine}}})",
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
): Promise<string> {
  try {
    const rows = (await list(id)).filter(
      (row): row is Record<string, unknown> =>
        isRecord(row) && row.case === "controlled-active" && row.id === id,
    );
    const [row] = rows;
    if (rows.length !== 1 || !row)
      throw new Error(`Expected one controlled-active Revit session matching ${id}`);
    const { process, devtoolsPort: port } = row;
    const pid = isRecord(process) ? process.pid : undefined;
    if (!positiveInteger(port) || port > 65535 || !positiveInteger(pid))
      throw new Error(`Revit session ${id} needs a Revit PID and a debugging port from --devtools`);
    const { listeners, processes } = await snapshot(port);
    const byPid = new Map(processes.map((process) => [process.ProcessId, process]));
    for (const { LocalAddress: address, OwningProcess: owner } of listeners) {
      const browser = byPid.get(owner);
      if (
        browser?.Name.toLowerCase() !== "msedgewebview2.exe" ||
        !browser.CommandLine?.includes(`pe-tools-webview-${port}`)
      )
        continue;
      const seen = new Set([owner]);
      for (
        let parent = byPid.get(browser.ParentProcessId);
        parent && !seen.has(parent.ProcessId);
        parent = byPid.get(parent.ParentProcessId)
      ) {
        if (parent.ProcessId === pid)
          return `http://${address.includes(":") ? `[${address}]` : address}:${port}`;
        seen.add(parent.ProcessId);
      }
    }
    throw new Error(
      `No Pe.Tools page under Revit PID ${pid} is listening on debugging port ${port}`,
    );
  } catch (cause) {
    throw new BrowserError(
      "RevitSessionUnavailable",
      cause instanceof Error ? cause.message : String(cause),
      { cause, outcome: "not-sent" },
    );
  }
}

export async function resolveRevitBrowserEndpoint(
  id: string,
  list?: (id: string) => Promise<readonly unknown[]>,
  snapshot?: (port: number) => Promise<ListenerSnapshot>,
): Promise<string> {
  const httpEndpoint = await revitSessionEndpoint(id, list, snapshot);
  const wsEndpoint = await getBrowserEndpoint(httpEndpoint);
  const expected = new URL(httpEndpoint);
  const actual = new URL(wsEndpoint);
  if (
    !isLoopbackUrl(wsEndpoint) ||
    actual.protocol !== "ws:" ||
    actual.port !== expected.port ||
    !actual.pathname.startsWith("/devtools/")
  ) {
    throw new BrowserError(
      "RevitSessionUnavailable",
      `Revit WebView2 CDP endpoint '${wsEndpoint}' escaped verified authority '${expected.host}'.`,
      { endpoint: wsEndpoint, outcome: "not-sent" },
    );
  }
  return wsEndpoint;
}
