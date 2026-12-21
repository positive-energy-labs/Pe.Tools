import type { Reading } from "@pe/host-contracts/agent";
import { MACHINE_SEEDS } from "../machine/open-examples";

export function environmentExample(name: string, slot: string): Reading<unknown> {
  if (slot !== "machine") return { state: "absent" };
  return (
    Object.entries(MACHINE_SEEDS).find(([key]) => key === name)?.[1] ?? {
      state: "failed",
      message: `Unknown fixture: ${name}`,
    }
  );
}
