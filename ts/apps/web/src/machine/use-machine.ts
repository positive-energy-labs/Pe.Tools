import { useState } from "react";
import { planWaits, updatePlanRefusal, type Machine, type Reading } from "@pe/host-contracts/agent";
import { useBusy } from "@pe/ui/pane";
import { useResourceReading, useResourceSlice } from "#/host/environment-state";
import { acknowledgeUpdate } from "#/host/install";
import { useSurfaceHost } from "#/navigation/surface-host";
import { machineOf } from "./model";

export function useMachine() {
  return useResourceReading<Machine>({ kind: "machine" });
}

export function useMachineSlice<S>(select: (reading: Reading<Machine>) => S): S {
  return useResourceSlice<Machine, S>({ kind: "machine" }, select);
}

export const staleRefusal = (reading: Reading<Machine>) =>
  reading.state === "ready" ? null : "Settings are out of date. This action is unavailable.";

export function useUpdateConsent(reading: Reading<Machine>) {
  const machine = machineOf(reading);
  const { surface } = useSurfaceHost();
  const [pending, setPending] = useState(false);
  useBusy(pending, "saving…");
  const waiting = machine ? planWaits(machine) : null;
  const refusal =
    reading.state !== "ready"
      ? "Settings are out of date. Installing updates is unavailable."
      : !waiting
        ? "No update plan waits for consent."
        : updatePlanRefusal(waiting);
  return {
    plan: waiting,
    refusal,
    pending,
    consent: () => {
      if (!waiting || refusal !== null || pending) return;
      setPending(true);
      void acknowledgeUpdate(waiting.planId, surface)
        .catch((error) => {
          console.error("use-machine: update consent failed", error);
        })
        .finally(() => setPending(false));
    },
  };
}
