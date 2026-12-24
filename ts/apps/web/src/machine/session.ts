import { unsaved } from "@pe/host-contracts/agent";
import type { DiscoveryMachine, MachineSession } from "@pe/host-contracts/agent";
import type { ProcessIdentity } from "@pe/host-contracts/pe-revit-contract";

type SessionObservation = MachineSession["row"];

export type Phase = "ready" | "booting" | "no add-in" | "unresponsive" | "gone" | "failed";

export const PHASE_TONE: Record<Phase, "caution" | undefined> = {
  ready: undefined,
  booting: undefined,
  "no add-in": "caution",
  unresponsive: "caution",
  gone: undefined,
  failed: "caution",
};

export function processOf(row: SessionObservation): ProcessIdentity | null {
  switch (row.case) {
    case "controlled-active":
    case "observed-active":
    case "gone-receipt":
      return row.process;
    case "stopped-receipt":
      return null;
    case "controlled-pending":
      return row.attempt.attempt === "launched" ? row.attempt.process : null;
    case "failed-receipt":
      return row.failure.source === "journal" ? row.failure.process : null;
    case "unverifiable-receipt":
      return row.process;
  }
}

export const pidOf = (row: SessionObservation) => processOf(row)?.pid ?? null;

export const executionRefusal = (row: SessionObservation): string | null =>
  row.execution?.allowed === true
    ? null
    : (row.execution?.detail ?? "Runtime ownership has not been verified by the SDK.");

export const custodyOf = (row: SessionObservation) =>
  row.case === "observed-active" ? ("observed" as const) : ("controlled" as const);

export function phaseOf(row: SessionObservation): Phase {
  switch (row.case) {
    case "controlled-active":
      return row.bridge.bridge === "ready" && !row.bridge.unresponsive ? "ready" : "unresponsive";
    case "controlled-pending":
      return "booting";
    case "observed-active":
      return row.bridge.bridge === "answering"
        ? "ready"
        : row.bridge.bridge === "missing-endpoint"
          ? "no add-in"
          : "unresponsive";
    case "gone-receipt":
    case "stopped-receipt":
      return "gone";
    case "failed-receipt":
      return "failed";
    case "unverifiable-receipt":
      return "failed";
  }
}

export const selectionOf = (row: SessionObservation): { pid: number } | { id: string } =>
  row.case === "observed-active" ? { pid: row.process.pid } : { id: row.id };

export const selectorWords = (row: SessionObservation) =>
  row.case === "observed-active" ? `--pid ${row.process.pid}` : `--id ${row.id}`;

export const keyOf = (session: MachineSession) =>
  session.row.case === "observed-active" ? `pid:${session.row.process.pid}` : session.row.id;

export const nameOf = (row: SessionObservation) =>
  row.case === "observed-active" ? "started from the Revit icon" : row.id;

export type OpenDocument = NonNullable<MachineSession["documents"]>[number];
type HoldingsSummary = NonNullable<
  NonNullable<DiscoveryMachine["revit"]["sessions"]>[number]["holdings"]
>[number];

export const documentName = (document: OpenDocument) =>
  document.title ?? document.path ?? "Untitled document";

export const canSync = (document: OpenDocument) =>
  document.isWorkshared !== false && !document.isFamily && document.isDetached !== true;

export function stakeOf(session: MachineSession, document: OpenDocument) {
  const summaries = session.holdings as unknown as readonly HoldingsSummary[] | null;
  const facts = session.holdingsLeg.error
    ? undefined
    : summaries?.find((row) => row.key !== null && row.key === document.key)?.holdings;
  return {
    unsaved: facts?.unsaved ?? document.stamp?.isModified ?? null,
    unsynced:
      canSync(document) && facts?.workshared !== false ? (facts?.savedNotSynced ?? null) : false,
  };
}

export const unsavedOf = (session: MachineSession) => (session.documents ?? []).filter(unsaved);
