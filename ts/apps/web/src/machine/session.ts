import {
  documentActTargetSchema,
  mapSdkCustody,
  type DiscoverySession,
  type NativeProcess,
} from "@pe/host-contracts/agent";

type SessionObservation = DiscoverySession["row"];

const DOTNET_EPOCH_DIFF_TICKS = 621_355_968_000_000_000n;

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

export function processOf({ process }: Pick<SessionObservation, "process">): NativeProcess | null {
  if (!process) return null;
  const ticks = BigInt(process.startTimeUtcTicks) - DOTNET_EPOCH_DIFF_TICKS;
  if (ticks <= 0n) return null;
  return {
    pid: process.pid,
    processStartUtc: Temporal.Instant.fromEpochNanoseconds(ticks * 100n).toString({
      fractionalSecondDigits: 7,
    }),
    executable: process.executablePath ?? "Revit.exe",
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
    case "gone":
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

export const controlRefusal = (row: SessionObservation) =>
  custodyOf(row) === "controlled"
    ? executionRefusal(row)
    : "This Revit window is user-owned (observed only). Use Revit to stop, restart or sync.";

export const selectionOf = (row: SessionObservation): { pid: number } | { id: string } =>
  custodyOf(row) === "observed" && row.process ? { pid: row.process.pid } : { id: row.launchId };

export const selectorWords = (row: SessionObservation) =>
  custodyOf(row) === "observed" && row.process
    ? `--pid ${row.process.pid}`
    : `--id ${row.launchId}`;

export const keyOf = (session: DiscoverySession) =>
  custodyOf(session.row) === "observed" && session.row.process
    ? `pid:${session.row.process.pid}`
    : session.row.launchId;

export const nameOf = (row: SessionObservation) =>
  custodyOf(row) === "observed" ? "started from the Revit icon" : row.launchId;

export type OpenDocument = NonNullable<DiscoverySession["documents"]>[number];

export const documentActOf = ({ key, fence }: OpenDocument) =>
  documentActTargetSchema.safeParse({
    key: key.id,
    fence: {
      incarnationId: fence.openIncarnationId,
      openId: String(fence.openSequence),
      keyEpoch: fence.keyEpoch ?? 0,
    },
  }).data;

export const documentName = (document: OpenDocument) =>
  document.key.title ?? document.key.modelPath ?? "Untitled document";

export const canSync = (document: OpenDocument) =>
  document.key.isWorkshared && document.key.kind !== "family" && !document.key.isDetached;

export function stakeOf(session: DiscoverySession, document: OpenDocument) {
  const facts = session.holdingsLeg.error
    ? undefined
    : session.holdings?.find((row) => row.key === document.key.id)?.holdings;
  return {
    unsaved: facts?.hasUnsavedChanges ?? null,
    unsynced:
      canSync(document) && facts?.isWorkshared !== false
        ? (facts?.hasSavedNotSyncedChanges ?? null)
        : false,
  };
}

export const unsavedOf = (session: DiscoverySession) =>
  (session.documents ?? []).filter((document) => stakeOf(session, document).unsaved === true);
