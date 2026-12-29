import {
  planWaits,
  routeAddress,
  updateFailure,
  updateInProgress,
  updatePlanRefusal,
  type DiscoveryMachine,
  type DiscoverySession,
  type Reading,
} from "@pe/host-contracts/agent";
import type { UpdateProgressPhase } from "@pe/host-contracts/pe-revit-contract";

import { custodyOf, unsavedOf } from "./session";

export const SETTINGS_SECTIONS = ["revit", "update", "host", "notices", "appearance"] as const;

export type GroupKey = (typeof SETTINGS_SECTIONS)[number];
export const settingsDestination = (section?: GroupKey, session?: string) =>
  routeAddress("settings").link({
    section,
    ...(section === "revit" && session ? { session } : {}),
  });

export const machineOf = (reading: Reading<DiscoveryMachine>): DiscoveryMachine | null =>
  reading.state === "ready"
    ? reading.observation
    : reading.state === "absent"
      ? null
      : (reading.previous ?? null);

export const disconnected = (reading: Reading<DiscoveryMachine>) =>
  reading.state === "stale" && reading.reason === "disconnected";

export function updateAppReady(phase: UpdateProgressPhase | null) {
  return phase === "succeeded";
}

export function updateProgressWords(phase: UpdateProgressPhase | null, version?: string | null) {
  switch (phase) {
    case "waiting-pid":
      return "Tools is closing so the installer can run.";
    case "checking-blockers":
      return `Checking blockers for ${version ?? "the update"}…`;
    case "installing":
      return `Installing ${version ?? "the update"}…`;
    case "relaunching":
      return "Tools is restarting after installing the update…";
    case "succeeded":
      return "Pe.Tools is ready. Update installed.";
    case "failed":
      return "The update failed.";
    default:
      return "The update is running…";
  }
}

export function runtimeIdentity(reading: Reading<DiscoveryMachine>) {
  const host = machineOf(reading)?.host;
  if (!host)
    return reading.state === "absent"
      ? { text: "", detail: "Loading settings for this computer…" }
      : {
          text: "This machine",
          detail:
            reading.state === "failed"
              ? reading.message
              : "Tools build information is unavailable.",
        };
  const checkout = host.sourceRoot
    ?.replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .at(-1);
  const owner = host.payload === "installed" ? "Installed" : `Dev ${checkout ?? "unknown"}`;
  const match =
    reading.state !== "ready"
      ? "stale"
      : (host.payload === "checkout" ? !host.sourceRoot : !host.installedRoot)
        ? "identity unverified"
        : host.runtimeMatch === "verified"
          ? "Revit matched"
          : host.runtimeMatch === "refused"
            ? "Revit connection blocked"
            : host.runtimeMatch === "disconnected"
              ? "no Revit link"
              : "identity unverified";
  return {
    text: `${owner} · ${host.version} · ${match}`,
    detail: [
      host.sourceRoot,
      host.installedRoot,
      host.serviceName,
      `PID ${host.process.pid}`,
      match,
      match === "Revit matched" ? "Verified runtime ownership, not payload freshness." : null,
      match === "Revit connection blocked" ? host.runtimeRefusal : null,
    ]
      .filter(Boolean)
      .join(" · "),
  };
}

export function chipText(reading: Reading<DiscoveryMachine>): string {
  const identity = runtimeIdentity(reading);
  const waiting = reading.state === "ready" ? planWaits(reading.observation) : null;
  if (waiting)
    return `${identity.text} · ${waiting.targetSemVer} ${updatePlanRefusal(waiting) ? "blocked" : "ready"}`;
  if (reading.state === "ready" && updateFailure(reading.observation.update))
    return `${identity.text} · Update stopped`;
  return identity.text;
}

export function autoOpen(machine: DiscoveryMachine | null): GroupKey | null {
  if (!machine) return null;
  if (planWaits(machine) || updateInProgress(machine.update.phase)) return "update";
  if (
    (machine.revit.sessions ?? []).some(
      (session) =>
        custodyOf(session.row) === "controlled" && (session.row.dialogs?.length ?? 0) > 0,
    )
  )
    return "revit";
  return null;
}

export type Said = { readonly text: string; readonly tone?: "caution" | "done" };

const runningRevitSessions = (sessions: readonly DiscoverySession[]) =>
  sessions.filter(({ row }) => row.state === "ready" || row.state === "stopping");

export function noRunningRevit(reading: Reading<DiscoveryMachine>) {
  if (reading.state !== "ready") return false;
  const sessions = reading.observation.revit.sessions;
  return (
    sessions !== null &&
    !runningRevitSessions(sessions).length &&
    !sessions.some(({ row }) => row.state === "launching")
  );
}

export function noRevitConnection(reading: Reading<DiscoveryMachine>) {
  return noRunningRevit(reading) ? "No Revit is running" : "No Revit is connected";
}

export function revitState(machine: DiscoveryMachine): Said {
  const sessions: readonly DiscoverySession[] | null = machine.revit.sessions;
  if (sessions === null)
    return {
      text: machine.legs.sessions?.error ? "Can’t check Revit" : "Checking Revit…",
      tone: "caution",
    };
  const active = runningRevitSessions(sessions);
  const booting = sessions.filter(({ row }) => row.state === "launching").length;
  const historical = sessions.length - active.length - booting;
  const unsaved = active.filter((session) => unsavedOf(session).length).length;
  const dialogs = active.filter(
    (session) => custodyOf(session.row) === "controlled" && (session.row.dialogs?.length ?? 0) > 0,
  ).length;
  return {
    text: [
      active.length ? `${active.length} running` : "none running",
      booting ? `${booting} booting` : null,
      historical ? `${historical} historical` : null,
      unsaved ? `${unsaved} unsaved` : null,
      dialogs ? `${dialogs} dialog` : null,
    ]
      .filter(Boolean)
      .join(" · "),
    tone: dialogs ? "caution" : undefined,
  };
}

export const hhmm = (iso: string | null | undefined) => (iso ? iso.slice(11, 16) : "—");

export function uptimeWords(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
