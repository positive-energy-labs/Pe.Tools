import type { DuctsApply } from "@pe/host-contracts/generated";
import type { DuctSnapshot } from "./types.ts";

export type DuctWriteExpect = DuctsApply.Req.DuctWriteExpect;
export type DuctEvidence = DuctWriteExpect["reads"][number];

/**
 * What a duct write expects to find (raze MAP R4): the native evidence of every read the proposal decided from, verbatim.
 * `reads` is every snapshot the decision used (the slot roster, the primary read, accepted-join continuations,
 * shared-type peer walks); the action runtime records them, so no read is dropped or replaced by a later one. A read
 * repeated with the same digest is sent once. This function decides nothing: native code derives on its own what each
 * write depends on, checks every digest, opening, revision and store, and refuses anything missing or different.
 */
export function ductWriteExpect(reads: readonly DuctSnapshot[]): DuctWriteExpect {
  if (!reads.length) throw Error("The proposal made no duct read; read ducts.snapshot first.");
  const evidence = new Map<string, DuctEvidence>();
  for (const read of reads) {
    if (!read.evidence)
      throw Error("A duct read carries no native evidence; read ducts.snapshot again.");
    if (!evidence.has(read.evidence.digest)) evidence.set(read.evidence.digest, read.evidence);
  }
  return { reads: [...evidence.values()] };
}
