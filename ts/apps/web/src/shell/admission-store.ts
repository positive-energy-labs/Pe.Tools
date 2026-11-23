import {
  documentKeySchema,
  placesFileSchema,
  type DocumentKey,
  type DocumentLineageEvent,
  type ShellAct,
  type ShellActResult,
  type ShellCut,
} from "@pe/agent-contracts";
import type { AdmissionPlace, AdmissionState } from "./admission";

/** Persist the engine's parks against the latest closed Places and Inventory Bases. */
export function createAdmissionPlaceStore(
  read: () => ShellCut | null,
  save: ((act: Extract<ShellAct, { kind: "write-fields" }>) => Promise<ShellActResult>) | undefined,
) {
  const storedFields = () => {
    const frame = read()?.Places.outcome;
    return frame?.kind === "success"
      ? (placesFileSchema.safeParse(frame.value).data?.fields ?? {})
      : {};
  };
  const prefix = (route: string) => "route:" + route + ":";
  function memory(route: string): AdmissionPlace {
    const tag = prefix(route);
    return new Map(
      Object.entries(storedFields()).flatMap(([raw, slot]) => {
        const key = documentKeySchema.safeParse(raw).data;
        if (!key) return [];
        const fields = new Map(
          Object.entries(slot.value).flatMap(([field, value]) =>
            field.startsWith(tag) && typeof value === "string"
              ? [[field.slice(tag.length), { value, order: slot.revision }] as const]
              : [],
          ),
        );
        return fields.size ? [[key, fields] as const] : [];
      }),
    );
  }
  const parkedWrites = new Map<DocumentKey, Map<string, { value: string; order: number }>>();
  let parkOrder = 0;
  let flushing = false;
  async function flushFields() {
    const cut = read();
    if (!save || flushing || !cut) return;
    let first: { key: DocumentKey; order: number } | undefined;
    for (const [key, writes] of parkedWrites)
      for (const write of writes.values())
        if (!first || write.order < first.order) first = { key, order: write.order };
    if (!first) return;
    const { key, order } = first;
    const patch = new Map(
      [...(parkedWrites.get(key) ?? [])].filter(([, write]) => write.order === order),
    );
    const { Inventory, Places } = cut;
    const slot = storedFields()[key];
    flushing = true;
    try {
      const result = await save({
        kind: "write-fields",
        key,
        expected: slot?.revision ?? 0,
        park: true,
        fields: {
          ...slot?.value,
          ...Object.fromEntries([...patch].map(([field, write]) => [field, write.value])),
        },
        wrote: [...patch.keys()],
        reads: { Inventory: Inventory.basis, Places: Places.basis },
      });
      if (result.kind !== "committed") return;
      const pending = parkedWrites.get(key);
      for (const [field, value] of patch) if (pending?.get(field) === value) pending.delete(field);
      if (pending?.size === 0) parkedWrites.delete(key);
    } catch {
      return;
    } finally {
      flushing = false;
      if (read()?.Places !== Places || read()?.Inventory !== Inventory) void flushFields();
    }
  }
  function recordParks(route: string, before: AdmissionState, after: AdmissionState) {
    if (!save || after.order === before.order) return;
    const base = parkOrder;
    parkOrder += after.order - before.order;
    for (const [document, fields] of after.places) {
      for (const [name, field] of fields) {
        if (before.places.get(document)?.get(name) === field) continue;
        const pending = new Map(parkedWrites.get(document));
        // An existing Place slot's insertion order is unrelated to the engine's parking order.
        pending.set(prefix(route) + name, {
          value: field.value,
          order: base + field.order - before.order,
        });
        parkedWrites.set(document, pending);
      }
    }
    void flushFields();
  }
  function rekeyPending(moves: readonly DocumentLineageEvent[]) {
    for (const { fromKey, toKey } of moves) {
      const source = parkedWrites.get(fromKey);
      if (!source) continue;
      const destination = new Map(parkedWrites.get(toKey));
      for (const [name, write] of source)
        if (write.order > (destination.get(name)?.order ?? 0)) destination.set(name, write);
      parkedWrites.delete(fromKey);
      parkedWrites.set(toKey, destination);
    }
  }
  return { memory, recordParks, flushFields, rekeyPending };
}
