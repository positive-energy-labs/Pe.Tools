import { mapSdkCustody, type MachineSession } from "@pe/host-contracts/agent";

type SessionObservation = MachineSession["row"];

const DOTNET_EPOCH_DIFF_TICKS = 621_355_968_000_000_000n;

function formatTicksUtc(ticks: string): string {
  try {
    const value = BigInt(ticks);
    if (value > DOTNET_EPOCH_DIFF_TICKS) {
      return new Date(Number((value - DOTNET_EPOCH_DIFF_TICKS) / 10_000n)).toISOString();
    }
  } catch {}
  return new Date(0).toISOString();
}

export const PHASE_TONE = {
  ready: undefined,
  dialog: "caution",
  booting: undefined,
  "no add-in": "caution",
  unresponsive: "caution",
  gone: undefined,
  failed: "caution",
} as const;
export type Phase = keyof typeof PHASE_TONE;

export interface SessionProcessRef {
  readonly pid: number;
  readonly processStartUtc: string;
  readonly executable: string;
}

export function processOf(row: SessionObservation): SessionProcessRef | null {
  if (!row.process) return null;
  return {
    pid: row.process.pid,
    processStartUtc: formatTicksUtc(row.process.startTimeUtcTicks),
    executable: row.process.executablePath ?? "Revit.exe",
  };
}

export const pidOf = (row: SessionObservation) => row.process?.pid ?? null;

export const executionRefusal = (row: SessionObservation): string | null =>
  row.execution?.allowed === true
    ? null
    : (row.execution?.detail ?? "Runtime ownership has not been verified by the SDK.");

export const custodyOf = (row: SessionObservation): "controlled" | "observed" =>
  mapSdkCustody(row.custody);

export function phaseOf(row: SessionObservation): Phase {
  switch (row.state) {
    case "launching":
      return "booting";
    case "stopping":
    case "stopped":
      return "gone";
    case "failed":
      return "failed";
    case "ready": {
      const hasPipe = row.products.some((product) => Boolean(product.pipeName));
      if (!hasPipe) return custodyOf(row) === "observed" ? "no add-in" : "unresponsive";
      return row.dialogs?.length ? "dialog" : "ready";
    }
  }
}

export const selectionOf = (row: SessionObservation): { pid: number } | { id: string } =>
  custodyOf(row) === "observed" && row.process ? { pid: row.process.pid } : { id: row.launchId };

export const selectorWords = (row: SessionObservation) =>
  custodyOf(row) === "observed" && row.process
    ? `--pid ${row.process.pid}`
    : `--id ${row.launchId}`;

export const keyOf = (session: MachineSession) =>
  custodyOf(session.row) === "observed" && session.row.process
    ? `pid:${session.row.process.pid}`
    : session.row.launchId;

export const nameOf = (row: SessionObservation) =>
  custodyOf(row) === "observed" ? "started from the Revit icon" : row.launchId;

export type OpenDocument = NonNullable<MachineSession["documents"]>[number];

export const documentName = (document: OpenDocument) =>
  document.key.title ?? document.key.modelPath ?? "Untitled document";

export const canSync = (document: OpenDocument) =>
  document.key.isWorkshared && document.key.kind !== "family" && !document.key.isDetached;

export function stakeOf(session: MachineSession, document: OpenDocument) {
  const facts = session.holdingsLeg.error
    ? undefined
    : session.holdings?.find((row) => row.documentKeyId === document.key.id);
  return {
    unsaved: facts?.hasUnsavedChanges ?? null,
    unsynced:
      canSync(document) && facts?.isWorkshared !== false
        ? (facts?.hasSavedNotSyncedChanges ?? null)
        : false,
  };
}

export const unsavedOf = (session: MachineSession) =>
  (session.documents ?? []).filter((document) => stakeOf(session, document).unsaved === true);
