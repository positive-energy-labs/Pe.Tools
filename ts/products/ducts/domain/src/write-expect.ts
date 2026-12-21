import type { DuctsApply } from "@pe/host-contracts/generated";
import type { DuctSnapshot } from "./types.ts";

export type DuctWriteExpect = DuctsApply.Req.DuctWriteExpect;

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
