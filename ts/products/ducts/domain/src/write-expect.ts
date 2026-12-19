import type { DuctsApply } from "@pe/host-contracts/generated";
import type { DuctSnapshot } from "./types.ts";

export type DuctWriteExpect = DuctsApply.Req.DuctWriteExpect;

/**
 * What a duct write expects to find (raze MAP R4): the opening its proposal read, the store fingerprint, and the
 * measured state of every element and system any of the proposal's reads measured, copied verbatim. `reads` is every
 * snapshot the decision used (the slot roster, the primary read, accepted-join continuations, shared-type peer walks);
 * the action runtime records them, so no read can be dropped or replaced by a later one. It fails closed: a read
 * without a store fingerprint, reads that disagree on the store or on an element, or a written element no read
 * measured each throw, and the proposal is refused. C# measures the states and derives on its own what each write
 * needs; this function only gathers them and decides nothing about what a state means.
 */
export function ductWriteExpect(
  reads: readonly DuctSnapshot[],
  document: DuctWriteExpect["document"],
  written: readonly number[],
): DuctWriteExpect {
  if (!reads.length) throw Error("The proposal made no duct read; read ducts.snapshot first.");
  const stores = new Set(reads.map((read) => read.storeState ?? null));
  if (stores.has(null))
    throw Error("A duct read carries no store state; read ducts.snapshot again.");
  if (stores.size > 1)
    throw Error("The duct loss store changed between this proposal's reads; plan again.");
  const targets = new Map<number, DuctWriteExpect["targets"][number]>();
  const conflicts = new Set<number>();
  const add = (id: number, uniqueId: string, state: string) => {
    const seen = targets.get(id);
    if (!seen) targets.set(id, { id, uniqueId, state });
    else if (seen.uniqueId !== uniqueId || seen.state !== state) conflicts.add(id);
  };
  for (const read of reads) {
    for (const item of [...read.nodes, ...read.segments])
      if (item.state) add(item.id, item.uniqueId, item.state);
    for (const system of read.systems)
      if (system.state && system.uniqueId) add(system.id, system.uniqueId, system.state);
  }
  if (conflicts.size)
    throw Error(
      `Elements ${[...conflicts].sort((a, b) => a - b).join(", ")} changed between this proposal's reads; plan again.`,
    );
  const unmeasured = [...new Set(written)].filter((id) => !targets.has(id)).sort((a, b) => a - b);
  if (unmeasured.length)
    throw Error(
      `This proposal writes elements ${unmeasured.join(", ")} that none of its reads measured, so it cannot state what it expects of them.`,
    );
  return {
    document,
    store: [...stores][0]!,
    targets: [...targets.values()].sort((a, b) => a.id - b.id),
  };
}
