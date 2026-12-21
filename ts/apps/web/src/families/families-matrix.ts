import type { TypeRow, TypeValues } from "@pe/host-contracts/agent/reads/families";
export const joinRows = (
  rows: readonly TypeValues[],
  facts: Readonly<Record<string, Omit<TypeRow, keyof TypeValues>>>,
): TypeRow[] => rows.map((row) => ({ ...facts[row.familyId]!, ...row }));
