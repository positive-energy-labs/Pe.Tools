import { Schema } from "effect";
import { hostContractSchemas } from "../generated/host-catalog.generated.ts";

type Json = { [key: string]: unknown };
const isJson = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const contracts = new Map<string, { schema: Json; definitions: Json }>();
for (const [name, schemaJson] of Object.entries(hostContractSchemas)) {
  const { $schema: _dialect, title: _title, definitions: own, ...schema } = JSON.parse(schemaJson);
  const definitions: Json = isJson(own) ? own : {};
  contracts.set(name, { schema, definitions });
  for (const definition of Object.keys(definitions))
    if (!contracts.has(definition))
      contracts.set(definition, { schema: { $ref: `#/definitions/${definition}` }, definitions });
}

export function contractSchema<T>(name: string, examples?: readonly T[]) {
  const contract = contracts.get(name);
  if (!contract) throw Error(`No C# contract '${name}' in the generated catalog`);
  if (examples) contracts.set(name, { ...contract, schema: { ...contract.schema, examples } });
  return Schema.declare((u: unknown): u is T => typeof u === "object" && u !== null, {
    identifier: name,
  });
}

const isNull = (node: unknown) => isJson(node) && node.type === "null";
const isNotANumber = (node: unknown) =>
  isJson(node) && node.type === "string" && Array.isArray(node.enum) && node.enum.includes("NaN");

function asDecoded(node: unknown, optional = false): unknown {
  if (Array.isArray(node)) return node.map((item) => asDecoded(item));
  if (!isJson(node)) return node;
  const { anyOf, pattern, ...rest } = node;
  const required = Array.isArray(rest.required) ? rest.required : [];
  for (const [key, value] of Object.entries(rest))
    rest[key] =
      key === "properties" && isJson(value)
        ? Object.fromEntries(
            Object.entries(value).map(([name, property]) => [
              name,
              asDecoded(property, !required.includes(name)),
            ]),
          )
        : asDecoded(value);
  if (pattern !== undefined && rest.format === undefined) rest.pattern = pattern;
  if (!Array.isArray(anyOf)) return rest;
  const branches = anyOf
    .filter((branch) => !isNotANumber(branch) && !(optional && isNull(branch)))
    .map((branch) => asDecoded(branch));
  return branches.length === 1 && isJson(branches[0])
    ? { ...branches[0], ...rest }
    : { ...rest, anyOf: branches };
}

export function schemaJsonOf(schema: Schema.Top): string {
  const { schema: root, definitions } = Schema.toJsonSchemaDocument(schema, {
    onExcessProperty: "error",
  });
  const $defs: Json = {};
  const native: Json = {};
  for (const [name, definition] of Object.entries(definitions)) {
    const contract = contracts.get(name.replace(/Encoded$/, ""));
    $defs[name] = contract ? contract.schema : asDecoded(definition);
    if (contract) Object.assign(native, contract.definitions);
  }
  return JSON.stringify({
    ...(asDecoded(root) as Json),
    ...(Object.keys($defs).length ? { $defs } : {}),
    ...(Object.keys(native).length ? { definitions: native } : {}),
  });
}
