/**
 * One SDK census row, read the way every machine surface speaks of it. Custody and phase are the
 * SDK's (`row.case`, the bridge observation); nothing here infers either, and nothing reads the
 * host bridge socket as a phase (connected-or-not left product chrome, host ledger 2026-10-09).
 */
import { unsaved } from "@pe/agent-contracts";
import type { MachineSession } from "@pe/agent-contracts";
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

/** The SDK owns eligibility; diagnostic visibility never grants execution. */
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

export function sessionReadStatus(session: MachineSession): string {
  const { row } = session;
  const phase = phaseOf(row);
  if (phase === "gone" || phase === "failed") return phase;
  if (row.execution?.allowed !== true) return "Unavailable to this copy of Tools";
  if (phase === "booting") return "Starting";
  if (session.holdingsLeg.error) return "document details unavailable";
  return phase;
}

/** The SDK selection a verb sends: an icon-started Revit has no name, so its pid. */
export const selectionOf = (row: SessionObservation): { pid: number } | { id: string } =>
  row.case === "observed-active" ? { pid: row.process.pid } : { id: row.id };

export const selectorWords = (row: SessionObservation) =>
  row.case === "observed-active" ? `--pid ${row.process.pid}` : `--id ${row.id}`;

/** A stable React key and launcher target for one Revit incarnation. */
export const keyOf = (session: MachineSession) =>
  session.row.case === "observed-active" ? `pid:${session.row.process.pid}` : session.row.id;

export const nameOf = (row: SessionObservation) =>
  row.case === "observed-active" ? "started from the Revit icon" : row.id;

export const unsavedOf = (session: MachineSession) => (session.documents ?? []).filter(unsaved);
