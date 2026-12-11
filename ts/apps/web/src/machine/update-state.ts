/**
 * The update, as one state machine over the one persisted fact (`Machine.update`): never a second
 * writable model. The host owns the plan and the update lifecycle. This adds the status of the
 * Settings update check and whether the next plan is available for consent.
 *
 * The SDK's `update apply` downloads, closes Revit, installs, reopens documents and relaunches in
 * one receipt, so a download is the first leg of an admitted apply, not a edit step before it:
 * `ready` means one press from installing, with nothing left to resolve.
 */
import type { Machine } from "@pe/host-contracts/agent";
import type { MachineUpdatePlan } from "@pe/host-contracts/decoders";

import {
  planWaits,
  updateFailure,
  updateInProgress,
  type FinalUpdateOutcome,
} from "@pe/host-contracts/agent";
import { updateProgressWords, type Said } from "./model";

export type UpdateStatus =
  | { readonly state: "idle"; readonly current: string | null; readonly checkError: string | null }
  | { readonly state: "checking" }
  | { readonly state: "result"; readonly outcome: FinalUpdateOutcome }
  | { readonly state: "available"; readonly plan: MachineUpdatePlan }
  | { readonly state: "ready"; readonly plan: MachineUpdatePlan }
  | { readonly state: "applying"; readonly label: string }
  | { readonly state: "failed"; readonly during: "check" | "apply"; readonly message: string };

/**
 * `checking` is the press in flight on this surface; the host answers a recheck in one request, so
 * no other surface needs to see it.
 */
export function updateStatus(machine: Machine, checking: boolean): UpdateStatus {
  const { plan, planLeg, lifecycle } = machine.update;
  if (updateInProgress(lifecycle))
    return { state: "applying", label: updateProgressWords(lifecycle) };
  const waiting = planWaits(machine);
  if (lifecycle.state === "unavailable" && !waiting)
    return {
      state: "failed",
      during: "apply",
      message: lifecycle.reason,
    };
  if (checking) return { state: "checking" };
  if (waiting)
    return waiting.blockers.length || waiting.revits.some((revit) => revit.blockers.length)
      ? { state: "available", plan: waiting }
      : { state: "ready", plan: waiting };
  if (lifecycle.state === "result") {
    const message = updateFailure(lifecycle.outcome);
    return message
      ? { state: "failed", during: "apply", message }
      : { state: "result", outcome: lifecycle.outcome };
  }
  if (!plan && planLeg.error) return { state: "failed", during: "check", message: planLeg.error };
  return { state: "idle", current: plan?.current ?? null, checkError: planLeg.error };
}

/** The Update group's header and the chip: the state in a few words. */
export function updateSaid(machine: Machine, checking = false): Said {
  const status = updateStatus(machine, checking);
  switch (status.state) {
    case "checking":
      return { text: "checking" };
    case "applying":
      return { text: status.label };
    case "failed":
      return status.during === "check"
        ? { text: "check failed", tone: "caution" }
        : { text: "Update stopped", tone: "caution" };
    case "available":
      return { text: `${status.plan.latest} · blocked`, tone: "caution" };
    case "ready":
      return { text: `${status.plan.latest} · waits for you`, tone: "caution" };
    case "result": {
      const { evidence } = status.outcome;
      if (status.outcome.status === "warning")
        return { text: "Update recovery incomplete", tone: "caution" };
      if (evidence.kind === "up-to-date") return { text: "up to date" };
      if (evidence.kind === "attempted" && evidence.installation === "succeeded")
        return { text: "Update installed" };
      return { text: "Update result", tone: "caution" };
    }
    case "idle":
      return status.current && !machine.update.plan?.available
        ? { text: `up to date · ${status.current}` }
        : { text: status.current ? "Update check needed" : "unread" };
  }
}
