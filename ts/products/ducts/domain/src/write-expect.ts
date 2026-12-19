import type { DuctsApply } from "@pe/host-contracts/generated";
import type { DuctSnapshot } from "./types.ts";

export type DuctWriteExpect = DuctsApply.Req.DuctWriteExpect;

/**
 * What a duct write expects to find: the native evidence of every read the proposal decided from, verbatim.
 * `reads` is every snapshot the decision used (the slot roster, the primary read, accepted-join continuations); the
 * action runtime records them. This function decides nothing: native code measures each element the write touches
 * and refuses when one differs from what these reads saw.
 */
export function ductWriteExpect(reads: readonly DuctSnapshot[]): DuctWriteExpect {
  if (!reads.length) throw Error("The proposal made no duct read; read ducts.snapshot first.");
  return {
    reads: reads.map((read) => {
      if (!read.evidence)
        throw Error("A duct read carries no native evidence; read ducts.snapshot again.");
      return read.evidence;
    }),
  };
}
