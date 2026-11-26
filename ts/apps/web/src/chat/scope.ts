import {
  documentRows,
  documentKeySchema,
  machineInventory,
  resolveInventoryDocument,
  type Machine,
} from "@pe/agent-contracts";
import type { SessionView } from "@pe/agent-contracts/pea-session";

/** A reply keeps the document context the person last sent in this session. */
export const sessionTargets = (session?: SessionView) =>
  session?.items.findLast((item) => item.kind === "user")?.context.targets;

export function scopeChoices(machine: Machine | null) {
  if (!machine) return [];
  const inventory = machineInventory(machine);
  return documentRows({ machine }).flatMap(({ key, title }) => {
    const parsed = documentKeySchema.safeParse(key);
    return parsed.success && resolveInventoryDocument(parsed.data, inventory).kind === "resolved"
      ? [{ key: parsed.data, title }]
      : [];
  });
}
