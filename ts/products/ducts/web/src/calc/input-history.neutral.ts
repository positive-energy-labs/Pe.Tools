/** Sheet presentation on the kernel's in-memory Work journal; the route owns no undo stack. */
import { z } from "zod";
import { decode } from "@pe/host-contracts/agent";
import type { FansCalcEdits } from "@pe/fans-contract/product";
import type { DuctsCalcEdits } from "@pe/ducts-contract/duct-inputs";
import { CRITERION_WORDS } from "@pe/ducts-contract/criterion-words.neutral";

export const editMetaSchema = z.strictObject({
  label: z.string(),
  rowKey: z.string().nullable().optional(),
  clear: z.boolean().optional(),
  was: z.string().optional(),
  /** A numeric row may have no underlying source after clear; retain its identity in the journal. */
  row: z
    .object({
      label: z.string(),
      section: z.enum(["units", "terminals", "parts", "rulings"]),
      ids: z.array(z.number()),
    })
    .optional(),
});
export type EditMeta = z.infer<typeof editMetaSchema>;

export function describeInputHistory({ label, ...meta }: EditMeta) {
  return { label, meta };
}

const NOUNS: Record<string, string> = {
  flows: "terminal airflow",
  terminalDrops: "terminal drop",
  componentDrops: "part drop",
  esp: "unit ESP",
  equipmentFlows: "unit airflow",
  roles: "unit role",
  kinds: "unit kind",
  tables: "table",
  assignments: "fitting rule",
  fittingDrops: "path drop",
};

/** A short name for an edit made outside the inputs list (a worksheet cell, a ledger closer). */
export function editLabel(
  edits: DuctsCalcEdits & FansCalcEdits,
  nameOf: (subject: string) => string | null,
): string {
  for (const [field, noun] of Object.entries(NOUNS)) {
    const record = (edits as Record<string, Record<string, unknown> | undefined>)[field];
    const [key, value] = Object.entries(record ?? {})[0] ?? [];
    if (key == null) continue;
    const ref = decode(key);
    const name = ref.ok && ref.value.keyKind === "UniqueId" ? (nameOf(key) ?? key) : key;
    return `${value === null ? "Revert " : ""}${noun} ${name}`;
  }
  if (edits.criteria)
    return `criteria ${Object.keys(edits.criteria)
      .map((key) => CRITERION_WORDS[key as keyof typeof CRITERION_WORDS] ?? key)
      .join(", ")}`;
  if (edits.joins?.length) return `join ${edits.joins[0]!.verdict}`;
  if (edits.ends?.length) return `end ${edits.ends[0]!.verdict}`;
  return "edit";
}
