import type { DuctsApply } from "@pe/host-contracts/generated";
import type { DuctSnapshot } from "./types.ts";

export type DuctWriteExpect = DuctsApply.Req.DuctWriteExpect;

/**
 * What a duct write expects to find (raze MAP R4): the document it was read from, the store
 * fingerprint and the measured state of every element and system the proposal read, copied
 * verbatim from the snapshot. C# measures them; Revit compares them again inside the write and
 * refuses everything on a difference. Nothing here decides what a state means.
 */
export function ductWriteExpect(
  snapshots: readonly DuctSnapshot[],
  document: DuctWriteExpect["document"],
): DuctWriteExpect {
  const store = snapshots[0]?.storeState;
  if (!store) throw Error("The duct read carries no store state; read ducts.snapshot again.");
  const targets = new Map<number, DuctWriteExpect["targets"][number]>();
  for (const snapshot of snapshots)
    for (const item of [...snapshot.nodes, ...snapshot.segments])
      if (item.state && !targets.has(item.id))
        targets.set(item.id, { id: item.id, uniqueId: item.uniqueId, state: item.state });
  for (const snapshot of snapshots)
    for (const system of snapshot.systems)
      if (system.state && system.uniqueId && !targets.has(system.id))
        targets.set(system.id, { id: system.id, uniqueId: system.uniqueId, state: system.state });
  return { document, store, targets: [...targets.values()].sort((a, b) => a.id - b.id) };
}

/** The written ids a read did not measure: the caller reads them (`ids`) before it seals. */
export const unmeasured = (snapshots: readonly DuctSnapshot[], written: readonly number[]) => {
  const measured = new Set(
    snapshots.flatMap((s) =>
      [...s.nodes, ...s.segments, ...s.systems].flatMap((i) => (i.state ? [i.id] : [])),
    ),
  );
  return [...new Set(written)].filter((id) => !measured.has(id)).sort((a, b) => a - b);
};
