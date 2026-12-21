/**
 * The update, as one state machine over the one persisted fact (`Machine.update`): never a second
 * writable model. The host owns the plan and the update lifecycle. This adds the status of the
 * Settings update check and whether the next plan is available for consent.
 */
import type { Machine } from "@pe/host-contracts/agent";
import type { MachineUpdatePlan } from "@pe/host-contracts/decoders";

import {
  planWaits,
  updatePlanRefusal,
  updateInProgress,
  type FinalUpdateOutcome,
} from "@pe/host-contracts/agent";
import { updateProgressWords, type Said } from "./model";

export type UpdateStatus =
  | { readonly state: "idle"; readonly current: string | null; readonly checkError: string | null }
  | { readonly state: "checking" }
  | {
      readonly state: "result";
      readonly outcome: Extract<FinalUpdateOutcome, { status: "ok" | "warning" }>;
    }
  | { readonly state: "available"; readonly plan: MachineUpdatePlan; readonly refusal: string }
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
  if (waiting) {
    const refusal = updatePlanRefusal(waiting);
    return refusal
      ? { state: "available", plan: waiting, refusal }
      : { state: "ready", plan: waiting };
  }
  if (lifecycle.state === "result") {
    const { outcome } = lifecycle;
    return outcome.status === "failed" || outcome.status === "refused"
      ? { state: "failed", during: "apply", message: outcome.evidence.reason }
      : { state: "result", outcome };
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
    case "result":
      return status.outcome.status === "warning"
        ? { text: "Update recovery incomplete", tone: "caution" }
        : { text: "Update installed" };
    case "idle":
      return status.current && !machine.update.plan?.available
        ? { text: `up to date · ${status.current}` }
        : { text: status.current ? "Update check needed" : "unread" };
  }
}
