import type { TypeRow, TypeValues } from "@pe/host-contracts/agent/reads/families";
/** The browser's join of the wire split back into the rows the grid draws. */
export const joinRows = (
  rows: readonly TypeValues[],
  facts: Readonly<Record<string, Omit<TypeRow, keyof TypeValues>>>,
): TypeRow[] => rows.map((row) => ({ ...facts[row.familyId]!, ...row }));
