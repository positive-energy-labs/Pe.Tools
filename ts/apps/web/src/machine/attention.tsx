import { useEffect } from "react";
import { planWaits } from "@pe/host-contracts/agent";
import { currentMachine } from "./model";
import { useMachine } from "./use-machine";

export function MachineAttention() {
  const reading = useMachine();
  const machine = currentMachine(reading);
  const waiting = !!machine && !!planWaits(machine);
  useEffect(() => {
    if (!("setAppBadge" in navigator)) return;
    try {
      void (waiting ? navigator.setAppBadge() : navigator.clearAppBadge()).catch((error) => {
        console.error("attention: asynchronous operation failed", error);
      });
    } catch (error) {
      console.warn("ts/apps/web/src/machine/attention.tsx: fallback after failure", error);
    }
  }, [waiting]);
  return null;
}
