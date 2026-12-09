import type { ExecutionTarget, ReadingState } from "@pe/host-contracts/agent";
import { cellMembers, selectedKeys } from "@pe/ducts-web/cell-focus";
import { ductElements } from "@pe/ducts-web/identity";
import type { DuctsPricingData } from "./context.ts";

export function bindings({
  pricing,
  selected: selectedIds,
  target,
}: {
  readonly pricing: ReadingState<DuctsPricingData>;
  readonly selected: readonly string[];
  readonly target: ExecutionTarget | null;
}) {
  const snapshot = "value" in pricing ? pricing.value.network : undefined;
  const elements = ductElements(snapshot);
  const selected = selectedKeys(selectedIds);
  return {
    selected,
    members: cellMembers(selected, elements),
    observation: {
      scope: {
        document: target?.kind === "document" ? target.key : null,
        source: "native" as const,
      },
      references: [...(snapshot?.nodes ?? []), ...(snapshot?.segments ?? [])].map(
        ({ id, uniqueId }) => ({ elementId: id, uniqueId }),
      ),
    },
  };
}
