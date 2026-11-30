import {
  documentRows,
  documentKeySchema,
  machineInventory,
  resolveInventoryDocument,
  type Machine,
} from "@pe/agent-contracts";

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
