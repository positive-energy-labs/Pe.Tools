import {
  planWaits,
  updateFailure,
  updateInProgress,
  updatePlanRefusal,
  type DiscoveryMachine,
} from "@pe/host-contracts/agent";
import type { UpdaterExecutionOutcome } from "@pe/host-contracts/pe-revit-contract";
import { updateProgressWords, type Said } from "./model";

export type UpdateStatus =
  | { readonly state: "idle"; readonly current: string | null; readonly checkError: string | null }
  | { readonly state: "checking" }
  | { readonly state: "result"; readonly version: string | null; readonly healthy: boolean }
  | {
      readonly state: "available";
      readonly plan: UpdaterExecutionOutcome;
      readonly refusal: string;
    }
  | { readonly state: "ready"; readonly plan: UpdaterExecutionOutcome }
  | { readonly state: "applying"; readonly label: string }
  | { readonly state: "failed"; readonly during: "check" | "apply"; readonly message: string };

export function updateStatus(machine: DiscoveryMachine, checking: boolean): UpdateStatus {
  const { check, status, phase, currentVersion, planLeg } = machine.update;
  if (updateInProgress(phase))
    return { state: "applying", label: updateProgressWords(phase, check?.targetSemVer) };
  if (checking) return { state: "checking" };
  const waiting = planWaits(machine);
  if (waiting) {
    const refusal = updatePlanRefusal(waiting);
    return refusal
      ? { state: "available", plan: waiting, refusal }
      : { state: "ready", plan: waiting };
  }
  const failure = updateFailure(machine.update);
  if (failure) return { state: "failed", during: "apply", message: failure };
  if (phase === "succeeded") {
    const receipts = status?.latestReceipts;
    const healthy = receipts?.successorHealth ? receipts.successorHealth.healthy : true;
    return {
      state: "result",
      version: receipts?.install?.targetSemVer ?? check?.targetSemVer ?? currentVersion,
      healthy,
    };
  }
  if (!check && planLeg.error) return { state: "failed", during: "check", message: planLeg.error };
  return { state: "idle", current: currentVersion, checkError: planLeg.error };
}

export function updateSaid(machine: DiscoveryMachine, checking = false): Said {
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
      return { text: `${status.plan.targetSemVer ?? "update"} · blocked`, tone: "caution" };
    case "ready":
      return { text: `${status.plan.targetSemVer ?? "update"} · waits for you`, tone: "caution" };
    case "result":
      return status.healthy
        ? { text: "Update installed" }
        : { text: "Update recovery incomplete", tone: "caution" };
    case "idle":
      return status.current && machine.update.planLeg.observedAtUtc
        ? { text: `up to date · ${status.current}` }
        : { text: status.current ? "Update check needed" : "unread" };
  }
}
