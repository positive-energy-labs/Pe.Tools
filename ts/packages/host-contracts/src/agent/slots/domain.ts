import { z } from "zod";

export type NumberDomain = {
  kind: "number";
  unit?: string;
  min?: number;
  exclusiveMin?: number;
  max?: number;
  digits?: number;
};
export type EnumChoice = { value: unknown; label: string; description?: string; disabled?: string };
export type Domain<Options extends { kind: "options" } = never> =
  | NumberDomain
  | { kind: "text"; shape: z.ZodType<string | null> }
  | { kind: "value"; shape: z.ZodType }
  | {
      kind: "enum";
      shape: z.ZodType;
      choices:
        | readonly [EnumChoice, ...EnumChoice[]]
        | ((read: any, row?: string) => readonly EnumChoice[]);
    }
  | Options
  | { kind: "object"; fields: Readonly<Record<string, Domain<Options>>>; metadata?: z.ZodRawShape };
// Decoding an option needs its value shape alone. The sheet supplies the typed lookup.
export type SchemaDomain = Domain<{ kind: "options" }>;
export type DomainValue<D extends SchemaDomain> = D extends NumberDomain
  ? number
  : D extends { shape: z.ZodType<infer V> }
    ? V
    : D extends { kind: "options" }
      ? string
      : D extends { kind: "object"; fields: infer F extends Record<string, SchemaDomain> }
        ? { [K in keyof F]: DomainValue<F[K]> } & (D extends {
            metadata: infer M extends z.ZodRawShape;
          }
            ? z.output<z.ZodObject<M>>
            : unknown)
        : never;
/** Decode is independent of the choices a current read happens to offer. */
export function schemaOf<const D extends SchemaDomain>(domain: D): z.ZodType<DomainValue<D>>;
export function schemaOf(domain: SchemaDomain): z.ZodType {
  switch (domain.kind) {
    case "number": {
      let schema = z.number();
      if (domain.min !== undefined) schema = schema.min(domain.min);
      if (domain.exclusiveMin !== undefined) schema = schema.gt(domain.exclusiveMin);
      if (domain.max !== undefined) schema = schema.max(domain.max);
      return schema;
    }
    case "text":
    case "value":
    case "enum":
      return domain.shape;
    case "options":
      return z.string().min(1);
    case "object":
      return z.strictObject({
        ...Object.fromEntries(
          Object.entries(domain.fields).map(([key, field]) => [key, schemaOf(field)]),
        ),
        ...domain.metadata,
      });
  }
}
