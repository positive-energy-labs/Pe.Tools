import { z } from "zod";
import { persistedReceiptSchema, projectReceipt, type Receipt } from "@pe/agent-contracts";

/**
 * Decode only the current epoch. Unsupported journals grant no retained or resumed authority.
 * Null is another epoch, which includes a header that is not JSON. A corrupt line throws. The
 * journal's load turns both into one discard with a notice (ADR 0039); nothing else calls this.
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
  lines.slice(1).forEach((text, i) => {
    if (!text) return;
    // A complete JSON line with an invalid schema is corruption, even at the tail.
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (error) {
      if (i === lines.length - 2) return;
      throw error;
    }
    const row = entry.parse(json);
    if ("receipt" in row) receipts.push(parseReceipt(row.receipt));
    else mappings.push(row.mapping);
  });
  // Preserve any valid final record and restore its delimiter before the next append.
  const needsCompaction = lines.at(-1) !== "";
  return { receipts, mappings, needsCompaction, lines: lines.length - 1, discarded };
}
