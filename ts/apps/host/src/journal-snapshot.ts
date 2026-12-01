import { z } from "zod";
import { persistedReceiptSchema, projectReceipt, type Receipt } from "@pe/agent-contracts";

/**
 * Decode only the current epoch. Unsupported journals grant no retained or resumed authority.
 * The header admits an epoch. Damaged rows in that epoch are skipped and compacted.
 * `discarded` is the header's own record that an earlier journal at this path was discarded.
 */
export function readJournalSnapshot(bytes: Buffer) {
  const lines = bytes.toString("utf8").split("\n");
  let header: { version?: unknown; discarded?: unknown } | null;
  try {
    header = JSON.parse(lines[0]!);
  } catch {
    return null;
  }
  if (header?.version !== 8) return null;
  const discarded = typeof header.discarded === "string" ? header.discarded : null;
  const receipts: Receipt[] = [];
  const mappings: [string, string][] = [];
  const parseReceipt = (value: unknown) => projectReceipt(persistedReceiptSchema.parse(value));
  const entry = z.union([
    z.strictObject({ receipt: z.unknown() }),
    z.strictObject({ mapping: z.tuple([z.string(), z.uuid()]) }),
  ]);
  let dropped = 0;
  for (const text of lines.slice(1)) {
    if (!text) continue;
    try {
      const row = entry.parse(JSON.parse(text));
      if ("receipt" in row) receipts.push(parseReceipt(row.receipt));
      else mappings.push(row.mapping);
    } catch {
      dropped++;
    }
  }
  // Preserve any valid final record and restore its delimiter before the next append.
  const needsCompaction = dropped > 0 || lines.at(-1) !== "";
  return { receipts, mappings, needsCompaction, lines: lines.length - 1, discarded, dropped };
}
