import type { HostWorkRegistration } from "@pe/host-contracts/agent";
import { tools } from "@pe/product-catalog/actions";
import { familiesAdmission, type RunAdmission } from "./families-admission.ts";

/** Pea's doors list every Work, including those whose edits need admission. */
export function createRouteRegistrations(run: RunAdmission): HostWorkRegistration[] {
  return Object.values(tools)
    .filter((tool) => "work" in tool)
    .map((tool) => ({
      spec: tool.work!,
      ...(tool.name === "families" ? { admit: familiesAdmission(run) } : {}),
    }));
}
