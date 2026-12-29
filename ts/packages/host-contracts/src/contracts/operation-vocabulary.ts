import { Schema } from "effect";

export const isReadEffect = (effect: string): boolean =>
  effect === "Read" || effect === "TransactRead";

type JsonField = { type?: string; anyOf?: JsonField[] };
const requiredOnly = (_key: string, node: unknown) => {
  if (!node || typeof node !== "object" || !("properties" in node)) return node;
  const { properties, required = [] } = node as {
    properties: Record<string, JsonField>;
    required?: string[];
  };
  for (const [name, field] of Object.entries(properties)) {
    const absent = field.anyOf?.findLastIndex(({ type }) => type === "null") ?? -1;
    if (required.includes(name) || absent < 0) continue;
    const anyOf = field.anyOf!.toSpliced(absent, 1);
    const { anyOf: _, ...rest } = field;
    properties[name] = anyOf.length === 1 ? { ...anyOf[0], ...rest } : { ...rest, anyOf };
  }
  return node;
};

export function operationSchemaJson(schema: Schema.Top): string {
  const { schema: root, definitions } = Schema.toJsonSchemaDocument(schema, {
    onExcessProperty: "error",
  });
  const defined = Object.keys(definitions).length ? { ...root, $defs: definitions } : root;
  return JSON.stringify(JSON.parse(JSON.stringify(defined), requiredOnly));
}

const hostOperationIntentSchema = Schema.Literals(["Read", "Mutate"]);

const hostOperationCostTierSchema = Schema.Literals(["Cheap", "Bounded", "Expensive", "Mutation"]);

const hostOperationVisibilitySchema = Schema.Literals([
  "DefaultVisible",
  "EscalationVisible",
  "ExpertOnly",
]);

const hostOperationNeedsSchema = Schema.Literals([
  "nothing",
  "document",
  "project-document",
  "family-document",
]);

const hostOperationRequestExampleSchema = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  json: Schema.String,
});

export const hostOperationDefinitionSchema = Schema.Struct({
  key: Schema.String,
  subject: Schema.String,
  touches: Schema.String,
  effect: Schema.String,
  cardinality: Schema.String,
  internal: Schema.optional(Schema.Boolean),
  rollsBack: Schema.optional(Schema.Boolean),
  allowsFind: Schema.optional(Schema.Boolean),
  requestTypeName: Schema.optional(Schema.String),
  responseTypeName: Schema.optional(Schema.String),
  displayName: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  searchTerms: Schema.optional(Schema.Array(Schema.String)),
  intent: Schema.optional(hostOperationIntentSchema),
  usesTransactions: Schema.optional(Schema.Boolean),
  needs: hostOperationNeedsSchema,
  costTier: hostOperationCostTierSchema,
  visibility: Schema.optional(hostOperationVisibilitySchema),
  requestExamples: Schema.optional(Schema.Array(hostOperationRequestExampleSchema)),
  requestSchemaJson: Schema.optional(Schema.String),
  responseSchemaJson: Schema.optional(Schema.String),
  safeDefaultRequestJson: Schema.optional(Schema.NullOr(Schema.String)),
  callGuidance: Schema.optional(Schema.Array(Schema.String)),
});
export type HostOperationDefinition = Schema.Schema.Type<typeof hostOperationDefinitionSchema>;
