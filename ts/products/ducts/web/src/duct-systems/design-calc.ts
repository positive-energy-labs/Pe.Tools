import { designCalcSlot, type DesignSlotRead } from "@pe/ducts-contract/duct-systems/slots";
import { NO_SHARED_ROOT } from "@pe/host-contracts/agent/setting-owners";
import type { SheetSlot } from "@pe/host-contracts/agent/slots";

/** One Work row per criterion; settings retain the slot and friction save targets. */
export const designCalc = {
  ...designCalcSlot,
  from: (read: DesignSlotRead) =>
    read?.firm && "refused" in read.firm ? { says: NO_SHARED_ROOT } : null,
} as const satisfies SheetSlot;
