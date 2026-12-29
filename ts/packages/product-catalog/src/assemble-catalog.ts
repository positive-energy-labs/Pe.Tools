import {
  type CallPolicy,
  type Command,
  type Routes,
  shellActivity,
  shellTimeline,
  workHandleSchema,
  workTimeline,
  callPolicies,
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

const builtinReads = [shellActivity, shellTimeline, workTimeline];

type HttpReads = Readonly<Record<string, HttpRead>>;
export type PeCatalog<Extra extends HttpReads = Record<never, never>> = PeApi<Routes & Extra> & {
  peRoutes: { [K in keyof (Routes & Extra)]: (Routes & Extra)[K] & { catalog: CatalogRow } };
  linkedCatalog(): LinkedCatalog<CatalogRow>;
};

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
  for (const { key } of builtinReads)
    if (Object.hasOwn(reads.inputs, key))
      throw Error(`Product cannot declare built-in read '${key}'`);
  const valueReadInput = namedReadInput({
    ...Object.fromEntries(builtinReads.map(({ key, input }) => [key, input])),
    ...reads.inputs,
  });
  const routeAxes = hostRouteAxes(
    [
      ...hostOpCatalog.filter((op) => !local.some((local) => local.key === op.key)).map(opEntry),
      ...local.map(opEntry),
      ...Object.entries(actions).map(([key, action]) => commandAxes(key, action)),
    ],
    local,
  );
  const namedFinds = [
    ...builtinReads.map(({ key }) => key),
    "dated activity",
    "time entries",
    ...Object.keys(reads.inputs),
  ];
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
                      title: discovery.title,
                      finds: [...discovery.finds, ...(discovery.namedReads ? namedFinds : [])],
                      description: discovery.namedReads
                        ? [
                            discovery.description,
                            ...builtinReads.map(({ help }) => help),
                            reads.help,
                          ]
                            .filter(Boolean)
                            .join(" ")
                        : discovery.description,
                      needs: "nothing",
                      effect: "query",
                      input: discoveryInput(
                        discovery.namedReads ? valueReadInput : (discovery.input ?? row.body),
                        discovery.namedReads,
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
              title: action.title ?? key,
              ...(action.finds ? { finds: action.finds } : {}),
              description: action.says,
              needs: action.needs,
              input: z.toJSONSchema(action.input, { override: handleInWords }),
              effect: action.effect,
            },
          } satisfies CatalogRow,
        },
      ]),
    ),
  };

  let linked: LinkedCatalog<CatalogRow> | undefined;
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
  return { ...transport, peRoutes, linkedCatalog };
}

const handleInWords: NonNullable<Parameters<typeof z.toJSONSchema>[1]>["override"] = ({
  zodSchema,
  jsonSchema,
}) => {
  if (!(zodSchema instanceof z.ZodObject)) return;
  if (zodSchema.shape.revision !== workHandleSchema.shape.revision) return;
  const { description = "A Work handle { key, revision }." } = jsonSchema;
  for (const key of Object.keys(jsonSchema)) delete jsonSchema[key];
  jsonSchema.type = "object";
  jsonSchema.description = `${description} Copy handle from that route's pe_read.`;
};

const READ_SUBSCHEMA_LIMIT = 800;
function discoveryInput(schema: z.ZodType, named?: boolean) {
  const out = z.toJSONSchema(schema, {
    io: "input",
    override: named ? compactNamedReads : undefined,
  });
  if (named) delete out.$schema;
  return out;
}

const compactNamedReads: NonNullable<Parameters<typeof z.toJSONSchema>[1]>["override"] = ({
  jsonSchema,
  path,
}) => {
  if (jsonSchema.copied) {
    const { type, description } = jsonSchema;
    for (const key of Object.keys(jsonSchema)) delete jsonSchema[key];
    Object.assign(jsonSchema, { ...(type && { type }), description });
    return;
  }
  if (jsonSchema.const !== undefined) delete jsonSchema.type;
  for (const bound of ["pattern", "minLength", "maxLength"] as const) delete jsonSchema[bound];
  if (jsonSchema.additionalProperties === false) delete jsonSchema.additionalProperties;
  if (jsonSchema.maximum === Number.MAX_SAFE_INTEGER) delete jsonSchema.maximum;
  if (jsonSchema.minimum === Number.MIN_SAFE_INTEGER) delete jsonSchema.minimum;
  if (!path.slice(4).includes("properties")) return;
  if (JSON.stringify(jsonSchema).length <= READ_SUBSCHEMA_LIMIT) return;
  const {
    type,
    description = "Structured input; pass the value from its producing read or operation.",
  } = jsonSchema;
  for (const key of Object.keys(jsonSchema)) delete jsonSchema[key];
  Object.assign(jsonSchema, { ...(type && { type }), description });
};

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
            .describe("Another registered read")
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
    finds?: readonly string[];
  };
}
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
