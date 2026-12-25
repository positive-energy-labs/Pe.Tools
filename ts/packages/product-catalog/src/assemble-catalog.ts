import {
  type CallPolicy,
  type Command,
  type Routes,
  shellActivity,
  workHandleSchema,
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
  if (Object.hasOwn(reads.inputs, shellActivity.key))
    throw Error(`Product cannot declare built-in read '${shellActivity.key}'`);
  const valueReadInput = namedReadInput({
    [shellActivity.key]: shellActivity.input,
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
                      input: discovery.namedReads
                        ? compactReadSchema(
                            z.toJSONSchema(valueReadInput.schema, {
                              io: "input",
                              override: compactReadSubschema(valueReadInput.keep),
                            }),
                          )
                        : z.toJSONSchema(discovery.input ?? row.body, { io: "input" }),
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

const READ_SUBSCHEMA_LIMIT = 400;

function compactReadSchema(value: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _schema, ...rest } = value;
  return rest;
}

const compactReadSubschema =
  (keep: ReadonlySet<unknown>): NonNullable<Parameters<typeof z.toJSONSchema>[1]>["override"] =>
  ({ zodSchema, jsonSchema }) => {
    if (jsonSchema.additionalProperties === false) delete jsonSchema.additionalProperties;
    if (keep.has(zodSchema) || JSON.stringify(jsonSchema).length <= READ_SUBSCHEMA_LIMIT) return;
    const { type, description } = jsonSchema;
    for (const key of Object.keys(jsonSchema)) delete jsonSchema[key];
    if (type !== undefined) jsonSchema.type = type;
    jsonSchema.description =
      typeof description === "string"
        ? description
        : "Structured input; pass the value from its producing read or operation.";
  };

function preserveTopArgs(schema: z.ZodType, keep: Set<z.ZodType>) {
  keep.add(schema);
  if (schema instanceof z.ZodUnion) {
    for (const option of schema.options) preserveTopArgs(option as z.ZodType, keep);
    return;
  }
  if (!(schema instanceof z.ZodObject)) return;
  for (const field of Object.values(schema.shape) as z.ZodType[]) {
    const inner = field instanceof z.ZodOptional ? (field.unwrap() as z.ZodType) : field;
    if (!(inner instanceof z.ZodDiscriminatedUnion)) continue;
    keep.add(field);
    keep.add(inner);
    for (const option of inner.options) keep.add(option as z.ZodType);
  }
}

function namedReadInput(inputs: Readonly<Record<string, z.ZodType>>) {
  const named = Object.entries(inputs);
  if (!named.length) return { schema: statelessReadRequest, keep: new Set<z.ZodType>() };
  const keep = new Set<z.ZodType>();
  const branches = [
    ...named.map(([read, args]) => {
      preserveTopArgs(args, keep);
      const branch = statelessReadRequest.extend({ read: z.literal(read), args });
      keep.add(branch);
      return branch;
    }),
    statelessReadRequest.extend({
      read: z
        .string()
        .regex(
          new RegExp(
            "^(?!(?:" + named.map(([key]) => key.replaceAll(".", "\\.")).join("|") + ")$)",
          ),
        ),
    }),
  ];
  keep.add(branches.at(-1)!);
  const schema = z.union(branches);
  keep.add(schema);
  return { schema, keep };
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
