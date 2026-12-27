import { toCapture, type Capture } from "../capture.ts";
import { mergeSnapshotsRaw } from "../system-reads.ts";
import type { DuctSnapshot } from "../types.ts";

type Walked = { id: number; reason?: string | null };
const walked = (e: Walked) => (e.reason ?? "walked") === "walked";

export function mergeFar(near: DuctSnapshot, far: DuctSnapshot): Capture<DuctSnapshot> {
  const farWalked = new Set([...far.nodes, ...far.segments].filter(walked).map((e) => e.id));
  const keep = <T extends Walked>(items: readonly T[]) =>
    items.filter((e) => walked(e) || !farWalked.has(e.id));
  const held: DuctSnapshot = { ...near, nodes: keep(near.nodes), segments: keep(near.segments) };
  const merged = mergeSnapshotsRaw([far, held]) ?? held;
  return toCapture({ ...merged, document: near.document });
}

export async function followAcceptedJoins(
  snapshot: DuctSnapshot,
  rulingsIn: (
    snapshot: Capture<DuctSnapshot>,
  ) => readonly { pair: readonly string[]; verdict: string }[],
  read: (unitId: number) => Promise<DuctSnapshot>,
): Promise<Capture<DuctSnapshot>> {
  const elementOf = (end: string) => Number(end.split(":")[0]);
  const seeded = new Set<number>();
  let merged: Capture<DuctSnapshot> = toCapture(snapshot);
  for (let round = 0; round < 4; round += 1) {
    const here = new Set([...merged.nodes, ...merged.segments].filter(walked).map((e) => e.id));
    const seeds = rulingsIn(merged)
      .filter((r) => r.verdict === "accept")
      .flatMap((r) => {
        const a = elementOf(r.pair[0] ?? ""),
          b = elementOf(r.pair[1] ?? "");
        return here.has(a) && !here.has(b) ? [b] : here.has(b) && !here.has(a) ? [a] : [];
      })
      .filter((id) => !seeded.has(id));
    if (seeds.length === 0) break;
    for (const id of seeds) {
      seeded.add(id);
      merged = mergeFar(merged, await read(id));
    }
  }
  return merged;
}
