import { z } from "zod";
import { persistedReceiptSchema, projectReceipt, type Receipt } from "@pe/agent-contracts";

/**
 * Decode only the current epoch. Unsupported journals grant no retained or resumed authority.
 * The header admits an epoch. Damaged rows in that epoch are skipped.
 * `discarded` is the header's own record that an earlier journal at this path was discarded.
 */
export function readJournalSnapshot(bytes: Buffer) {
  const lines = bytes.toString("utf8").split("\n");
  let header: { version?: unknown; discarded?: unknown; blocked?: unknown } | null;
  try {
    header = JSON.parse(lines[0]!);
  } catch {
    return null;
  }
  if (header?.version !== 8) return null;
  const cutoff = z.iso.datetime().nullable().optional().safeParse(header.discarded);
  const fences = z.array(z.string()).optional().safeParse(header.blocked);
  if (!cutoff.success || !fences.success) return null;
  const discarded = cutoff.data ?? null;
  const blocked = fences.data ?? [];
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
  return { receipts, mappings, lines: lines.length - 1, discarded, blocked, dropped };
}
