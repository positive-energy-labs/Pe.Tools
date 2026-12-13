import { hostOpKeys } from "@pe/host-contracts/generated";
import { operationWrites } from "@pe/host-contracts/native-homes";
import type { LocalOperation, ProductDeclaration } from "@pe/host-contracts/agent/product";
import type { HostLocalCatalogEntry, HostOperationKey } from "@pe/host-contracts/operation-types";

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

/**
 * The static half of the write door (ruling 2). The home kinds C# declares with `[NativeHome]` are
 * checked: a document record, a Revit entity and a machine file. A home file, a family parameter, an
 * external file and Work have no native declaration, so they are outside this check.
 */
const NATIVE_HOME = /^(owner-blob|entity|machine-file):/;
type Declared = Pick<ProductDeclaration, "homes" | "commands" | "sheetWrites">;

/**
 * One line per home a command and its native operations disagree on. The command's native homes
 * must equal the union of the homes its `native` operations declare in C# (`[Op(Writes = ...)]`).
 * A sealed preview can inherit its apply's native operation list, but it commits no writes.
 * The sheet pair is one command: its plan and apply operations together.
 */
function doorRefusals(product: Declared): string[] {
  const sheet = product.sheetWrites;
  const acts = [
    ...Object.entries(product.commands).map(([key, command]) => {
      const boundary = "writeBoundary" in command ? command.writeBoundary : undefined;
      const preview =
        boundary &&
        typeof boundary === "object" &&
        "phase" in boundary &&
        boundary.phase === "preview";
      return [key, command.writes, command.native, preview] as const;
    }),
    ...(sheet
      ? [
          [
            `sheet.apply on ${sheet.route}`,
            sheet.writes,
            Object.values(sheet.native ?? {}).flat(),
            false,
          ] as const,
        ]
      : []),
  ];
  return acts.flatMap(([command, writes, native, preview]) => {
    if (preview)
      return Object.keys(writes).map((home) => `Preview ${command} declares a write to ${home}`);
    const named = new Set(
      Object.keys(writes).flatMap((name) => {
        const key = product.homes[name]?.key;
        return key && NATIVE_HOME.test(key) ? [key] : [];
      }),
    );
    const written = new Set(native.flatMap((operation) => operationWrites[operation] ?? []));
    return [
      ...[...written]
        .filter((home) => !named.has(home))
        .map(
          (home) =>
            `Command ${command}: a native operation writes home ${home}, which its writes does not name`,
        ),
      ...[...named]
        .filter((home) => !written.has(home))
        .map(
          (home) =>
            `Command ${command}: its writes names home ${home}, which none of its native operations writes`,
        ),
    ];
  });
}

/** Called by the generated product assembly, so a wrong `writes` stops codegen and every boot. */
export function assertProductDoor(product: string, declaration: Declared) {
  const refusals = doorRefusals(declaration);
  if (refusals.length)
    throw Error(`Product ${product} contradicts the write door:\n${refusals.join("\n")}`);
}

const hostOperationKeySet: ReadonlySet<string> = new Set(hostOpKeys);

export function isHostOperationKey(key: string): key is HostOperationKey {
  return hostOperationKeySet.has(key);
}
