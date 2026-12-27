import type { RouteStatePatch } from "@pe/host-contracts/agent";
import type { DuctsDesign } from "@pe/ducts-contract/duct-systems/ducts";

export interface LossesWork {
  doc: DuctsDesign | null;
  revision: number | null;
  write: (
    patches: RouteStatePatch[],
    expectedRevision?: number,
    context?: { press: string },
  ) => Promise<{ readonly code?: string; readonly message: string } | null>;
}
