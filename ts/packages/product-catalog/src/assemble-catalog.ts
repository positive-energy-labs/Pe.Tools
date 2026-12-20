import {
  type CallPolicy,
  type Command,
  type Routes,
  shellActivity,
  callPolicies,
  capabilityPrincipals,
} from "@pe/host-contracts/agent";
import { type CatalogAxes, type CatalogLink, nativeAxes } from "@pe/host-contracts/agent/catalog";
import { commandCatalogAxes } from "@pe/host-contracts/agent/command-axes";
import { type HttpRead, type PeRouteId, httpRoutes } from "@pe/host-contracts/agent/pe-api";
import type { LocalCatalog } from "@pe/host-contracts/agent/semantic-actions";
import { statelessReadRequest } from "@pe/host-contracts/agent/value";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import type { HostOperationDefinition } from "@pe/host-contracts/contracts";
import { type PeApi, definePeRouteApi } from "@pe/host-contracts/pe-api";
import { z } from "zod";
import { type LinkedCatalog, commandLink, link, requireLinkedCatalog } from "./link-catalog.ts";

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

type HttpReads = Readonly<Record<string, HttpRead>>;
export type PeCatalog<Extra extends HttpReads = Record<never, never>> = PeApi<Routes & Extra> & {
  peRoutes: { [K in keyof (Routes & Extra)]: (Routes & Extra)[K] & { catalog: CatalogRow } };
  linkedCatalog(): LinkedCatalog<CatalogRow>;
  /** The reads `reads.value` names in discovery (`shell.activity` and each product's readings). */
  namedReads: ReadonlySet<string>;
};

/** What the products add to the catalog. Every table is required, so leaving one out drops no row. */
type ProductRows<Extra extends HttpReads> = {
  readonly local: LocalCatalog;
  readonly reads: { inputs: Readonly<Record<string, z.ZodType>>; help: string };
  readonly policies: Readonly<Record<string, CallPolicy>>;
  readonly http: Extra;
};

export function createPeCatalog<const Extra extends HttpReads>(
  actions: Readonly<Record<string, Command>>,
  { local, reads, policies: productPolicies, http: extra }: ProductRows<Extra>,
): PeCatalog<Extra> {
  assertProductCatalogKeys("HTTP readings", "route axes", extra);
  const routes = Object.assign({}, httpRoutes, extra);
  const transport = definePeRouteApi(routes);
  const opEntry = (op: HostOperationDefinition) =>
    nativeEntry(op, productPolicies[op.key] ?? callPolicies[op.key]);
  if (Object.hasOwn(reads.inputs, shellActivity.key))
    throw Error(`Product cannot declare built-in read '${shellActivity.key}'`);
  const namedInputs = { [shellActivity.key]: shellActivity.input, ...reads.inputs };
  const valueReadInput = namedReadInput(namedInputs);
  const routeAxes = hostRouteAxes(
    [
      ...hostOpCatalog.filter((op) => !local.some((local) => local.key === op.key)).map(opEntry),
      ...local.map(opEntry),
      ...Object.entries(actions).map(([key, action]) => commandAxes(key, action)),
    ],
    local,
  );
  const peRoutes: { [K in keyof typeof routes]: (typeof routes)[K] & { catalog: CatalogRow } } = {
    ...(Object.fromEntries(
      Object.entries(routes).map(([key, row]) => {
        const discovery = "discovery" in row ? row.discovery : undefined;
        return [
          key,
          {
            ...row,
            catalog: {
              ...(extra[key] ? { ...extra[key].axes, uses: [] } : routeAxes[key as PeRouteId]),
              key: `route:${key}`,
              ...(discovery
                ? {
                    discovery: {
                      key: `route:${key}`,
                      title: key,
                      ...(discovery.namedReads
                        ? { finds: ["shell.activity", "dated activity", "time entries"] }
                        : {}),
                      description: discovery.namedReads
                        ? [discovery.description, shellActivity.help, reads.help]
                            .filter(Boolean)
                            .join(" ")
                        : discovery.description,
                      needs: "nothing",
                      effect: "query",
                      principal: ["human", "pea"],
                      input: z.toJSONSchema(
                        discovery.namedReads ? valueReadInput : (discovery.input ?? row.body),
                        { io: "input" },
                      ),
                    },
                  }
                : {}),
            } satisfies CatalogRow,
          },
        ];
      }),
    ) as unknown as { [K in keyof typeof routes]: (typeof routes)[K] & { catalog: CatalogRow } }),
    ...Object.fromEntries(
      local.map((op) => [
        `op:${op.key}`,
        {
          kind: "operation",
          catalog: opEntry(op),
        },
      ]),
    ),
    ...Object.fromEntries(
      Object.entries(actions).map(([key, action]) => [
        `command:${key}`,
        {
          kind: "command",
          input: action.input,
          catalog: {
            ...commandAxes(key, action),
            discovery: {
              key: `op:${key}`,
              title: key,
              description: action.says,
              needs: action.needs,
              input: z.toJSONSchema(action.input),
              effect: action.effect,
              principal: capabilityPrincipals(action.effect === "command", action.principal),
            },
          } satisfies CatalogRow,
        },
      ]),
    ),
  };

  let linked: LinkedCatalog<CatalogRow> | undefined;
  /**
   * The linked catalog of native ops and Pe routes, linked once on first use (host boot). Not linked at
   * import, so a module that only imports this file never sees a catalog refusal.
   */
  function linkedCatalog(): LinkedCatalog<CatalogRow> {
    return (linked ??= requireLinkedCatalog(
      link<CatalogRow>([
        ...hostOpCatalog.filter((op) => !local.some((local) => local.key === op.key)).map(opEntry),
        ...Object.values(peRoutes).flatMap((row) =>
          "catalog" in row ? [row.catalog as CatalogRow] : [],
        ),
      ]),
    ));
  }
  return { ...transport, peRoutes, linkedCatalog, namedReads: new Set(Object.keys(namedInputs)) };
}

function namedReadInput(inputs: Readonly<Record<string, z.ZodType>>) {
  const named = Object.entries(inputs);
  return named.length
    ? z.union([
        ...named.map(([read, args]) =>
          statelessReadRequest.extend({ read: z.literal(read), args }),
        ),
        statelessReadRequest.extend({
          read: z
            .string()
            .regex(
              new RegExp(
                "^(?!(?:" + named.map(([key]) => key.replaceAll(".", "\\.")).join("|") + ")$)",
              ),
            ),
        }),
      ])
    : statelessReadRequest;
}

interface CatalogRow extends CatalogLink {
  call?: CallPolicy;
  discovery?: {
    key: string;
    title: string;
    description: string;
    needs: string;
    input: Record<string, unknown>;
    effect: string;
    principal?: readonly import("@pe/host-contracts/agent").Principal[];
    finds?: readonly string[];
  };
}
/** Explicit native write -> plan/rehearsal sibling links (replaces `.plan`/`.preview` suffix inference). */
const NATIVE_PREVIEW_LINKS: Readonly<Record<string, string>> = {
  "ducts.apply": "ducts.apply.plan",
  "ducts.assign-fan": "ducts.assign-fan.preview",
  "ducts.heal": "ducts.heal.preview",
  "revit.apply.parameter-links": "revit.apply.parameter-links.preview",
};

function nativeEntry(op: HostOperationDefinition, call: CallPolicy | undefined): CatalogRow {
  const previewBy = NATIVE_PREVIEW_LINKS[op.key];
  return { key: op.key, call, ...nativeAxes(op), ...(previewBy ? { previewBy } : {}), uses: [] };
}
function commandAxes(key: string, action: Command): CatalogLink {
  const axes = commandCatalogAxes[key as keyof typeof commandCatalogAxes];
  if (!axes) throw Error(`Command ${key} has no declared catalog axes`);
  return commandLink(key, action, axes);
}

/** Audited against pe-routes.ts and its owner dispatchers, not HTTP methods or principals.
 * SessionWrite includes durable host files, caches, receipts and thread events. ModelWrite
 * means a Revit model may change. Dynamic doors declare the union of their possible children;
 * a particular request still needs the selected child's admission and cost assessment.
 */
function hostRouteAxes(
  leaves: readonly CatalogLink[],
  local: LocalCatalog,
): Record<PeRouteId, CatalogLink> {
  const reads = [
    ...new Set(
      [...hostOpCatalog, ...local]
        .filter((op) => op.effect === "Read" || op.effect === "TransactRead")
        .map((op) => op.key),
    ),
  ];
  // The registry resolves both semantic commands and raw gateway operations.
  const commands = leaves.map((row) => row.key);
  const entries = new Map(leaves.map((row) => [row.key, row]));
  const declarations = Object.entries(httpRoutes).map(([id, { policy }]) => {
    const uses = typeof policy.uses === "function" ? policy.uses({ reads, commands }) : policy.uses;
    const row = { ...policy, key: `route:${id}`, uses };
    entries.set(row.key, row);
    return [id, row] as const;
  });
  function touches(row: CatalogLink): CatalogAxes["touches"] {
    return [
      ...new Set([
        ...row.touches,
        ...row.uses.flatMap((use) => {
          const child = entries.get(typeof use === "string" ? use : use.key);
          if (!child)
            throw Error(
              `${row.key}: unknown dependency ${typeof use === "string" ? use : use.key}`,
            );
          return touches(child);
        }),
      ]),
    ];
  }
  return Object.fromEntries(
    declarations.map(([id, row]) => [id, { ...row, touches: touches(row) }]),
  ) as Record<PeRouteId, CatalogLink>;
}
