import { useState } from "react";
import { planWaits, type Machine, type Reading } from "@pe/host-contracts/agent";
import { useBusy } from "@pe/ui/pane";
import { useEnvironmentReading, useEnvironmentReadingSlice } from "#/host/environment-state";
import { acknowledgeUpdate } from "#/host/install";
import { useSurfaceHost } from "#/navigation/surface-host";
import { machineOf } from "./model";

export const SEED_REFUSAL = "Actions are unavailable in this example.";

export function useMachine(): { reading: Reading<Machine>; fixture: boolean } {
  const { reading, remote } = useEnvironmentReading<Machine>({ kind: "machine" });
  return { reading, fixture: !remote };
}

export function useMachineSlice<S>(select: (reading: Reading<Machine>) => S): S {
  return useEnvironmentReadingSlice<Machine, S>({ kind: "machine" }, select).reading;
}

export function useUpdateConsent(reading: Reading<Machine>, fixture: boolean) {
  const machine = machineOf(reading);
  const { surface } = useSurfaceHost();
  const [pending, setPending] = useState(false);
  useBusy(pending, "saving…");
  const waiting = machine ? planWaits(machine) : null;
  const refusal = fixture
    ? SEED_REFUSAL
    : reading.state !== "ready"
      ? "Settings are out of date. Installing updates is unavailable."
      : !waiting
        ? "No update plan waits for consent."
        : waiting.blockers.length
          ? "Resolve the issue above before installing the update."
          : null;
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
