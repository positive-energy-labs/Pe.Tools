import { callPolicies } from "@pe/host-contracts/agent";
import { httpRoutes } from "@pe/host-contracts/agent/pe-api";
import { hostOpKeys } from "@pe/host-contracts/generated";
import { operationWrites } from "@pe/host-contracts/native-homes";
import type { LocalOperation, ProductDeclaration } from "@pe/host-contracts/agent/product";
import {
  schemaJsonOf,
  type HostLocalCatalogEntry,
  type HostOperationKey,
} from "@pe/host-contracts/operation-types";

export function localCatalog<K extends string>(
  local: Readonly<Record<K, LocalOperation>>,
): HostLocalCatalogEntry<K>[] {
  const rows: HostLocalCatalogEntry<K>[] = [];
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
      ...(entry.request ? { requestSchemaJson: schemaJsonOf(entry.request) } : {}),
      responseSchemaJson: schemaJsonOf(entry.response),
    });
  }
  return rows;
}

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

const NATIVE_HOME = /^(owner-blob|entity|machine-file):/;
type Declared = Pick<ProductDeclaration, "homes" | "commands" | "sheetWrites">;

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

export function assertProductDoor(product: string, declaration: Declared) {
  const refusals = doorRefusals(declaration);
  if (refusals.length)
    throw Error(`Product ${product} contradicts the write door:\n${refusals.join("\n")}`);
}

const hostOperationKeySet: ReadonlySet<string> = new Set(hostOpKeys);

export function isHostOperationKey(key: string): key is HostOperationKey {
  return hostOperationKeySet.has(key);
}
export function assertProductCatalogKeys(
  product: string,
  kind: "call policy" | "route axes",
  rows: Readonly<Record<string, unknown>>,
) {
  const builtins = kind === "call policy" ? callPolicies : httpRoutes;
  for (const [key, row] of Object.entries(rows)) {
    if (Object.hasOwn(builtins, key))
      throw Error(`Product ${product} cannot declare built-in ${kind} '${key}'`);
    if (
      kind === "call policy" &&
      row &&
      typeof row === "object" &&
      "admission" in row &&
      row.admission === "intrinsic"
    )
      throw Error(`Product ${product} cannot declare intrinsic admission for '${key}'`);
  }
}
