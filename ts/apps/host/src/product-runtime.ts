import { type Command } from "@pe/host-core";
import { SHEET_COMMANDS } from "@pe/host-contracts/agent/slots";
import { composeProductRoutes, type HostOffers, type implement } from "@pe/host-internal/product";
import { platformFiles, type ProductDeclaration } from "@pe/host-contracts/agent/product";
type SheetOwner = Record<(typeof SHEET_COMMANDS)[keyof typeof SHEET_COMMANDS], Command<any, any>>;

function merged<T>(
  what: string,
  tables: readonly Readonly<Record<string, T>>[],
  claimed: readonly string[] = [],
) {
  const all: Record<string, T> = Object.create(null);
  for (const [key, value] of tables.flatMap((table) => Object.entries(table))) {
    if (claimed.includes(key)) throw Error(`The platform owns the ${what} ${key}`);
    if (Object.hasOwn(all, key)) throw Error(`Duplicate product ${what} ${key}`);
    all[key] = value;
  }
  return all;
}

export function bindProducts(
  hosts: readonly ReturnType<typeof implement<ProductDeclaration, HostOffers>>[],
) {
  const owners = new Map<string, string>();
  const homes = hosts.flatMap(({ product }) =>
    Object.values(product.homes)
      .filter((home) => home.read === "product")
      .map((home) => ({ home, id: product.id })),
  );
  for (const { home, id } of homes) {
    if (home.owner !== id) continue;
    if (owners.has(home.key)) throw Error(`Duplicate product home ${home.key}`);
    owners.set(home.key, id);
  }
  for (const { home } of homes)
    if (owners.get(home.key) !== home.owner) throw Error(`No owner for product home ${home.key}`);
  const kinds = merged(
    "capture kind",
    hosts.map(({ product }) => product.captures),
  );
  return {
    productReads: hosts.flatMap(({ reads }) => reads),
    publishProducts(readings: Parameters<(typeof hosts)[number]["publish"]>[0], deps: HostOffers) {
      for (const { publish } of hosts) publish(readings, deps);
    },
    productRoutes: composeProductRoutes(hosts),
    productLocal: merged(
      "local operation",
      hosts.map(({ local }) => local),
    ),
    productFiles: merged(
      "host file",
      hosts.map(({ product, files }) =>
        Object.fromEntries(
          Object.entries(product.files).map(([key, { emits }]) => {
            const run = files[key];
            if (!run) throw Error(`No host body for the host file ${key}`);
            const kind = emits === undefined ? undefined : String(emits);
            const schema = kind === undefined ? undefined : kinds[kind];
            if (kind !== undefined && !schema) throw Error(`${key} emits no declared capture kind`);
            return [
              key,
              { run, emits: kind !== undefined && schema ? { kind, schema } : undefined },
            ];
          }),
        ),
      ),
      platformFiles,
    ),
    productEmitters: merged(
      "emitting call",
      hosts.map(({ emitters }) => emitters),
    ),
    productExecutors(deps: HostOffers) {
      const executors: Record<string, Command<any, any>> = Object.create(null);
      const sheets = new Map<string, SheetOwner>();
      for (const { product, executors: make } of hosts) {
        const {
          [SHEET_COMMANDS.plan]: plan,
          [SHEET_COMMANDS.apply]: apply,
          ...commands
        } = make(deps);
        for (const [key, executor] of Object.entries(commands)) {
          if (Object.hasOwn(executors, key)) throw Error(`Duplicate product executor ${key}`);
          executors[key] = executor;
        }
        const sheet = product.sheetWrites;
        if (!sheet) continue;
        if (!plan || !apply || sheets.has(sheet.route))
          throw Error(`Work route ${sheet.route} needs both sheet bodies from one product`);
        sheets.set(sheet.route, { [SHEET_COMMANDS.plan]: plan, [SHEET_COMMANDS.apply]: apply });
      }
      return { executors, sheets };
    },
  };
}
