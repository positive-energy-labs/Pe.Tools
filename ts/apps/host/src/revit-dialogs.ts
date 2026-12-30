import type { MachineSession, NativeProcess, SdkSessionSelection } from "@pe/host-contracts/agent";
import {
  containsPath,
  formatProcessStartUtc,
  osUserProductRoot,
} from "@pe/host-contracts/node/service-identity";
import { windowsPath } from "@pe/host-contracts/node/windows-path";
import type { SeatDialogSnapshot } from "@pe/host-contracts/pe-revit-contract";
import { productRefusal } from "@pe/host-internal/product-command";
import { resolveStateRoot } from "@positive-energy/revit-client/process-identity";
import type { DesktopHostConfigValue } from "./desktop-config.ts";
import { pinRefusal, type RevitOperatorService } from "./local/revit-transport.ts";

const READ_LIMIT_MS = 10_000;

type RevitDialog = NonNullable<MachineSession["row"]["dialogs"]>[number];

export type DialogsRead =
  | { readonly dialogs: readonly RevitDialog[]; readonly dialogsUnread: null }
  | { readonly dialogs: null; readonly dialogsUnread: string };

export const unreadDialogs = (reason: string): DialogsRead => ({
  dialogs: null,
  dialogsUnread: reason,
});

export function sdkStateRootFor(config: DesktopHostConfigValue): string {
  return config.revitState.kind === "isolated" ? config.revitState.stateRoot : resolveStateRoot();
}

const ownAddinRoots = (config: DesktopHostConfigValue): readonly string[] =>
  [
    osUserProductRoot(),
    config.installedRoot,
    config.sourceRoot,
    windowsPath.join(sdkStateRootFor(config), "s"),
  ].filter((root) => root !== null);

export function dialogFacts(dialog: SeatDialogSnapshot, ownRoots: readonly string[]): RevitDialog {
  if (!/^Security - .*Add-In$/i.test(dialog.title.trim())) return dialog;
  const line = (label: string) =>
    new RegExp(`^\\s*${label}:[ \\t]*(\\S.*?)\\s*$`, "im").exec(dialog.bodyText)?.[1];
  const name = line("Name");
  const location = line("Location");
  if (!name || !location) return dialog;
  return {
    ...dialog,
    addin: { name, location, ours: ownRoots.some((root) => containsPath(root, location)) },
  };
}

export async function readDialogs(
  operator: RevitOperatorService,
  config: DesktopHostConfigValue,
  pid: number,
  signal: AbortSignal,
): Promise<DialogsRead> {
  const limit = AbortSignal.timeout(READ_LIMIT_MS);
  try {
    const read = await operator.seatDialogs(pid, AbortSignal.any([signal, limit]));
    if (read.elevatedWindowRefused)
      return unreadDialogs(read.refusalReason ?? "This Revit runs as administrator.");
    const roots = ownAddinRoots(config);
    return { dialogs: read.dialogs.map((row) => dialogFacts(row, roots)), dialogsUnread: null };
  } catch (error) {
    return unreadDialogs(
      limit.aborted
        ? `The windows of Revit ${pid} could not be read within ${READ_LIMIT_MS / 1000} s.`
        : error instanceof Error
          ? error.message
          : String(error),
    );
  }
}

export async function findRevit(
  operator: RevitOperatorService,
  config: DesktopHostConfigValue,
  selection: SdkSessionSelection,
  signal: AbortSignal,
): Promise<{ readonly process: NativeProcess; readonly launchId: string | null }> {
  const sessions = await operator.listSessions({ liveOnly: true }, signal);
  const row = sessions.find((session) =>
    "id" in selection ? session.launchId === selection.id : session.process?.pid === selection.pid,
  );
  const pid = "pid" in selection ? selection.pid : row?.process?.pid;
  const wanted = "id" in selection ? `session '${selection.id}'` : `process ${selection.pid}`;
  const pinned = pinRefusal(config, "id" in selection ? selection.id : row?.launchId, wanted);
  if (pinned) throw productRefusal(pinned, "runtime.owner-mismatch");
  const found =
    pid === undefined
      ? null
      : await operator.verifyProcess(
          { pid, expectedStartTimeUtcTicks: row?.process?.startTimeUtcTicks ?? null },
          signal,
        );
  const executable = found?.actualExecutablePath;
  if (
    !found?.alive ||
    !found.actualStartTimeUtcTicks ||
    !executable ||
    windowsPath.basename(executable).toLowerCase() !== "revit.exe"
  )
    throw productRefusal(
      `No running Revit is ${wanted}. Read op:instances.read {"read":"sessions"} for the Revits that are open.`,
      "session.gone",
    );
  return {
    process: {
      pid: found.pid,
      processStartUtc: formatProcessStartUtc(found.actualStartTimeUtcTicks),
      executable,
    },
    launchId: row?.launchId ?? null,
  };
}
