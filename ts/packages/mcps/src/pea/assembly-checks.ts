import type { LocalOperation, ProductDeclaration } from "@pe/host-contracts/agent/product";
import type { HostLocalCatalogEntry } from "@pe/host-contracts/operation-types";

/** The catalog rows of one product's local operations: each declaration is its own row. */
export function localCatalog<K extends string>(
  local: Readonly<Record<K, LocalOperation>>,
): HostLocalCatalogEntry<K>[] {
  const rows: HostLocalCatalogEntry<K>[] = [];
  // `for in` keeps the key's type, where `Object.entries` widens it to string.
  for (const key in local) {
    const entry = local[key];
    rows.push({
      subject: "None",
      touches: "Metadata",
      cardinality: "One",
      origin: "host-local",
      visibility: "DefaultVisible",
      needs: "nothing",
      key,
      displayName: entry.displayName,
      description: entry.says,
      effect: entry.effect ?? "Read",
      costTier: entry.costTier ?? "Cheap",
      requestTypeName: entry.requestTypeName,
      responseTypeName: entry.responseTypeName,
      searchTerms: entry.searchTerms,
    });
  }
  return rows;
}

/** Refuse a duplicate declaration before merging the source records. */
export function assertUniqueProductKeys(
  kind: string,
  definitions: readonly Readonly<Record<string, unknown>>[],
) {
  const keys = new Set<string>();
  for (const definition of definitions) {
    for (const key of Object.keys(definition)) {
      if (keys.has(key)) throw Error(`Duplicate ${kind} declaration '${key}'`);
      keys.add(key);
    }
  }
}

/** Refuse a home that two products own: a product uses another's home from that product's `homes`. */
export function assertOneHomeOwner(products: readonly Pick<ProductDeclaration, "id" | "homes">[]) {
  assertUniqueProductKeys(
    "home",
    products.map(({ id, homes }) =>
      Object.fromEntries(
        Object.values(homes).flatMap((home) => (home.owner === id ? [[home.key, id]] : [])),
      ),
    ),
  );
}
