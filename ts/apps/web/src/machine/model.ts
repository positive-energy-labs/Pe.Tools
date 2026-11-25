import { routeAddress } from "@pe/agent-contracts";
import { SETTINGS_SECTIONS } from "../../../../packages/agent-contracts/src/settings-sections.ts";
/**
 * The Machine reading, said in words: the version chip, the status line, and each group's
 * critical state. Runtime ownership comes from the host's enforced connections; stale readings
 * never certify a current match.
 */
import {
  planWaits,
  receiptRunning,
  type Machine,
  type MachineSession,
  type Reading,
} from "@pe/agent-contracts";

import { unsavedOf } from "./session";

export type GroupKey = (typeof SETTINGS_SECTIONS)[number];
/** The one address of every Settings group; `session` focuses a Revit row. */
export const settingsDestination = (section?: GroupKey, session?: string) =>
  routeAddress("settings").link({
    section,
    ...(section === "revit" && session ? { session } : {}),
  });

export const machineOf = (reading: Reading<Machine>): Machine | null =>
  reading.state === "ready"
    ? reading.observation
    : reading.state === "absent"
      ? null
      : (reading.previous ?? null);

/** The host stopped answering after it had answered: the honest gap, said in the body. */
export const disconnected = (reading: Reading<Machine>) =>
  reading.state === "stale" && reading.reason === "disconnected";

/** What the install scrim says: the version going in, the current leg in words, and the baseline host. */
export interface Installing {
  readonly to: string | null;
  readonly leg: string;
  /** The host stopped answering: the successor is not up yet. */
  readonly gone: boolean;
  /** The version of the host this page was served by; a different answer means the successor. */
  readonly version: string | null;
}

export const legWords = (leg: string, to: string | null) => {
  switch (leg.split(":")[0]) {
    case "download":
      return `Downloading ${to ?? "the update"}`;
    case "stop":
      return "Closing Revit";
    case "handoff":
    case "install":
      return `Installing ${to ?? "the update"}`;
    case "reopen":
      return "Reopening documents";
    case "relaunch":
      return "Relaunching Revit";
    default:
      return "Installing the update";
  }
};

/**
 * An install is in progress while its receipt runs (or its consent is still being admitted), read
 * from the host's state, never a timer. A stale reading keeps it: the host going away is part of it.
 */
export function installing(reading: Reading<Machine>, accepting: boolean): Installing | null {
  const machine = machineOf(reading);
  if (!accepting && !(machine && receiptRunning(machine))) return null;
  const to = machine?.update.plan?.latest ?? null;
  const last = machine?.update.receipt?.legs.at(-1);
  const gone = disconnected(reading);
  return {
    to,
    gone,
    version: machine?.host?.version ?? null,
    // A leg waiting on this person (the SDK stub's Load Once prompt) says its own words.
    leg: gone
      ? "Waiting for Tools to restart"
      : last?.status === "waiting" && last.detail
        ? last.detail
        : last
          ? legWords(last.name, to)
          : "Starting the update",
  };
}

export function runtimeIdentity(reading: Reading<Machine>, fixture = false) {
  const host = machineOf(reading)?.host;
  // Before the first reading there is nothing to say, so the chip is omitted; "unknown" was not a
  // runtime. A reading without a host identity keeps the door open and says why in its detail.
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
  if (fixture)
    return {
      text: `Fixture · ${host.version}`,
      detail: "This example shows a simulated build.",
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

export function chipText(reading: Reading<Machine>, fixture = false): string {
  const identity = runtimeIdentity(reading, fixture);
  const waiting = reading.state === "ready" && planWaits(reading.observation);
  return identity.text + (waiting ? ` · ${waiting.latest} ready` : "");
}

/** The group that opens by itself: Update while a plan waits or a receipt runs (ruling). */
export function autoOpen(machine: Machine | null): GroupKey | null {
  if (!machine) return null;
  if (planWaits(machine) || receiptRunning(machine)) return "update";
  if (
    (machine.revit.sessions ?? []).some(
      (session) => session.row.case === "controlled-active" && session.row.dialogs,
    )
  )
    return "revit";
  if (machine.share?.state === "on" && machine.share.refused.length) return "share";
  return null;
}

export type Said = { readonly text: string; readonly tone?: "caution" | "done" };

const runningRevitSessions = (sessions: readonly MachineSession[]) =>
  sessions.filter(({ row }) => row.case === "controlled-active" || row.case === "observed-active");

export function noRunningRevit(reading: Reading<Machine>) {
  if (reading.state !== "ready") return false;
  const sessions = reading.observation.revit.sessions;
  return (
    sessions !== null &&
    !runningRevitSessions(sessions).length &&
    !sessions.some(({ row }) => row.case === "controlled-pending")
  );
}

export function noRevitConnection(reading: Reading<Machine>) {
  return noRunningRevit(reading) ? "No Revit is running" : "No Revit is connected";
}

export function revitState(machine: Machine): Said {
  const sessions: readonly MachineSession[] | null = machine.revit.sessions;
  if (sessions === null)
    return {
      text: machine.legs.sessions?.error ? "Can’t check Revit" : "Checking Revit…",
      tone: "caution",
    };
  const active = runningRevitSessions(sessions);
  const booting = sessions.filter(({ row }) => row.case === "controlled-pending").length;
  const historical = sessions.length - active.length - booting;
  const unsaved = active.filter((session) => unsavedOf(session).length).length;
  const dialogs = active.filter(
    (session) => session.row.case === "controlled-active" && session.row.dialogs,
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

export function shareState(machine: Machine): Said {
  const share = machine.share;
  if (!share)
    return { text: machine.legs.share?.error ? "read failed" : "unread", tone: "caution" };
  if (share.state === "needs-tailscale") return { text: "needs Tailscale" };
  if (share.state === "refused")
    return share.refusal?.code === "share.installed-only"
      ? { text: "Off" }
      : { text: "Unknown", tone: "caution" };
  if (share.state === "unknown") return { text: "Unknown", tone: "caution" };
  if (share.state === "off") return { text: "Off" };
  return { text: share.url ? `On · ${hostOfUrl(share.url)}` : "On" };
}

export function peaState(machine: Machine): Said {
  if (machine.legs.providers?.error) return { text: "provider state unreadable", tone: "caution" };
  const providers = machine.providers;
  if (!providers) return { text: "unread", tone: "caution" };
  const ready = providers.filter((provider) => provider.readiness.state === "ready");
  if (!ready.length) return { text: "no provider ready", tone: "caution" };
  return { text: `${ready.length} of ${providers.length} ready` };
}

const hostOfUrl = (url: string) => url.replace(/^https?:\/\//, "").split(/[./]/)[0]!;

export const hhmm = (iso: string | null | undefined) => (iso ? iso.slice(11, 16) : "—");

export function uptimeWords(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
